const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const sent = [];
require('nodemailer').createTransport = () => ({ sendMail: async (mail) => { sent.push(mail); } });
const sendEmail = require('../utils/sendEmail');

test('values are put into emails as text, so nobody can write markup into them', async () => {
  const link = '<a href="https://evil.example">Your account is locked</a>';
  await sendEmail({ to: 'a@example.com', subject: 'Code', htmlFilePath: path.join(__dirname, '../templates/resetOtpEmail.html'), replacements: { header: 'Hi', firstname: link, lastname: '{{resetCode}} $&', resetCode: '123456' } });
  const { html } = sent.at(-1);
  assert.ok(html.includes('&lt;a href=&quot;https://evil.example&quot;&gt;Your account is locked&lt;/a&gt; {{resetCode}} $&amp;,'));
  assert.ok(!html.includes('<a ')); assert.ok(html.includes('<h2>123456</h2>'));
});

test('only trustedHtml keeps its markup; empty values are blank and unknown placeholders stay', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-')), file = path.join(folder, 'template.html');
  fs.writeFileSync(file, '{{table}}|{{text}}|{{missing}}|{{toString}}|{{empty}}|<a href="{{url}}">');
  try {
    await sendEmail({ to: 'a@example.com', subject: 'x', htmlFilePath: file, replacements: { text: '<td>', empty: null, url: 'https://x.test/?a=1&b=2' }, trustedHtml: { table: '<td>$&</td>' } });
    assert.equal(sent.at(-1).html, '<td>$&</td>|&lt;td&gt;|{{missing}}|{{toString}}||<a href="https://x.test/?a=1&amp;b=2">');
  } finally { fs.rmSync(folder, { recursive: true }); }
});
