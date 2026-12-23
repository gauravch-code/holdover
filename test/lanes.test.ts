import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplayPlan, ReplayResult } from "../src/shared/types";
import { Workspace, until } from "./helpers";

// Stop every lane before the fake network goes away.
afterEach(async () => {
  await reset();
  vi.restoreAllMocks();
});

/** Adds an app at a real URL whose replies the test decides. */
async function appWithReplies(w: Workspace, reply: (request: Request) => Response) {
  const got: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as Request, init);
    const response = reply(request);
    if (response.ok) got.push(request.headers.get("webhook-id")!);
    return response;
  });
  const sources = (await w.look()).sources.map((s) => s.id);
  await w.api("/apps", "POST", { name: "Shop", url: "https://hooks.example.com/in", sourceIds: sources });
  return got;
}

describe("an outage", () => {
  it("counts an app that never answers as down", async () => {
    const w = await Workspace.create();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("too slow", "TimeoutError"));
    await w.api("/apps", "POST", { name: "Shop", url: "https://hooks.example.com/in", sourceIds: (await w.look()).sources.map((s) => s.id) });
    await w.send(3);
    const lane = await until(() => w.lane("Shop"), (l) => l.state === "paused", "Shop is paused");
    expect(lane.outages[0]!.cause).toBe("stopped answering in time");
  });

  it("pauses the app, keeps its events, and refills oldest first when it's back", async () => {
    const w = await Workspace.create();
    let down = true;
    const got = await appWithReplies(w, () => new Response("", { status: down ? 503 : 200 }));
    const sent = await w.send(12);
    await until(() => w.lane("Shop"), (l) => l.state === "paused", "Shop is paused");
    const during = await w.lane("Shop");
    expect(during.deliveries.every((d) => d.state === "waiting")).toBe(true);
    expect(during.outages[0]).toMatchObject({ caughtUpAt: null, cause: "answered with error 503" });

    down = false;
    const after = await until(() => w.lane("Shop"), (l) => l.state === "healthy", "Shop is healthy again");
    expect(after.deliveries.filter((d) => d.state === "delivered")).toHaveLength(12);
    expect(after.outages).toHaveLength(1);
    expect(after.outages[0]!.caughtUpAt).not.toBeNull();
    expect(after.deliveries.every((d) => d.outageId === after.outages[0]!.id)).toBe(true);

    // The probe goes first; everything after it arrives in order.
    const order = got.slice(1).map((id) => Number(id.split("_").at(-1)));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(got).size).toBe(sent.length);
  });

  it("at one app doesn't touch the others", async () => {
    const w = await Workspace.create();
    await w.mode("Fulfillment", "failing");
    const seqs = (await w.send(20)).map((e) => e.seq);
    const analytics = await until(() => w.lane("Analytics"), (l) => seqs.every((s) => l.deliveries.find((d) => d.seq === s)?.state === "delivered"), "Analytics has them all");
    expect(analytics).toMatchObject({ state: "healthy", outages: [] });
    expect((await w.lane("Fulfillment")).state).not.toBe("healthy");
  });

  it("raises one alert when it outlasts the limit", async () => {
    const w = await Workspace.create();
    await w.api(`/apps/${(await w.app("Fulfillment")).id}`, "PATCH", { alertAfterMinutes: 1 });
    await w.mode("Fulfillment", "failing");
    await w.send(5);
    const fresh = (l: { alerts: { kind: string; id: number }[] }) => l.alerts.filter((a) => a.kind === "outage" && a.id > 2);
    await until(() => w.lane("Fulfillment"), (l) => fresh(l).length === 1, "the alert is raised");
    await w.mode("Fulfillment", "working");
    const back = await until(() => w.lane("Fulfillment"), (l) => l.state === "healthy", "it recovers");
    expect(fresh(back)).toHaveLength(1);
    expect(back.alerts[0]!.kind).toBe("recovered");
  });
});

describe("a bad event", () => {
  it("is set aside when the app refuses it, without pausing the app", async () => {
    const w = await Workspace.create();
    await w.mode("Fulfillment", "refusing");
    const [event] = await w.send(1);
    const lane = await until(() => w.lane("Fulfillment"), (l) => l.deliveries.find((d) => d.seq === event!.seq)?.state === "needs_you", "it needs Riya");
    expect(lane.state).toBe("healthy");
    expect(lane.deliveries.find((d) => d.seq === event!.seq)!.attempts).toBe(1);
  });

  it("that always crashes the app can't hold up the rest", async () => {
    const w = await Workspace.create();
    let poison = "";
    const got = await appWithReplies(w, (r) => new Response("", { status: r.headers.get("webhook-id") === poison ? 500 : 200 }));
    // The oldest event is the bad one, which is the worst case for a refill.
    const path = await w.inbox("stripe");
    const look = await w.look();
    poison = `evt_${w.token.slice(0, 10)}_${look.epoch}_${look.seq + 1}`;
    const first = await w.post(path, '{"id":"evt_poison"}');
    expect(first.id).toBe(poison);
    const good: number[] = [];
    // Keep good events coming: only an app that answers others can prove one is bad.
    const giveUpAt = Date.now() + 10_000;
    while (Date.now() < giveUpAt && (await w.lane("Shop")).deliveries.find((d) => d.seq === first.seq)?.state !== "needs_you") {
      good.push(...(await w.send(2)).map((e) => e.seq));
      await scheduler.wait(40);
    }
    const lane = await until(() => w.lane("Shop"), (l) => good.every((s) => l.deliveries.find((d) => d.seq === s)?.state === "delivered"), "every good event lands");
    expect(lane.deliveries.filter((d) => d.state === "needs_you").map((d) => d.seq)).toEqual([first.seq]);
    expect(lane.deliveries.find((d) => d.seq === first.seq)!.attempts).toBeLessThan(12); // a few tries, not dozens
    expect(new Set(got).size).toBe(good.length);
    expect(got).toHaveLength(good.length); // nobody was sent anything twice
  });
});

describe("replay", () => {
  it("previews exactly what will be sent, then sends only that", async () => {
    const w = await Workspace.create();
    const [ok] = await w.send(1);
    await until(() => w.lane("Fulfillment"), (l) => l.deliveries.find((d) => d.seq === ok!.seq)?.state === "delivered", "the good one lands");
    await w.mode("Fulfillment", "refusing");
    const [refused] = await w.send(1);
    await until(() => w.lane("Fulfillment"), (l) => l.deliveries.find((d) => d.seq === refused!.seq)?.state === "needs_you", "the bad one is refused");
    await until(() => w.lane("Analytics"), (l) => l.deliveries.find((d) => d.seq === refused!.seq)?.state === "delivered", "Analytics has it");
    await w.mode("Fulfillment", "working");

    const plan = await w.api<ReplayPlan>("/replay/preview", "POST", { seqs: [ok!.seq, refused!.seq] });
    const send = plan.lines.filter((l) => l.action === "send");
    expect(send.map((l) => l.seq)).toEqual([refused!.seq]);
    expect(plan.lines.filter((l) => l.action === "skip_delivered")).toHaveLength(3);

    expect(await w.api<ReplayResult>("/replay", "POST", { picks: send })).toEqual({ queued: 1, skipped: 0 });
    const detail = await until(() => w.event(refused!.seq), (e) => e.deliveries.every((d) => d.state === "delivered"), "it's delivered");
    expect(detail.deliveries.find((d) => d.appId === send[0]!.appId)!.attemptLog.map((a) => a.trigger)).toEqual(["first", "replay"]);

    // Confirming the same preview twice must not send twice.
    expect(await w.api<ReplayResult>("/replay", "POST", { picks: send })).toEqual({ queued: 0, skipped: 1 });
  });

  it("gives a new app the events from before it existed", async () => {
    const w = await Workspace.create();
    const { sources } = await w.look();
    await w.api("/apps", "POST", { name: "Emails", url: null, sourceIds: sources.map((s) => s.id) });
    const emails = await w.app("Emails");
    const plan = await w.api<ReplayPlan>("/replay/preview", "POST", { seqs: [1, 2, 3], appIds: [emails.id] });
    expect(plan.lines.map((l) => l.action)).toEqual(["send", "send", "send"]);
    await w.api("/replay", "POST", { picks: plan.lines });
    await until(() => w.lane("Emails"), (l) => l.deliveries.filter((d) => d.state === "delivered").length === 3, "all three arrive");
  });
});

describe("the workspace", () => {
  it("opens with a night that adds up", async () => {
    const w = await Workspace.create();
    const lane = await w.lane("Fulfillment");
    expect(lane.deliveries.filter((d) => d.state === "needs_you")).toHaveLength(3);
    expect(lane.outages).toHaveLength(1);
    expect((await w.lane("Analytics")).outages).toHaveLength(0);
  });

  it("says when the app refused an event, not when the event arrived", async () => {
    const w = await Workspace.create();
    const lane = await w.lane("Fulfillment");
    for (const stuck of lane.deliveries.filter((d) => d.state === "needs_you")) {
      const event = await w.event(stuck.seq);
      const log = event.deliveries.find((d) => d.appId === lane.appId)!.attemptLog;
      expect(stuck.lastTriedAt).toBe(log.at(-1)!.at);
      // Held through the outage, so it was refused after the app came back.
      expect(stuck.lastTriedAt).toBeGreaterThanOrEqual(lane.outages[0]!.answeredAt!);
      expect(event.receivedAt).toBeLessThan(lane.outages[0]!.answeredAt!);
    }
  });

  it("can't be opened with a wrong secret or read from an address", async () => {
    const w = await Workspace.create();
    const guess = new Workspace(w.token.slice(0, 10) + "a".repeat(24));
    await expect(guess.look()).rejects.toThrow("doesn’t exist");
  });

  it("starts over on reset and keeps working", async () => {
    const w = await Workspace.create();
    const before = await w.look();
    await w.send(5);
    await w.api("/reset", "POST", { utcOffset: 0 });
    const after = await w.look();
    expect(after.epoch).not.toBe(before.epoch);
    const [event] = await w.send(1);
    await until(() => w.lane("Fulfillment"), (l) => l.deliveries.find((d) => d.seq === event!.seq)?.state === "delivered", "new events flow");
    expect(after.samples).toBe(after.events.length);
  });

  it("can start with nothing, and calls nothing a sample", async () => {
    const w = await Workspace.create();
    await w.api("/reset", "POST", { utcOffset: 0, empty: true });
    expect(await w.look()).toMatchObject({ events: [], samples: 0 });
    const [event] = await w.send(1);
    expect(event!.seq).toBe(1);
    await until(() => w.lane("Analytics"), (l) => l.deliveries[0]?.state === "delivered", "the first event is delivered");
    expect((await w.look()).samples).toBe(0);
  });
});
