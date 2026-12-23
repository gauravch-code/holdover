import { reset } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { ReplayPlan } from "../src/shared/types";
import { Workspace, until } from "./helpers";

afterEach(() => reset());

const stateOf = async (w: Workspace, seq: number) =>
  (await w.lane("Fulfillment")).deliveries.find((d) => d.seq === seq)!.state;

/** One event that Fulfillment has refused, after which it works again. */
async function refusedEvent(w: Workspace) {
  await w.mode("Fulfillment", "refusing");
  const seq = (await w.send(1))[0]!.seq;
  await until(() => stateOf(w, seq), (s) => s === "needs_you", "the event is set aside");
  await w.mode("Fulfillment", "working");
  return seq;
}

it("leaves an event she handled herself out of a replay, until she reopens it", async () => {
  const w = await Workspace.create();
  const seq = await refusedEvent(w);
  const appId = (await w.app("Fulfillment")).id;
  const sends = async () => {
    const plan = await w.api<ReplayPlan>("/replay/preview", "POST", { seqs: [seq] });
    return plan.lines.filter((l) => l.appId === appId && l.action === "send");
  };

  await w.api("/close", "POST", { seq, appId, closed: true });
  expect(await stateOf(w, seq)).toBe("closed");
  expect(await sends()).toHaveLength(0);
  // Even if a preview from before she closed it is confirmed late.
  await w.api("/replay", "POST", { picks: [{ seq, appId }] });
  expect(await stateOf(w, seq)).toBe("closed");

  await w.api("/close", "POST", { seq, appId, closed: false });
  expect(await stateOf(w, seq)).toBe("needs_you");
  expect(await sends()).toHaveLength(1);
});

it("won't close an event that was delivered", async () => {
  const w = await Workspace.create();
  const seq = (await w.send(1))[0]!.seq;
  await until(() => stateOf(w, seq), (s) => s === "delivered", "the event is delivered");
  await w.api("/close", "POST", { seq, appId: (await w.app("Fulfillment")).id, closed: true });
  expect(await stateOf(w, seq)).toBe("delivered");
});

it("recovers when she asks for a check, and stays paused if the app is still down", async () => {
  const w = await Workspace.create();
  const probe = async () => w.api(`/apps/${(await w.app("Fulfillment")).id}/probe`, "POST");
  await w.mode("Fulfillment", "failing");
  const seqs = (await w.send(6)).map((e) => e.seq);
  await until(() => w.lane("Fulfillment"), (l) => l.state === "paused", "Fulfillment is paused");

  await probe();
  await until(() => w.lane("Fulfillment"), (l) => l.state === "paused", "it is paused again");
  expect((await w.lane("Fulfillment")).deliveries.filter((d) => seqs.includes(d.seq) && d.state === "delivered")).toHaveLength(0);

  await w.mode("Fulfillment", "working");
  await probe();
  const lane = await until(() => w.lane("Fulfillment"), (l) => l.state === "healthy", "Fulfillment is healthy");
  expect(seqs.every((s) => lane.deliveries.find((d) => d.seq === s)?.state === "delivered")).toBe(true);
});
