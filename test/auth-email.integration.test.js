// Historical fixture; product enforcement is exercised by the product suites.
process.env.PRODUCT_ACCESS_ENFORCED = 'false';
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");

const databaseUrl = process.env.AUTH_TEST_DATABASE_URL;
if (!databaseUrl) {
  test("PostgreSQL auth regression (set AUTH_TEST_DATABASE_URL to run)", { skip: true }, () => {});
} else {
  const { Sequelize } = require("sequelize");
  const schema = `auth_test_${randomUUID().replaceAll("-", "")}`;
  const database = new Sequelize(databaseUrl, { logging: false, schema });
  database.schema = schema;
  database.afterDefine((model) => { model.options.schema = schema; });
  const databasePath = require.resolve("../config/database");
  require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: database };
  const emails = [];
  const mailPath = require.resolve("../utils/sendEmail");
  require.cache[mailPath] = { id: mailPath, filename: mailPath, loaded: true, exports: async (mail) => { emails.push(mail); } };
  process.env.GOOGLE_CLIENT_ID ||= "test-client";
  process.env.GOOGLE_CLIENT_SECRET ||= "test-secret";
  process.env.JWT_SECRET = randomUUID();
  process.env.JWT_REFRESH_SECRET = randomUUID();
  const { User, Role, Invite, Interview } = require("../models");
  const express = require("express");
  let server, origin, role, user;
  const request = async (path, body, token) => {
    const response = await fetch(`${origin}/api/auth/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
    });
    return { status: response.status, ...await response.json() };
  };

  before(async () => {
    await database.createSchema(schema);
    await database.sync();
    role = await Role.create({ role_key: "staff", name: "Staff", is_system: true });
    await Role.create({ role_key: "talent", name: "Talent", is_system: true });
    user = await User.create({ email: "Compassion@stechad.com", password: "old-password", role_id: role.role_id, first_name: "Compassion" });
    // Reproduce an account created before normalization was introduced.
    await database.query(`UPDATE "${schema}".users SET email = 'Compassion@stechad.com' WHERE user_id = :id`, { replacements: { id: user.user_id } });
    const app = express();
    app.use(express.json());
    app.set("trust proxy", 1); // X-Forwarded-For stands in for other addresses in the limit tests
    app.use("/api/auth", require("../routes/authRoutes"));
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { await database.dropSchema(schema, { cascade: true }); }
    finally { await database.close(); }
  });

  test("lowercase OTP lookup, reset and login work for a legacy mixed-case account", async () => {
    const sent = await request("send-otp", { email: " compassion@stechad.com ", purpose: "password_reset" });
    assert.equal(sent.status, 200);
    const otp = emails.at(-1).replacements.resetCode;
    assert.ok(otp);
    const reset = await request("reset-password", { email: "compassion@stechad.com", otp, new_password: "new-password", confirm_password: "new-password" });
    assert.equal(reset.status, 200);
    for (const email of ["compassion@stechad.com", "COMPASSION@STECHAD.COM", " Compassion@stechad.com "]) {
      const login = await request("login", { email, password: "new-password" });
      assert.equal(login.status, 200);
      assert.equal(login.data.user.user_id, user.user_id);
    }
    assert.equal((await request("login", { email: "compassion@stechad.com", password: "old-password" })).status, 401);
    assert.equal((await request("reset-password", { email: "compassion@stechad.com", otp, new_password: "another-password", confirm_password: "another-password" })).status, 400);
    const saved = await User.unscoped().findByPk(user.user_id);
    assert.equal(await saved.comparePassword("new-password"), true, "password is hashed exactly once");
    assert.equal(saved.reset_password_token, null);
  });

  test("reset errors preserve the code so users can correct and retry", async () => {
    await request("send-otp", { email: "COMPASSION@stechad.com" });
    const otp = emails.at(-1).replacements.resetCode;
    for (const [password, confirmation, message] of [
      ["seven77", "seven77", /at least 8/],
      ["new-password", "different", /do not match/],
      ["new-password", "new-password", /different from the old/],
    ]) {
      const result = await request("reset-password", { email: "compassion@stechad.com", otp, new_password: password, confirm_password: confirmation });
      assert.equal(result.status, 400);
      assert.match(result.message, message);
    }
    assert.equal((await request("reset-password", { email: "compassion@stechad.com", otp, new_password: "valid678", confirm_password: "valid678" })).status, 200);
    assert.equal((await request("login", { email: "COMPASSION@stechad.com", password: "valid678" })).status, 200);
    await request("send-otp", { email: "compassion@stechad.com" });
    const { reset_password_token: hash } = await User.unscoped().findByPk(user.user_id);
    assert.equal((await request("reset-password", { email: "compassion@stechad.com", otp: hash, new_password: "next-password", confirm_password: "next-password" })).status, 400, "the stored hash is not a code");
    const expiredOtp = emails.at(-1).replacements.resetCode;
    await User.update({ reset_password_expires: new Date(0) }, { where: { user_id: user.user_id } });
    assert.equal((await request("reset-password", { email: "compassion@stechad.com", otp: expiredOtp, new_password: "next-password", confirm_password: "next-password" })).status, 400);
  });

  test("a code works only with its own email, and wrong guesses lock the account's codes", async () => {
    const passwords = { new_password: "guessed-pass", confirm_password: "guessed-pass" };
    const make = (email) => User.create({ email, password: "old-password", role_id: role.role_id });
    const victim = await make("victim@example.com"); await make("bystander@example.com");
    await request("send-otp", { email: victim.email });
    const otp = emails.at(-1).replacements.resetCode;
    assert.match(otp, /^\d{6}$/);
    const { reset_password_token: stored } = await User.unscoped().findByPk(victim.user_id);
    assert.match(stored, /^[0-9a-f]{64}$/, "only a hash is stored");
    assert.equal((await request("reset-password", { otp, ...passwords })).status, 400, "the code alone is refused");
    assert.equal((await request("reset-password", { email: "bystander@example.com", otp, ...passwords })).status, 400);
    assert.equal((await request("reset-password", { email: [victim.email], otp, ...passwords })).status, 400, "a list of emails would escape the count");
    // Mistakes in the password are not guesses.
    for (let i = 0; i < 6; i++) assert.match((await request("reset-password", { email: victim.email, otp, new_password: "old-password", confirm_password: "old-password" })).message, /different from the old/);
    // Both routes, every spelling of the address and lists of codes share one count, even at the same time.
    const guesses = await Promise.all([
      request("reset-password", { email: "VICTIM@example.com", otp: "000000", ...passwords }),
      request("reset-password", { email: " victim@example.com ", otp: ["000000", otp], ...passwords }),
      request("verify-email", { email: victim.email, otp: "000000" }),
      request("verify-email", { email: victim.email, otp: ["000000", otp] }),
      request("reset-password", { email: victim.email, otp: "000001", ...passwords }),
      request("reset-password", { email: victim.email, otp: "000002", ...passwords }),
    ]);
    assert.deepEqual(guesses.map(({ status }) => status).sort(), [400, 400, 400, 400, 400, 429]);
    await request("send-otp", { email: victim.email });
    const fresh = emails.at(-1).replacements.resetCode;
    const locked = await request("reset-password", { email: victim.email, otp: fresh, ...passwords });
    assert.equal(locked.status, 429); assert.equal(locked.code, "CODE_ATTEMPTS_LIMITED");
    assert.equal((await request("verify-email", { email: victim.email, otp: fresh })).status, 429);
    assert.equal((await request("login", { email: victim.email, password: "old-password" })).status, 200);
    await request("send-otp", { email: "bystander@example.com" });
    assert.equal((await request("reset-password", { email: "bystander@example.com", otp: emails.at(-1).replacements.resetCode, ...passwords })).status, 200, "other accounts are unaffected");
  });

  const from = async (address, path, body) => {
    const response = await fetch(`${origin}/api/auth/${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": address }, body: JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  };
  // The different statuses seen in this many calls, one after another.
  const times = async (count, work) => { const seen = new Set(); for (let i = 0; i < count; i++) seen.add((await work(i)).status); return [...seen]; };

  test("asking for a code says the same whether or not the account exists, and is limited by email and by address", async () => {
    const real = "flooded@example.com";
    await User.create({ email: real, password: "old-password", role_id: role.role_id });
    emails.length = 0;
    assert.deepEqual(await from("10.1.0.1", "send-otp", { email: "nobody@example.com" }), await from("10.1.0.1", "send-otp", { email: real }));
    assert.deepEqual(emails.map((mail) => mail.to), [real]);
    assert.deepEqual(await times(4, (i) => from(`10.1.1.${i}`, "send-otp", { email: real })), [200]);
    const sixth = await from("10.1.0.2", "send-otp", { email: " FLOODED@example.com " });
    assert.equal(sixth.status, 429); assert.equal(sixth.code, "CODE_EMAILS_LIMITED"); assert.equal(emails.length, 5);
    assert.deepEqual(await times(30, (i) => from("10.1.0.3", "send-otp", { email: `nobody${i}@example.com` })), [200]);
    assert.equal((await from("10.1.0.3", "send-otp", { email: "another@example.com" })).status, 429);
  });

  test("a mail server failure is not shown, because it would reveal the account", async () => {
    const real = "mail-down@example.com"; await User.create({ email: real, password: "old-password", role_id: role.role_id });
    emails.push = () => { throw new Error("mail is down"); };
    try { assert.equal((await from("10.1.0.4", "send-otp", { email: real })).status, 200); } finally { delete emails.push; }
  });

  test("wrong passwords are limited by account and by address, without counting people who sign in", async () => {
    const guess = (address, email, password = "wrong-password") => from(address, "login", { email, password });
    const owner = "guessed@example.com"; await User.create({ email: owner, password: "right-password", role_id: role.role_id });
    // Unknown emails are limited the same way, so the limit doesn't show which accounts exist.
    assert.deepEqual(await times(10, () => guess("10.2.0.1", "ghost@example.com")), [401]);
    assert.equal((await guess("10.2.0.1", "ghost@example.com")).status, 429);
    const wrong = await Promise.all(Array.from({ length: 11 }, (_, i) => guess("10.2.0.2", i % 2 ? owner : " GUESSED@example.com ")));
    assert.deepEqual(wrong.map(({ status }) => status).sort(), [...Array(10).fill(401), 429], "guesses sent all at once count too");
    const blocked = await guess("10.2.0.2", owner, "right-password");
    assert.equal(blocked.status, 429); assert.equal(blocked.code, "SIGN_IN_LIMITED");
    assert.equal((await guess("10.2.0.3", owner, "right-password")).status, 200, "the owner can still sign in from elsewhere");
    assert.equal((await guess("10.2.0.3", [owner], "right-password")).status, 400, "a list of emails would escape the count");
    // One account from many addresses, then many accounts from one address.
    assert.deepEqual(await times(50, (i) => guess(`10.2.1.${i}`, "spread@example.com")), [401]);
    assert.equal((await guess("10.2.1.60", "spread@example.com")).status, 429);
    assert.deepEqual(await times(100, (i) => guess("10.2.0.4", `ghost${i}@example.com`)), [401]);
    assert.equal((await guess("10.2.0.4", "one-more@example.com")).status, 429);
  });

  test("a password set under the old, shorter minimum still signs in", async () => {
    await User.create({ email: "old-rule@example.com", password: "six666", role_id: role.role_id });
    assert.equal((await from("10.3.0.1", "login", { email: "old-rule@example.com", password: "six666" })).status, 200);
  });

  test("signup normalizes without removing email dots or plus tags, rejects duplicates and returns field errors", async () => {
    const body = { accept_terms: true, terms_version: require('../services/terms').TERMS_VERSION, email: " Jane.Doe+Team@Gmail.com ", password: "valid678", confirm_password: "valid678", role: "talent" };
    const created = await request("signup", body);
    assert.equal(created.status, 201);
    assert.equal(created.data.user.email, "jane.doe+team@gmail.com");
    assert.equal((await request("signup", { ...body, email: "JANE.DOE+TEAM@gmail.com" })).status, 400);
    const invalid = await request("signup", { ...body, email: "bad", password: "short", confirm_password: "other" });
    assert.equal(invalid.status, 400);
    assert.ok(invalid.errors.email);
    assert.match(invalid.errors.password, /at least 8/);
    assert.match(invalid.errors.confirm_password, /do not match/);
    assert.equal(invalid.errors.undefined, undefined);
    const existing = await request("signup", { ...body, email: "COMPASSION@stechad.com" });
    assert.equal(existing.status, 400);
    assert.match(existing.message, /already exists/);
    assert.equal((await request("send-otp", { email: "bad" })).status, 400);
  });

  test("email setters cover create, update, invites and interview snapshots", async () => {
    const account = await User.create({ email: " NEW@Example.com ", role_id: role.role_id });
    assert.equal(account.email, "new@example.com");
    await User.update({ email: " Updated@Example.com " }, { where: { user_id: account.user_id } });
    assert.equal((await User.findByPk(account.user_id)).email, "updated@example.com");
    assert.equal(Invite.build({ email: " Invited@Example.com " }).email, "invited@example.com");
    const interview = Interview.build({ candidate_email: " Candidate@Example.com ", interviewer_email: " Interviewer@Example.com " });
    assert.equal(interview.candidate_email, "candidate@example.com");
    assert.equal(interview.interviewer_email, "interviewer@example.com");
    assert.equal(await account.comparePassword("anything"), false, "accounts without passwords do not throw");
  });

  test("invited staff can set a password and subsequently change it", async () => {
    const organization = await require('../models').Organization.create({ name: 'Legacy invitation organization', slug: 'legacy-invitation' });
    await role.update({ organization_id: organization.organization_id });
    const invitation = await Invite.create({
      organization_id: organization.organization_id, email: " Invited@Example.com ", role_id: role.role_id, token: randomUUID(),
      invited_by_user_id: user.user_id, sent_at: new Date(), expires_at: new Date(Date.now() + 3600_000),
    });
    const path = `accept-invite/${invitation.token}`;
    assert.equal((await request(path, { new_password: "short", confirm_password: "short" })).status, 400);
    assert.equal((await request(path, { new_password: "valid678", confirm_password: "valid678" })).status, 201);
    const login = await request("login", { email: "INVITED@example.com", password: "valid678" });
    assert.equal(login.status, 200);
    const changed = await request("edit-password", { old_password: "valid678", new_password: "changed6", confirm_password: "changed6" }, login.data.token);
    assert.equal(changed.status, 200);
    assert.equal((await request("login", { email: "invited@example.com", password: "changed6" })).status, 200);
  });
}
