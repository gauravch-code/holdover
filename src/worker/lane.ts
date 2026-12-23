import { DurableObject } from "cloudflare:workers";
import type {
  Alert, Attempt, AttemptOutcome, AttemptTrigger, Delivery, DeliveryDetail, DeliveryState, LaneView, Outage,
} from "../shared/types";
import { type Breaker, afterRestart, newBreaker, onAnswer, onCaughtUp, onFailure, startProbe } from "./breaker";
import { classify, readSnippet, sign } from "./outbound";

/**
 * One Lane per app. It owns that app's queue, its retries and its outage
 * record, and shares nothing with the other lanes. A slow or broken app can
 * only ever hold up its own lane.
 */

export interface LaneConfig {
  appId: string;
  name: string;
  url: string | null;
  secret: string;
  alertAfterMs: number;
  alertUrl: string | null;
}

export interface QueuedEvent {
  seq: number;
  eventId: string;
  receivedAt: number;
  headers: Record<string, string>;
  body: ArrayBuffer;
}

export interface LaneHistory {
  deliveries: (QueuedEvent & Omit<Delivery, "rev" | "lastTriedAt">)[];
  attempts: (Attempt & { seq: number })[];
  outages: Outage[];
  alerts: Alert[];
}

interface Row {
  [column: string]: SqlStorageValue;
  seq: number;
  event_id: string;
  received_at: number;
  state: DeliveryState;
  attempts: number;
  strikes: number;
  last_at: number | null;
  replayed: number;
  headers: string;
  body: ArrayBuffer;
}

interface Result {
  outcome: AttemptOutcome;
  status: number | null;
  note: string;
}

/** After the timeout plus this, a send with no recorded result was cut off by a crash. */
const LEASE_MARGIN_MS = 5_000;
/** If a run dies without cleaning up, this alarm picks the work back up. */
const WATCHDOG_MS = 30_000;
/** Cloudflare's free plan allows 6 open connections and 50 requests per run. */
const PARALLEL = 5;
const SENDS_PER_RUN = 40;
/** Gap between sends while refilling, so a server that just came back isn't flooded. */
const RECOVERY_GAP_MS = 200;
const RETRY_BASE_MS = 2_000;
const STRIKES_BEFORE_SET_ASIDE = 5;
const ALERT_SETTLE_MS = 10_000;
const HOUR = 3_600_000;

const DELIVERY_COLUMNS = `seq, state, attempts, outage_id AS outageId, delivered_at AS deliveredAt,
  last_status AS lastStatus, last_ms AS lastMs, rev,
  (SELECT max(at) FROM attempts WHERE attempts.seq = deliveries.seq) AS lastTriedAt`;
const OUTAGE_COLUMNS = `id, started_at AS startedAt, answered_at AS answeredAt, caught_up_at AS caughtUpAt, cause`;

export class Lane extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private scale = Number(this.env.TIME_SCALE);
  private timeoutMs = Number(this.env.TIMEOUT_MS);
  private leaseMs = this.timeoutMs + LEASE_MARGIN_MS * this.scale;
  private config: LaneConfig | null = null;
  private breaker: Breaker = newBreaker();
  private savedBreaker = "";
  private rev = 0;
  private lastAnswerAt = 0;
  private pumping = false;
  private wake: (() => void) | null = null;
  private alarmAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const exists = this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'meta'").toArray().length > 0;
    if (!exists) return;
    const meta = Object.fromEntries(
      this.sql.exec<{ key: string; value: string }>("SELECT key, value FROM meta").toArray().map((r) => [r.key, r.value]),
    );
    this.config = JSON.parse(meta.config!);
    this.breaker = afterRestart(meta.breaker ? JSON.parse(meta.breaker) : newBreaker(), Date.now());
    const newest = this.sql.exec<{ rev: number | null; at: number | null }>(
      "SELECT max(rev) AS rev, max(delivered_at) AS at FROM deliveries",
    ).one();
    this.rev = newest.rev ?? 0;
    this.lastAnswerAt = newest.at ?? 0;
  }

  // ---- Called by the ledger ------------------------------------------------

  configure(config: LaneConfig) {
    if (!this.config) this.createTables();
    this.config = config;
    this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('config', ?)", JSON.stringify(config));
    this.schedule();
  }

  /** Safe to call twice with the same events: the second call changes nothing. */
  enqueue(events: QueuedEvent[]) {
    this.ctx.storage.transactionSync(() => {
      const outageId = this.openOutage()?.id ?? null;
      for (const e of events) {
        this.sql.exec(
          `INSERT OR IGNORE INTO deliveries
             (seq, event_id, received_at, state, next_at, outage_id, rev, headers, body)
           VALUES (?, ?, ?, 'waiting', 0, ?, ?, ?, ?)`,
          e.seq, e.eventId, e.receivedAt, outageId, ++this.rev, JSON.stringify(e.headers), e.body,
        );
      }
    });
    this.schedule();
  }

  changes(sinceRev: number): LaneView {
    // Nothing changed is the common case when polling, so it reads no deliveries.
    const deliveries = sinceRev === this.rev ? [] : this.sql
      .exec<Delivery & Record<string, SqlStorageValue>>(`SELECT ${DELIVERY_COLUMNS} FROM deliveries WHERE rev > ?`, sinceRev)
      .toArray();
    return {
      appId: this.config!.appId,
      state: this.breaker.state,
      nextProbeAt: this.breaker.nextProbeAt,
      rev: this.rev,
      outages: this.sql.exec<Outage & Record<string, SqlStorageValue>>(
        `SELECT ${OUTAGE_COLUMNS} FROM outages ORDER BY id DESC LIMIT 50`).toArray(),
      alerts: this.sql.exec<Alert & Record<string, SqlStorageValue>>(
        `SELECT id, kind, text, opened_at AS openedAt, resolved_at AS resolvedAt, sent
         FROM alerts ORDER BY id DESC LIMIT 20`).toArray(),
      deliveries,
    };
  }

  detail(seq: number): DeliveryDetail | null {
    const row = this.sql.exec<Delivery & Record<string, SqlStorageValue>>(
      `SELECT ${DELIVERY_COLUMNS} FROM deliveries WHERE seq = ?`, seq).toArray()[0];
    if (!row) return null;
    const attemptLog = this.sql.exec<Attempt & Record<string, SqlStorageValue>>(
      `SELECT n, at, ms, outcome, "trigger", status, note FROM attempts WHERE seq = ? ORDER BY n`, seq).toArray();
    return { ...row, appId: this.config!.appId, attemptLog };
  }

  /** The state of each event here. Events this app was never sent are absent. */
  states(seqs: number[]): Record<number, DeliveryState> {
    const found: Record<number, DeliveryState> = {};
    for (const seq of seqs) {
      const row = this.sql.exec<{ state: DeliveryState }>("SELECT state FROM deliveries WHERE seq = ?", seq).toArray()[0];
      if (row) found[seq] = row.state;
    }
    return found;
  }

  /**
   * Put events back in the queue. What the preview promised is checked again
   * here: an event delivered since then is skipped, not sent twice. Only
   * `again` overrides that.
   */
  replay(seqs: number[], again: boolean): { queued: number; skipped: number; unknown: number[] } {
    const result = { queued: 0, skipped: 0, unknown: [] as number[] };
    const states = this.states(seqs);
    this.ctx.storage.transactionSync(() => {
      for (const seq of new Set(seqs)) {
        const state = states[seq];
        if (!state) result.unknown.push(seq);
        else if (state === "needs_you" || (again && state === "delivered")) {
          this.sql.exec(
            "UPDATE deliveries SET state = 'waiting', strikes = 0, next_at = 0, replayed = 1, rev = ? WHERE seq = ?",
            ++this.rev, seq);
          result.queued++;
        } else result.skipped++;
      }
      this.resolveSetAsideAlert();
    });
    this.schedule();
    return result;
  }

  /** Riya dealt with this one herself, or changed her mind about that. */
  setClosed(seq: number, closed: boolean) {
    const [from, to] = closed ? ["needs_you", "closed"] : ["closed", "needs_you"];
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE deliveries SET state = ?, rev = ? WHERE seq = ? AND state = ?", to!, ++this.rev, seq, from!);
      this.resolveSetAsideAlert();
    });
  }

  /** Riya says the app is fixed: probe it now instead of at the next interval. */
  probeNow() {
    if (this.breaker.state !== "paused") return;
    this.saveBreaker({ ...this.breaker, nextProbeAt: Date.now(), probes: 0 });
    this.schedule();
  }

  /** Loads a made-up past, so a new workspace has something to look at. */
  seed(history: LaneHistory) {
    this.ctx.storage.transactionSync(() => {
      for (const d of history.deliveries) {
        this.sql.exec(
          `INSERT INTO deliveries (seq, event_id, received_at, state, attempts, next_at, last_at, outage_id,
             delivered_at, last_status, last_ms, rev, headers, body)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
          d.seq, d.eventId, d.receivedAt, d.state, d.attempts, d.deliveredAt, d.outageId,
          d.deliveredAt, d.lastStatus, d.lastMs, ++this.rev, JSON.stringify(d.headers), d.body);
      }
      for (const a of history.attempts) this.insertAttempt(a.seq, a);
      for (const o of history.outages) {
        this.sql.exec("INSERT INTO outages VALUES (?, ?, ?, ?, ?)", o.id, o.startedAt, o.answeredAt, o.caughtUpAt, o.cause);
      }
      for (const a of history.alerts) {
        this.sql.exec("INSERT INTO alerts VALUES (?, ?, ?, ?, ?, ?, NULL, 0)", a.id, a.kind, a.text, a.openedAt, a.resolvedAt, a.sent);
      }
    });
  }

  async destroy() {
    this.config = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // ---- The delivery loop ---------------------------------------------------

  override async alarm() {
    if (!this.config) return;
    this.pumping = true;
    this.setAlarm(Date.now() + WATCHDOG_MS * this.scale);
    try {
      this.raiseOutageAlert();
      this.ctx.waitUntil(this.sendAlerts());
      await this.pump();
    } finally {
      this.pumping = false;
      this.schedule();
    }
  }

  private async pump() {
    const inFlight = new Set<Promise<void>>();
    this.reclaimInterrupted();
    for (let sent = 0; sent < SENDS_PER_RUN && this.config; ) {
      const woken = new Promise<void>((resolve) => (this.wake = resolve));
      const row = this.pickNext(inFlight.size);
      if (row) {
        sent++;
        const sending: Promise<void> = this.deliver(row).finally(() => inFlight.delete(sending));
        inFlight.add(sending);
        if (this.breaker.state === "recovering") {
          await sending;
          await scheduler.wait(RECOVERY_GAP_MS * this.scale);
        }
        continue;
      }
      if (inFlight.size === 0) break;
      await Promise.race([...inFlight, woken]);
    }
    this.wake = null;
    await Promise.all(inFlight);
  }

  /** Choose the next event to send, or nothing if we should wait. */
  private pickNext(inFlight: number): Row | null {
    const now = Date.now();
    const pick = (where: string, order: string, ...args: number[]) =>
      this.sql.exec<Row>(`SELECT * FROM deliveries WHERE state = 'waiting' ${where} ORDER BY ${order} LIMIT 1`, ...args)
        .toArray()[0] ?? null;

    switch (this.breaker.state) {
      case "healthy":
        return inFlight < PARALLEL ? pick("AND next_at <= ?", "seq", now) : null;

      case "recovering": {
        if (inFlight > 0) return null;
        const next = pick("AND next_at <= ?", "seq", now);
        if (!next) this.finishRecovery(now);
        return next;
      }

      case "paused": {
        if (inFlight > 0 || now < (this.breaker.nextProbeAt ?? 0)) return null;
        // Least-tried first: if one bad event is what breaks the app, probing
        // with it forever would keep a working app paused.
        const probe = pick("", "attempts, seq");
        if (probe) this.saveBreaker(startProbe(this.breaker));
        return probe;
      }

      case "probing":
        return null;
    }
  }

  private async deliver(row: Row) {
    const startedAt = Date.now();
    const n = row.attempts + 1;
    const trigger: AttemptTrigger =
      this.breaker.state === "probing" ? "probe" : row.replayed ? "replay" : n === 1 ? "first" : "retry";
    // Written before sending. If we crash now, the lease tells the next run.
    this.sql.exec("UPDATE deliveries SET state = 'sending', attempts = ?, lease_until = ? WHERE seq = ?",
      n, startedAt + this.leaseMs, row.seq);
    const result = await this.send(row, n);
    if (!this.config) return; // the app was removed while we waited
    this.settle(row, { n, at: startedAt, ms: Date.now() - startedAt, trigger, ...result });
  }

  private async send(row: Row, n: number): Promise<Result> {
    const { url, secret, appId } = this.config!;
    const timestamp = Math.floor(Date.now() / 1000);
    const headers = new Headers(JSON.parse(row.headers));
    headers.set("webhook-id", row.event_id);
    headers.set("webhook-timestamp", String(timestamp));
    headers.set("webhook-signature", await sign(secret, row.event_id, timestamp, row.body));
    headers.set("holdover-attempt", String(n));
    const request = new Request(url ?? "https://test-app.holdover/", {
      method: "POST",
      headers,
      body: row.body,
      redirect: "manual",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    try {
      const response = url ? await fetch(request) : await this.env.TEST_APP.getByName(appId).fetch(request);
      return { outcome: classify(response.status), status: response.status, note: await readSnippet(response) };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return timedOut
        ? { outcome: "timed_out", status: null, note: `No answer within ${this.timeoutMs / 1000} seconds.` }
        : { outcome: "failed", status: null, note: "Couldn’t connect." };
    }
  }

  /** Record what happened, all or nothing. */
  private settle(row: Row, attempt: Attempt) {
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      this.insertAttempt(row.seq, attempt);

      if (attempt.outcome === "delivered" || attempt.outcome === "refused") {
        const state = attempt.outcome === "delivered" ? "delivered" : "needs_you";
        this.update(row.seq, attempt, { state, deliveredAt: state === "delivered" ? now : null });
        this.answered(now);
        if (state === "needs_you") this.raiseSetAsideAlert(now);
        else this.resolveSetAsideAlert();
        return;
      }

      // A failure only counts against the event if the app handled something
      // else since we last tried it. Otherwise the app is what's broken, and
      // no event should be given up on because of an outage.
      // The clock stands still while a Worker runs, so sends in one batch often
      // share a millisecond. A tie has to count, or a bad event never uses up
      // its tries. A real outage can gain at most one strike this way.
      const appWasFine = this.lastAnswerAt >= (row.last_at ?? row.received_at);
      const strikes = row.strikes + (appWasFine ? 1 : 0);
      if (strikes >= STRIKES_BEFORE_SET_ASIDE) {
        this.update(row.seq, attempt, { state: "needs_you", strikes });
        this.raiseSetAsideAlert(now);
      } else {
        const wait = RETRY_BASE_MS * 2 ** strikes * this.scale;
        this.update(row.seq, attempt, { state: "waiting", strikes, nextAt: now + wait });
      }
      this.failed(now, attempt);
    });
  }

  private update(seq: number, a: Attempt, to: { state: DeliveryState; strikes?: number; nextAt?: number; deliveredAt?: number | null }) {
    this.sql.exec(
      `UPDATE deliveries SET state = ?, strikes = ?, next_at = ?, delivered_at = coalesce(?, delivered_at), last_at = ?,
         last_status = ?, last_ms = ?, replayed = 0, rev = ? WHERE seq = ?`,
      to.state, to.strikes ?? 0, to.nextAt ?? 0, to.deliveredAt ?? null, a.at + a.ms, a.status, a.ms, ++this.rev, seq);
  }

  private answered(now: number) {
    this.lastAnswerAt = now;
    const wasDown = this.breaker.state === "paused" || this.breaker.state === "probing";
    this.saveBreaker(onAnswer(this.breaker));
    if (wasDown) {
      this.sql.exec("UPDATE outages SET answered_at = ? WHERE caught_up_at IS NULL", now);
      this.sql.exec("UPDATE alerts SET resolved_at = ? WHERE kind = 'outage' AND resolved_at IS NULL", now);
    }
  }

  private failed(now: number, attempt: Attempt) {
    const before = this.breaker.state;
    this.saveBreaker(onFailure(this.breaker, now, this.scale));
    if (before === "paused" || before === "probing" || this.breaker.state !== "paused") return;

    // The app has just been paused. A relapse while refilling is the same outage.
    const open = this.openOutage();
    if (open) {
      this.sql.exec("UPDATE outages SET answered_at = NULL WHERE id = ?", open.id);
    } else {
      const cause = attempt.outcome === "timed_out" ? "stopped answering in time"
        : attempt.status ? `answered with error ${attempt.status}` : "couldn’t be reached";
      this.sql.exec("INSERT INTO outages (started_at, cause) VALUES (?, ?)", this.breaker.firstFailureAt, cause);
    }
    this.sql.exec(
      "UPDATE deliveries SET outage_id = ?, rev = ? WHERE state IN ('waiting', 'sending') AND outage_id IS NULL",
      this.openOutage()!.id, ++this.rev);
  }

  private finishRecovery(now: number) {
    const outage = this.openOutage();
    this.saveBreaker(onCaughtUp(this.breaker));
    if (!outage) return;
    this.sql.exec("UPDATE outages SET caught_up_at = ? WHERE id = ?", now, outage.id);
    const wasTold = this.sql.exec("SELECT 1 FROM alerts WHERE kind = 'outage' AND outage_id = ?", outage.id).toArray().length > 0;
    if (!wasTold) return;
    const { held, stuck } = this.sql.exec<{ held: number; stuck: number }>(
      "SELECT count(*) AS held, coalesce(sum(state = 'needs_you'), 0) AS stuck FROM deliveries WHERE outage_id = ?", outage.id).one();
    const rest = stuck ? `${stuck} still need you.` : "Nothing left to do.";
    this.addAlert("recovered", `${this.config!.name} is back. ${held - stuck} of ${held} held events were delivered. ${rest}`, now, now, outage.id);
  }

  /** A crash cut these sends off. We can't know if they arrived, so send again. */
  private reclaimInterrupted() {
    const now = Date.now();
    const rows = this.sql.exec<Row & { lease_until: number }>(
      "SELECT * FROM deliveries WHERE state = 'sending' AND lease_until <= ?", now).toArray();
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) {
        const at = row.lease_until - this.leaseMs;
        const attempt: Attempt = {
          n: row.attempts, at, ms: 0, outcome: "interrupted", trigger: row.attempts === 1 ? "first" : "retry", status: null,
          note: "Holdover restarted before the app’s answer was recorded. It may have arrived, so it was sent again with the same ID.",
        };
        this.insertAttempt(row.seq, attempt);
        this.update(row.seq, attempt, { state: "waiting", strikes: row.strikes });
      }
    });
  }

  // ---- Alerts --------------------------------------------------------------

  private raiseOutageAlert() {
    const outage = this.openOutage();
    const now = Date.now();
    if (!outage || outage.answeredAt || now < outage.startedAt + this.config!.alertAfterMs * this.scale) return;
    const already = this.sql.exec("SELECT 1 FROM alerts WHERE kind = 'outage' AND outage_id = ?", outage.id).toArray().length > 0;
    if (already) return;
    const minutes = Math.max(1, Math.round((now - outage.startedAt) / 60_000));
    this.addAlert("outage",
      `${this.config!.name} has been down for ${minutes} min. It ${outage.cause}. Holdover is keeping its events and will deliver them when it’s back.`,
      now, null, outage.id);
  }

  /** One message for a burst of failures, not one per event. */
  private raiseSetAsideAlert(now: number) {
    const count = this.count("needs_you");
    const text = `${count} ${count === 1 ? "event needs" : "events need"} you at ${this.config!.name}. Retrying won’t fix ${count === 1 ? "it" : "them"}.`;
    const open = this.sql.exec<{ id: number }>(
      "SELECT id FROM alerts WHERE kind = 'set_aside' AND resolved_at IS NULL AND opened_at > ?", now - HOUR).toArray()[0];
    if (open) this.sql.exec("UPDATE alerts SET text = ? WHERE id = ?", text, open.id);
    else this.addAlert("set_aside", text, now, null, null, now + ALERT_SETTLE_MS * this.scale);
  }

  private resolveSetAsideAlert() {
    const open = this.sql.exec("SELECT 1 FROM alerts WHERE kind = 'set_aside' AND resolved_at IS NULL").toArray().length > 0;
    if (!open || this.count("needs_you") > 0) return;
    this.sql.exec("UPDATE alerts SET resolved_at = ? WHERE kind = 'set_aside' AND resolved_at IS NULL", Date.now());
  }

  private addAlert(kind: Alert["kind"], text: string, openedAt: number, resolvedAt: number | null, outageId: number | null, dueAt = openedAt) {
    this.sql.exec(
      "INSERT INTO alerts (kind, text, opened_at, resolved_at, sent, outage_id, due_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      kind, text, openedAt, resolvedAt, this.config!.alertUrl ? "pending" : "no_address", outageId, dueAt);
  }

  private async sendAlerts() {
    const now = Date.now();
    const url = this.config?.alertUrl;
    if (!url) return;
    const due = this.sql.exec<{ id: number; text: string }>(
      "SELECT id, text FROM alerts WHERE sent = 'pending' AND due_at <= ?", now).toArray();
    for (const alert of due) {
      // Push the due time back first, so a crash retries it instead of losing it.
      this.sql.exec("UPDATE alerts SET due_at = ? WHERE id = ?", now + 60_000 * this.scale, alert.id);
      const key = new URL(url).hostname.endsWith("discord.com") ? "content" : "text";
      const ok = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [key]: alert.text }),
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      }).then((r) => r.ok, () => false);
      const isOld = this.sql.exec("SELECT 1 FROM alerts WHERE id = ? AND opened_at < ?", alert.id, now - HOUR).toArray().length > 0;
      if (ok || isOld) this.sql.exec("UPDATE alerts SET sent = ? WHERE id = ?", ok ? "sent" : "failed", alert.id);
    }
  }

  // ---- Scheduling and storage ----------------------------------------------

  /** Set the single alarm to whenever this lane next has something to do. */
  private schedule() {
    if (!this.config) return;
    if (this.pumping) {
      this.wake?.();
      return;
    }
    const next = this.nextDueAt();
    if (next === this.alarmAt) return;
    if (next === null) {
      this.alarmAt = null;
      void this.ctx.storage.deleteAlarm();
    } else this.setAlarm(next);
  }

  private nextDueAt(): number | null {
    const min = (query: string) => this.sql.exec<{ at: number | null }>(query).one().at;
    const due: (number | null)[] = [
      min("SELECT min(lease_until) AS at FROM deliveries WHERE state = 'sending'"),
      min("SELECT min(due_at) AS at FROM alerts WHERE sent = 'pending'"),
    ];
    const firstWaiting = min("SELECT min(next_at) AS at FROM deliveries WHERE state = 'waiting'");
    const { state, nextProbeAt } = this.breaker;
    if (state === "recovering") due.push(firstWaiting ?? 0);
    else if (firstWaiting !== null) due.push(state === "healthy" ? firstWaiting : nextProbeAt);

    const outage = this.openOutage();
    if (outage && !outage.answeredAt) {
      const told = this.sql.exec("SELECT 1 FROM alerts WHERE kind = 'outage' AND outage_id = ?", outage.id).toArray().length > 0;
      if (!told) due.push(outage.startedAt + this.config!.alertAfterMs * this.scale);
    }
    const times = due.filter((t) => t !== null);
    return times.length ? Math.max(Date.now(), Math.min(...times)) : null;
  }

  private setAlarm(at: number) {
    this.alarmAt = at;
    void this.ctx.storage.setAlarm(at);
  }

  private openOutage(): Outage | null {
    return this.sql.exec<Outage & Record<string, SqlStorageValue>>(
      `SELECT ${OUTAGE_COLUMNS} FROM outages WHERE caught_up_at IS NULL ORDER BY id DESC LIMIT 1`).toArray()[0] ?? null;
  }

  private count(state: DeliveryState): number {
    // Inlined, not bound, so SQLite can use the partial index.
    return this.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM deliveries WHERE state = '${state}'`).one().n;
  }

  private insertAttempt(seq: number, a: Attempt) {
    this.sql.exec("INSERT OR REPLACE INTO attempts VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      seq, a.n, a.at, a.ms, a.outcome, a.trigger, a.status, a.note);
  }

  private saveBreaker(next: Breaker) {
    this.breaker = next;
    const json = JSON.stringify(next);
    if (json === this.savedBreaker) return;
    this.savedBreaker = json;
    this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('breaker', ?)", json);
  }

  private createTables() {
    this.sql.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
      CREATE TABLE deliveries (
        seq INTEGER PRIMARY KEY,      -- the event's number in the ledger
        event_id TEXT NOT NULL,       -- sent to the app on every attempt
        received_at INTEGER NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        strikes INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL,
        lease_until INTEGER,
        last_at INTEGER,
        outage_id INTEGER,
        delivered_at INTEGER,
        last_status INTEGER,
        last_ms INTEGER,
        replayed INTEGER NOT NULL DEFAULT 0,
        rev INTEGER NOT NULL,         -- bumps on change, so browsers fetch only what moved
        headers TEXT NOT NULL,
        body BLOB NOT NULL
      );
      CREATE INDEX by_rev ON deliveries (rev);
      -- Written with OR because SQLite only matches a partial index term by term.
      CREATE INDEX unfinished ON deliveries (state, seq) WHERE state = 'waiting' OR state = 'sending' OR state = 'needs_you';
      CREATE TABLE attempts (
        seq INTEGER, n INTEGER, at INTEGER, ms INTEGER, outcome TEXT, "trigger" TEXT, status INTEGER, note TEXT,
        PRIMARY KEY (seq, n)
      ) WITHOUT ROWID;
      CREATE TABLE outages (
        id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, answered_at INTEGER, caught_up_at INTEGER, cause TEXT NOT NULL
      );
      CREATE TABLE alerts (
        id INTEGER PRIMARY KEY, kind TEXT, text TEXT, opened_at INTEGER, resolved_at INTEGER, sent TEXT,
        outage_id INTEGER, due_at INTEGER
      );
    `);
  }
}
