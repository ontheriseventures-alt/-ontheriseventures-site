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
   - Google Cloud Console: new project, enable the **Gmail API**.
   - OAuth consent screen: External, app name "OTRV Portal", add ontheriseventures@gmail.com.
     Then press **Publish app** (otherwise refresh tokens expire after 7 days). Google will show an
     "unverified app" warning when you authorize. That is expected for your own account.
   - Credentials: create an **OAuth client ID** of type *Web application* with the redirect URI
     `https://developers.google.com/oauthplayground`.
   - Open https://developers.google.com/oauthplayground, click the gear, tick **Use your own OAuth
     credentials**, paste the client ID and secret. In step 1 enter the scope
     `https://www.googleapis.com/auth/gmail.send`, authorize as ontheriseventures@gmail.com, then in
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

## Local testing

Copy `.dev.vars.example` to `.dev.vars` (it turns off login and points Gmail at a local mock),
run `npx wrangler d1 execute otrv-portal --local --file=schema.sql` and `npx wrangler dev`.
Never set `ENVIRONMENT` in production.

## Notes

- Data model: one JSON document (aircraft, work orders, budgets) plus an events table (emails and
  replies). `GET /api/state`, `PUT /api/doc`, `PUT /api/events/:id`, `POST /api/send`.
- The sample N727CD data seeds itself the first time the page loads against an empty database.
