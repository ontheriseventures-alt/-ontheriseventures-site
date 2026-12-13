# Handoff: owner communications portal

Context for whoever (or whichever Claude session) continues this. Owner of the project: Michael Scola,
On The Rise Ventures. Goal: a portal for his new aircraft management company where he clicks
"plane in maintenance" / "schedule maintenance", writes a description, and an email goes to the aircraft owner
from ontheriseventures@gmail.com, all tracked in one place. Owners can approve quotes and options with one click.

## What exists
- `public/index.html`: the whole UI (vanilla JS, no build). Fleet list, per-aircraft tabs (Messages, Work orders,
  Budget), Budget dashboard, compose modals (maintenance, schedule + quote, parts options, update, return to service),
  expected-cost tracking, "last update" age, quarterly budgets vs spend.
- `src/index.js`: Cloudflare Worker. `/api/*` needs a valid Cloudflare Access JWT (fails closed until
  ACCESS_TEAM_DOMAIN, ACCESS_AUD, ADMIN_EMAILS are set). `/r/<eventId>/<opt>/<sig>` is the public owner approval page:
  HMAC-signed link, GET shows a confirm page, POST records a typed-name e-signature (name, time, IP, UA, hash of
  what was approved), then emails receipts to the owner and to Michael.
- Storage: D1 (`schema.sql`): one JSON `doc` (aircraft, work orders, budgets), an `events` table (emails and
  replies), a `sends` table (rate limit: 30/hour).
- Email: Gmail API `messages.send` with an OAuth refresh token (secrets). Recipient is always read server-side from
  the stored owner email for the tail number.
- `src/pdf.js`: dependency-free PDF writer. `buildQuotePdf` (attached to the schedule-maintenance email) and `buildAuthorizationPdf`
  (work order authorization, created by a button once the owner has signed). Templates are lists of blocks in `renderPdf`.
- `src/drive.js`: files PDFs to Google Drive under `<root>/<TAIL>/`; folder ids cached in D1 table `drive_folders`. Drive failure never blocks the email.
- `dev/mock-gmail.js` + `.dev.vars.example`: local end-to-end testing without Google or Cloudflare login (fake token, Gmail and Drive).

## Status (as of 2026-12-13)
Built and tested locally end to end (send, quote, approve link, e-signature, receipts, persistence, fail-closed
auth). NOT deployed. Nothing in Cloudflare or Google has been configured. Only dummy aircraft N727CD (owner
michael.scola@me.com) is loaded. The live static site has a soft-PIN page at /experimenting.html that
iframes a localStorage-only copy (`/experimenting/app.html`). The PIN is client-side and not real security.

## Next steps (drive these with Michael, he must do the consent screens)
1. Follow `README.md` setup: `wrangler login`, create D1, apply `schema.sql`, Gmail OAuth (publish the app so the
   refresh token does not expire in 7 days), set 4 secrets (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
   GOOGLE_REFRESH_TOKEN, REPLY_SECRET), deploy, create the two Access apps (owner-only for the whole host; Bypass for
   path `r/*`), fill in ACCESS_* vars, redeploy.
2. Real test: send a quote to michael.scola@me.com, open the link in a private window, sign, check the timeline.
3. Then open a PR changing the site nav link "Experimenting" (Other dropdown on every page) to
   https://portal.ontheriseventures.com and remove `/experimenting.html` and `/experimenting/`.
4. Added 2026-12-13, tested only against the local mock (NOT against real Gmail or Drive): quote PDF attachment + Drive filing,
   work order authorization button, full-year budget view. The OAuth refresh token must include a Drive scope (see README, "Quote PDFs and Google Drive")
   and the D1 schema must be re-applied for `drive_folders`. First real send is the real test of the multipart email and Drive upload.
   Michael hasn't said whether he wants the portal-created `OTRV Aircraft` folder or an existing Drive/Shared Drive folder: ask.
   The authorization layout is a placeholder; he will supply the real template later.
   Also added: vendor-file uploads (attached + filed in Drive), "Authorize work" under the no-approval limit (auto-approved notice, optional owner approve link),
   server writes every log row at send time, optional `SENDER_EMAIL` secret overrides `FROM_EMAIL`.
   Decision (2026-12-13): Michael is sending from ontheriseventures@gmail.com (the default `FROM_EMAIL`), so `SENDER_EMAIL` is not needed.
   Authorize the Google OAuth step signed in as that same account. The portal page deliberately shows no sender address.
5. Ideas he asked about or implied: owner login view (owners see their own aircraft history, work orders,
   invoices, budget; email sign-in links), invoice and quote PDFs stored in Google Drive, 2027 budget quarters,
   an "add aircraft" form, more than one owner per aircraft.

## Rules
- The repo is PUBLIC. Never commit secrets, real owner data, `.dev.vars`, or tokens.
- Never set `ENVIRONMENT=dev` in production: it disables login.
- Do not merge or deploy anything that can send email until Cloudflare Access is protecting the host.
- Keep the Worker separate from the main site deploy (root has no wrangler config; `.assetsignore` excludes this folder).
- Test locally: `cp .dev.vars.example .dev.vars`, `node dev/mock-gmail.js &`,
  `npx wrangler d1 execute otrv-portal --local --file=schema.sql`, `npx wrangler dev`.
