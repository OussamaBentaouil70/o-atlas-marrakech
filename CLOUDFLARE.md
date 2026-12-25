# O'Atlas Marrakech — Hosting & Inquiry Form (Cloudflare)

Live at **https://oatlas-marrakech.reservation-events.com**, hosted on **Cloudflare Pages**
(project `oatlas-marrakech`, production branch `master`). Every push to `master` deploys.

## How the form works

The inquiry form posts JSON to **`/api/contact`**, a Cloudflare Pages Function
(`functions/api/contact.ts`). It validates the data, then sends through Gmail SMTP (Nodemailer):

1. an **admin notification** to `ADMIN_EMAIL` (awaited; failure → 502 JSON),
2. a **thank-you** to the client, From `oatlas-marrakech@reservation-events.com` (after the response).

It answers `{ ok, message, reference?, errors? }` (same as the old PHP endpoint). The browser then goes to
`/thank-you` (a route of the React app; Pages serves index.html for it).

Mail sent to `oatlas-marrakech@reservation-events.com` is forwarded to the business Gmail by
Cloudflare Email Routing.

## Configuration

| Where | What |
|---|---|
| `wrangler.toml` `[vars]` | `SITE_NAME`, `SITE_URL`, `WHATSAPP_NUMBER`, `TIMEZONE` (public, committed) |
| Cloudflare → Pages project → Settings → Variables and Secrets (type **Secret**) | `GMAIL_USER`, `GMAIL_APP_PASSWORD` (Google App Password), `FROM_EMAIL`, `ADMIN_EMAIL` |

Never commit secrets: `.dev.vars`, `.env`, `.env.*` are git-ignored. After changing a secret,
redeploy (Deployments → ⋯ → Retry deployment).

## Commands

```bash
npm run dev        # front-end only (the form cannot send here)
npm run typecheck  # app + function
npm run build      # → dist/
npm run dev:forms  # serves dist + /api/contact on http://localhost:8788 (needs .dev.vars, see .dev.vars.example)
```

## Testing the endpoint

```bash
U=https://oatlas-marrakech.reservation-events.com
# bad data → 422 with field errors
curl -s -X POST $U/api/contact -H "Content-Type: application/json" -H "Origin: $U" --data '{"name":"x","email":"bad"}'
# real send → 200 + reference
curl -s -X POST $U/api/contact -H "Content-Type: application/json" -H "Origin: $U" \
  --data '{"name":"API test","email":"you@example.com","subject":"Wedding","eventType":"Wedding","guestCount":"20","currency":"EUR","message":"Server test"}'
```

| Answer | Meaning |
|---|---|
| 403 | `Origin` header missing / not this site |
| 500 "Server mail configuration is incomplete" | Secrets missing, or not redeployed since adding them |
| 502 JSON, fast | Gmail refused (wrong App Password, or FROM not a verified Gmail "Send mail as") |

Live logs: Pages project → Deployments → latest → **Functions** → Begin log stream.
