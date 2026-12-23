import { env, exports } from "cloudflare:workers";
import { sample } from "../src/shared/samples";
import type { App, Changes, EventDetail, SourceKind, TestMode } from "../src/shared/types";

const call = (path: string, method = "GET", body?: unknown) =>
  exports.default.fetch(new Request(`https://holdover.test${path}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID() },
  }));

/** Drives a workspace through its real HTTP routes. */
export class Workspace {
  static async create() {
    const response = await call("/api/workspaces", "POST", { utcOffset: 0 });
    return new Workspace(((await response.json()) as { token: string }).token);
  }
  constructor(readonly token: string) {}

  async api<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
    const response = await call(`/api/w/${this.token}${path}`, method, body);
    const json = await response.json();
    if (!response.ok) throw new Error((json as { error: string }).error);
    return json as T;
  }

  look = () => this.api<Changes>("/changes", "POST", { epoch: "", seq: 0, revs: {} });
  event = (seq: number) => this.api<EventDetail>(`/events/${seq}`);

  async app(name: string): Promise<App> {
    return (await this.look()).apps.find((a) => a.name === name)!;
  }
  async lane(name: string) {
    const all = await this.look();
    return all.lanes.find((l) => l.appId === all.apps.find((a) => a.name === name)!.id)!;
  }
  async mode(name: string, mode: TestMode) {
    await this.api(`/apps/${(await this.app(name)).id}/test-mode`, "PUT", { mode });
  }

  async inbox(kind: SourceKind = "stripe") {
    const source = (await this.look()).sources.find((s) => s.kind === kind)!;
    return `/in/${this.token.slice(0, 10)}/${source.key}`;
  }
  async post(path: string, body: string, headers: Record<string, string> = {}) {
    const response = await exports.default.fetch(new Request(`https://holdover.test${path}`, { method: "POST", body, headers }));
    return { status: response.status, ...((await response.json()) as { seq: number; id: string; duplicate: boolean }) };
  }
  async send(count: number, kind: SourceKind = "stripe") {
    const path = await this.inbox(kind);
    return Promise.all(Array.from({ length: count }, () => {
      const s = sample(kind);
      return this.post(path, s.body, s.headers);
    }));
  }
}

export async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string, timeoutMs = 8_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting until ${what}`);
    await scheduler.wait(15);
  }
}

export const laneStub = (appId: string) => env.LANE.getByName(appId);
export const ledgerStub = (token: string) => env.LEDGER.getByName(token.slice(0, 10));
