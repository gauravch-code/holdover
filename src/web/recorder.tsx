import { useEffect, useState } from "preact/hooks";
import type { EventSummary, Outage } from "../shared/types";
import { dayName, money, time, timeWithSeconds } from "./format";
import { ReplayDialog } from "./replay";
import { type Go, eventPath } from "./routes";
import { type Lane, type Store, type World, useStore } from "./store";
import { addressOf, sendSample } from "./send";
import { impact, isSampleOutage, latestOutage, outageCounts, tellStory } from "./story";
import { Axis, type Mark, type Range, Strip } from "./strip";
import { Action, Copy, LaneStatus } from "./ui";

type View = "outage" | "live" | "hour" | "day";
const MINUTE = 60_000;
const LIVE_SPAN = 1.5 * MINUTE;

/** Widen an outage to a window that also shows normal running on both sides. */
function around(outage: Outage, now: number): Range {
  const end = outage.caughtUpAt ?? now;
  const pad = Math.max(20_000, (end - outage.startedAt) * 0.8);
  return { from: outage.startedAt - pad, to: Math.min(now, end + pad), live: false };
}

function rangeFor(view: View, focus: Outage | null, now: number, liveBase: number): Range {
  if (view === "outage" && focus) return around(focus, now);
  if (view === "hour") return { from: now - 60 * MINUTE, to: now, live: false };
  if (view === "day") return { from: now - 24 * 60 * MINUTE, to: now, live: false };
  return { from: liveBase - LIVE_SPAN, to: liveBase, live: true };
}

export function Recorder({ store, world, go, liveRequest }: { store: Store; world: World; go: Go; liveRequest: number }) {
  useStore(store, 1000);
  const now = store.now();
  const story = tellStory(world, now);
  const latest = latestOutage(world);
  const [view, setView] = useState<View>(() => (latest && story.tone !== "down" ? "outage" : "live"));
  const [focus, setFocus] = useState<Outage | null>(null);
  const [liveBase, setLiveBase] = useState(now);
  const [replaying, setReplaying] = useState<number[] | null>(null);

  // The test bench asks for the live view when it starts sending.
  useEffect(() => {
    if (liveRequest) setView("live");
  }, [liveRequest]);
  // The live view slides along a fixed origin. Move the origin up now and then.
  if (now - liveBase > LIVE_SPAN / 2) setLiveBase(now);

  // The outage the headline is about, unless she picked another on the chart.
  const shown = focus ?? story.outage?.outage ?? null;
  const range = rangeFor(view === "outage" && !shown ? "live" : view, shown, now, liveBase);
  const slack = range.live ? LIVE_SPAN : 0;
  const visible = [...world.events.values()].filter((e) => e.receivedAt >= range.from && e.receivedAt <= range.to + slack);
  const open = (seq: number) => go(eventPath(seq));
  const aboutSamples = story.tone !== "down" && story.outage !== null && isSampleOutage(world, story.outage);
  const shownLane = world.lanes.find((l) => l.outages.some((o) => o.startedAt === shown?.startedAt));
  const isSampleView = view === "outage" && shown && shownLane && isSampleOutage(world, { lane: shownLane, outage: shown });
  const clock = range.to - range.from < 5 * MINUTE ? timeWithSeconds : time;
  const isEmpty = world.events.size === 0;
  const pick = (next: View) => {
    setFocus(null);
    setView(next);
  };

  return (
    <main>
      <section class={`story ${story.tone}`} aria-live="polite">
        <LineSignal lanes={world.lanes} />
        <h1>{story.headline}</h1>
        <p>{story.detail}</p>
        {aboutSamples && <p class="fine">That night is made up. To watch an outage happen, press Simulate outage below.</p>}
        <div class="story-actions">
          {isEmpty && (
            <Action class="primary" onRun={async () => {
              store.stayBusy(10_000);
              if (await sendSample(store, world.sources[0]!) === null) throw new Error("That event wasn’t accepted. Try again in a minute.");
            }}>Send a sample event</Action>
          )}
          {story.tone === "needs_you" && (
            <button class="primary" onClick={() => setReplaying([...new Set(story.stuck.map((s) => s.delivery.seq))])}>Preview the replay</button>
          )}
          {story.tone === "down" && world.lanes.filter((l) => l.state === "paused").map((l) => (
            <Action key={l.appId} class="primary" onRun={() => store.act(`/apps/${l.appId}/probe`, "POST")}>Check {l.app.name} now</Action>
          ))}
        </div>
      </section>

      {isEmpty && (
        <ul class="addresses" aria-label="Service addresses">
          {world.sources.map((s) => {
            const address = location.origin + addressOf(store, s);
            return <li key={s.id}><b>{s.name}</b><code>{address}</code><Copy text={address} label="Copy" /></li>;
          })}
        </ul>
      )}

      <section class="recorder" aria-label="Recorder">
        <header>
          <h2>{range.live ? "Live" : view === "outage" ? `${isSampleView ? "Sample night" : dayName(range.from, now)}, ${clock(range.from)} to ${clock(range.to)}` : `${view === "hour" ? "The last hour" : "The last 24 hours"}${visible.some((e) => e.seq <= world.samples) ? ", sample night included" : ""}`}</h2>
          <div class="segmented" role="group" aria-label="Time shown">
            {shown && <button aria-pressed={view === "outage"} onClick={() => pick("outage")}>Outage</button>}
            <button aria-pressed={view === "live" || (view === "outage" && !shown)} onClick={() => pick("live")}>Live</button>
            <button aria-pressed={view === "hour"} onClick={() => pick("hour")}>1 hour</button>
            <button aria-pressed={view === "day"} onClick={() => pick("day")}>24 hours</button>
          </div>
        </header>

        <div class="chart">
          <h3 class="group">Received from</h3>
          {world.sources.map((source) => {
            const marks: Mark[] = visible.filter((e) => e.sourceId === source.id).map((event) => ({ event, delivery: null }));
            return (
              <div class="row source" key={source.id}>
                <div class="label"><b>{source.name}</b></div>
                <Strip label={`${source.name}: ${marks.length} events received`} marks={marks} range={range} now={store.now} height={26} onOpen={open} />
              </div>
            );
          })}
          <h3 class="group">Delivered to</h3>
          {world.lanes.map((lane) => <LaneRow key={lane.appId} {...{ lane, visible, range, store, open, now }} zoom={(o) => { setFocus(o); setView("outage"); }} />)}
          <div class="row axis-row"><div class="label" /><Axis range={range} now={store.now} /></div>
        </div>
        <Legend />
      </section>

      {story.stuck.length > 0 && <Stuck world={world} stuck={story.stuck} open={open} replay={(seqs) => setReplaying(seqs)} />}
      {replaying && <ReplayDialog store={store} world={world} seqs={replaying} onClose={() => setReplaying(null)} />}
    </main>
  );
}

/** One signal for the whole railway, showing its worst line. */
function LineSignal({ lanes }: { lanes: Lane[] }) {
  const stopped = lanes.filter((l) => l.state === "paused" || l.state === "probing");
  const worst = stopped[0] ?? lanes.find((l) => l.state === "recovering");
  const words = stopped.length > 1 ? `${stopped.length} lines stopped` : stopped.length ? "1 line stopped"
    : worst ? "1 line refilling" : lanes.length ? "All lines running" : "No lines yet";
  return (
    <p class={`line-signal ${worst?.state ?? "healthy"}`}>
      <svg viewBox="0 0 96 96" aria-hidden="true">
        <path class="post" d="M22 94V8M10 94h24" />
        <circle class="post" cx="22" cy="8" r="3" />
        <g class="arm"><path class="blade" d="M22 18h62l-7 8 7 8H22z" /><path class="stripe" d="M66 18v16" /></g>
        <circle class="pivot" cx="22" cy="26" r="4" />
      </svg>
      <span>{words}</span>
    </p>
  );
}

function LaneRow({ lane, visible, range, store, open, now, zoom }: {
  lane: Lane; visible: EventSummary[]; range: Range; store: Store; open: (seq: number) => void; now: number; zoom: (o: Outage) => void;
}) {
  const marks = visible.flatMap((event): Mark[] => {
    const delivery = lane.deliveries.get(event.seq);
    return delivery ? [{ event, delivery }] : [];
  });
  const outages = lane.outages.filter((o) => (o.caughtUpAt ?? now) >= range.from - 60_000);
  const counts = outages[0] && outageCounts(lane, outages[0]);
  const summary = `${lane.app.name}: ${marks.length} events, ${marks.filter((m) => m.delivery!.state === "delivered").length} delivered`
    + (counts ? `. Last outage held ${counts.held}, ${counts.stuck} need you` : "");
  return (
    <div class="row app">
      <div class="label"><b>{lane.app.name}</b><LaneStatus lane={lane} now={now} /></div>
      <Strip label={summary} marks={marks} outages={outages} range={range} now={store.now} height={92} onOpen={open} onZoom={zoom} />
    </div>
  );
}

function Legend() {
  const sample = (d: string, look: string, words: string) => (
    <li><svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true"><path class={`mark ${look}`} d={d} /></svg>{words}</li>
  );
  return (
    <ul class="legend">
      {sample("M6 15V4", "ontime", "On time")}
      {sample("M4 11h4", "held", "Held")}
      {sample("M6 15V4", "recovered", "Held, then delivered")}
      {sample("M6 15V6M3 1l6 6m0-6l-6 6", "stuck", "Needs you")}
      <li class="note">Taller means the app took longer to answer</li>
    </ul>
  );
}

function Stuck({ world, stuck, open, replay }: {
  world: World; stuck: { lane: Lane; delivery: { seq: number; lastStatus: number | null } }[]; open: (seq: number) => void; replay: (seqs: number[]) => void;
}) {
  const rows = stuck.flatMap((s) => {
    const event = world.events.get(s.delivery.seq);
    return event ? [{ ...s, event }] : [];
  }).sort((a, b) => b.event.seq - a.event.seq);
  const [all, setAll] = useState(false);
  return (
    <section class="needs">
      <header><h2>Needs you</h2><p>{impact(rows.map((r) => r.event))}</p></header>
      <ul>
        {rows.slice(0, all ? undefined : 8).map(({ event, lane, delivery }) => (
          <li key={`${event.seq}-${lane.appId}`}>
            <a href={eventPath(event.seq)} onClick={(e) => { e.preventDefault(); open(event.seq); }}>
              <span class="who">{event.customer ?? "No customer"}</span>
              <span class="what">{event.title}{event.amount !== null && event.currency && <b>{money(event.amount, event.currency)}</b>}</span>
              <span class="why">{lane.app.name} {delivery.lastStatus ? `refused it (${delivery.lastStatus})` : "kept failing on it"} at {timeWithSeconds(event.receivedAt).slice(0, 5)}</span>
            </a>
            <button class="quiet" onClick={() => replay([event.seq])}>Replay…</button>
          </li>
        ))}
      </ul>
      {rows.length > 8 && !all && <button class="quiet" onClick={() => setAll(true)}>Show all {rows.length}</button>}
    </section>
  );
}
