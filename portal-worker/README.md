# Owner communications portal (portal.ontheriseventures.com)

One Cloudflare Worker that serves the portal page, a small API, a D1 database and sends email
through ontheriseventures@gmail.com with the Gmail API.

- Every `/api/*` call requires a valid Cloudflare Access login (it checks the signed token itself and
  refuses everything until Access is configured).
- Owners approve quotes and options through signed one-click links at `/r/...` that need no login.
  The link opens a confirm page, and only the button press records the approval, so email link
  scanners cannot approve by accident.
- Approvals are typed-name e-signatures: the owner types their full name, ticks a consent box, and the
  portal records the name, timestamp, IP address, browser and a fingerprint of exactly what was approved.
  Both you and the owner get an emailed receipt. Have a lawyer review the consent wording before you
  rely on it for large jobs.
- Recipients always come from the owner email stored for that tail number. The page cannot send to
  arbitrary addresses. Sends are capped at 30 per hour.

## Setup (about 45 minutes)

1. **Install and sign in**
   `cd portal-worker && npm install && npx wrangler login`

2. **Create the database**
   `npx wrangler d1 create otrv-portal` and paste the `database_id` into `wrangler.jsonc`.
   Then `npx wrangler d1 execute otrv-portal --remote --file=schema.sql`

3. **Connect Gmail (one time)**
   - Google Cloud Console: new project, enable the **Gmail API** and the **Google Drive API**.
   - OAuth consent screen: External, app name "OTRV Portal", add ontheriseventures@gmail.com.
     Then press **Publish app** (otherwise refresh tokens expire after 7 days). Google will show an
     "unverified app" warning when you authorize. That is expected for your own account.
   - Credentials: create an **OAuth client ID** of type *Web application* with the redirect URI
     `https://developers.google.com/oauthplayground`.
   - Open https://developers.google.com/oauthplayground, click the gear, tick **Use your own OAuth
     credentials**, paste the client ID and secret. In step 1 enter the scope
     `https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/drive.file` (see "Google Drive" below for when to use `drive` instead), authorize as ontheriseventures@gmail.com, then in
     step 2 click **Exchange authorization code for tokens** and copy the **refresh token**.
   - Store the three values as Worker secrets:
     `npx wrangler secret put GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`
   - Create the link-signing key: `npx wrangler secret put REPLY_SECRET` and paste the output of
     `openssl rand -hex 32`

4. **Deploy**
   `npx wrangler deploy` creates portal.ontheriseventures.com automatically. Until step 5 is done the
   page loads but the API answers 401 to everyone, which is the safe state.

5. **Protect it with Cloudflare Access** (Zero Trust, then Access, then Applications)
   - Add a **self-hosted** application for `portal.ontheriseventures.com` with a policy that allows
     only your email address (one-time PIN sign-in is fine).
   - Add a **second** self-hosted application for `portal.ontheriseventures.com` with path `r/*`
     and a policy whose action is **Bypass** (include: Everyone). This is what lets owners click
     approval links. The more specific path wins.
   - Copy your team domain (for example `yourteam.cloudflareaccess.com`) and the first application's
     **Application Audience (AUD) tag**.

6. **Tell the Worker about Access**
   In `wrangler.jsonc` set `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ADMIN_EMAILS`
   (your email, comma separated), then `npx wrangler deploy` again.

7. **Test** by opening https://portal.ontheriseventures.com, sending a quote to your own address,
   clicking the link from the email in a private window, and checking the timeline updates.

## Quote PDFs and Google Drive

When a quote is sent from **Schedule maintenance**, the Worker builds a PDF of it (from the saved quote, never from a file the browser supplies),
attaches it to the owner's email, then files a copy at `<root folder>/<TAIL>/` in Google Drive. The email goes first: if Drive filing fails,
the owner still gets the quote and the timeline shows "not filed in Drive" with the reason.

After the owner signs, a **Create work order authorization** button appears on that quote in the portal. It builds a PDF from the signed
approval (quote, chosen window, typed-name signature, timestamp, IP, reference number, blank shop-use fields) and files it in the same plane folder.
It is not emailed. The layout lives in `buildAuthorizationPdf` in `src/pdf.js` (a list of blocks), so changing the template means editing that list.

Pick one of two Drive setups:

- **Default (narrow access): the portal creates the folder.** Use scope `drive.file`. The first send creates a folder called `OTRV Aircraft`
  in the Gmail account's My Drive, with one subfolder per tail. The portal can only touch files and folders it created itself. You can
  share that folder with anyone, but anything you add to it by hand is invisible to the portal.
- **Use a folder you already have, including a Shared Drive folder.** Authorize with the broader scope `https://www.googleapis.com/auth/drive`,
  open the folder in Drive, copy the id from the URL (`drive.google.com/drive/folders/<ID>`) and set `DRIVE_ROOT_FOLDER_ID` in `wrangler.jsonc`.
  The refresh token can then read and change everything in that Google account's Drive (and Shared Drives it belongs to), so keep it only
  as a Worker secret, and that account must be a member of the Shared Drive.

If the database was created before this feature, add the new table: `npx wrangler d1 execute otrv-portal --remote --file=schema.sql`.
Changing the scope later means redoing the OAuth Playground step and replacing the `GOOGLE_REFRESH_TOKEN` secret.

### Vendor quotes and other supporting files

The Schedule maintenance and Authorize work forms have an upload box for vendor quotes or other supporting detail (PDF, image, Word or Excel; up to 5 files,
6 MB each, 8 MB in total). They are attached to the owner email next to the portal's own PDF and filed in the same plane folder in Drive,
named `<TAIL> Supporting <date> - <original name>`. The Worker checks each file's extension and first bytes, so a renamed program or a fake PDF is refused.

### Authorizations under the no-approval limit ("under 5k")

Work under `AUTH_WITHOUT_APPROVAL_LIMIT` (default 5000, set in `wrangler.jsonc`) does not need the owner's approval. **Authorize work** sends the owner a notice with the
authorization PDF attached. The notice and the PDF both say the work was **auto-approved because it is under $5,000**. The owner gets an optional approve link: if they
sign it, the signature is recorded, but nothing waits on it and nothing changes. The aircraft is marked Scheduled at the planned start, and an open work order is added at the total.
The limit is enforced by the Worker, not the page: a total of the limit or more is refused with a message to use Schedule maintenance (a quote for approval) instead.
The Drive filename is tagged `auto-approved under5k`.

## Which Gmail account sends

The Gmail account that sends is the one you sign in with during the OAuth Playground step. That same account's Drive holds the folders. Gmail will not send as
an address other than the account you authorized (it rewrites the From), so the address shown to owners is always that account.
To keep a sender address out of the public repository, set it as a Worker secret instead of a variable: `npx wrangler secret put SENDER_EMAIL`. It overrides `FROM_EMAIL`.
The portal page never displays the sender address. For a test account, also add it as a test user on the Google OAuth consent screen.

## Keeping the communication log safe

- **The Worker writes the log.** Every email is added to the D1 log by the Worker in the same request that sends it, so closing the browser mid-send cannot leave a sent email unlogged. If Gmail refuses the send, nothing is logged and nothing changes.
- **Gmail keeps its own copy.** Everything sent through the API also lands in the sending account's Sent folder.
- **Drive keeps the documents** (quote PDFs, vendor files, authorizations), one folder per plane.
- **Backups of the database.** D1 has Time Travel (point-in-time restore); see Cloudflare's D1 docs for how far back your plan goes. For your own copy, run `npx wrangler d1 export otrv-portal --remote --output=backup.sql` now and then, and keep the file somewhere private. It contains owner emails and costs, so never commit it.
- **Aircraft, work orders and budgets are one saved document** that the last save wins, so avoid editing in two browser windows at once. The email log is separate and is not affected.

## Budget views

The Budget dashboard has a quarter picker plus **Full year**. The year view sums the four quarterly budgets that are set (a quarter left blank adds nothing)
and all work orders dated that year. Each aircraft's Budget tab ends with a Full year row.

## Local testing

Copy `.dev.vars.example` to `.dev.vars` (it turns off login and points Gmail at a local mock),
run `npx wrangler d1 execute otrv-portal --local --file=schema.sql` and `npx wrangler dev`.
Never set `ENVIRONMENT` in production.

## Notes

- Data model: one JSON document (aircraft, work orders, budgets) plus an events table (emails and
  replies). `GET /api/state`, `PUT /api/doc`, `PUT /api/events/:id`, `POST /api/send`, `POST /api/authorization`.
- The sample N727CD data seeds itself the first time the page loads against an empty database.
