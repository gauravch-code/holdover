import { useEffect, useState } from "preact/hooks";
import type { ReplayLine, ReplayPlan, ReplayResult } from "../shared/types";
import { money, plural, timeWithSeconds } from "./format";
import type { Store, World } from "./store";
import { impact } from "./story";
import { Action, Dialog } from "./ui";

/**
 * Shows what a replay will do before it does it. The plan comes from the
 * server, and confirming sends back exactly the lines shown here.
 */
export function ReplayDialog({ store, world, seqs, appIds = null, onClose }: {
  store: Store; world: World; seqs: number[]; appIds?: string[] | null; onClose: () => void;
}) {
  const [plan, setPlan] = useState<ReplayPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ReplayResult | null>(null);

  useEffect(() => {
    store.api<ReplayPlan>("/replay/preview", "POST", { seqs, appIds }).then(setPlan, (e: Error) => setError(e.message));
  }, []);

  if (result) {
    return (
      <Dialog title={result.queued ? `${plural(result.queued, "delivery", "deliveries")} queued` : "Nothing was sent"} onClose={onClose}>
        <p>{result.queued ? "They’re going out now, oldest first. Watch them land on the recorder." : "Everything here had already been accepted."}
          {result.skipped > 0 && ` ${plural(result.skipped, "was", "were")} accepted since you opened the preview, so we left ${result.skipped === 1 ? "it" : "them"} alone.`}</p>
        <form method="dialog"><button class="primary" autofocus>Done</button></form>
      </Dialog>
    );
  }
  if (!plan) {
    return (
      <Dialog title="Preview the replay" onClose={onClose}>
        {error ? <p class="error" role="alert">{error}</p> : <p>Checking what each app already has…</p>}
        <form method="dialog"><button>Cancel</button></form>
      </Dialog>
    );
  }

  const send = plan.lines.filter((l) => l.action === "send");
  const events = [...new Set(send.map((l) => l.seq))].flatMap((s) => world.events.get(s) ?? []);
  const apps = world.lanes.filter((lane) => plan.lines.some((l) => l.appId === lane.appId));
  return (
    <Dialog title={send.length ? `This will send ${plural(events.length, "event")}` : "There’s nothing to send"} onClose={onClose}>
      <p class="lede">{send.length ? impact(events) : "Every app here has already accepted these events, or is about to get them."}</p>
      <div class="plan">
        {apps.map((lane) => <AppPlan key={lane.appId} name={lane.app.name} paused={lane.state === "paused" || lane.state === "probing"} world={world}
          lines={plan.lines.filter((l) => l.appId === lane.appId)} />)}
      </div>
      {send.length > 0 && <p class="fine">Each event keeps its original ID (<code>webhook-id</code>), so an app that already acted on one can recognise it and not do it twice.</p>}
      <div class="dialog-actions">
        {send.length > 0 && (
          <Action class="primary" onRun={async () => setResult(await store.act<ReplayResult>("/replay", "POST", { picks: send }))}>
            Send {plural(send.length, "delivery", "deliveries")}
          </Action>
        )}
        <form method="dialog"><button>{send.length ? "Cancel" : "Close"}</button></form>
      </div>
    </Dialog>
  );
}

const SKIPS = {
  skip_delivered: "already accepted, won’t be sent again",
  skip_in_progress: "already on the way",
  skip_closed: "closed by you",
} as const;

function AppPlan({ name, lines, world, paused }: { name: string; lines: ReplayLine[]; world: World; paused: boolean }) {
  const [all, setAll] = useState(false);
  const send = lines.filter((l) => l.action === "send");
  const shown = all ? send : send.slice(0, 5);
  return (
    <section>
      <h3>{name}</h3>
      {send.length > 0 && <p class="will-send">Send {send.length}{paused && <small>{name} is paused, so these wait until it answers</small>}</p>}
      {shown.length > 0 && (
        <ul>
          {shown.map(({ seq }) => {
            const e = world.events.get(seq);
            return e && (
              <li key={seq}><time>{timeWithSeconds(e.receivedAt)}</time><span>{e.title}{e.customer && `, ${e.customer}`}</span>
                <b>{e.amount !== null && e.currency && money(e.amount, e.currency)}</b></li>
            );
          })}
        </ul>
      )}
      {send.length > shown.length && <button class="quiet" onClick={() => setAll(true)}>Show the other {send.length - shown.length}</button>}
      {(Object.keys(SKIPS) as (keyof typeof SKIPS)[]).map((action) => {
        const n = lines.filter((l) => l.action === action).length;
        return n > 0 && <p key={action} class="skip">Skip {n}: {SKIPS[action]}</p>;
      })}
    </section>
  );
}

/** Sending something an app has already accepted needs its own, blunter warning. */
export function SendAgainDialog({ store, seq, appId, app, onClose }: { store: Store; seq: number; appId: string; app: string; onClose: () => void }) {
  const [done, setDone] = useState(false);
  return (
    <Dialog title={done ? "Queued" : `${app} already has this event`} onClose={onClose}>
      <p>{done ? `It’s on its way to ${app} with the same ID as before.`
        : `Sending it again could repeat whatever ${app} did the first time, such as shipping an order twice, unless ${app} checks the event ID. The ID stays the same.`}</p>
      <div class="dialog-actions">
        {!done && <Action class="danger" onRun={async () => { await store.act("/replay", "POST", { picks: [{ seq, appId }], again: true }); setDone(true); }}>Send it again</Action>}
        <form method="dialog"><button autofocus>{done ? "Done" : "Cancel"}</button></form>
      </div>
    </Dialog>
  );
}
