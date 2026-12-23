import { DurableObject } from "cloudflare:workers";
import type {
  App, Changes, EventDetail, EventSummary, ReplayLine, ReplayPlan, ReplayResult, Source, SourceKind, TestMode,
} from "../shared/types";
import { describe } from "./describe";
import type { LaneConfig, QueuedEvent } from "./lane";
import { keepHeaders } from "./outbound";
import { lastNight, laneHistory, pastEvents } from "./seed";

/**
 * One Ledger per workspace. It accepts events and never lets go of them.
 *
 * An event is accepted by one transaction that writes the event and a note for
 * each app that should get it (the outbox). Only then does the sender hear
 * "200". Handing the notes to the lanes comes after, and can fail or be
 * repeated safely, because lanes ignore events they already have.
 */

const DAY = 86_400_000;
const EXPIRES_AFTER = 7 * DAY;
const MAX_EVENTS = 5_000;
const MAX_APPS = 6;
const HANDOFF_BATCH = 20;
const HANDOFF_RETRY_MS = 5_000;
export const MAX_BODY_BYTES = 512 * 1024;

export type Accepted =
  | { ok: true; id: string; seq: number; duplicate: boolean }
  | { ok: false; status: number; error: string };

/** Errors whose message is written for the person using the product. */
export class Problem extends Error {
  constructor(message: string) {
    super(`problem:${message}`);
  }
}

const randomId = (length: number) =>
  [...crypto.getRandomValues(new Uint8Array(length))].map((b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("");

type AppRow = { id: string; name: string; url: string | null; alert_after: number; secret: string; mode: TestMode; until: number | null };

const SUMMARY_COLUMNS = "seq, source_id AS sourceId, received_at AS receivedAt, type, title, customer, amount, currency";

export class Ledger extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private handingOff = false;
  private retryMs = HANDOFF_RETRY_MS * Number(this.env.TIME_SCALE);
  private meta: Record<string, string> = {};

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'meta'").toArray().length === 0) return;
    for (const { key, value } of this.sql.exec<{ key: string; value: string }>("SELECT key, value FROM meta")) this.meta[key] = value;
  }

  // ---- Accepting events ----------------------------------------------------

  async accept(sourceKey: string, headerList: [string, string][], body: ArrayBuffer): Promise<Accepted> {
    if (!this.meta.id) return { ok: false, status: 404, error: "No such address." };
    const source = this.sources().find((s) => s.key === sourceKey);
    if (!source) return { ok: false, status: 404, error: "No such address." };

    const headers = new Headers(headerList);
    const summary = describe(source.kind, headers, new TextDecoder().decode(body));
    if (summary.providerId) {
      const seen = this.sql.exec<{ seq: number }>(
        "SELECT seq FROM events WHERE source_id = ? AND provider_id = ?", source.id, summary.providerId).toArray()[0];
      if (seen) return { ok: true, id: this.eventId(seen.seq), seq: seen.seq, duplicate: true };
    }
    const newest = this.sql.exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM events").one().seq ?? 0;
    if (newest >= MAX_EVENTS) {
      return { ok: false, status: 429, error: "This demo workspace is full. Reset it to keep going." };
    }

    const seq = this.ctx.storage.transactionSync(() => {
      const { seq } = this.sql.exec<{ seq: number }>(
        `INSERT INTO events (source_id, provider_id, received_at, type, title, customer, amount, currency, headers, body)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
        source.id, summary.providerId, Date.now(), summary.type, summary.title, summary.customer,
        summary.amount, summary.currency, JSON.stringify(keepHeaders(headers)), body).one();
      this.sql.exec("INSERT INTO outbox SELECT ?, app_id FROM routes WHERE source_id = ?", seq, source.id);
      return seq;
    });
    // The reply below is held back by the platform until these writes are on
    // disk, so a sender never hears "200" for something we could still lose.
    await this.ensureAlarm(Date.now() + this.retryMs);
    this.ctx.waitUntil(this.handOff());
    this.touch();
    return { ok: true, id: this.eventId(seq), seq, duplicate: false };
  }

  /** Move accepted events from the outbox to each app's lane. */
  private async handOff() {
    if (this.handingOff) return;
    this.handingOff = true;
    try {
      const stuck = new Set<string>();
      for (;;) {
        const apps = this.sql.exec<{ app_id: string }>("SELECT DISTINCT app_id FROM outbox").toArray()
          .map((r) => r.app_id).filter((id) => !stuck.has(id));
        if (apps.length === 0) break;
        await Promise.all(apps.map(async (appId) => {
          const seqs = this.sql.exec<{ seq: number }>(
            "SELECT seq FROM outbox WHERE app_id = ? ORDER BY seq LIMIT ?", appId, HANDOFF_BATCH).toArray().map((r) => r.seq);
          try {
            await this.lane(appId).enqueue(this.queued(seqs));
            this.sql.exec("DELETE FROM outbox WHERE app_id = ? AND seq <= ?", appId, seqs.at(-1)!);
          } catch (error) {
            console.error("hand-off failed, will retry", appId, error);
            stuck.add(appId);
          }
        }));
      }
    } finally {
      this.handingOff = false;
    }
  }

  override async alarm() {
    if (!this.meta.id) return;
    if (Date.now() - Number(this.meta.lastSeen) > EXPIRES_AFTER) return this.destroyEverything();
    await this.handOff();
    const left = this.sql.exec("SELECT 1 FROM outbox LIMIT 1").toArray().length > 0;
    await this.ctx.storage.setAlarm(left ? Date.now() + this.retryMs : Number(this.meta.lastSeen) + EXPIRES_AFTER + 1);
  }

  // ---- Reading -------------------------------------------------------------

  async changes(secret: string, epoch: string, sinceSeq: number, laneRevs: Record<string, number>): Promise<Changes> {
    this.check(secret);
    this.touch();
    const same = epoch === this.meta.epoch;
    const apps = this.apps();
    const lanes = await Promise.all(apps.map((app) => this.lane(app.id).changes(same ? (laneRevs[app.id] ?? 0) : 0)));
    const events = this.sql.exec<EventSummary & Record<string, SqlStorageValue>>(
      `SELECT ${SUMMARY_COLUMNS} FROM events WHERE seq > ? ORDER BY seq`, same ? sinceSeq : 0).toArray();
    return {
      epoch: this.meta.epoch!, samples: Number(this.meta.samples ?? 0), now: Date.now(), seq: events.at(-1)?.seq ?? (same ? sinceSeq : 0),
      sources: this.sources(), apps, alertUrl: this.meta.alertUrl || null, events, lanes,
    };
  }

  async event(secret: string, seq: number): Promise<EventDetail | null> {
    this.check(secret);
    const row = this.sql.exec<EventSummary & { headers: string; body: ArrayBuffer } & Record<string, SqlStorageValue>>(
      `SELECT ${SUMMARY_COLUMNS}, headers, body FROM events WHERE seq = ?`, seq).toArray()[0];
    if (!row) return null;
    const deliveries = await Promise.all(this.apps().map((app) => this.lane(app.id).detail(seq)));
    return {
      ...row, id: this.eventId(seq), headers: JSON.parse(row.headers), body: new TextDecoder().decode(row.body),
      deliveries: deliveries.filter((d) => d !== null),
    };
  }

  // ---- Replay --------------------------------------------------------------

  /**
   * Say exactly what a replay would do, without doing it. With no apps named,
   * it covers every app connected to each event's source.
   */
  async previewReplay(secret: string, seqs: number[], appIds: string[] | null): Promise<ReplayPlan> {
    this.check(secret);
    const sourceOf = new Map(seqs.flatMap((seq) =>
      this.sql.exec<{ seq: number; source_id: string }>("SELECT seq, source_id FROM events WHERE seq = ?", seq).toArray()
        .map((r) => [r.seq, r.source_id] as const)));
    const known = [...sourceOf.keys()].sort((a, b) => a - b);
    const apps = this.apps().filter((app) => !appIds || appIds.includes(app.id));
    const perApp = await Promise.all(apps.map(async (app): Promise<ReplayLine[]> => {
      const states = await this.lane(app.id).states(known);
      return known.flatMap((seq): ReplayLine[] => {
        const state = states[seq];
        const line = (action: ReplayLine["action"], reason: string) => [{ seq, appId: app.id, action, reason }];
        if (!state) {
          return app.sourceIds.includes(sourceOf.get(seq)!) ? line("send", "Never sent to this app") : [];
        }
        switch (state) {
          case "delivered": return line("skip_delivered", "Already accepted");
          case "closed": return line("skip_closed", "You closed it");
          case "needs_you": return line("send", "Not accepted yet");
          default: return line("skip_in_progress", "Already on its way");
        }
      });
    }));
    return { lines: perApp.flat() };
  }

  /** Send exactly the lines the preview offered. Lanes re-check each one. */
  async replay(secret: string, picks: { seq: number; appId: string }[], again: boolean): Promise<ReplayResult> {
    this.check(secret);
    const result: ReplayResult = { queued: 0, skipped: 0 };
    await Promise.all(this.apps().map(async (app) => {
      const seqs = picks.filter((p) => p.appId === app.id).map((p) => p.seq);
      if (seqs.length === 0) return;
      const { queued, skipped, unknown } = await this.lane(app.id).replay(seqs, again);
      const events = this.queued(unknown);
      for (const e of events) this.sql.exec("INSERT OR IGNORE INTO outbox VALUES (?, ?)", e.seq, app.id);
      result.queued += queued + events.length;
      result.skipped += skipped;
    }));
    await this.ensureAlarm(Date.now() + this.retryMs);
    this.ctx.waitUntil(this.handOff());
    return result;
  }

  async setClosed(secret: string, seq: number, appId: string, closed: boolean) {
    this.check(secret);
    if (this.apps().some((a) => a.id === appId)) await this.lane(appId).setClosed(seq, closed);
  }

  // ---- Settings ------------------------------------------------------------

  async create(id: string, secret: string, utcOffsetMinutes: number) {
    if (this.meta.id) throw new Error("Workspace already exists");
    this.sql.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
      CREATE TABLE sources (id TEXT PRIMARY KEY, kind TEXT, name TEXT, key TEXT);
      CREATE TABLE apps (
        id TEXT PRIMARY KEY, name TEXT, url TEXT, alert_after INTEGER, secret TEXT, mode TEXT, until INTEGER
      );
      CREATE TABLE routes (source_id TEXT, app_id TEXT, PRIMARY KEY (source_id, app_id)) WITHOUT ROWID;
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY, source_id TEXT NOT NULL, provider_id TEXT, received_at INTEGER NOT NULL,
        type TEXT, title TEXT, customer TEXT, amount INTEGER, currency TEXT, headers TEXT NOT NULL, body BLOB NOT NULL,
        UNIQUE (source_id, provider_id)
      );
      CREATE TABLE outbox (seq INTEGER, app_id TEXT, PRIMARY KEY (app_id, seq)) WITHOUT ROWID;
    `);
    this.save("id", id);
    this.save("secret", secret);
    await this.fill(utcOffsetMinutes);
  }

  /** Same link, fresh lanes: with the sample night, or with nothing at all. */
  async reset(secret: string, utcOffsetMinutes: number, empty: boolean) {
    this.check(secret);
    const old = this.apps();
    this.ctx.storage.transactionSync(() => {
      for (const table of ["outbox", "events", "routes", "apps", "sources"]) this.sql.exec(`DELETE FROM ${table}`);
    });
    this.save("alertUrl", "");
    await Promise.all(old.map((app) => this.destroyApp(app)));
    await this.fill(utcOffsetMinutes, empty);
  }

  private async fill(utcOffsetMinutes: number, empty = false) {
    this.save("epoch", randomId(6));
    this.save("lastSeen", String(Date.now()));
    const sources = [this.addSource("stripe", "Stripe"), this.addSource("shopify", "Shopify"), this.addSource("github", "GitHub")];
    const [stripe, shopify, github] = sources.map((s) => s.id) as [string, string, string];
    const fulfillment = await this.insertApp("Fulfillment", null, [stripe, shopify]);
    await this.insertApp("Analytics", null, [stripe, shopify, github]);

    const now = Date.now();
    await this.ctx.storage.setAlarm(now + EXPIRES_AFTER + 1);
    this.save("samples", "0");
    if (empty) return;

    const outageAt = lastNight(now, utcOffsetMinutes);
    const events = pastEvents(sources, outageAt, now).map((e, i) => ({ ...e, seq: i + 1, eventId: this.eventId(i + 1) }));
    const encoder = new TextEncoder();
    this.ctx.storage.transactionSync(() => {
      for (const e of events) {
        const d = describe(e.source.kind, new Headers(e.headers), e.body);
        this.sql.exec("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", e.seq, e.source.id, d.providerId, e.at,
          d.type, d.title, d.customer, d.amount, d.currency, JSON.stringify(e.headers), encoder.encode(e.body).buffer);
      }
    });
    this.save("samples", String(events.length));
    await Promise.all(this.apps().map((app) =>
      this.lane(app.id).seed(laneHistory(app, events, outageAt, app.id === fulfillment))));
  }

  newSource(secret: string, kind: SourceKind, name: string): Source {
    this.check(secret);
    if (this.sources().length >= MAX_APPS) throw new Problem(`This demo allows ${MAX_APPS} services.`);
    return this.addSource(kind, name);
  }

  async newApp(secret: string, name: string, url: string | null, sourceIds: string[]) {
    this.check(secret);
    if (this.apps().length >= MAX_APPS) throw new Problem(`This demo allows ${MAX_APPS} apps.`);
    await this.insertApp(name, url, sourceIds);
  }

  async updateApp(secret: string, appId: string, change: { alertAfterMinutes?: number; sourceIds?: string[] }) {
    this.check(secret);
    if (!this.apps().some((a) => a.id === appId)) throw new Problem("That app has been removed.");
    if (change.alertAfterMinutes) this.sql.exec("UPDATE apps SET alert_after = ? WHERE id = ?", change.alertAfterMinutes, appId);
    if (change.sourceIds) this.setRoutes(appId, change.sourceIds);
    await this.configureLane(appId);
  }

  async removeApp(secret: string, appId: string) {
    this.check(secret);
    const app = this.apps().find((a) => a.id === appId);
    if (!app) return;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM outbox WHERE app_id = ?", appId);
      this.sql.exec("DELETE FROM routes WHERE app_id = ?", appId);
      this.sql.exec("DELETE FROM apps WHERE id = ?", appId);
    });
    await this.destroyApp(app);
  }

  async probeNow(secret: string, appId: string) {
    this.check(secret);
    if (this.apps().some((a) => a.id === appId)) await this.lane(appId).probeNow();
  }

  async setTestMode(secret: string, appId: string, mode: TestMode, forMs: number | null) {
    this.check(secret);
    const app = this.apps().find((a) => a.id === appId);
    if (!app || app.url) throw new Problem("Only the built-in test apps can be switched.");
    const until = forMs ? Date.now() + forMs : null;
    this.sql.exec("UPDATE apps SET mode = ?, until = ? WHERE id = ?", mode, until, appId);
    await this.env.TEST_APP.getByName(appId).setMode(mode, until);
  }

  async setAlertUrl(secret: string, url: string | null) {
    this.check(secret);
    this.save("alertUrl", url ?? "");
    await Promise.all(this.apps().map((app) => this.configureLane(app.id)));
  }

  // ---- Helpers -------------------------------------------------------------

  private check(secret: string) {
    if (!this.meta.id || secret !== this.meta.secret) throw new Error("no_workspace");
  }

  private lane(appId: string) {
    return this.env.LANE.getByName(appId);
  }

  /** Globally unique and derived from the row, so it never changes on replay. */
  private eventId(seq: number) {
    return `evt_${this.meta.id}_${this.meta.epoch}_${seq}`;
  }

  private sources(): Source[] {
    return this.sql.exec<Source & Record<string, SqlStorageValue>>("SELECT id, kind, name, key FROM sources ORDER BY rowid").toArray();
  }

  private apps(): App[] {
    const routes = this.sql.exec<{ source_id: string; app_id: string }>("SELECT source_id, app_id FROM routes").toArray();
    return this.sql.exec<AppRow>("SELECT * FROM apps ORDER BY rowid").toArray().map((r) => ({
      id: r.id, name: r.name, url: r.url, alertAfterMinutes: r.alert_after,
      sourceIds: routes.filter((x) => x.app_id === r.id).map((x) => x.source_id),
      test: r.url ? null : r.until && r.until < Date.now() ? { mode: "working", until: null } : { mode: r.mode, until: r.until },
    }));
  }

  private queued(seqs: number[]): QueuedEvent[] {
    return seqs.flatMap((seq) =>
      this.sql.exec<{ received_at: number; headers: string; body: ArrayBuffer }>(
        "SELECT received_at, headers, body FROM events WHERE seq = ?", seq).toArray()
        .map((r) => ({ seq, eventId: this.eventId(seq), receivedAt: r.received_at, headers: JSON.parse(r.headers), body: r.body })));
  }

  private addSource(kind: SourceKind, name: string): Source {
    const source: Source = { id: `src_${randomId(8)}`, kind, name, key: `${kind}-${randomId(10)}` };
    this.sql.exec("INSERT INTO sources VALUES (?, ?, ?, ?)", source.id, kind, name, source.key);
    return source;
  }

  private async insertApp(name: string, url: string | null, sourceIds: string[]): Promise<string> {
    const id = `app_${randomId(16)}`;
    this.sql.exec("INSERT INTO apps VALUES (?, ?, ?, 5, ?, 'working', NULL)", id, name, url, `whsec_${randomId(32)}`);
    this.setRoutes(id, sourceIds);
    await this.configureLane(id);
    return id;
  }

  private setRoutes(appId: string, sourceIds: string[]) {
    const valid = new Set(this.sources().map((s) => s.id));
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM routes WHERE app_id = ?", appId);
      for (const id of new Set(sourceIds)) if (valid.has(id)) this.sql.exec("INSERT INTO routes VALUES (?, ?)", id, appId);
    });
  }

  private async configureLane(appId: string) {
    const row = this.sql.exec<AppRow>("SELECT * FROM apps WHERE id = ?", appId).one();
    const config: LaneConfig = {
      appId, name: row.name, url: row.url, secret: row.secret, alertAfterMs: row.alert_after * 60_000, alertUrl: this.meta.alertUrl || null,
    };
    await this.lane(appId).configure(config);
  }

  private async destroyApp(app: App) {
    await this.lane(app.id).destroy();
    if (!app.url) await this.env.TEST_APP.getByName(app.id).destroy();
  }

  private async destroyEverything() {
    await Promise.all(this.apps().map((app) => this.destroyApp(app)));
    this.meta = {};
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  private save(key: string, value: string) {
    this.meta[key] = value;
    this.sql.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", key, value);
  }

  /** Keeps the workspace alive. Written at most once an hour to save writes. */
  private touch() {
    if (Date.now() - Number(this.meta.lastSeen) > 3_600_000) this.save("lastSeen", String(Date.now()));
  }

  private async ensureAlarm(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }
}
