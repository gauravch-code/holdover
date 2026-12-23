import { describe, expect, it } from "vitest";
import type { Delivery, EventSummary, LaneState, Outage } from "../src/shared/types";
import type { Lane, World } from "../src/web/store";
import { impact, isSampleOutage, tellStory } from "../src/web/story";

const NOW = new Date(2026, 11, 23, 9, 0).getTime();
const at = (hour: number, minute: number) => new Date(2026, 11, 23, hour, minute).getTime();

const outage = (id: number, from: number, to: number | null): Outage =>
  ({ id, startedAt: from, answeredAt: to, caughtUpAt: to, cause: "answered with error 503" });

function lane(name: string, state: LaneState, outages: Outage[], deliveries: [Delivery["state"], number | null][]): Lane {
  return {
    appId: name, state, nextProbeAt: null, rev: 1, outages, alerts: [],
    app: { id: name, name, url: null, alertAfterMinutes: 5, sourceIds: ["s"], test: null },
    deliveries: new Map(deliveries.map(([s, outageId], i) =>
      [i + 1, { seq: i + 1, state: s, attempts: 1, outageId, deliveredAt: null, lastTriedAt: null, lastStatus: null, lastMs: null, rev: 1 }])),
  };
}
const event = (seq: number, customer: string | null, amount: number | null): EventSummary =>
  ({ seq, sourceId: "s", receivedAt: NOW, type: "t", title: "Payment", customer, amount, currency: amount ? "GBP" : null });
const world = (...lanes: Lane[]): World => ({
  epoch: "e", samples: 0, sources: [], alertUrl: null, lanes, events: new Map([1, 2, 3, 4].map((s) => [s, event(s, `C${s}`, 1000)])),
});

describe("the headline", () => {
  it("puts an app that's down ahead of everything else", () => {
    const story = tellStory(world(
      lane("Fulfillment", "paused", [outage(1, at(8, 57), null)], [["waiting", 1], ["waiting", 1], ["needs_you", null]]),
      lane("Analytics", "healthy", [], [])), NOW);
    expect(story.tone).toBe("down");
    expect(story.detail).toContain("3 minutes ago. 2 events waiting (2 customers, £20.00)");
    expect(story.detail).toContain("Analytics isn’t affected");
  });

  it("explains stuck events by the outage they came from, not the newest one", () => {
    const story = tellStory(world(lane("Fulfillment", "healthy", [outage(2, at(8, 0), at(8, 1)), outage(1, at(2, 10), at(2, 30))],
      [["delivered", 1], ["needs_you", 1], ["delivered", 2]])), NOW);
    expect(story.headline).toBe("1 event still needs you.");
    expect(story.detail).toBe("Fulfillment was down for 20 minutes, from 02:10 to 02:30. We held 2 events and delivered 1. Fulfillment couldn’t accept the other 1.");
    expect(story.outage!.outage.id).toBe(1); // the chart shows this one too
  });

  it("doesn't blame an outage for events that were simply refused", () => {
    const story = tellStory(world(lane("Fulfillment", "healthy", [outage(1, at(2, 10), at(2, 30))], [["delivered", 1], ["needs_you", null]])), NOW);
    expect(story.detail).not.toContain("was down");
  });

  it("only says everything got through when nothing is stuck", () => {
    expect(tellStory(world(lane("Fulfillment", "healthy", [outage(1, at(2, 10), at(2, 30))], [["delivered", 1]])), NOW).headline).toBe("Everything got through.");
  });

  it("knows the difference between quiet and empty", () => {
    const quiet = world(lane("Fulfillment", "healthy", [], []));
    expect(tellStory(quiet, NOW).headline).toBe("Nothing is missing.");
    expect(tellStory({ ...quiet, events: new Map() }, NOW).headline).toBe("Waiting for your first event.");
  });

  it("never says everything got through while a slow app has a queue", () => {
    const slow = world(lane("Fulfillment", "healthy", [outage(1, at(2, 10), at(2, 30))], [["delivered", 1], ["waiting", null], ["sending", null]]));
    expect(tellStory(slow, NOW + 1_000).headline).toBe("Everything got through."); // a moment in flight isn't news
    const story = tellStory(slow, NOW + 10_000);
    expect(story.headline).toBe("Fulfillment is running behind.");
    expect(story.detail).toContain("2 events are waiting");
  });

  it("doesn't claim delivery when there's no app to deliver to", () => {
    const story = tellStory(world(), NOW);
    expect(story.headline).toBe("No app is connected.");
    expect(story.detail).toContain("keeping all 4 events");
  });
});

it("counts each customer once and keeps currencies apart", () => {
  expect(impact([event(1, "Asha", 1000), event(2, "Asha", 500), { ...event(3, "Wen", 700), currency: "EUR" }])).toBe("2 customers, £15.00, €7.00");
  expect(impact([event(1, null, null)])).toBe("");
});

it("only calls an outage a sample if everything it held came with the workspace", () => {
  const app = lane("Fulfillment", "healthy", [outage(1, at(2, 10), at(2, 30))], [["delivered", 1], ["needs_you", 1]]);
  const it = { lane: app, outage: app.outages[0]! };
  expect(isSampleOutage({ ...world(app), samples: 2 }, it)).toBe(true);
  expect(isSampleOutage({ ...world(app), samples: 1 }, it)).toBe(false);
});
