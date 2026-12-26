// One payslip as a PDF, drawn only from the payslip's own copy of the person, their bank and the figures.
// A payslip that isn't paid says so, so a draft can't be passed off as the real thing.
const path = require('node:path');
const PDFDocument = require('pdfkit');
const { daysIn } = require('./calculate');

const RED = '#8b0000', DARK_RED = '#7f1d1d', GREY = '#6b7280', LEFT = 56, AMOUNT = 130, FOOT = 72;
// Noto Sans, because the built-in PDF fonts have neither ₦ nor the marks in names like Ọlá. Letters of other scripts print as "?".
const font = (weight) => path.join(__dirname, '..', '..', 'assets', 'fonts', `NotoSans-${weight}.ttf`);
const printable = (value) => String(value).normalize('NFC').replace(/\s+/g, ' ').replace(/[^\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{M}\x20-\x7e\xa0-\xff\u2010-\u2027\u20a6\u20ac]/gu, '?');
const money = (minor) => (minor / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sum = (lines) => lines.reduce((total, line) => total + line.amount_minor, 0);

function standing(status, { paid_outside, paid_at }) {
  if (status === 'draft') return 'Draft. This payslip is not final.';
  if (status === 'cancelled') return 'Cancelled. This payslip was not paid.';
  if (paid_at) return `Paid on ${paid_at.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' })}`;
  return paid_outside && ['paid', 'part_paid'].includes(status) ? 'Paid outside STECHAD' : 'Not paid yet';
}

module.exports = function payslipPdf({ organization, period, month, status, payslip }) {
  const { person, bank, calculation: { days, earnings, deductions, tax } } = payslip;
  const name = printable(person.name);
  const file = new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', bufferPages: true, margins: { top: LEFT, left: LEFT, right: LEFT, bottom: LEFT }, info: { Title: `Payslip, ${name}, ${month}`, Author: printable(organization), Creator: 'STECHAD' } });
    doc.registerFont('Regular', font('Regular')).registerFont('Bold', font('Bold'));
    doc.lineGap(-2); // Noto's lines are taller than an ordinary payslip has room for on one page
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
    const width = doc.page.width - 2 * LEFT;
    const room = (height) => { if (doc.y + height > doc.page.height - FOOT) doc.addPage(); };
    const heading = (text) => {
      room(60); // never leave a heading alone at the foot of a page
      doc.moveDown(0.6).font('Bold').fontSize(12).fillColor(DARK_RED).text(text, LEFT, doc.y, { width });
      const y = doc.y + 2;
      doc.moveTo(LEFT, y).lineTo(LEFT + width, y).lineWidth(0.8).strokeColor(DARK_RED).stroke();
      doc.y = y + 6;
    };
    // Two columns: a label and its text, or a label and its amount. Long text wraps and the row grows.
    const row = (label, value, { split = width - AMOUNT, align = 'right', bold = false } = {}) => {
      doc.font(bold ? 'Bold' : 'Regular').fontSize(10).fillColor('#000000');
      const cells = [[printable(label), LEFT, { width: split - 10 }], [printable(value), LEFT + split, { width: width - split, align }]];
      const height = Math.max(...cells.map(([text, , options]) => doc.heightOfString(text, options)));
      room(height);
      const { y } = doc;
      for (const [text, x, options] of cells) doc.text(text, x, y, options);
      doc.y = y + height + 3;
    };
    const detail = (label, value) => { if (value) row(label, value, { split: 130, align: 'left' }); };
    const note = (text) => { doc.font('Regular').fontSize(9).fillColor(GREY); room(doc.heightOfString(text, { width })); doc.text(text, LEFT, doc.y, { width }); doc.y += 3; };

    const title = printable(organization);
    doc.font('Bold').fontSize(13);
    const band = doc.heightOfString(title, { width }) + 72;
    doc.rect(0, 0, doc.page.width, band).fill(RED);
    doc.fillColor('#ffffff').text(title, LEFT, 26, { width });
    doc.fontSize(20).text(`Payslip, ${month}`, LEFT, doc.y + 4, { width });
    doc.y = band + 16;
    doc.font('Bold').fontSize(10).fillColor(DARK_RED).text(standing(status, payslip), LEFT, doc.y, { width });
    doc.y += 8;

    detail('Name', person.name);
    detail('Employee ID', person.employee_id);
    detail('Job title', person.job_title);
    detail('Pay period', `1 to ${daysIn(period)} ${month}${days.employed < days.in_month ? ` (${days.employed} of ${days.in_month} days)` : ''}`);
    detail('Tax state', person.tax_state);
    detail('Tax ID', person.tax_id);
    detail('Pension provider', person.pension_provider);
    detail('Pension PIN', person.pension_pin);
    if (!payslip.paid_outside && bank) detail('Paid into', `${bank.bank_name}, account ending ${bank.account_number.slice(-4)}`);

    heading('Earnings (₦)');
    for (const line of earnings) row(line.taxable ? line.label : `${line.label} (not taxed)`, money(line.amount_minor));
    row('Total earnings', money(payslip.gross_minor), { bold: true });
    heading('Deductions (₦)');
    for (const line of deductions) row(line.label, money(line.amount_minor));
    row('Total deductions', money(sum(deductions)), { bold: true });

    room(50);
    doc.y += 6;
    const top = doc.y;
    doc.rect(LEFT, top, width, 32).fill('#f3f4f6');
    doc.font('Bold').fontSize(13).fillColor('#000000').text('Net pay', LEFT + 10, top + 7, { width: 150 });
    doc.text(`₦${money(payslip.net_minor)}`, LEFT + 160, top + 7, { width: width - 170, align: 'right' });
    doc.y = top + 38;

    if (payslip.pension_employer_minor) {
      heading('Paid by your employer on top (₦)');
      row('Employer pension contribution', money(payslip.pension_employer_minor));
    }
    heading('How your tax was worked out (₦)');
    row('Taxable pay this month', money(tax.taxable_minor));
    if (tax.minimum_wage_exempt) note('No PAYE this month: taxable pay is at or below the national minimum wage.');
    else {
      if (tax.rent_relief_minor) row('Rent relief for a year', money(tax.rent_relief_minor));
      row('Taxable income for a year', money(tax.annual_chargeable_minor));
      note('Twelve times the regular taxable pay, after pension and housing fund, less rent relief.');
      for (const { rate, amount_minor, tax_minor } of tax.bands) row(`${money(amount_minor)} at ${rate}%`, money(tax_minor));
      row('Tax for a year', money(tax.annual_tax_minor));
      row('A twelfth of it, this month', money(tax.monthly_tax_minor));
      if (tax.one_off_tax_minor) row('Extra tax on one-off pay', money(tax.one_off_tax_minor));
    }
    row('PAYE this month', money(payslip.paye_minor), { bold: true });

    const range = doc.bufferedPageRange();
    for (let index = 0; index < range.count; index += 1) {
      doc.switchToPage(index);
      doc.page.margins.bottom = 0; // writing inside the bottom margin would otherwise start a new page
      doc.font('Regular').fontSize(8).fillColor(GREY).text(`Payslip for ${month}. Page ${index + 1} of ${range.count}. Prepared in STECHAD.`, LEFT, doc.page.height - 40, { width, align: 'center', lineBreak: false, height: 12 });
    }
    doc.end();
  });
  return file.then((content) => ({ file: content, filename: `Payslip ${period} ${name.normalize('NFD').replace(/[^\w .-]/g, '').slice(0, 80)}.pdf` }));
};
module.exports.printable = printable;
