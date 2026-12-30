# Privacy Policy changes for Payroll (draft for the lawyer, not published)

**Status: a draft.** Nothing here is in force and nothing in the product shows it. A lawyer must approve it, and it must be published, before Payroll is switched on.

Once approved, add these to `apps/marketing/src/content/legal.ts` in the frontend, with a new `effective` date for each document that changes, and a new `TERMS_VERSION` in the two places its first comment names.

**What we collect** (new points)
- Payroll details entered by your organization or by you: salary, allowances and deductions, bank account, state of residence, tax ID, annual rent, pension provider and PIN, and your payslips.
- For an organization that applies for a payroll wallet: company registration details, tax ID, address and expected monthly payroll; its CAC certificate and proof of address; the company bank account money can be returned to; and a director's name, contact details, date of birth, photo ID, BVN and NIN.

**Billing details** (change): "Card and bank details go straight to the payment provider" is true of subscription payments only. Say "Card and bank details used to pay for your plan go straight to the payment provider."

**Your data in exports** (new points)
- An organization's owners can export its payrolls, payslips and pay details. Account numbers show only their last four digits. BVN, NIN and the wallet application are never in an export.
- Your own export has your payslips and your bank accounts.

**Who else handles it** (new paragraph)
- For Payroll we send FairsurePay what it needs to open an organization's wallet and pay its people: the company's legal name; the director's name, phone number, email address, date of birth, BVN and NIN; bank account numbers, to look up the name on them; and each person's bank account and amount. The documents, RC number, tax ID and address stay with us.

**How long we keep it** (new points)
- A director's BVN and NIN: encrypted until the wallet is open, then erased except the last four digits. When an application is never approved, they stay encrypted until the organization clears them or its data is erased.
- The rest of a wallet application, with its documents: until the organization's data is erased, 30 days after it is deleted.
- The wallet's own record (its account number, bank and reference, and no personal details): kept even after an organization is deleted, because money may still be in it.
- Your tax ID, pension PIN and bank accounts: erased 30 days after you delete your account. Payslips and payments already made hold a copy, and stay with your organization, because they are its pay and tax records.
- Payslips: until the organization's data is erased, 30 days after it is deleted.
- Records of payments made through Payroll: as long as tax, accounting and anti-money-laundering law requires, even after an organization is deleted. **Lawyer: please confirm the number of years.**

**Questions for the lawyer**
1. Is STECHAD a processor for payroll records and a controller for wallet applications?
2. Does holding customers' funds with FairsurePay in wallets opened under STECHAD's merchant account need any licence or registration by STECHAD?
3. Is acceptance by an owner or admin inside the product enough for the payroll terms?
4. Must the application and its documents be kept for some years after the wallet closes, even when the organization is deleted? Today they are erased with the organization's other data.
5. A payslip keeps the tax ID, pension PIN and bank account it was made with, also after the person deletes their account. Is the organization's duty to keep pay records enough reason for that?
6. Should the BVN and NIN of an application that is never approved be erased after a fixed time?
