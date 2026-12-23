import { useDeferredValue } from "preact/compat";
import { useState } from "preact/hooks";
import type { Delivery, EventSummary } from "../shared/types";
import { dayKey, dayName, money, plural, timeWithSeconds } from "./format";
import { ReplayDialog } from "./replay";
import { type Go, eventPath } from "./routes";
import { type Store, type World, useStore } from "./store";
import { DeliveryMark } from "./ui";

const FILTERS = {
  all: { label: "All", test: () => true },
  needs_you: { label: "Needs you", test: (d: Delivery) => d.state === "needs_you" },
  held: { label: "Held now", test: (d: Delivery) => d.state === "waiting" || d.state === "sending" },
  recovered: { label: "Recovered", test: (d: Delivery) => d.state === "delivered" && d.outageId !== null },
} as const;
type Filter = keyof typeof FILTERS;

const EMPTY: Record<Filter, string> = {
  all: "No events yet. Send a sample from the test bench, or point a service at its address on the Lines page.",
  needs_you: "Nothing needs you.",
  held: "Nothing is waiting. Every app is keeping up.",
  recovered: "No event has had to be held yet.",
};
const PAGE = 100;

export function Events({ store, world, go }: { store: Store; world: World; go: Go }) {
  useStore(store);
  const now = store.now();
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [chosen, setChosen] = useState<Set<number>>(new Set());
  const [replaying, setReplaying] = useState(false);
  const search = useDeferredValue(query).trim().toLowerCase();

  const sourceNames = new Map(world.sources.map((s) => [s.id, s.name]));
  const deliveriesOf = (seq: number) => world.lanes.flatMap((lane) => {
    const delivery = lane.deliveries.get(seq);
    return delivery ? [{ lane, delivery }] : [];
  });
  const matches = (e: EventSummary, f: Filter) => f === "all" || deliveriesOf(e.seq).some((x) => FILTERS[f].test(x.delivery));
  const everything = [...world.events.values()].reverse();
  const found = everything.filter((e) => matches(e, filter) && (!search
    || `${e.title} ${e.type} ${e.customer ?? ""} ${sourceNames.get(e.sourceId)} ${e.amount !== null && e.currency ? money(e.amount, e.currency) : ""}`.toLowerCase().includes(search)));
  const shown = found.slice(0, limit);
  const allChosen = found.length > 0 && found.every((e) => chosen.has(e.seq));

  const toggle = (seq: number) => {
    const next = new Set(chosen);
    if (!next.delete(seq)) next.add(seq);
    setChosen(next);
  };
  const show = (f: Filter) => {
    setFilter(f);
    setLimit(PAGE);
    setChosen(new Set());
  };

  return (
    <main class="events">
      <h1>Events</h1>
      <div class="tools">
        <div class="segmented" role="group" aria-label="Show">
          {(Object.keys(FILTERS) as Filter[]).map((f) => (
            <button key={f} aria-pressed={filter === f} onClick={() => show(f)}>{FILTERS[f].label} <small>{everything.filter((e) => matches(e, f)).length}</small></button>
          ))}
        </div>
        <input type="search" placeholder="Customer, order or amount" aria-label="Search events" value={query} onInput={(e) => { setQuery(e.currentTarget.value); setLimit(PAGE); }} />
      </div>

      {found.length === 0 ? (
        <p class="empty">{search ? `Nothing matches “${query.trim()}”.` : EMPTY[filter]}</p>
      ) : (
        <>
          <div class="choose">
            <label><input type="checkbox" checked={allChosen} onChange={() => setChosen(allChosen ? new Set() : new Set(found.slice(0, 1000).map((e) => e.seq)))} />
              {chosen.size ? `${chosen.size.toLocaleString("en-GB")} chosen` : `Choose all ${found.length.toLocaleString("en-GB")}`}</label>
            <button class="primary" disabled={chosen.size === 0} onClick={() => setReplaying(true)}>Preview the replay</button>
          </div>
          <ol class="log">
            {shown.map((e, i) => (
              <>
                {(i === 0 || dayKey(shown[i - 1]!.receivedAt) !== dayKey(e.receivedAt)) && <li key={`d${e.seq}`} class="day">{dayName(e.receivedAt, now)}</li>}
                {e.seq <= world.samples && (i === 0 || shown[i - 1]!.seq > world.samples) && (
                  <li key="samples" class="samples">From here down is the sample night. It’s made up, so there’s something to look at.</li>
                )}
                <li key={e.seq} class={chosen.has(e.seq) ? "chosen" : ""}>
                  <label class="pick"><input type="checkbox" aria-label={`Choose ${e.title}`} checked={chosen.has(e.seq)} onChange={() => toggle(e.seq)} /></label>
                  <a href={eventPath(e.seq)} onClick={(ev) => { if (!ev.metaKey && !ev.ctrlKey) { ev.preventDefault(); go(eventPath(e.seq)); } }}>
                    <time>{timeWithSeconds(e.receivedAt)}</time>
                    <span class="from">{sourceNames.get(e.sourceId)}</span>
                    <span class="what">{e.title}</span>
                    <span class="who">{e.customer}</span>
                    <span class="sum">{e.amount !== null && e.currency && money(e.amount, e.currency)}</span>
                    <span class="marks">{deliveriesOf(e.seq).map(({ lane, delivery }) => <DeliveryMark key={lane.appId} delivery={delivery} app={lane.app.name} />)}</span>
                  </a>
                </li>
              </>
            ))}
          </ol>
          {found.length > shown.length && <button class="more" onClick={() => setLimit(limit + PAGE * 2)}>Show {plural(Math.min(PAGE * 2, found.length - shown.length), "more event", "more events")}</button>}
        </>
      )}
      {replaying && <ReplayDialog store={store} world={world} seqs={[...chosen]} onClose={() => { setReplaying(false); setChosen(new Set()); }} />}
    </main>
  );
}
