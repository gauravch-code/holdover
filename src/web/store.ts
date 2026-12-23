import { useEffect, useState } from "preact/hooks";
import type { App, Changes, Delivery, EventSummary, LaneView, Source } from "../shared/types";
import { ApiError, request } from "./api";

export interface Lane extends Omit<LaneView, "deliveries"> {
  app: App;
  deliveries: Map<number, Delivery>;
}

export interface World {
  epoch: string;
  /** Events up to this number came with the workspace and are made up. */
  samples: number;
  sources: Source[];
  events: Map<number, EventSummary>;
  lanes: Lane[];
  alertUrl: string | null;
}

const BUSY_MS = 1_000;
const IDLE_MS = 5_000;
const HIDDEN_MS = 20_000;
/** A tab nobody has touched for a while. Free hosting has a daily allowance, and forgotten tabs would eat it. */
const FORGOTTEN_AFTER = 5 * 60_000;
const FORGOTTEN_MS = 60_000;
const SIGNS_OF_LIFE = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart"] as const;

/**
 * Keeps a copy of the workspace in the browser. Each poll asks only for what
 * changed, so every screen draws from memory and counts from the same rows.
 */
export class Store {
  world: World | null = null;
  /** Set when the last poll failed. We keep showing what we had. */
  offlineSince: number | null = null;
  gone: string | null = null;
  private clockOffset = 0;
  private seq = 0;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private busyUntil = 0;
  private touchedAt = Date.now();
  private polling: Promise<void> | null = null;

  constructor(readonly token: string) {
    document.addEventListener("visibilitychange", this.wake);
    for (const sign of SIGNS_OF_LIFE) document.addEventListener(sign, this.touched, { passive: true });
    void this.poll();
  }

  now = () => Date.now() + this.clockOffset;
  api = <T = unknown>(path: string, method?: string, body?: unknown) => request<T>(`/api/w/${this.token}${path}`, method, body);

  /** Do something, then refresh straight away so the screen reflects it. */
  async act<T>(path: string, method: string, body: unknown = {}): Promise<T> {
    const result = await this.api<T>(path, method, body);
    this.busyUntil = Math.max(this.busyUntil, Date.now() + 15_000);
    await this.polling; // it may have started before our change
    await this.poll();
    return result;
  }

  stayBusy(ms: number) {
    this.busyUntil = Math.max(this.busyUntil, Date.now() + ms);
    this.wake();
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  dispose() {
    clearTimeout(this.timer);
    document.removeEventListener("visibilitychange", this.wake);
    for (const sign of SIGNS_OF_LIFE) document.removeEventListener(sign, this.touched);
  }

  private wake = () => {
    if (document.hidden) return;
    this.touchedAt = Date.now();
    void this.poll();
  };

  private touched = () => {
    if (this.forgotten()) this.wake();
    this.touchedAt = Date.now();
  };

  private forgotten = () => Date.now() - this.touchedAt > FORGOTTEN_AFTER;

  private async poll(): Promise<void> {
    if (this.polling) return this.polling;
    clearTimeout(this.timer);
    this.polling = this.fetchChanges().finally(() => {
      this.polling = null;
      if (!this.gone) this.timer = setTimeout(() => void this.poll(), this.interval());
    });
    return this.polling;
  }

  private interval() {
    if (this.forgotten()) return FORGOTTEN_MS;
    if (document.hidden) return HIDDEN_MS;
    const unsettled = this.world?.lanes.some((l) => l.state !== "healthy");
    return unsettled || Date.now() < this.busyUntil ? BUSY_MS : IDLE_MS;
  }

  private async fetchChanges() {
    try {
      const revs = Object.fromEntries(this.world?.lanes.map((l) => [l.appId, l.rev]) ?? []);
      this.apply(await this.api<Changes>("/changes", "POST", { epoch: this.world?.epoch ?? "", seq: this.seq, revs }));
      this.offlineSince = null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) this.gone = error.message;
      else this.offlineSince ??= Date.now();
    }
    for (const listener of this.listeners) listener();
  }

  private apply(c: Changes) {
    const previous = this.world?.epoch === c.epoch ? this.world : null;
    const events = previous?.events ?? new Map<number, EventSummary>();
    for (const event of c.events) events.set(event.seq, event);
    if (previous && c.events.length) this.busyUntil = Math.max(this.busyUntil, Date.now() + 20_000);
    this.seq = c.seq;
    this.clockOffset = c.now - Date.now();
    const lanes = c.apps.map((app, i): Lane => {
      const { deliveries: changed, ...view } = c.lanes[i]!;
      const deliveries = previous?.lanes.find((l) => l.appId === app.id)?.deliveries ?? new Map<number, Delivery>();
      for (const d of changed) deliveries.set(d.seq, d);
      return { ...view, app, deliveries };
    });
    this.world = { epoch: c.epoch, samples: c.samples, sources: c.sources, events, lanes, alertUrl: c.alertUrl };
  }
}

/** Re-render when the store changes, and every `tickMs` if given. */
export function useStore(store: Store, tickMs?: number) {
  const [, redraw] = useState(0);
  useEffect(() => store.subscribe(() => redraw((n) => n + 1)), [store]);
  useEffect(() => {
    if (!tickMs) return;
    const timer = setInterval(() => redraw((n) => n + 1), tickMs);
    return () => clearInterval(timer);
  }, [tickMs]);
}
