import { DurableObject } from "cloudflare:workers";
import type { TestMode } from "../shared/types";

const SLOW_MS = 4_000;

/**
 * A stand-in for Riya's server that reviewers can break on purpose. It answers
 * real HTTP requests, and like a well-built app it remembers the IDs it has
 * seen, so a repeated event is acknowledged but not acted on twice.
 */
export class TestApp extends DurableObject<Env> {
  setMode(mode: TestMode, until: number | null) {
    this.ctx.storage.kv.put("mode", { mode, until });
  }

  override async fetch(request: Request): Promise<Response> {
    const saved = this.ctx.storage.kv.get<{ mode: TestMode; until: number | null }>("mode");
    const mode = saved && (!saved.until || Date.now() < saved.until) ? saved.mode : "working";
    const id = request.headers.get("webhook-id") ?? "";
    const scale = Number(this.env.TIME_SCALE);

    if (mode === "failing") return Response.json({ error: "Service unavailable" }, { status: 503 });
    if (mode === "refusing") return Response.json({ error: "Unknown SKU in this order" }, { status: 422 });
    await scheduler.wait((mode === "slow" ? SLOW_MS : 40 + Math.random() * 120) * scale);

    const key = `seen:${id}`;
    if (this.ctx.storage.kv.get(key)) return Response.json({ ok: true, note: "Already handled this ID, so nothing was done twice." });
    this.ctx.storage.kv.put(key, 1);
    return Response.json({ ok: true });
  }

  async destroy() {
    await this.ctx.storage.deleteAll();
  }
}
