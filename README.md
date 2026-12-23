# Holdover

**Live: https://holdover.holdover.workers.dev**

Holdover sits between the services that send webhooks (Stripe, Shopify, GitHub) and the apps that need them. It stores each event before it answers the sender, delivers it to every app separately, and holds on to it while an app is down. When the app comes back, the held events go out by themselves, oldest first.

Opening the site gives you a private workspace with a made-up night already in it. There's no login. **Simulate outage**, bottom right, shows the whole thing in about half a minute. To see it with no data at all, open **Test bench**, then **Reset demo**, then **Start with nothing**.

## Run it

You need Node 24. You don't need a Cloudflare account to run it locally.

```
npm install
npm run dev
```

Then open the address it prints. `npm run dev` builds the pages once; run `npm run watch` in a second terminal to rebuild them as you edit.

On Windows, a deeply nested folder can stop the local database from opening (`SQLITE_CANTOPEN`). Use a shorter path, or add `-- --persist-to C:/tmp/holdover`.

| Command | What it does |
| --- | --- |
| `npm test` | Runs the tests inside Cloudflare's own runtime, with real storage and timers |
| `npm run check` | Generates the runtime types and type-checks |
| `npm run deploy` | Builds and deploys. Run `npx wrangler login` first |

## Settings

They're in `wrangler.jsonc`. None of them are secret.

| Name | Default | Meaning |
| --- | --- | --- |
| `ALLOWED_HOSTS` | webhook.site and common tunnel hosts | Where a workspace may send events. A public demo that posts anywhere would be a tool for attacking other sites |
| `TIMEOUT_MS` | `10000` | How long an app gets to answer |
| `TIME_SCALE` | `1` | Multiplies every wait. The tests use `0.01` |

## Try it with your own app

1. Open **Lines** and add an app with an `https` address on an allowed host, such as a webhook.site page or an ngrok tunnel.
2. Post any body to a service's address, also on **Lines**. It answers `200` once the event is stored.
3. Your app receives the same body and the sender's headers, plus `webhook-id`, `webhook-timestamp`, `webhook-signature` and `holdover-attempt`.

**An app can receive an event twice.** If it does the work and then crashes before answering, we can't tell, so we send it again. The `webhook-id` never changes, so remember the ones you've handled and skip repeats.

## Where things are

- `src/worker/ledger.ts` stores events and hands them to the lanes. One per workspace.
- `src/worker/lane.ts` delivers to one app: its queue, retries, outages and alerts. One per app.
- `src/worker/breaker.ts` holds the pause, probe and recover rules, with no storage or network in them.
- `src/web/story.ts` decides what the headline says.

## Known problems

- **We don't check the sender's signature.** Anyone who learns a service's address can post events to it. We left this out because each service signs in its own way and needs its own secret, and we put storing, delivering and recovering events first. Your app can still check Stripe's or Shopify's own signature, because the body and headers arrive unchanged. Stripe's check rejects anything more than five minutes old by default, so held events will fail it unless you allow more time.
- If the only event an app gets is one that crashes it, we report the app as down. We can't tell the two apart until something else gets through.
- We don't read `Retry-After`.
- Alerts go to a Slack or Discord webhook only.
- After a reset or on first visit, the test apps haven't "seen" the made-up events, so they won't recognise one as a repeat.

## Limits

5,000 events, 6 apps and 6 services per workspace; 512 KB per event. A workspace is deleted after 7 days without a visit or an event.

It is meant to run on Cloudflare's free plan, which has daily allowances and stops with an error rather than charging. The one we would reach first is 100,000 database rows written a day. Measured: opening a new workspace writes about 920 rows, and 100 events sent to both apps about 2,200, so there is room for about 4,500 events a day across everyone, and fewer when many new workspaces are opened. To stay inside that, test traffic stops itself after 2 minutes, and a tab nobody has touched for 5 minutes checks for changes once a minute instead of every 5 seconds.

## Assumptions

- Any `2xx` means the app has the event. `408`, `429`, `5xx`, a timeout or no connection means "try later". Anything else means the app refused it, and trying again unchanged won't help.
- Order isn’t promised. After an outage one event goes first, to test the app, and the rest follow oldest first. In normal running several go out at once.
- All customers, orders and amounts are made up.
