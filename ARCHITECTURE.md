# Holdover: the architecture

## The path of an event

```mermaid
flowchart LR
  S["Stripe, Shopify, GitHub"] -->|"1. sends an event"| L[("Ledger<br/>saves every event")]
  L -->|"2. says got it, once saved"| S
  L -->|"3. copy"| F[("Fulfillment's line")]
  L -->|"3. copy"| A[("Analytics' line")]
  F -->|"4. delivers, tries again"| FA["Fulfillment app"]
  A -->|"4. delivers, tries again"| AA["Analytics app"]
```

The ledger saves the event before it says "got it", so a sender never hears "got it" for something Holdover could still lose. The ledger and each line are separate Cloudflare Durable Objects: small servers, each with its own database and an alarm that wakes it up to try again. In the code, a line is called a lane.

## Data model

| Where | Table | What it holds |
| --- | --- | --- |
| Ledger | `events` | Every event exactly as it arrived. The sender's own ID is unique, so a repeat is stored once |
| Ledger | `outbox` | Which app still needs to be given which event |
| Ledger | `sources`, `apps`, `routes` | Who sends, who receives, and what goes where |
| Line | `deliveries` | This app's copy of each event, and where it's up to |
| Line | `attempts` | Every try: when, how long it took, and the answer |
| Line | `outages`, `alerts` | When the app was down, and what Riya was told |

## What if Holdover crashes in the middle of a delivery?

Before sending an event, Holdover writes down that it's sending it. If Holdover crashes before it hears an answer, it finds that note when it starts again. It can't know whether the app got the event, so it sends it again. I thought about asking the app first, but most apps have no way to answer. Resending is the better option, because an event arriving twice is better than one never arriving.

## Can an app get the same event twice?

Yes, because Holdover sends it again when it isn't sure. Both copies carry the same ID, in the `webhook-id` header. The app's developer should keep a list of the IDs they've already handled and check it first. If the ID is already there, it's the same order, so the app skips it and still answers "got it". That way only one parcel is sent. The ID should be saved together with the order, so a crash can't leave one without the other.

## How does one slow app not delay the others?

Each app has its own line, so a slow app only delays itself. If an event doesn't need Fulfillment, it never waits in Fulfillment's line. If an event needs both apps, each line gets its own copy, so Analytics can finish while Fulfillment is still slow. Holdover also stops waiting for an answer after 10 seconds, so one slow delivery can't hold up its line for long.

## What breaks first at 100 times the traffic?

First, the limits of a free demo: a workspace holds 5,000 events, and Cloudflare's free plan allows about 4,500 events a day. Paying for the host and raising the cap fixes both.

The first real design problem is catching up after an outage. Holdover sends held events one at a time, about 3 a second, so it doesn't flood an app that has just restarted. At 100 times the traffic, new events arrive almost that fast, so a 20-minute outage would take hours to clear.

I'd start with a few at once and slowly increase while the app keeps accepting. If it fails, Holdover should slow down again straight away. Riya could also run more copies of Fulfillment to share the work, but that only helps once Holdover sends more than one at a time.
