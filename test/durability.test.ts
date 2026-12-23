import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import type { Lane } from "../src/worker/lane";
import type { Ledger } from "../src/worker/ledger";
import { Workspace, laneStub, ledgerStub, until } from "./helpers";

it("records and delivers every one of 100 events sent at once", async () => {
  const w = await Workspace.create();
  const accepted = await w.send(100);
  expect(accepted.every((a) => a.status === 200)).toBe(true);
  expect(new Set(accepted.map((a) => a.seq)).size).toBe(100);

  const seqs = accepted.map((a) => a.seq);
  for (const name of ["Fulfillment", "Analytics"]) {
    await until(() => w.lane(name), (l) => seqs.every((s) => l.deliveries.find((d) => d.seq === s)?.state === "delivered"), `${name} has all 100`);
  }
});

it("stores an event once when the sender sends it twice", async () => {
  const w = await Workspace.create();
  const path = await w.inbox("stripe");
  const body = JSON.stringify({ id: "evt_same", type: "payment_intent.succeeded", data: { object: { amount: 100, currency: "gbp" } } });
  const [first, second] = [await w.post(path, body), await w.post(path, body)];
  expect(second).toMatchObject({ status: 200, seq: first.seq, duplicate: true });
});

it("keeps a payload byte for byte", async () => {
  const w = await Workspace.create();
  const body = '{ "id":"evt_x",\r\n  "note": "naïve — 🙂",   "n": 1.0 }';
  const { seq } = await w.post(await w.inbox("stripe"), body, { "stripe-signature": "t=1,v1=abc" });
  expect(await w.event(seq)).toMatchObject({ body, headers: { "stripe-signature": "t=1,v1=abc" } });
});

it("still delivers an accepted event if we crash before handing it to a lane", async () => {
  const w = await Workspace.create();
  const ledger = ledgerStub(w.token);
  await runInDurableObject(ledger, (instance: Ledger) => {
    // The hand-off never happens: this instance is about to die.
    vi.spyOn(instance as any, "handOff").mockResolvedValue(undefined);
  });
  const [event] = await w.send(1);
  await abortAllDurableObjects();
  await until(() => w.lane("Fulfillment"), (l) => l.deliveries.some((d) => d.seq === event!.seq && d.state === "delivered"), "it arrives after the restart", 9_000);
});

it("sends again with the same ID if we crash in the middle of a delivery", async () => {
  const w = await Workspace.create();
  const { id: appId } = await w.app("Fulfillment");
  const [event] = await w.send(1);
  await until(() => w.lane("Fulfillment"), (l) => l.deliveries.some((d) => d.seq === event!.seq && d.state === "delivered"), "first delivery");

  // Put the row in the exact state a crash leaves behind: marked as sending,
  // with no result written, and the lease run out.
  await runInDurableObject(laneStub(appId), async (_: Lane, state) => {
    state.storage.sql.exec("DELETE FROM attempts WHERE seq = ?", event!.seq);
    state.storage.sql.exec("UPDATE deliveries SET state = 'sending', attempts = 1, delivered_at = NULL, lease_until = ? WHERE seq = ?", Date.now() - 1, event!.seq);
    await state.storage.setAlarm(Date.now());
  });
  await abortAllDurableObjects();

  const detail = await until(() => w.event(event!.seq), (e) => e.deliveries.find((d) => d.appId === appId)?.state === "delivered", "it is delivered again");
  const log = detail.deliveries.find((d) => d.appId === appId)!.attemptLog;
  expect(log.map((a) => a.outcome)).toEqual(["interrupted", "delivered"]);
  // The app recognised the ID, so nothing happened twice on its side.
  expect(log[1]!.note).toContain("Already handled this ID");
});
