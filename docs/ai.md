# AI layer

Every AI feature goes through one gateway, `services/ai`. No feature calls an AI provider directly. If AI is off, paused or unavailable, the feature's screen keeps working without it.

## Request path

`ai.run(task, input, { organizationId, userId })`:

1. **Checks**, in this order. A failed check returns its error without calling any provider.
   - Platform master switch is on, or `AI_DISABLED`.
   - The organization has not turned AI off, or `AI_ORG_DISABLED`.
   - This month's platform spend is under the cap, or `AI_SPEND_CAP`.
   - The plan includes `hr.ai`, or `FEATURE_NOT_ENTITLED`.
   - The organization has requests left this billing period, or `AI_QUOTA_EXHAUSTED` with `retry_at`.
2. **Providers to try:** the primary, then the fallback order. Only providers that are enabled, have a key and support the task's capability count. That's at most three providers, or only the primary when fallback is off.
3. **Fallback:** a rate limit, 5xx, timeout, network error, rejected key or refusal moves on to the next provider. A bad request from us, or an answer that doesn't match the task's JSON Schema, stops right away.
4. **Logging:** one `ai_usage` row per action, successful or not. It holds organization, user, task, provider, model, tokens, estimated USD cost, attempts, whether it fell back, and the error code. Prompts and answers are never stored. Rows are deleted after 12 months.
5. **Metering:** a successful action counts as one `hr.ai` request in `billing_usage_events`, inside the same transaction as its log row.

A task is `{ key, slot: 'fast' | 'smart', capability: 'text' | 'document', system, prompt(input), schema }`. Tasks live in `services/ai/tasks/`, one file (or folder) per feature. `run(..., { charge: false })` is for a second provider call within one user action: it is logged and priced but neither checked against nor counted towards the allowance.

A `document` task reads one uploaded file: `run(task, input, { organizationId, userId, file })` with `file = { mime_type, data }` (base64). `services/ai/document.js` checks the file is the PDF or image it claims to be (its first bytes, not just its type) and parses the form's option lists. The file goes to the provider with the prompt and is never stored by the AI endpoints.

## Tasks

| Task | Endpoint | Slot | Sends | Returns |
| --- | --- | --- | --- | --- |
| `job_description` (Chunk 1) | `POST /api/jobs/ai/draft`, recruitment access | fast | Job title (required), company, location, job type, experience level, chosen skills, the recruiter's notes, the allowed skill list, the organization's name. Never people data. | A draft description, responsibilities, requirements and skills (only from the allowed list). Nothing is saved: the recruiter reviews it in a preview. |
| `cv_profile` (Chunk 2) | `POST /api/talents/ai/cv`, talent, multipart `cv_file` (PDF, 2 MB) | fast | The talent's own CV and the form's allowed specialisations, certifications, languages and project types. | Specialisation, certifications, languages, project types (only allowed options), skill level, years of experience. Never personal details. Values not in the CV come back empty. |
| `receipt` (Chunk 2) | `POST /api/staff/expenses/ai/receipt`, `submit_expenses`, multipart `receipt` (JPG, PNG, WebP or PDF, 2 MB) | fast | The receipt and the allowed categories. | Amount, currency, date, category, description (merchant and items), plus `duplicates`: the caller's claims that aren't rejected with the same amount, currency and date (found in code, not by AI). |
| `ask_data_plan` + `ask_data_summary` (Chunk 3) | The Stechad Assistant's `ask_data` action (since 2026-12-22 the only way to ask; `GET /api/analytics/ask` still gives the Data answers page its areas and pin sources), `hr.analytics` permission; the plan needs analytics and AI | plan: fast (60 s timeout; the smart model took 17–22 s with no better plans); summary: fast, not counted | Plan: the question, today's date, the catalog of the organization's areas with department, role, category, leave type, job and similar names, earlier plans in the thread. Summary: the question and the totals. Never records or people. | Plan: one measure, grouping, split, filters and period from `services/ai/tasks/askData/catalog.js`, or `supported: false` with suggestions. Our SQL runs it, filtered by `organization_id`; money is split by currency; rejected, cancelled and void records are left out unless the question is about status. In people, attendance, leave, expenses and performance, a value from fewer than 3 people is hidden (null, on screen and to the provider) once the question is grouped, split or filtered; the whole-organization total always shows. One question = one request. |

**Ask your data history (3b).** `ai_ask_threads` keeps each person's threads in an organization, private to them: one row per thread holding up to 10 entries. An answered entry stores the question, its plan, title and summary; one it couldn't answer stores the reason and suggestions. Numbers and errors are never stored. Saving is automatic. Since 2026-12-22 each data question asked through the Assistant is its own thread (one entry); older threads keep their follow-ups, and the service's `thread_id` follow-up path has no caller. The newest 100 threads are kept. `GET /api/analytics/ask/threads[/:id]` lists threads or opens one: opening runs the saved plans again on today's data with no AI and nothing counted, and a plan the organization can no longer run comes back `available: false`. `DELETE` removes one thread or all of them. History is deleted when the member leaves or is removed, when the account is purged and with the organization. The organization export holds the question text alone (no name, no date); the personal export holds the person's own threads.

**Ask your data pins (3c).** `ai_ask_pins` keeps up to 8 answers on each person's admin dashboard, private to them. A pin is made from a saved history entry (`POST /api/analytics/ask/pins` with `thread_id` and `entry`, its position in the thread, which the assistant's data answer carries) and keeps the entry's plan, never the numbers; it stays when the thread is deleted. Pinning the same entry again returns the existing pin. A period that ends in the month the question was asked rolls forward with today's month, keeping its length; any other period stays fixed. `GET /ask/pins` runs every pin again with no AI and nothing counted (a plan that can no longer run comes back `available: false`), `PUT /ask/pins/order` reorders them and `DELETE /ask/pins/:id` removes one. The overview (`GET /ask`) lists pin sources so answers can show as pinned. Pins are deleted like history and are in the personal export only. CSV and Excel downloads are built in the browser from the answer's table.

## Caps

| Organization's plan | Monthly AI requests |
| --- | --- |
| A plan version that sets an `hr.ai` cap | That cap (`included_units` / `hard_limit`) |
| A paid plan version with no AI cap, including versions published before AI | `default_cap` (starts at 50) |
| Preserved legacy HR | `legacy_cap` (starts at 50) |
| HR Free | No AI |

Caps apply only when `BILLING_ENFORCED=true`.

The platform-wide spend cap (`spend_cap_usd`, starting at $50) counts calendar months in UTC. Platform super admins get an email once at 80% and once at 100%. At 100%, AI requests pause for every organization until next month; the AI buttons stay visible and say so when used. Only the master switch (`enabled`) hides AI everywhere. Spend is estimated from each model slot's price, so free tiers priced at 0 never reach the cap. **Set real prices before using paid keys.**

## Settings

There is one `ai_settings` record, edited in `/platform-admin.html?view=ai`:
- `platform.ai.read` lets every platform role view it.
- `platform.ai.manage` lets only super admins change it. Changes need MFA assurance and a reason, and land in the identity audit log.
- Until someone saves, the defaults in `services/ai/settings.js` apply.
- Model fields are dropdowns of the models each provider lists for its configured key, fetched live and cached for 10 minutes. Without a key, or if the list can't be fetched, they're text fields. A listed model can still be refused for the key (Google lists `gemini-2.5-flash` but no longer serves it to new keys).
- Once saved, the record keeps its model names when the defaults change. Pick new ones on the page.

A provider's failure reason (status and message, never the prompt) goes to the server log as `AI provider <host> answered <status>: …`. An unknown or retired model (404) falls back to the next provider, like a rate limit.

Organization owners and admins turn AI on or off for their organization with `PATCH /api/organizations/:id/ai`. Any member can read the state and this period's allowance with `GET`.

## Providers

| Key | Env var | How it is called |
| --- | --- | --- |
| `gemini` | `GEMINI_API_KEY` | REST, JSON schema output; reads documents (PDF, images) |
| `groq` | `GROQ_API_KEY` | REST, JSON mode, with the schema sent in the prompt; text only, so document tasks skip it |
| `anthropic` | `ANTHROPIC_API_KEY` | Official SDK `@anthropic-ai/sdk`, structured outputs; reads documents (PDF, images) |
| `fake` | none | Only under `NODE_ENV=test`; answers from a script |

Free tiers are for development with fake data only; some may use what they receive to train their models. Real organization data goes only to paid providers under a data processing agreement. The Privacy Policy promises this: production `GEMINI_API_KEY`, `GROQ_API_KEY` and `ANTHROPIC_API_KEY` must come from paid accounts, never free tiers.

`node scripts/ai-smoke.js [provider]` checks that each provider with a key answers. It is the only code that calls real providers, and it touches no database.

**Talent search (6a, #11).** `POST /api/talents/ai/search` (`query`, 3–300 characters; project managers and admins, like `/talents/all`) turns "fluent German electricians with 5+ years and a car" into filters. The AI gets the catalog of talent fields (specialisation, certifications, languages, project types, country, skill level and language level as "at least", years of experience min/max, availability, and yes/no fields) plus the option values found in this organization's pool; never a talent's name, contact details or profile. It is told never to filter on age, gender, nationality, ethnicity, religion, marital status, health or disability, and the catalog has no such field. The server keeps only filters the catalog can apply and values the pool has (matched case-insensitively), notes what it dropped ("No talent in your pool has specialisation Welder.", 'Couldn\'t use "ninety" for years of experience.'), and returns each filter's kind and chip label (a level filter lists every level that passes). Filters are checked against every value in the pool; the AI is shown the 200 most common per field. Language level is one value per talent, not per language, so "fluent German" means German among the languages and a language level of fluent or above. It returns no talents: the Talents page filters the list it already loaded. A description that can't become filters returns the reason and up to 3 example searches. One AI request per search.

**Vetting notes (6b, #10).** `POST /api/admin/talents/:talent_id/ai/vetting-notes` (admins, like vetting) sends the professional part of the talent's profile (specialisation, skill and language level, years, certifications, languages, project types, availability and the yes/no answers) and their stored CV PDF, when there is one, to the smart slot. It never sends their name, contacts, date of birth, referees, preferences or nationality. It returns a summary, strengths, missing information, places where the CV and profile disagree (naming both values), and 3–5 questions to check with the talent. It gives no score and no advice to vet or reject. Without a CV, or when the stored CV is missing from file storage or is not a PDF, the notes come from the profile alone and any text provider is used. Nothing is stored: the admin copies what they want into the vetting remark. One AI request.

**Possible duplicates (6c, #12): rules, no AI.** `GET /api/organizations/:id/talent-page/sign-ups` (pending) gives each sign-up a `duplicates` list: other talents in the same organization that are waiting, approved or declined (never people who left), with the same phone number (digits only, last 10 compared, 7 digits or more) or the same first and last name, both present (case and spaces ignored) and birthday (day and month; no year is kept). Each entry names the reasons (`phone`, `name_birthday`). Nothing is declined or merged. `POST …/sign-ups/:talentId/duplicates/:otherTalentId/dismiss` records that the pair is not the same person (table `talent_duplicate_dismissals`, migration `20261221120000-talent-duplicate-dismissals`, run before deploying); the pair is never flagged again. Same-CV detection was dropped: CVs carry no content fingerprint.

**Stechad Assistant (Chunk 8, #43).** `GET /api/assistant` lists the actions this person may use and a few starter questions; `POST /api/assistant` with `{ messages: [{ role: 'user'|'assistant', text }] }` (the last 20 turns, up to 2,000 characters each) answers `{ reply, used: [{ action, label }], links: [{ label, path }], answers?, proposal? }`. The route needs `hr.ai` on the plan. Engine: `services/assistant/index.js` (product-neutral); HR's actions: `services/assistant/hr.js`, each with the same permission checks as its HR route, running the shared `services/workforceActions.js`. Each step the AI (smart slot) answers either a reply or one action with its input, through the gateway's structured answers, so every provider works unchanged; the answer schema lists only this person's actions, and our code checks the input before running it. Up to 4 actions per message, then the AI must reply. Every step is one AI request against the allowance (task `assistant`, then `assistant_step`); the first step also counts towards the person's daily limit, `assistant_daily_messages` in the platform AI settings (100 by default). The AI sees only the fields an answer needs, never locations or file links. Nothing is stored: the panel sends the conversation each time. It looks things up (attendance, leave, KPIs, holidays, the approval queue, organization data through Ask your data) and proposes changes (8c): clock in, clock out with the work summary, request leave, and approve or reject leave with a note. Expenses and invoices stay on their pages. A change is never run by the assistant: its action builds a Confirm card from our records and ends the message with `proposal: { action, title, lines, confirm, done, request: { method, path, body, location? } }`. The panel sends `request`, the page's own route, only when the person presses Confirm, so that route's permission checks, notifications and logs apply; `location` means the browser location is added when the person shares it, as with the Clock in button. The daily limit resets at midnight in the attendance time zone. Data questions (Q71-Q75): the AI passes one standalone question (period and grouping from the conversation included); each is saved as its own history thread, and `answers` carries the saved answer (`thread_id`, `entry`, title, summary, chart, plan, explanation, result, `full_size`) so the panel shows its chart and table; the AI reads only the summary. `full_size` is true for people who can open the Data answers page (hr.admin). A data question counts 3 AI requests (the assistant's first step, the plan, and the step that writes the reply; the summary isn't counted).
