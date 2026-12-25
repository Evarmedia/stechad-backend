# Payroll rules and examples

**Approved 2026-12-25:** the owner's payroll accountant reviewed the rules and examples below and found them fine (reported by the owner). Any change to a rule or rate needs a new review. Each example is an automated test in `test/payroll-calculate.test.js`.

## Rules

The tax bands and reliefs come from PwC and Legal 500 summaries of the Nigeria Tax Act 2025. We could not open the official Joint Revenue Board guideline.

| # | Rule we use | What we could not confirm ourselves |
| --- | --- | --- |
| 1 | Annual bands: first ₦800,000 at 0%, next ₦2,200,000 at 15%, next ₦9,000,000 at 18%, next ₦13,000,000 at 21%, next ₦25,000,000 at 23%, the rest at 25% | Not checked against the Act |
| 2 | Regular monthly pay is taxed as if every month of the year were the same, then divided by 12 | We found no official monthly method |
| 3 | A bonus is charged only the extra annual tax it causes, all in the month it is paid | No official method found |
| 4 | Someone who joins or leaves part-way through a month is paid by calendar days, and that month's pay is treated as a normal month for tax | No official method found |
| 5 | Pension: 8% from the employee and 10% from the employer, on basic, housing and transport | Sources describe the base differently |
| 6 | National Housing Fund: 2.5% of basic salary, only when the person opts in | Sources say "monthly income" |
| 7 | Rent relief: 20% of annual rent, up to ₦500,000 a year | Nothing: both sources agree |
| 8 | No PAYE in a month when total taxable pay is ₦70,000 or less | Sources don't say whether this means before or after deductions |
| 9 | Order: pension, housing fund and rent relief come off before tax; loans and other deductions after | Taken from the sources' order |

## Examples

Salary is split 50% basic, 20% housing, 20% transport and 10% other. Pension is on.

| Example | Gross | Pension (8%) | Housing fund | PAYE | Net pay |
| --- | ---: | ---: | ---: | ---: | ---: |
| A. ₦300,000 a month | ₦300,000.00 | ₦21,600.00 | – | ₦32,612.00 | ₦245,788.00 |
| B. ₦1,000,000, rent ₦3,000,000 a year, housing fund on | ₦1,000,000.00 | ₦72,000.00 | ₦12,500.00 | ₦139,790.00 | ₦775,710.00 |
| C. ₦5,000,000 a month | ₦5,000,000.00 | ₦360,000.00 | – | ₦987,500.00 | ₦3,652,500.00 |
| D. ₦70,000, the minimum wage | ₦70,000.00 | ₦5,040.00 | – | ₦0.00 | ₦64,960.00 |
| E. Example A plus a ₦300,000 bonus | ₦600,000.00 | ₦21,600.00 | – | ₦86,612.00 | ₦491,788.00 |
| F. Example A, joined 16 December (16 of 31 days) | ₦154,838.71 | ₦11,148.39 | – | ₦11,553.55 | ₦132,136.77 |
| G. ₦80,000, pension off | ₦80,000.00 | – | – | ₦2,000.00 | ₦78,000.00 |

## Working for example A

1. Basic ₦150,000, housing ₦60,000, transport ₦60,000, other ₦30,000.
2. Pension: 8% of ₦270,000 = ₦21,600. The employer adds ₦27,000.
3. Yearly taxable income: 12 × (₦300,000 − ₦21,600) = ₦3,340,800.
4. Yearly tax: ₦800,000 at 0%, ₦2,200,000 at 15% = ₦330,000, ₦340,800 at 18% = ₦61,344. Total ₦391,344.
5. Monthly PAYE: ₦391,344 ÷ 12 = ₦32,612.
6. Net pay: ₦300,000 − ₦21,600 − ₦32,612 = ₦245,788.

In example E, the ₦300,000 bonus falls wholly in the 18% band, so it adds ₦54,000 of tax.
