import type { Delivery, EventSummary, Outage } from "../shared/types";
import { dayName, duration, money, plural, time } from "./format";
import type { Lane, World } from "./store";

/**
 * Turns the workspace into the sentence Riya reads first. The order of the
 * checks is the order of urgency: what's broken now, what's catching up, what
 * only she can fix, and then what happened while she was away.
 */
export interface Story {
  tone: "down" | "recovering" | "needs_you" | "calm";
  headline: string;
  detail: string;
  /** Events a replay button should offer. */
  stuck: { lane: Lane; delivery: Delivery }[];
  outage: { lane: Lane; outage: Outage } | null;
}

export const stuckDeliveries = (world: World) =>
  world.lanes.flatMap((lane) => [...lane.deliveries.values()].filter((d) => d.state === "needs_you").map((delivery) => ({ lane, delivery })));

/** Anything still waiting after this long is worth a mention. */
const BEHIND_MS = 6_000;

const oldestWait = (lane: Lane, world: World, now: number) =>
  Math.max(0, ...[...lane.deliveries.values()].filter(isQueued).map((d) => now - (world.events.get(d.seq)?.receivedAt ?? now)));

const isQueued = (d: Delivery) => d.state === "waiting" || d.state === "sending";

export function outageCounts(lane: Lane, outage: Outage) {
  const held = [...lane.deliveries.values()].filter((d) => d.outageId === outage.id);
  return {
    held: held.length,
    delivered: held.filter((d) => d.state === "delivered").length,
    waiting: held.filter(isQueued).length,
    stuck: held.filter((d) => d.state === "needs_you").length,
    seqs: held.map((d) => d.seq),
  };
}

/** True if everything held by this outage came with the workspace. */
export function isSampleOutage(world: World, { lane, outage }: NonNullable<Story["outage"]>): boolean {
  const { seqs } = outageCounts(lane, outage);
  return seqs.length > 0 && seqs.every((s) => s <= world.samples);
}

/** Newest first. */
const allOutages = (world: World) =>
  world.lanes.flatMap((lane) => lane.outages.map((outage) => ({ lane, outage }))).sort((a, b) => b.outage.startedAt - a.outage.startedAt);

export const latestOutage = (world: World): Story["outage"] => allOutages(world)[0] ?? null;

/** "3 customers, £153.00", counting each event once. */
export function impact(events: EventSummary[]): string {
  const customers = new Set(events.map((e) => e.customer).filter(Boolean)).size;
  const totals = new Map<string, number>();
  for (const e of events) if (e.amount && e.currency) totals.set(e.currency, (totals.get(e.currency) ?? 0) + e.amount);
  return [customers && plural(customers, "customer"), ...[...totals].map(([currency, sum]) => money(sum, currency))].filter(Boolean).join(", ");
}

export function tellStory(world: World, now: number): Story {
  const outage = latestOutage(world);
  const stuck = stuckDeliveries(world);
  const base = { stuck, outage };
  const others = (lane: Lane) => {
    const up = world.lanes.filter((l) => l !== lane && l.state === "healthy");
    return up.length === 0 ? "" : up.length === 1 ? ` ${up[0]!.app.name} isn’t affected.` : ` The other ${up.length} apps aren’t affected.`;
  };

  const down = world.lanes.find((l) => l.state === "paused" || l.state === "probing");
  if (down) {
    const open = down.outages[0]!;
    const { held, seqs } = outageCounts(down, open);
    const who = impact(seqs.flatMap((s) => world.events.get(s) ?? []));
    return {
      ...base, tone: "down",
      headline: `${down.app.name} is down. We’re holding its events.`,
      detail: `It ${open.cause} at ${time(open.startedAt)}, ${duration(now - open.startedAt)} ago. ${plural(held, "event")} waiting${who ? ` (${who})` : ""}. They’ll go out by themselves when it answers.${others(down)}`,
    };
  }

  const refilling = world.lanes.find((l) => l.state === "recovering");
  if (refilling) {
    const { held, delivered } = outageCounts(refilling, refilling.outages[0]!);
    return {
      ...base, tone: "recovering",
      headline: `${refilling.app.name} is back and catching up.`,
      detail: `${delivered} of ${plural(held, "held event")} delivered so far, oldest first.`,
    };
  }

  if (stuck.length > 0) {
    // A newer, clean outage mustn't hide the one these events came from.
    const source = allOutages(world).find((o) => outageCounts(o.lane, o.outage).stuck === stuck.length) ?? null;
    const counts = source && outageCounts(source.lane, source.outage);
    const names = [...new Set(stuck.map((s) => s.lane.app.name))].join(" and ");
    return {
      stuck, outage: source ?? outage, tone: "needs_you",
      headline: `${plural(stuck.length, "event")} still ${stuck.length === 1 ? "needs" : "need"} you.`,
      detail: source && counts
        ? `${pastOutage(source, now)} We held ${plural(counts.held, "event")} and delivered ${counts.delivered}. ${names} couldn’t accept the other ${counts.stuck}.`
        : `${names} got ${stuck.length === 1 ? "it" : "them"} but couldn’t accept ${stuck.length === 1 ? "it" : "them"}, so trying again by ourselves won’t help.`,
    };
  }

  if (world.events.size === 0) {
    return { ...base, tone: "calm", headline: "Waiting for your first event.", detail: "Give one of these addresses to a service, or send a sample and watch it arrive." };
  }
  if (world.lanes.length === 0) {
    return {
      ...base, tone: "calm", headline: "No app is connected.",
      detail: `We’re keeping ${world.events.size ? `all ${plural(world.events.size, "event")}` : "whatever arrives"}. Add an app on the Lines page and you can send it everything from before.`,
    };
  }

  const behind = world.lanes.find((l) => oldestWait(l, world, now) > BEHIND_MS);
  if (behind) {
    const queue = [...behind.deliveries.values()].filter(isQueued).length;
    return {
      ...base, tone: "calm", headline: `${behind.app.name} is running behind.`,
      detail: `${plural(queue, "event")} ${queue === 1 ? "is" : "are"} waiting, oldest first. It’s answering, but slowly or not every time.${others(behind)}`,
    };
  }

  if (outage && now - outage.outage.startedAt < 86_400_000) {
    const { held } = outageCounts(outage.lane, outage.outage);
    return {
      ...base, tone: "calm",
      headline: "Everything got through.",
      detail: `${pastOutage(outage, now)} We held ${plural(held, "event")}, and none of them are waiting any more.`,
    };
  }

  return { ...base, tone: "calm", headline: "Nothing is missing.", detail: `All ${plural(world.events.size, "event")} reached the apps they were meant for.` };
}

function pastOutage({ lane, outage }: NonNullable<Story["outage"]>, now: number): string {
  const end = outage.answeredAt ?? now;
  const when = dayName(outage.startedAt, now).toLowerCase();
  const day = when === "today" ? "" : when === "yesterday" ? " yesterday" : ` on ${dayName(outage.startedAt, now)}`;
  const [from, to] = [time(outage.startedAt), time(end)];
  return `${lane.app.name} was down for ${duration(end - outage.startedAt)}${day}, ${from === to ? `at ${from}` : `from ${from} to ${to}`}.`;
}
