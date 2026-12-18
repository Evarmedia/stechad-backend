const { randomUUID, createHash } = require('node:crypto');
const { Op } = require('sequelize');
const db = require('../../config/database');
const m = require('../../models');
const d = require('./domain');
const subscriptions = require('./subscriptions');
const providers = require('./providers');
const renewals = require('./renewals');
const pending = ['initializing', 'pending', 'unknown'];
const paymentView = row => ({ payment_id: row.payment_id, invoice_id: row.invoice_id, provider_key: row.provider_key, mode: row.mode, reference: row.reference, status: row.status, checkout_url: row.checkout_url, automatic: row.automatic, error_code: row.error_code });
function callbackUrl(reference) {
  let url;
  try { url = new URL('/organization/billing', process.env.FRONTEND_URL); } catch { throw d.fail(503, 'BILLING_CALLBACK_UNAVAILABLE'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw d.fail(503, 'BILLING_CALLBACK_UNAVAILABLE');
  url.searchParams.set('payment_reference', reference); return url.href;
}
function consent(value, provider) {
  if (typeof value !== 'boolean') throw d.fail(400, 'BILLING_CONSENT_REQUIRED');
  if (value && provider && !provider.recurring) throw d.fail(400, 'PAYMENT_PROVIDER_NO_RECURRING', `${provider.name} renewals are paid manually; turn off automatic renewal`);
  if (value) providers.encryptionKey();
  return value;
}
const displayName = (actor) => [actor?.first_name, actor?.last_name].filter(Boolean).join(' ');
async function initialInvoice(actor, organizationId, input) {
  return db.transaction(async transaction => {
    const current = await subscriptions.prepare(actor, organizationId, transaction), row = current.subscription;
    if (d.paidPlan(current.plan) && !['trialing', 'canceled'].includes(row.status) && +new Date(row.period_end) <= Date.now()) throw d.fail(409, 'BILLING_RENEWAL_PENDING', 'Manage the outstanding renewal before starting a new paid term');
    if (d.paidPlan(current.plan) && row.status !== 'trialing' && row.status !== 'canceled' && current.state.allowed) throw d.fail(409, 'BILLING_CHANGE_AT_RENEWAL', 'Schedule changes to a paid subscription for renewal');
    const plan = await subscriptions.publicPlan(input.plan_id, transaction), seats = d.seatsFor(plan, input.seats);
    if (await m.BillingInvoice.count({ where: { organization_id: organizationId, subscription_id: row.subscription_id, purpose: 'renewal', status: 'open' }, transaction })) throw d.fail(409, 'BILLING_RENEWAL_PENDING', 'Pay the outstanding renewal invoice before starting a new paid term');
    if (!d.paidPlan(plan)) throw d.fail(400, 'BILLING_CHECKOUT_NOT_REQUIRED');
    await subscriptions.assertFits(organizationId, seats, transaction);
    // An organization can own only one payable first-term checkout, regardless
    // of preference revisions made before the provider responds.
    const open = await m.BillingInvoice.findOne({ where: { subscription_id: row.subscription_id, purpose: 'initial', status: 'open' }, transaction });
    if (open) {
      if (open.plan_id !== plan.plan_id || open.seat_quantity !== seats) throw d.fail(409, 'BILLING_PAYMENT_PENDING', 'Finish or discard the unfinished checkout before choosing different terms');
      return open;
    }
    const key = `initial:${row.revision}`;
    const existing = await m.BillingInvoice.findOne({ where: { subscription_id: row.subscription_id, period_key: key }, transaction });
    if (existing && (existing.plan_id !== plan.plan_id || existing.seat_quantity !== seats)) throw d.fail(409, 'BILLING_PAYMENT_PENDING', 'Complete or reconcile the existing checkout before selecting different terms');
    const now = new Date();
    return renewals.invoice({ subscription: row, plan, seats, purpose: 'initial', periodKey: key, start: now, end: d.monthAfter(now), lines: d.recurringLines(plan, seats), actor, transaction });
  });
}
async function checkout(actor, organizationId, input) {
  if (!actor.is_verified) throw d.fail(403, 'EMAIL_VERIFICATION_REQUIRED');
  consent(input.auto_renew, await providers.requireCheckoutProvider(input.provider_key));
  callbackUrl('stechad_configuration_check');
  const invoice = await initialInvoice(actor, organizationId, input);
  return payInvoice(actor, organizationId, invoice.invoice_id, input);
}
async function claim(invoiceId, actor, organizationId, input, automatic = false) {
  return db.transaction(async transaction => {
    await require('../productAccess').lockOrganization(organizationId, transaction);
    if (!automatic) await subscriptions.manager(actor, organizationId, transaction);
    const invoice = await m.BillingInvoice.findOne({ where: { organization_id: organizationId, invoice_id: invoiceId }, transaction });
    if (!invoice) throw d.fail(404, 'BILLING_INVOICE_NOT_FOUND');
    if (invoice.status !== 'open') throw d.fail(409, 'BILLING_INVOICE_NOT_OPEN');
    const subscription = await m.BillingSubscription.findOne({ where: { organization_id: organizationId, subscription_id: invoice.subscription_id }, transaction });
    if (invoice.purpose === 'initial' && invoice.period_key !== `initial:${subscription.revision}`) throw d.fail(409, 'BILLING_INVOICE_OBSOLETE');
    const existing = await m.BillingPayment.findOne({ where: { organization_id: organizationId, invoice_id: invoiceId, status: { [Op.in]: pending } }, transaction });
    if (existing && modeRetired(existing)) await existing.update({ status: 'failed', error_code: 'PAYMENT_MODE_RETIRED', next_check_at: null }, { transaction });
    else if (existing) {
      if (existing.provider_key !== input.provider_key) throw d.fail(409, 'BILLING_PAYMENT_PENDING');
      return { payment: existing, invoice, created: false };
    }
    // Seats are held only while a payment is in progress, so they may have grown since
    // this checkout was created: never take money for a plan that is already too small.
    if (invoice.purpose === 'initial' && invoice.seat_quantity !== null) {
      const used = await subscriptions.seatCount(organizationId, 'hr', transaction);
      if (used > invoice.seat_quantity) throw d.fail(409, 'SUBSCRIPTION_SEAT_LIMIT', `You now have ${used} people using HR but this checkout covers ${invoice.seat_quantity} seats. Discard it and start a new checkout with more seats.`);
    }
    let method;
    if (automatic) {
      const activation = await m.OrganizationProduct.findOne({ where: { organization_id: organizationId, activation_id: subscription.activation_id, status: 'active' }, transaction });
      if (!activation || !subscription.auto_renew || subscription.cancel_at_period_end || subscription.status === 'suspended' || !subscription.payment_method_id || invoice.purpose !== 'renewal') return null;
      method = await m.BillingPaymentMethod.findOne({ where: { organization_id: organizationId, payment_method_id: subscription.payment_method_id, reusable: true }, transaction });
      if (!method || !(await providers.available({ transaction })).some((entry) => entry.provider_key === method.provider_key && entry.automatic_renewal_available)) return null;
      const last = await m.BillingPayment.findOne({ where: { invoice_id: invoiceId }, order: [['created_at', 'DESC']], transaction });
      if (last && +new Date(last.created_at) + d.DAY > Date.now()) return null;
      await invoice.update({ next_attempt_at: new Date(Date.now() + d.DAY) }, { transaction });
      // A saved test card cannot be charged with live keys: the renewal stays open for manual payment.
      if (modeRetired(method)) { await subscriptions.history(subscription, 'payment_method.mode_retired', { invoice_id: invoice.invoice_id, payment_method_id: method.payment_method_id }, null, transaction); return null; }
    }
    const provider = providers.get(method?.provider_key || input.provider_key);
    const payment = await m.BillingPayment.create({ organization_id: organizationId, invoice_id: invoiceId, provider_key: provider.key, mode: provider.mode, reference: `stechad_${randomUUID().replaceAll('-', '')}`, email: method?.email || actor.email, status: 'initializing', automatic, consent_auto_renew: automatic ? true : consent(input.auto_renew), consent_revision: subscription.renewal_consent_revision, next_check_at: new Date(Date.now() + 60000) }, { transaction });
    await subscriptions.history(subscription, 'payment.started', { invoice_id: invoiceId, payment_id: payment.payment_id, provider_key: provider.key, automatic, auto_renew_consent: payment.consent_auto_renew }, actor, transaction);
    return { payment, invoice, method, created: true };
  });
}
async function dispatch(claimed, actor) {
  const { payment, invoice, method } = claimed;
  if (!claimed.created) return paymentView(payment);
  const provider = providers.get(payment.provider_key);
  const values = { email: payment.email, name: displayName(actor), amount_minor: d.amount(invoice.amount_minor), currency: invoice.currency, reference: payment.reference, metadata: { invoice_id: invoice.invoice_id, organization_id: invoice.organization_id } };
  try {
    if (payment.automatic) {
      const credential = providers.decrypt(method.encrypted_authorization);
      const charged = await provider.charge({ ...values, authorizationCode: credential.authorization_code });
      if (charged?.requires_action) {
        // The saved card needs the customer present (3-D Secure): leave the invoice open for manual payment.
        await m.BillingPayment.update({ status: 'failed', error_code: 'PAYMENT_AUTHENTICATION_REQUIRED', provider_transaction_id: charged.transaction_id, next_check_at: null }, { where: { payment_id: payment.payment_id, status: { [Op.in]: pending } } });
        return paymentView(await m.BillingPayment.findByPk(payment.payment_id));
      }
      return reconcile(payment, { transactionId: charged?.transaction_id });
    }
    const initialized = await provider.initialize({ ...values, callbackUrl: callbackUrl(payment.reference) });
    const url = initialized.checkout_url;
    // A webhook may already have settled this attempt while initialize returned.
    await m.BillingPayment.update({ checkout_url: url, status: 'pending', next_check_at: new Date(Date.now() + 60000) }, { where: { payment_id: payment.payment_id, status: 'initializing' } });
    return paymentView(await m.BillingPayment.findByPk(payment.payment_id));
  } catch (error) {
    await m.BillingPayment.update({ status: error.uncertain === false ? 'failed' : 'unknown', error_code: error.code || 'PAYMENT_PROVIDER_UNAVAILABLE', next_check_at: new Date(Date.now() + 60000) }, { where: { payment_id: payment.payment_id, status: { [Op.in]: pending } } });
    throw d.fail(error.status || 502, error.code || 'PAYMENT_PROVIDER_UNAVAILABLE', 'Payment is not confirmed; check its status before retrying');
  }
}
async function payInvoice(actor, organizationId, invoiceId, input) {
  require('../productAccess').uuid(invoiceId);
  if (!actor.is_verified) throw d.fail(403, 'EMAIL_VERIFICATION_REQUIRED');
  consent(input.auto_renew, await providers.requireCheckoutProvider(input.provider_key));
  callbackUrl('stechad_configuration_check');
  return dispatch(await claim(invoiceId, actor, organizationId, input), actor);
}
async function automatic(invoice) {
  const subscription = await m.BillingSubscription.findByPk(invoice.subscription_id);
  if (!subscription?.auto_renew || !subscription.payment_method_id) return null;
  const method = await m.BillingPaymentMethod.findByPk(subscription.payment_method_id);
  if (!method) return null;
  const claimed = await claim(invoice.invoice_id, null, invoice.organization_id, { provider_key: method.provider_key }, true);
  return claimed ? dispatch(claimed) : null;
}
// A payment or saved card keeps the key mode it was made with. Once the provider's keys
// change mode, or production refuses test keys, it can never settle or be charged.
// Rows without a recorded mode predate this check and are left alone.
function modeRetired(row) {
  if (!row.mode) return false;
  try { return providers.get(row.provider_key).mode !== row.mode; }
  catch (error) { return error.code === 'PAYMENT_PROVIDER_TEST_MODE_FORBIDDEN'; }
}
// A payment with no final answer after a day stops holding seats and stops being polled.
// It stays 'expired' while the provider still has no answer; a late success still settles.
const EXPIRY = d.DAY;
const expiring = payment => payment.status === 'expired' || (pending.includes(payment.status) && +new Date(payment.created_at) + EXPIRY <= Date.now());
async function expire(payment, invoice, transaction) {
  if (payment.status === 'expired') return paymentView(payment);
  await payment.update({ status: 'expired', error_code: 'PAYMENT_EXPIRED', next_check_at: null }, { transaction });
  const subscription = await m.BillingSubscription.findByPk(invoice.subscription_id, { transaction });
  await subscriptions.history(subscription, 'payment.expired', { invoice_id: invoice.invoice_id, payment_id: payment.payment_id, provider_key: payment.provider_key }, null, transaction);
  return paymentView(payment);
}
// Discarding voids an unfinished first-term checkout. Invoices are kept, never deleted.
async function discardCheckout(actor, organizationId, invoiceId) {
  require('../productAccess').uuid(invoiceId);
  return db.transaction(async transaction => {
    await require('../productAccess').lockOrganization(organizationId, transaction);
    await subscriptions.manager(actor, organizationId, transaction);
    const invoice = await m.BillingInvoice.findOne({ where: { organization_id: organizationId, invoice_id: invoiceId }, transaction });
    if (!invoice) throw d.fail(404, 'BILLING_INVOICE_NOT_FOUND');
    if (invoice.purpose !== 'initial') throw d.fail(409, 'BILLING_INVOICE_NOT_DISCARDABLE', 'Only an unfinished checkout can be discarded');
    if (invoice.status !== 'open') throw d.fail(409, 'BILLING_INVOICE_NOT_OPEN');
    const inFlight = await m.BillingPayment.findAll({ where: { invoice_id: invoiceId, status: { [Op.in]: pending } }, transaction });
    if (inFlight.some(payment => !modeRetired(payment))) throw d.fail(409, 'BILLING_PAYMENT_PENDING', 'A payment for this checkout is still in progress. Check its status first.');
    for (const payment of inFlight) await payment.update({ status: 'failed', error_code: 'PAYMENT_MODE_RETIRED', next_check_at: null }, { transaction });
    await invoice.update({ status: 'void' }, { transaction });
    // A new revision lets the next checkout choose different terms.
    const subscription = await m.BillingSubscription.findByPk(invoice.subscription_id, { transaction });
    await subscription.update({ revision: subscription.revision + 1 }, { transaction });
    await subscriptions.history(subscription, 'checkout.discarded', { invoice_id: invoiceId }, actor, transaction);
    return { invoice_id: invoiceId, status: 'void' };
  });
}
function validatePayment(data, payment, invoice, provider) {
  const email = (value) => String(value || '').trim().toLowerCase();
  if (data.reference !== payment.reference || data.currency !== invoice.currency || data.amount_minor !== d.amount(invoice.amount_minor) || data.mode !== provider.mode || (data.mode === 'test' && !providers.testModeAllowed()) || email(data.email) !== email(payment.email) || !data.transaction_id) throw d.fail(409, 'PAYMENT_VERIFICATION_MISMATCH', 'The payment does not match this invoice');
  // Processors that echo metadata must echo this invoice; others are bound by the unique reference.
  if (data.metadata !== null && (data.metadata?.invoice_id !== invoice.invoice_id || data.metadata?.organization_id !== invoice.organization_id)) throw d.fail(409, 'PAYMENT_VERIFICATION_MISMATCH', 'The payment does not match this invoice');
}
async function settle(paymentId, data, provider) {
  const original = await m.BillingPayment.findByPk(paymentId);
  return db.transaction(async transaction => {
    // A suspended organization may receive a payment; money is recorded but its
    // organization/product suspension is never lifted by a processor callback.
    await m.Organization.findByPk(original.organization_id, { transaction, lock: transaction.LOCK.UPDATE });
    const payment = await m.BillingPayment.findByPk(paymentId, { transaction });
    if (payment.status === 'succeeded') return paymentView(payment);
    const invoice = await m.BillingInvoice.findOne({ where: { organization_id: payment.organization_id, invoice_id: payment.invoice_id }, transaction });
    if (data.status === 'pending') {
      if (expiring(payment)) return expire(payment, invoice, transaction);
      await payment.update({ status: 'pending', error_code: null, next_check_at: new Date(Date.now() + 60000) }, { transaction });
      return paymentView(payment);
    }
    if (data.status === 'success') validatePayment(data, payment, invoice, provider);
    else if (data.reference !== payment.reference) throw d.fail(409, 'PAYMENT_VERIFICATION_MISMATCH', 'The payment does not match this invoice');
    const subscription = await m.BillingSubscription.findByPk(invoice.subscription_id, { transaction });
    if (data.status !== 'success') {
      const failed = data.status === 'failed';
      if (!failed && expiring(payment)) return expire(payment, invoice, transaction);
      await payment.update({ status: failed ? 'failed' : 'pending', error_code: failed ? 'PAYMENT_NOT_SUCCESSFUL' : null, next_check_at: failed ? null : new Date(Date.now() + 60000) }, { transaction });
      return paymentView(payment);
    }
    await payment.update({ status: 'succeeded', provider_transaction_id: data.transaction_id, error_code: invoice.status === 'open' ? null : 'PAYMENT_REQUIRES_REVIEW', next_check_at: null }, { transaction });
    if (invoice.status !== 'open') {
      await subscriptions.history(subscription, 'payment.review_required', { invoice_id: invoice.invoice_id, payment_id: paymentId }, null, transaction); return paymentView(payment);
    }
    const now = new Date();
    let start = new Date(invoice.period_start), end = new Date(invoice.period_end);
    // Keeping the trial plan: paid from now, and the unused trial days carry over.
    const trialEnd = subscription.status === 'trialing' && subscription.trial_end && +new Date(subscription.trial_end) > +now ? new Date(subscription.trial_end) : null;
    const keeping = invoice.purpose === 'initial' && trialEnd && invoice.plan_id === subscription.plan_id;
    if (invoice.purpose === 'initial' || (invoice.purpose === 'renewal' && +end <= +now)) { start = now; end = d.monthAfter(keeping ? trialEnd : now); }
    await invoice.update({ status: 'paid', paid_at: now, period_start: start, period_end: end }, { transaction });
    if (invoice.purpose !== 'usage') {
      let methodId = subscription.payment_method_id;
      const canceledAtEnd = invoice.purpose === 'initial' ? false : subscription.cancel_at_period_end;
      const authorization = data.authorization;
      // A deactivated organization keeps no cards, even when a checkout started earlier settles now.
      const organization = await m.Organization.findByPk(payment.organization_id, { attributes: ['status'], transaction });
      if (organization?.status === 'active' && provider.recurring && authorization?.reusable === true && typeof authorization.code === 'string' && providers.encryptionConfigured()) {
        const fingerprint = createHash('sha256').update(`${provider.key}:${authorization.code}`).digest('hex');
        const [method] = await m.BillingPaymentMethod.findOrCreate({ where: { organization_id: payment.organization_id, provider_key: provider.key, fingerprint }, defaults: { email: payment.email, mode: provider.mode, reusable: true, encrypted_authorization: providers.encrypt({ authorization_code: authorization.code }) }, transaction });
        methodId = method.payment_method_id;
      }
      // A renewal paid before a plan move's notice ran keeps the move for a later renewal.
      const deferred = invoice.purpose === 'renewal' && subscription.pending_not_before && subscription.pending_plan_id !== invoice.plan_id;
      await subscription.update({ plan_id: invoice.plan_id, seat_quantity: invoice.seat_quantity, status: subscription.status === 'suspended' ? 'suspended' : 'active', grace_waived: false, period_start: start, period_end: end, trial_end: null, ...(deferred ? {} : { pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null }), payment_method_id: methodId, cancel_at_period_end: canceledAtEnd, auto_renew: (payment.consent_revision === subscription.renewal_consent_revision ? payment.consent_auto_renew : subscription.auto_renew) && Boolean(methodId) && !canceledAtEnd, revision: subscription.revision + 1 }, { transaction });
    }
    if (keeping) await subscriptions.history(subscription, 'trial.kept', { plan_id: invoice.plan_id, trial_end: trialEnd.toISOString(), paid_until: end.toISOString() }, null, transaction);
    await subscriptions.history(subscription, 'payment.settled', { invoice_id: invoice.invoice_id, payment_id: paymentId, amount_minor: d.amount(invoice.amount_minor), currency: invoice.currency, provider_key: payment.provider_key }, null, transaction);
    return paymentView(payment);
  });
}
async function reconcile(payment, { transactionId, verified } = {}) {
  if (payment.status === 'succeeded') return paymentView(payment);
  if (modeRetired(payment)) {
    await m.BillingPayment.update({ status: 'failed', error_code: 'PAYMENT_MODE_RETIRED', next_check_at: null }, { where: { payment_id: payment.payment_id, status: { [Op.in]: pending } } });
    return paymentView(await payment.reload());
  }
  const provider = providers.get(payment.provider_key);
  try { return await settle(payment.payment_id, verified || await provider.verify({ reference: payment.reference, transactionId: transactionId || payment.provider_transaction_id }), provider); }
  catch (error) {
    if (expiring(payment) && error.code !== 'PAYMENT_VERIFICATION_MISMATCH') {
      await db.transaction(async transaction => {
        const row = await m.BillingPayment.findByPk(payment.payment_id, { transaction, lock: transaction.LOCK.UPDATE });
        if (pending.includes(row.status)) await expire(row, await m.BillingInvoice.findByPk(row.invoice_id, { transaction }), transaction);
      });
      return paymentView(await payment.reload());
    }
    await m.BillingPayment.update({ error_code: error.code || 'PAYMENT_VERIFICATION_FAILED', next_check_at: new Date(Date.now() + 60000) }, { where: { payment_id: payment.payment_id, status: { [Op.in]: pending } } });
    throw error;
  }
}
async function verify(actor, organizationId, reference, input = {}) {
  await subscriptions.manager(actor, organizationId);
  if (typeof reference !== 'string' || !/^stechad_[a-f0-9]{32}$/.test(reference)) throw d.fail(400, 'PAYMENT_REFERENCE_INVALID');
  const payment = await m.BillingPayment.findOne({ where: { organization_id: organizationId, reference } });
  if (!payment) throw d.fail(404, 'PAYMENT_NOT_FOUND');
  // Flutterwave's redirect carries its transaction id; it is only a lookup hint.
  const hint = input.transaction_id === undefined || input.transaction_id === null ? undefined : String(input.transaction_id);
  if (hint !== undefined && !/^[0-9]{1,30}$/.test(hint)) throw d.fail(400, 'PAYMENT_REFERENCE_INVALID');
  return reconcile(payment, { transactionId: hint });
}
// Webhooks for disabled processors still settle payments already in flight.
async function webhook(providerKey, raw, headers) {
  if (!Buffer.isBuffer(raw)) throw d.fail(400, 'PAYMENT_WEBHOOK_INVALID');
  const provider = providers.get(providerKey);
  let event;
  try { event = provider.webhook(raw, headers); } catch { throw d.fail(400, 'PAYMENT_WEBHOOK_INVALID'); }
  if (!event) throw d.fail(401, 'PAYMENT_WEBHOOK_SIGNATURE_INVALID');
  if (typeof event.event_type !== 'string' || event.event_type.length > 80) throw d.fail(400, 'PAYMENT_WEBHOOK_INVALID');
  const reference = /^stechad_[a-f0-9]{32}$/.test(event.reference || '') ? event.reference : null;
  const [entry] = await m.BillingWebhook.findOrCreate({ where: { provider_key: provider.key, event_key: event.event_key }, defaults: { event_type: event.event_type, reference, status: 'pending' } });
  if (['processed', 'ignored'].includes(entry.status)) return { received: true };
  if (!event.success || !reference) { await entry.update({ status: 'ignored' }); return { received: true }; }
  const payment = await m.BillingPayment.findOne({ where: { provider_key: provider.key, reference } });
  if (!payment) { await entry.update({ status: 'ignored' }); return { received: true }; }
  try { await reconcile(payment, { transactionId: event.transaction_id || undefined, verified: event.verified || undefined }); await entry.update({ status: 'processed', error_code: null }); }
  catch (error) { await entry.update({ status: 'failed', error_code: error.code || 'PAYMENT_VERIFICATION_FAILED' }); throw d.fail(503, 'PAYMENT_WEBHOOK_RETRY_REQUIRED'); }
  return { received: true };
}
module.exports = { paymentView, checkout, payInvoice, discardCheckout, verify, reconcile, automatic, webhook };
