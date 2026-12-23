import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Delivery, LaneState } from "../shared/types";
import type { Lane } from "./store";

const STATE_WORDS: Record<LaneState, string> = { healthy: "Healthy", paused: "Paused", probing: "Probing", recovering: "Recovering" };

/** A railway signal: arm up means clear, level means stop. Never colour alone. */
export function Signal({ state }: { state: LaneState }) {
  return (
    <svg class={`signal ${state}`} width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <path class="post" d="M4 17V2M1.5 17h5" />
      <path class="arm" d="M4 5h11" />
    </svg>
  );
}

export function LaneStatus({ lane, now }: { lane: Lane; now: number }) {
  const wait = lane.nextProbeAt ? Math.max(0, Math.ceil((lane.nextProbeAt - now) / 1000)) : 0;
  const waiting = [...lane.deliveries.values()].filter((d) => d.state === "waiting" || d.state === "sending").length;
  const note = lane.state === "paused" ? (wait > 0 ? `next try in ${wait} s` : "trying now")
    : lane.state === "probing" ? "testing with one event"
    : waiting > 0 ? `${waiting} waiting` : null;
  return (
    <span class={`lane-state ${lane.state}`}>
      <Signal state={lane.state} />
      <span>{STATE_WORDS[lane.state]}{note && <small>{note}</small>}</span>
    </span>
  );
}

export const DELIVERY_WORDS: Record<Delivery["state"], string> = {
  waiting: "Held", sending: "Sending", delivered: "Delivered", needs_you: "Needs you", closed: "Closed by you",
};

/** Same shapes as the strip, so a list row reads like a piece of the recorder. */
export function DeliveryMark({ delivery, app }: { delivery: Delivery; app: string }) {
  const recovered = delivery.state === "delivered" && delivery.outageId !== null;
  const look = recovered ? "recovered" : delivery.state;
  return (
    <span class={`dmark ${look}`}>
      <svg width="10" height="16" viewBox="0 0 10 16" aria-hidden="true">
        {delivery.state === "waiting" || delivery.state === "sending" ? <path d="M2 12h6" />
          : delivery.state === "needs_you" ? <path d="M5 15V6M2 1l6 6m0-6l-6 6" /> : <path d="M5 15V2" />}
      </svg>
      <span><em>{app}</em> {recovered ? "Recovered" : DELIVERY_WORDS[delivery.state]}</span>
    </span>
  );
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current!.showModal();
  }, []);
  // The focused button may go when the contents change; keep the keyboard in here.
  useEffect(() => {
    if (!ref.current!.contains(document.activeElement)) ref.current!.querySelector("h2")!.focus();
  });
  return (
    <dialog ref={ref} aria-labelledby="dialog-title" onClose={onClose} onClick={(e) => e.target === ref.current && ref.current!.close()}>
      <div class="dialog-body">
        <h2 id="dialog-title" tabIndex={-1}>{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

/** A button that shows its own progress and its own failure. */
export function Action({ onRun, children, class: className, disabled }: {
  onRun: () => Promise<unknown>; children: ComponentChildren; class?: string; disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await onRun();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn’t work. Try again.");
    }
    setBusy(false);
  };
  return (
    <span class="action">
      <button class={className} disabled={disabled || busy} aria-busy={busy} onClick={() => void run()}>{children}</button>
      {error && <span class="error" role="alert">{error}</span>}
    </span>
  );
}

export function Copy({ text, label }: { text: string; label: string }) {
  const [said, setSaid] = useState<string | null>(null);
  const say = (words: string) => {
    setSaid(words);
    setTimeout(() => setSaid(null), 2_000);
  };
  return (
    <button class="quiet" onClick={() => void navigator.clipboard.writeText(text).then(() => say("Copied"), () => say("Your browser blocked copying"))}>
      <span aria-live="polite">{said ?? label}</span>
    </button>
  );
}
