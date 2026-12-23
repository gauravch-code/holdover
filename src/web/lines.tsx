import { useState } from "preact/hooks";
import type { SourceKind } from "../shared/types";
import { dayName, plural, time } from "./format";
import { ReplayDialog } from "./replay";
import { addressOf } from "./send";
import { type Lane, type Store, type World, useStore } from "./store";
import { Action, Copy, Dialog, LaneStatus, Signal } from "./ui";

/** The signal box: which service's events run to which app. */
export function Lines({ store, world }: { store: Store; world: World }) {
  useStore(store, 1000);
  const [adding, setAdding] = useState<"app" | "source" | null>(null);
  const [filling, setFilling] = useState<Lane | null>(null);

  const setPoint = (lane: Lane, sourceId: string) => {
    const now = lane.app.sourceIds;
    const sourceIds = now.includes(sourceId) ? now.filter((id) => id !== sourceId) : [...now, sourceId];
    return store.act(`/apps/${lane.appId}`, "PATCH", { sourceIds });
  };

  return (
    <main class="lines">
      <h1>Lines</h1>
      <p class="lede">Each service is a line. Set a point to send its events to an app. Every app has its own queue, so trouble at one never delays another.</p>

      <div class="board-scroll" tabIndex={0} role="region" aria-label="Which events go to which app">
        <table class="board">
          <thead>
            <tr><td />{world.lanes.map((lane) => <th key={lane.appId} scope="col"><Signal state={lane.state} /><span>{lane.app.name}</span></th>)}</tr>
          </thead>
          <tbody>
            {world.sources.map((source) => (
              <tr key={source.id}>
                <th scope="row">{source.name}</th>
                {world.lanes.map((lane) => {
                  const on = lane.app.sourceIds.includes(source.id);
                  return (
                    <td key={lane.appId}>
                      <Action class={`point ${on ? "on" : ""}`} onRun={() => setPoint(lane, source.id)}>
                        <span class="sr">{source.name} to {lane.app.name}: {on ? "connected" : "not connected"}</span>
                      </Action>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <section>
        <header><h2>Services</h2><button onClick={() => setAdding("source")}>Add a service</button></header>
        <p>Paste each address into that service’s webhook settings.</p>
        <ul class="cards">
          {world.sources.map((s) => {
            const address = location.origin + addressOf(store, s);
            return <li key={s.id}><h3>{s.name}</h3><code>{address}</code><Copy text={address} label="Copy address" />
              {!world.lanes.some((l) => l.app.sourceIds.includes(s.id)) && <p class="unused">Not connected to an app. Its events are kept, but not sent anywhere.</p>}</li>;
          })}
        </ul>
      </section>

      <section>
        <header><h2>Apps</h2><button onClick={() => setAdding("app")}>Add an app</button></header>
        {world.lanes.length === 0 && <p>None yet. Events are kept until there’s an app to send them to.</p>}
        <ul class="cards">
          {world.lanes.map((lane) => <AppCard key={lane.appId} {...{ lane, store, world }} fill={() => setFilling(lane)} />)}
        </ul>
      </section>

      <Alerts store={store} world={world} />
      {adding && <Add what={adding} store={store} world={world} onClose={() => setAdding(null)} />}
      {filling && <ReplayDialog store={store} world={world} appIds={[filling.appId]} seqs={missing(world, filling)} onClose={() => setFilling(null)} />}
    </main>
  );
}

/** Events from connected services that this app has never been sent. */
const missing = (world: World, lane: Lane) =>
  [...world.events.values()].filter((e) => lane.app.sourceIds.includes(e.sourceId) && !lane.deliveries.has(e.seq)).slice(-1000).map((e) => e.seq);

function AppCard({ lane, store, world, fill }: { lane: Lane; store: Store; world: World; fill: () => void }) {
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { app } = lane;
  const gaps = missing(world, lane).length;
  const unfinished = [...lane.deliveries.values()].filter((d) => d.state !== "delivered" && d.state !== "closed").length;
  return (
    <li>
      <h3>{app.name}</h3>
      <LaneStatus lane={lane} now={store.now()} />
      <code>{app.url ?? "Built-in test app"}</code>
      <label>Tell me if it’s down for
        <select value={app.alertAfterMinutes} onChange={(e) => void store.act(`/apps/${app.id}`, "PATCH", { alertAfterMinutes: Number(e.currentTarget.value) }).then(() => setError(null), (e: Error) => setError(e.message))}>
          {[1, 5, 15, 30].map((m) => <option key={m} value={m}>{plural(m, "minute")}</option>)}
        </select>
      </label>
      {error && <span class="error" role="alert">{error}</span>}
      {gaps > 0 && <button onClick={fill}>Send it {plural(gaps, "earlier event")}…</button>}
      <button class="quiet" onClick={() => setRemoving(true)}>Remove…</button>
      {removing && (
        <Dialog title={`Remove ${app.name}?`} onClose={() => setRemoving(false)}>
          <p>{unfinished ? `${plural(unfinished, "event")} it hasn’t accepted will not be sent. ` : ""}Its delivery history goes too. The events themselves stay in Holdover.</p>
          <div class="dialog-actions">
            <Action class="danger" onRun={() => store.act(`/apps/${app.id}`, "DELETE")}>Remove {app.name}</Action>
            <form method="dialog"><button autofocus>Keep it</button></form>
          </div>
        </Dialog>
      )}
    </li>
  );
}

function Alerts({ store, world }: { store: Store; world: World }) {
  const [url, setUrl] = useState(world.alertUrl ?? "");
  const alerts = world.lanes.flatMap((l) => l.alerts.map((a) => ({ ...a, key: `${l.appId}-${a.id}` }))).sort((a, b) => b.openedAt - a.openedAt).slice(0, 8);
  const sent = { pending: "Sending", sent: "Sent", failed: "Couldn’t be sent", no_address: "Shown here only" };
  return (
    <section class="alerts">
      <header><h2>Alerts</h2></header>
      <p>You’re told when an app stays down past its limit, when events need you, and when an app you were told about is back. One message each, not one per event.</p>
      <form class="inline" onSubmit={(e) => e.preventDefault()}>
        <label>Slack or Discord webhook address
          <input type="url" value={url} placeholder="https://hooks.slack.com/services/…" onInput={(e) => setUrl(e.currentTarget.value)} />
        </label>
        <Action disabled={url === (world.alertUrl ?? "")} onRun={() => store.act("/alert-url", "PUT", { url: url.trim() || null })}>Save</Action>
      </form>
      {alerts.length > 0 && (
        <ol>
          {alerts.map((a) => (
            <li key={a.key} class={a.resolvedAt ? "" : "open"}>
              <time>{dayName(a.openedAt, store.now())} {time(a.openedAt)}</time><p>{a.text}</p><small>{sent[a.sent]}{a.kind !== "recovered" && a.resolvedAt ? ", resolved" : ""}</small>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

const KINDS: [SourceKind, string][] = [["stripe", "Stripe"], ["shopify", "Shopify"], ["github", "GitHub"], ["other", "Something else"]];

function Add({ what, store, world, onClose }: { what: "app" | "source"; store: Store; world: World; onClose: () => void }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [kind, setKind] = useState<SourceKind>("other");
  const [test, setTest] = useState(true);
  const save = async () => {
    if (what === "source") await store.act("/sources", "POST", { kind, name });
    else await store.act("/apps", "POST", { name, url: test ? null : url.trim(), sourceIds: world.sources.map((s) => s.id) });
    onClose();
  };
  return (
    <Dialog title={what === "app" ? "Add an app" : "Add a service"} onClose={onClose}>
      <form class="fields" onSubmit={(e) => e.preventDefault()}>
        <label>Name<input value={name} maxLength={40} autofocus placeholder={what === "app" ? "Emails" : "Klaviyo"} onInput={(e) => setName(e.currentTarget.value)} /></label>
        {what === "source" ? (
          <label>Kind<select value={kind} onChange={(e) => setKind(e.currentTarget.value as SourceKind)}>{KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select></label>
        ) : (
          <>
            <label class="check"><input type="radio" name="where" checked={test} onChange={() => setTest(true)} />Use a built-in test app</label>
            <label class="check"><input type="radio" name="where" checked={!test} onChange={() => setTest(false)} />Send to a real address</label>
            {!test && <label>Address<input type="url" value={url} placeholder="https://" onInput={(e) => setUrl(e.currentTarget.value)} /></label>}
          </>
        )}
      </form>
      <div class="dialog-actions">
        <Action class="primary" disabled={!name.trim() || (what === "app" && !test && !url.trim())} onRun={save}>Add</Action>
        <form method="dialog"><button>Cancel</button></form>
      </div>
    </Dialog>
  );
}
