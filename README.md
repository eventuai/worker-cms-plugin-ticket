# worker-cms-plugin-ticket

Ticket sales for the Workers CMS events suite. Sells tickets to **existing
guests** of cms-plugin-events (invitation-driven, HMAC-signed purchase links),
paid by **Stripe Checkout** or **offline payment** (bank transfer / cash,
confirmed by an admin). Includes inventory caps + sale windows, promo codes,
refunds/cancellation, and a QR e-ticket delivered by confirmation email.

## Architecture

```
Admin ──/admin/plugins/ticket/*──▶ CMS host ──proxy──▶ this Worker /__plugin/admin/*
Guest ──signed link──▶ worker-rsvp /ticket/buy/... ──▶ this Worker /api/*
Guest ──redirect──▶ Stripe Checkout ──return──▶ worker-rsvp /ticket/order/...
Stripe ──webhook──▶ this Worker /webhook/stripe   (own public URL — the CMS has no inbound proxy)
this Worker ──/__cms──▶ CMS host D1 (ticket pages, guest updates)
```

- **worker-rsvp renders, this plugin decides.** The public checkout pages live
  on worker-rsvp; every `/api/*` call relays the HMAC signature embedded in the
  visitor's URL and this plugin re-verifies it, so worker-rsvp holds no
  ticket credentials (only `TICKET_PLUGIN_URL`).
- **Page types** (all pointered to their event, never parented):
  `ticket_type` (price in minor units, `quantity` cap, `sold` counter, sale
  window on native start/end), `ticket_order` (state machine:
  pending / pending_offline / paid / cancelled / refunded / expired, with a
  `history` audit block), `ticket_promo` (percent or fixed, `max_uses`),
  `ticket_settings` (per-event toggles + offline instructions).
- **Fulfillment** writes the order code into the guest's `qrcode` attr and sets
  the guest `confirmed`, so the events plugin's existing check-in scanning
  works unchanged; a confirmation email links the e-ticket page (QR).
- **Purchase links** ("Purchase links" admin page) write a signed `ticket_url`
  onto every guest in a list — usable directly as the `{{ticket_url}}` merge
  token in EDMs.

## Caveats

- Inventory is a read-modify-write `sold` counter through the Plugin API (no
  transactions): simultaneous checkouts can oversell by a request's worth.
- One order = one ticket type × quantity; buying two types means two orders.
- Stripe webhook events handled: `checkout.session.completed`,
  `checkout.session.expired`, `charge.refunded` (all idempotent).

## Setup

```bash
npm install
wrangler secret put PLUGIN_SECRET          # shared with the CMS (Plugins → ticket → Shared secret)
wrangler secret put STRIPE_SECRET_KEY
wrangler secret put STRIPE_WEBHOOK_SECRET  # endpoint: {this worker}/webhook/stripe
wrangler deploy
```

Then: register the plugin in the CMS admin (**Plugins → Register**) with this
Worker's HTTPS URL; configure its dedicated shared secret and approve its
`readTypes` (event, guest, mail_list) and
`writeTypes` (guest); set `PUBLIC_BASE_URL` in wrangler.toml to the worker-rsvp
origin and `TICKET_PLUGIN_URL` on worker-rsvp to this Worker's origin.

Under **Plugins → Ticketing → Page types**, also approve **See real names and
contact details** for `guest` and `ticket_order`. The CMS otherwise sends `***`
as every name and email, and then:

- buyers must type their own email at checkout (it is no longer filled in)
- no confirmation email is sent, though the buyer's order page still shows the
  e-ticket

Give `pii:reveal` to staff who confirm offline payments or resend tickets.
Without it they see masked addresses and can still mark an order as paid, cancel
or refund it, but the ticket is not emailed. The page says so, and someone with
`pii:reveal` can then use **Resend email**.

Offline orders placed while the CMS hid emails and Ticketing did not yet handle
it may hold `***` as the buyer's email. Open the order page in the CMS as a user
with `pii:reveal`, enter the right email, then use **Resend email**.

The manifest is `trusted-ui` + `autoTenant`; CMS Connect enrolls the Worker into
its `TENANTS` KV record. `CMS_URL` + `PLUGIN_SECRET` remain a single-tenant
fallback for local development.

In the Stripe dashboard add a webhook endpoint for
`checkout.session.completed`, `checkout.session.expired` and `charge.refunded`.

## Local development

Run three dev servers (ports as in `.dev.vars`): the CMS host (`:8787`), this
plugin (`:8789`), worker-rsvp (`:8790`). Copy `.dev.vars.example` to
`.dev.vars`; the `PLUGIN_SECRET` must match the secret stored for the
registered plugin in the CMS. For Stripe:

```bash
stripe listen --forward-to localhost:8789/webhook/stripe   # gives whsec_... for .dev.vars
```

Always use `localhost` URLs — the CMS host 404s non-GETs from non-canonical
origins.

## Tests

```bash
npx tsc --noEmit && npm test
```

The suite drives the Worker directly against an in-memory fake of the CMS
`/__cms` API and a stubbed `api.stripe.com` (see `test/index.test.ts`).

## Self-host next to the CMS (workerd)

For a self-hosted CMS, running the plugin on the same server removes the
internet round trip on every `/__cms/*` call. [`scripts/build-workerd.mjs`](scripts/build-workerd.mjs)
bundles the worker and writes a standalone `config.capnp` from
[`wrangler.selfhost.toml`](wrangler.selfhost.toml) (Node and Miniflare run only
while building; add `--no-bundle` to reuse the last bundle), and
[`scripts/workerd.sh`](scripts/workerd.sh) keeps plain workerd running.

```bash
npm ci
npm run selfhost:build   # bundle + write config.capnp (private, gitignored)
npm run selfhost         # serve on 127.0.0.1:8818, cron socket on 127.0.0.1:8819
```

`HOST`, `PORT` and `CRON_PORT` go in `.env`; secrets (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `PLUGIN_SECRET` (if using single-tenant fallback)) in `.dev.vars`.
Regenerate with `npm run selfhost:build` after any code, config or secret change,
then restart (or `kill -USR2` the script to restart workerd in place). Local
state lives in `.wrangler/state/v3`; back it up.

1. **Reach the plugin from the CMS.** Register it in Admin → Plugins as
   `http://localhost:8818` (and add `localhost:8818=host.docker.internal:8818`
   to the CMS's `LOCAL_PLUGIN_ROUTES`, with `HOST=172.17.0.1` in `.env`), or
   serve it behind HTTPS on a public hostname.
2. **Move the tenant record; keep its `signKey`.** Re-enrolling mints a new `signKey`, which breaks already-minted signed links. Copy the existing record instead, with workerd stopped:

   ```bash
   # where Cloudflare credentials are available, using wrangler.toml:
   npx wrangler kv key get --remote --binding TENANTS "tenant:https://cms.example.com" > tenant.json
   # on the server:
   npx wrangler kv key put --local -c wrangler.selfhost.toml --binding TENANTS \
     "tenant:https://cms.example.com" "$(cat tenant.json)" && rm tenant.json
   ```
3. **Call the CMS directly.** Put the CMS's public origin and its local
   listening address in `.env`, then regenerate:

   ```bash
   CMS_ORIGIN=https://cms.example.com
   CMS_LOCAL_ADDRESS=127.0.0.1:8787
   ```

   Calls to that origin then go straight to the local port with
   `CF-Connecting-IP: 127.0.0.1`.
4. **Keep it running**, for example with systemd:

   ```ini
   [Service]
   WorkingDirectory=/var/www/worker-cms-plugins/ticket
   EnvironmentFile=/var/www/worker-cms-plugins/ticket/.env
   Environment=CRON_SECONDS=0
   ExecStart=/var/www/worker-cms-plugins/ticket/scripts/workerd.sh
   Restart=always
   ```

Differences from Cloudflare:

- **No `send_email` binding** off Cloudflare.
- **Stripe webhooks (`/webhook/stripe`)** still need a public hostname pointing at this port.
- **Outbound fetches reach public addresses only**, apart from the `CMS_LOCAL_ADDRESS` route.
