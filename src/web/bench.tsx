import { useEffect, useRef, useState } from "preact/hooks";
import type { Source, TestMode } from "../shared/types";
import { request } from "./api";
import { plural } from "./format";
import { sendSample } from "./send";
import type { Store, World } from "./store";
import { Action, Dialog } from "./ui";

const MODES: [TestMode, string][] = [["working", "Working"], ["slow", "Slow"], ["failing", "Failing"], ["refusing", "Refusing"]];
const BEAT_MS = 800;
/** 75 events a minute adds up, so this never runs on by itself. */
const STEADY_FOR_MS = 2 * 60_000;
const LEAD_IN_MS = 6_000;
const DOWN_FOR_MS = 16_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Lets anyone try the product without a server. Events go through the same
 * public address a real service would use, so nothing here is faked.
 */
export function Bench({ store, world, showLive }: { store: Store; world: World; showLive: () => void }) {
  const [open, setOpen] = useState(false);
  const [steady, setSteady] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [demo, setDemo] = useState<number | null>(null); // id of the running simulation
  const [resetting, setResetting] = useState(false);
  const run = useRef(0);
  const latest = useRef(world);
  latest.current = world;

  const send = (source: Source) => sendSample(store, source);
  const anySource = () => {
    const { sources } = latest.current;
    const roll = Math.random();
    return sources[roll < 0.5 ? 0 : roll < 0.9 ? 1 : 2] ?? sources[0]!;
  };

  useEffect(() => {
    if (!steady && demo === null) return;
    const timer = setInterval(() => {
      store.stayBusy(3_000);
      void send(anySource());
    }, BEAT_MS);
    return () => clearInterval(timer);
  }, [steady, demo]);
  useEffect(() => {
    if (!steady) return;
    const timer = setTimeout(() => {
      setSteady(false);
      setMessage("Traffic stopped after 2 minutes.");
    }, STEADY_FOR_MS);
    return () => clearTimeout(timer);
  }, [steady]);
  useEffect(() => () => void run.current++, []);

  const testLanes = world.lanes.filter((l) => l.app.test);
  const target = testLanes[0];
  const setMode = (appId: string, mode: TestMode, forMs: number | null = null) => store.act(`/apps/${appId}/test-mode`, "PUT", { mode, forMs });

  const stop = async () => {
    run.current++;
    setDemo(null);
    setMessage(null);
    if (target) await setMode(target.appId, "working");
  };

  /** Normal traffic, then an outage the server ends by itself, then the refill. */
  const simulate = async () => {
    const id = ++run.current;
    const name = target!.app.name;
    const appId = target!.appId;
    const current = () => run.current === id;
    const lane = () => latest.current.lanes.find((l) => l.appId === appId);
    showLive();
    await setMode(appId, "working");
    setDemo(id);
    setMessage("Sending normal traffic. Every mark is one event.");
    await sleep(LEAD_IN_MS);
    if (!current()) return;
    await setMode(appId, "failing", DOWN_FOR_MS);
    setMessage(`${name} has just broken. Watch the gap open, while the others carry on.`);
    await sleep(DOWN_FOR_MS);
    if (!current()) return;
    setMessage(`${name} is fixed. The next test event will find that out.`);
    for (let i = 0; i < 90 && current() && lane()?.state !== "healthy"; i++) {
      if (lane()?.state === "recovering") setMessage("It answered. Held events are going out, oldest first.");
      await sleep(400);
    }
    if (!current()) return;
    setMessage("Caught up. The outage stays on the record.");
    await sleep(5_000);
    if (!current()) return;
    setDemo(null);
  };

  /** The reviewer's burst test, with the count checked rather than assumed. */
  const sendHundred = async () => {
    showLive();
    store.stayBusy(20_000);
    setMessage("Sending 100 events…");
    const started = performance.now();
    const seqs: (number | null)[] = [];
    await Promise.all(Array.from({ length: 10 }, async () => {
      for (let i = 0; i < 10; i++) seqs.push(await send(anySource()));
    }));
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const accepted = seqs.filter((s) => s !== null);
    const { events } = await store.api<{ events: { seq: number }[] }>("/changes", "POST", { epoch: "", seq: 0, revs: {} });
    const recorded = new Set(events.map((e) => e.seq));
    const found = accepted.filter((s) => recorded.has(s)).length;
    setMessage(`Sent 100 in ${seconds} s. ${accepted.length} accepted, ${found} found on record.`);
  };

  const reset = async (empty: boolean) => {
    run.current++;
    setDemo(null);
    setSteady(false);
    await store.act("/reset", "POST", { utcOffset: new Date().getTimezoneOffset(), empty });
    setMessage(null);
    setResetting(false);
  };

  return (
    <aside class={`bench ${open ? "open" : ""}`} aria-label="Test bench">
      <div class="bench-bar">
        <button class="bench-title" aria-expanded={open} onClick={() => setOpen(!open)}>Test bench<svg width="10" height="6" viewBox="0 0 10 6" aria-hidden="true"><path d="M1 5l4-4 4 4" /></svg></button>
        <p role="status">{message ?? "Break the receiving apps and see what happens."}</p>
        {demo !== null ? <button onClick={() => void stop()}>Stop</button>
          : target && <Action class="primary" onRun={simulate}>Simulate outage</Action>}
      </div>
      {open && (
        <div class="bench-tools">
          <fieldset>
            <legend>Receiving apps</legend>
            {testLanes.map((lane) => (
              <div class="mode" key={lane.appId}>
                <span>{lane.app.name}</span>
                <div class="segmented" role="group" aria-label={`How ${lane.app.name} behaves`}>
                  {MODES.map(([mode, label]) => <button key={mode} aria-pressed={lane.app.test!.mode === mode} onClick={() => void setMode(lane.appId, mode).catch((e: Error) => setMessage(e.message))}>{label}</button>)}
                </div>
              </div>
            ))}
            {testLanes.length === 0 && <p>Add a built-in test app on the Lines page.</p>}
          </fieldset>
          <fieldset>
            <legend>Send sample events</legend>
            <div class="sends">
              {world.sources.map((s) => (
                <button key={s.id} onClick={() => { store.stayBusy(10_000); void send(s).then((seq) => setMessage(seq ? `${s.name} event ${seq} accepted.` : "That event wasn’t accepted. The workspace may be full.")); }}>One from {s.name}</button>
              ))}
              <Action onRun={sendHundred}>100 at once</Action>
              <button aria-pressed={steady} onClick={() => setSteady(!steady)}>{steady ? "Stop traffic" : "2 minutes of traffic"}</button>
            </div>
          </fieldset>
          <button class="reset" onClick={() => setResetting(true)}>Reset demo…</button>
        </div>
      )}
      {resetting && (
        <Dialog title="Start the demo over?" onClose={() => setResetting(false)}>
          <p>This deletes {plural(world.events.size, "event")} and any services or apps you added. The link stays the same, but service addresses change.</p>
          <div class="dialog-actions">
            <Action class="danger" onRun={() => reset(false)}>Reload the sample night</Action>
            <Action class="danger" onRun={() => reset(true)}>Start with nothing</Action>
            <form method="dialog"><button autofocus>Keep it</button></form>
          </div>
        </Dialog>
      )}
    </aside>
  );
}

export const createWorkspace = () => request<{ token: string }>("/api/workspaces", "POST", { utcOffset: new Date().getTimezoneOffset() });
