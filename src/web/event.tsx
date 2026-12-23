import { useEffect, useState } from "preact/hooks";
import type { Attempt, DeliveryDetail, EventDetail } from "../shared/types";
import { dayName, money, speed, timeWithSeconds } from "./format";
import { ReplayDialog, SendAgainDialog } from "./replay";
import { type Go, link } from "./routes";
import { type Store, type World, useStore } from "./store";
import { Action, Copy, DeliveryMark } from "./ui";

const LINES_SHOWN = 24;

export function EventPage({ store, world, seq, go }: { store: Store; world: World; seq: number; go: Go }) {
  useStore(store);
  const [event, setEvent] = useState<EventDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [again, setAgain] = useState<DeliveryDetail | null>(null);

  // Fetch again whenever any app's record of this event changes.
  const version = world.lanes.map((l) => l.deliveries.get(seq)?.rev ?? 0).join();
  useEffect(() => {
    let current = true;
    store.api<EventDetail>(`/events/${seq}`).then((e) => current && setEvent(e), (e: Error) => current && setError(e.message));
    return () => void (current = false);
  }, [seq, version, world.epoch]);

  const back = <a class="back" href={link("/events")} onClick={(e) => { e.preventDefault(); go(link("/events")); }}>All events</a>;
  if (error && !event) return <main>{back}<h1>Event not found</h1><p>{error}</p></main>;
  if (!event) return <main>{back}<h1 class="loading-line">Event {seq}</h1></main>;

  const source = world.sources.find((s) => s.id === event.sourceId);
  const appName = (id: string) => world.lanes.find((l) => l.appId === id)?.app.name ?? "Removed app";
  return (
    <main class="event">
      {back}
      <h1>{event.title}{event.amount !== null && event.currency && <span class="sum">{money(event.amount, event.currency)}</span>}</h1>
      <p class="lede">{event.customer && <b>{event.customer}</b>} From {source?.name ?? "a removed service"}, {dayName(event.receivedAt, store.now()).toLowerCase()} at {timeWithSeconds(event.receivedAt)}</p>

      <section class="journey">
        <h2>Where it went</h2>
        {event.deliveries.length === 0 && <p>No app was connected to {source?.name ?? "this service"} when it arrived.</p>}
        {event.deliveries.map((d) => (
          <article key={d.appId}>
            <header>
              <DeliveryMark delivery={d} app={appName(d.appId)} />
              <span class="buttons">
                {d.state === "needs_you" && <>
                  <button class="primary" onClick={() => setReplaying(true)}>Preview the replay</button>
                  <Action onRun={() => store.act("/close", "POST", { seq, appId: d.appId })}>I’ve handled it</Action>
                </>}
                {d.state === "closed" && <Action onRun={() => store.act("/close", "POST", { seq, appId: d.appId, closed: false })}>Reopen</Action>}
                {d.state === "delivered" && <button class="quiet" onClick={() => setAgain(d)}>Send again…</button>}
              </span>
            </header>
            <ol>
              {d.attemptLog.map((a) => <AttemptLine key={a.n} attempt={a} app={appName(d.appId)} />)}
              {d.state === "waiting" && <li class="pending">{d.attemptLog.length ? "Waiting for its next try" : `Held. ${appName(d.appId)} hasn’t been sent this yet`}</li>}
              {d.state === "sending" && <li class="pending">Sending now</li>}
            </ol>
          </article>
        ))}
      </section>

      <Payload event={event} />
      {replaying && <ReplayDialog store={store} world={world} seqs={[seq]} onClose={() => setReplaying(false)} />}
      {again && <SendAgainDialog store={store} seq={seq} appId={again.appId} app={appName(again.appId)} onClose={() => setAgain(null)} />}
    </main>
  );
}

function AttemptLine({ attempt: a, app }: { attempt: Attempt; app: string }) {
  const why = { first: "First try", retry: "Tried again", probe: "Sent as the test event", replay: "Sent by a replay" }[a.trigger];
  const what = {
    delivered: `${app} accepted it`, refused: `${app} refused it`, failed: a.status ? `${app} had an error` : `${app} couldn’t be reached`,
    timed_out: `${app} didn’t answer in time`, interrupted: "We were cut off before the answer",
  }[a.outcome];
  return (
    <li class={a.outcome}>
      <time>{timeWithSeconds(a.at)}</time>
      <div>
        <p><b>{what}</b> <span>{why}{a.status !== null && `, status ${a.status}`}{a.ms > 0 && `, ${speed(a.ms)}`}</span></p>
        {a.note && (a.status === null ? <p class="note">{a.note}</p> : <pre>{a.note}</pre>)}
      </div>
    </li>
  );
}

function Payload({ event }: { event: EventDetail }) {
  const [all, setAll] = useState(false);
  const lines = event.body.split("\n");
  return (
    <section class="payload">
      <header><h2>What arrived</h2><Copy text={event.body} label="Copy" /></header>
      <pre tabIndex={0}>{(all ? lines : lines.slice(0, LINES_SHOWN)).join("\n") || "(empty)"}</pre>
      {lines.length > LINES_SHOWN && !all && <button onClick={() => setAll(true)}>Show all {lines.length} lines</button>}
      <details>
        <summary>Headers and ID</summary>
        <dl>
          <dt>webhook-id</dt><dd>{event.id}</dd>
          {Object.entries(event.headers).map(([name, value]) => <><dt>{name}</dt><dd>{value}</dd></>)}
        </dl>
      </details>
    </section>
  );
}
