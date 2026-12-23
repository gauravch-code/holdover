import { sample } from "../shared/samples";
import type { App, Attempt, Delivery, Source, SourceKind } from "../shared/types";
import type { LaneHistory } from "./lane";

/**
 * Riya's night, made up but consistent: Fulfillment went down for 20 minutes
 * around 02:10, everything was held, almost all of it was delivered by itself
 * and three events were refused. Every number the screens show is counted from
 * these rows, exactly as it would be for live events.
 */
export interface PastEvent {
  source: Source;
  at: number;
  headers: Record<string, string>;
  body: string;
}

const MINUTE = 60_000;
const OUTAGE_MINUTES = 20;
const REFUSED = 3;

/** The most recent 02:10 on the visitor's clock that is safely in the past. */
export function lastNight(now: number, utcOffsetMinutes: number): number {
  const local = new Date(now - utcOffsetMinutes * MINUTE);
  const tenPastTwo = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 2, 10) + utcOffsetMinutes * MINUTE;
  return tenPastTwo + 60 * MINUTE < now ? tenPastTwo : tenPastTwo - 24 * 60 * MINUTE;
}

export function pastEvents(sources: Source[], outageAt: number, now: number): PastEvent[] {
  const find = (kind: SourceKind) => sources.find((s) => s.kind === kind)!;
  const events: PastEvent[] = [];
  const add = (from: number, to: number, count: number) => {
    for (let i = 0; i < count; i++) {
      const at = Math.round(from + ((i + 0.15 + Math.random() * 0.7) / count) * (to - from));
      const roll = Math.random();
      const source = find(roll < 0.5 ? "stripe" : roll < 0.92 ? "shopify" : "github");
      events.push({ source, at, ...sample(source.kind, at) });
    }
  };
  const outageEnd = outageAt + OUTAGE_MINUTES * MINUTE;
  add(outageAt - 25 * MINUTE, outageAt, 22);
  add(outageAt, outageEnd, 34);
  add(outageEnd + 2 * MINUTE, outageEnd + 27 * MINUTE, 22);
  // A quieter scatter from then until just before now.
  add(outageEnd + 27 * MINUTE, now - 4 * MINUTE, 36);
  return events;
}

export function laneHistory(app: App, events: (PastEvent & { seq: number; eventId: string })[], outageAt: number, wentDown: boolean): LaneHistory {
  const answeredAt = outageAt + OUTAGE_MINUTES * MINUTE;
  const encoder = new TextEncoder();
  const mine = events.filter((e) => app.sourceIds.includes(e.source.id));
  const held = wentDown ? mine.filter((e) => e.at >= outageAt && e.at < answeredAt) : [];
  // Refuse paid orders, spread through the outage: that's the case Riya dreads.
  const payments = held.filter((e) => e.body.includes("payment_intent.succeeded") || e.headers["x-shopify-topic"] === "orders/create");
  const refused = new Set(Array.from({ length: REFUSED }, (_, i) => payments[Math.floor(((i + 0.5) * payments.length) / REFUSED)]?.seq));

  const history: LaneHistory = { deliveries: [], attempts: [], outages: [], alerts: [] };
  let refillAt = answeredAt;
  mine.forEach((event) => {
    const heldIndex = held.indexOf(event);
    const log: Attempt[] = [];
    const ms = Math.round(60 + Math.random() * Math.random() * 700);
    let state: Delivery["state"] = "delivered";

    if (heldIndex >= 0 && heldIndex < 3) {
      log.push({ n: 1, at: event.at, ms: 38, outcome: "failed", trigger: "first", status: 503, note: '{"error":"Service unavailable"}' });
    }
    if (heldIndex >= 0) {
      const isRefused = refused.has(event.seq);
      state = isRefused ? "needs_you" : "delivered";
      log.push({
        n: log.length + 1, at: refillAt, ms,
        outcome: isRefused ? "refused" : "delivered",
        trigger: heldIndex === 0 ? "probe" : log.length ? "retry" : "first",
        status: isRefused ? 422 : 200,
        note: isRefused ? '{"error":"Unknown SKU in this order"}' : '{"ok":true}',
      });
      refillAt += ms + 200;
    } else {
      log.push({ n: 1, at: event.at, ms, outcome: "delivered", trigger: "first", status: 200, note: '{"ok":true}' });
    }

    const last = log.at(-1)!;
    history.attempts.push(...log.map((a) => ({ ...a, seq: event.seq })));
    history.deliveries.push({
      seq: event.seq, eventId: event.eventId, receivedAt: event.at, headers: event.headers,
      body: encoder.encode(event.body).buffer as ArrayBuffer,
      state, attempts: log.length, outageId: heldIndex >= 0 ? 1 : null,
      deliveredAt: state === "delivered" ? last.at + last.ms : null, lastStatus: last.status, lastMs: last.ms,
    });
  });

  if (wentDown) {
    history.outages.push({ id: 1, startedAt: held[0]?.at ?? outageAt, answeredAt, caughtUpAt: refillAt, cause: "answered with error 503" });
    history.alerts.push(
      { id: 1, kind: "outage", openedAt: outageAt + 5 * MINUTE, resolvedAt: answeredAt, sent: "no_address",
        text: `${app.name} has been down for 5 min. It answered with error 503. Holdover is keeping its events and will deliver them when it’s back.` },
      { id: 2, kind: "set_aside", openedAt: answeredAt + 10_000, resolvedAt: null, sent: "no_address",
        text: `${REFUSED} events need you at ${app.name}. Retrying won’t fix them.` },
    );
  }
  return history;
}
