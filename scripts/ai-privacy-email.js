#!/usr/bin/env node
// One-off privacy update to the owners of every active organization, before AI goes live.
// One email per person (an owner of several organizations gets one, naming them all).
// Preview by default: lists who would get it and sends nothing. --send sends; each address sent is
// appended to the log file, so a rerun (after a crash or with the same log) never emails anyone twice.
//   node scripts/ai-privacy-email.js --privacy=https://stechad.com/privacy#ai
//   node scripts/ai-privacy-email.js --privacy=https://stechad.com/privacy#ai --send
// Add DOTENV_CONFIG_PATH=.env.prod for production. Keep the log file until AI is live.
const fs = require('node:fs');
const path = require('node:path');

const LOG = path.join(__dirname, '..', 'ai-privacy-email.sent.txt');
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const list = (names) => names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

// rows: { email, first_name, organization } per active owner membership → one recipient per address,
// minus the addresses already in the log.
function recipients(rows, sent = new Set()) {
  const byEmail = new Map();
  for (const row of rows) {
    const email = String(row.email || '').trim().toLowerCase();
    if (!email || sent.has(email)) continue;
    const entry = byEmail.get(email) || { email, first_name: row.first_name || 'there', organizations: [] };
    if (!entry.organizations.includes(row.organization)) entry.organizations.push(row.organization);
    byEmail.set(email, entry);
  }
  return [...byEmail.values()].map((entry) => ({ ...entry, organizations: entry.organizations.sort((a, b) => a.localeCompare(b)) }));
}

async function main() {
  require('dotenv').config({ path: process.env.DOTENV_CONFIG_PATH || '.env' });
  const send = process.argv.includes('--send');
  const privacy = (process.argv.find((arg) => arg.startsWith('--privacy=')) || '').slice('--privacy='.length);
  if (!/^https:\/\//.test(privacy)) throw new Error('Give the privacy policy link: --privacy=https://…/privacy#ai');
  const db = require('../config/database');
  const { QueryTypes } = require('sequelize');
  const table = (name) => db.getQueryInterface().queryGenerator.quoteTable(db.options.schema ? { tableName: name, schema: db.options.schema } : name);
  const rows = await db.query(`SELECT u.email, u.first_name, o.name AS organization
    FROM ${table('organization_memberships')} om JOIN ${table('organizations')} o ON o.organization_id = om.organization_id JOIN ${table('users')} u ON u.user_id = om.user_id
    WHERE om.membership_role = 'owner' AND om.status = 'active' AND o.status = 'active'`, { type: QueryTypes.SELECT });
  const sent = new Set(fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : []);
  const pending = recipients(rows, sent);
  console.log(`${pending.length} to email, ${sent.size} already emailed (${LOG}).`);
  for (const person of pending) {
    if (!send) { console.log(`would email ${person.email}: ${list(person.organizations)}`); continue; }
    await require('../utils/sendEmail')({
      to: person.email, subject: 'AI features are coming to Stechad', htmlFilePath: path.join(__dirname, '../templates/aiPrivacyUpdate.html'),
      replacements: { first_name: escape(person.first_name), organizations: escape(list(person.organizations)), privacy_url: escape(privacy) },
    });
    fs.appendFileSync(LOG, `${person.email}\n`);
    console.log(`emailed ${person.email}`);
  }
  if (!send) console.log('Preview only. Add --send to send.');
  await db.close();
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { recipients, list };
