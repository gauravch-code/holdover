// Shapes shared by the worker and the browser.

export type SourceKind = "stripe" | "shopify" | "github" | "other";
export type TestMode = "working" | "failing" | "slow" | "refusing";

/** Where one app stands. Shown to Riya with exactly these words. */
export type LaneState = "healthy" | "paused" | "probing" | "recovering";

/** Where one event stands with one app. */
export type DeliveryState =
  | "waiting"
  | "sending"
  | "delivered"
  | "needs_you"
  | "closed"; // Riya dealt with it herself

export type AttemptOutcome =
  | "delivered"
  | "refused" // the app answered, and said no
  | "failed" // the app was unreachable or broke
  | "timed_out"
  | "interrupted"; // we stopped mid-delivery and can't know if it arrived

/** Why we sent it when we did. */
export type AttemptTrigger = "first" | "retry" | "probe" | "replay";

export interface Source {
  id: string;
  kind: SourceKind;
  name: string;
  key: string;
}

export interface App {
  id: string;
  name: string;
  /** null for the built-in test apps */
  url: string | null;
  alertAfterMinutes: number;
  sourceIds: string[];
  /** Only for test apps. `until` is when it goes back to working by itself. */
  test: { mode: TestMode; until: number | null } | null;
}

export interface EventSummary {
  seq: number;
  sourceId: string;
  receivedAt: number;
  type: string;
  title: string;
  customer: string | null;
  amount: number | null; // minor units
  currency: string | null;
}

export interface Delivery {
  seq: number;
  state: DeliveryState;
  attempts: number;
  /** Set when the event was held by an outage. Stays set after recovery. */
  outageId: number | null;
  deliveredAt: number | null;
  /** When the latest try began. The same time the event's own page shows. */
  lastTriedAt: number | null;
  lastStatus: number | null;
  lastMs: number | null;
  rev: number;
}

export interface Outage {
  id: number;
  startedAt: number;
  /** When the app first answered again. */
  answeredAt: number | null;
  /** When the last held event had been handled. */
  caughtUpAt: number | null;
  cause: string;
}

export interface Alert {
  id: number;
  kind: "outage" | "set_aside" | "recovered";
  text: string;
  openedAt: number;
  resolvedAt: number | null;
  sent: "pending" | "sent" | "failed" | "no_address";
}

export interface LaneView {
  appId: string;
  state: LaneState;
  nextProbeAt: number | null;
  rev: number;
  outages: Outage[];
  alerts: Alert[];
  /** Only the deliveries that changed since the caller's revision. */
  deliveries: Delivery[];
}

export interface Changes {
  epoch: string;
  /** Events up to this number were made up when the workspace was filled. */
  samples: number;
  now: number;
  seq: number;
  sources: Source[];
  apps: App[];
  alertUrl: string | null;
  events: EventSummary[];
  lanes: LaneView[];
}

export interface Attempt {
  n: number;
  at: number;
  ms: number;
  outcome: AttemptOutcome;
  trigger: AttemptTrigger;
  status: number | null;
  note: string;
}

export interface DeliveryDetail extends Delivery {
  appId: string;
  attemptLog: Attempt[];
}

export interface EventDetail extends EventSummary {
  id: string;
  headers: Record<string, string>;
  body: string;
  deliveries: DeliveryDetail[];
}

/** What a replay would do to one event at one app. */
export type ReplayAction =
  | "send" // failed or never sent: will be sent
  | "skip_delivered" // already accepted: left alone
  | "skip_in_progress" // already queued: will go out on its own
  | "skip_closed"; // Riya closed it

export interface ReplayLine {
  seq: number;
  appId: string;
  action: ReplayAction;
  reason: string;
}

export interface ReplayPlan {
  lines: ReplayLine[];
}

export interface ReplayResult {
  queued: number;
  skipped: number;
}
