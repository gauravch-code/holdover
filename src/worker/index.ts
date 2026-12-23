import { type Context, Hono } from "hono";
import type { SourceKind, TestMode } from "../shared/types";
import { MAX_BODY_BYTES } from "./ledger";
import { urlProblem } from "./outbound";

export { Lane } from "./lane";
export { Ledger } from "./ledger";
export { TestApp } from "./test-app";

/** A workspace link is 10 characters of ID followed by 24 of secret. */
const ID_LENGTH = 10;
const TOKEN = /^[a-z2-9]{34}$/;
const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const ALERT_HOSTS = "hooks.slack.com,discord.com";

const app = new Hono<{ Bindings: Env }>();
type Ctx = Context<{ Bindings: Env }>;

const newToken = () => [...crypto.getRandomValues(new Uint8Array(34))].map((b) => ALPHABET[b % 32]).join("");

function workspace(c: Ctx) {
  const token = c.req.param("token") ?? "";
  if (!TOKEN.test(token)) throw new Error("no_workspace");
  return { ledger: c.env.LEDGER.getByName(token.slice(0, ID_LENGTH)), secret: token.slice(ID_LENGTH) };
}

const bad = (c: Ctx, error: string, status: 400 | 404 | 429 = 400) => c.json({ error }, status);
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max;
const isIdList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === "string");
/** Untrusted JSON. Every field is checked where it's used. */
async function input(c: Ctx): Promise<Record<string, any>> {
  const value = await c.req.json();
  return value && typeof value === "object" ? value : {};
}
const offset = (v: unknown) => (typeof v === "number" && Math.abs(v) <= 900 ? v : 0);

app.onError((error, c) => {
  if (error.message.includes("no_workspace")) return bad(c, "This workspace doesn’t exist, or it expired after 7 days without a visit.", 404);
  const problem = /problem:(.*)/.exec(error.message)?.[1];
  if (problem) return bad(c, problem);
  if (error instanceof SyntaxError) return bad(c, "The request wasn’t valid JSON.");
  console.error(error);
  return c.json({ error: "Holdover hit a fault and couldn’t finish that. Events already on record are safe. Try again." }, 500);
});

// ---- Where Stripe, Shopify and GitHub send events ---------------------------

app.post("/in/:id/:key", async (c) => {
  const { id, key } = c.req.param();
  if (!/^[a-z2-9]{10}$/.test(id)) return bad(c, "No such address.", 404);
  if (!(await c.env.INGEST_LIMIT.limit({ key: id })).success) return bad(c, "Too many events in a minute. Send this one again shortly.", 429);
  if (Number(c.req.header("content-length") ?? 0) > MAX_BODY_BYTES) return c.json({ error: "Events can be up to 512 KB." }, 413);
  const body = await c.req.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) return c.json({ error: "Events can be up to 512 KB." }, 413);
  const result = await c.env.LEDGER.getByName(id).accept(key, [...c.req.raw.headers], body);
  if (!result.ok) return c.json({ error: result.error }, result.status as 404);
  return c.json({ id: result.id, seq: result.seq, duplicate: result.duplicate });
});

// ---- The app's own API ------------------------------------------------------

app.post("/api/workspaces", async (c) => {
  const who = c.req.header("cf-connecting-ip") ?? "local";
  if (!(await c.env.CREATE_LIMIT.limit({ key: who })).success) return bad(c, "Too many new workspaces from here. Wait a minute.", 429);
  const { utcOffset } = await input(c);
  const token = newToken();
  await c.env.LEDGER.getByName(token.slice(0, ID_LENGTH)).create(token.slice(0, ID_LENGTH), token.slice(ID_LENGTH), offset(utcOffset));
  return c.json({ token }, 201);
});

app.post("/api/w/:token/changes", async (c) => {
  const { ledger, secret } = workspace(c);
  const { epoch, seq, revs } = await input(c);
  return c.json(await ledger.changes(secret, String(epoch ?? ""), Number(seq) || 0, revs ?? {}));
});

app.get("/api/w/:token/events/:seq", async (c) => {
  const { ledger, secret } = workspace(c);
  const event = await ledger.event(secret, Number(c.req.param("seq")) || 0);
  return event ? c.json(event) : bad(c, "There’s no event with that number.", 404);
});

app.post("/api/w/:token/replay/preview", async (c) => {
  const { ledger, secret } = workspace(c);
  const { seqs, appIds } = await input(c);
  if (!Array.isArray(seqs) || seqs.length > 1000 || !seqs.every(Number.isInteger)) return bad(c, "Choose up to 1,000 events.");
  return c.json(await ledger.previewReplay(secret, seqs, isIdList(appIds) ? appIds : null));
});

app.post("/api/w/:token/replay", async (c) => {
  const { ledger, secret } = workspace(c);
  const { picks, again } = await input(c);
  const ok = Array.isArray(picks) && picks.length <= 6000 && picks.every((p: any) => Number.isInteger(p?.seq) && typeof p?.appId === "string");
  if (!ok) return bad(c, "Choose up to 1,000 events.");
  return c.json(await ledger.replay(secret, picks, again === true));
});

app.post("/api/w/:token/close", async (c) => {
  const { ledger, secret } = workspace(c);
  const { seq, appId, closed } = await input(c);
  await ledger.setClosed(secret, Number(seq) || 0, String(appId), closed !== false);
  return c.json({ ok: true });
});

app.post("/api/w/:token/sources", async (c) => {
  const { ledger, secret } = workspace(c);
  const { kind, name } = await input(c);
  if (!["stripe", "shopify", "github", "other"].includes(kind) || !isText(name, 40)) return bad(c, "Give the service a name, up to 40 characters.");
  return c.json(await ledger.newSource(secret, kind as SourceKind, name.trim()), 201);
});

app.post("/api/w/:token/apps", async (c) => {
  const { ledger, secret } = workspace(c);
  const { name, url, sourceIds } = await input(c);
  if (!isText(name, 40)) return bad(c, "Give the app a name, up to 40 characters.");
  const problem = url ? urlProblem(String(url), c.env.ALLOWED_HOSTS) : null;
  if (problem) return bad(c, problem);
  await ledger.newApp(secret, name.trim(), url ? String(url) : null, isIdList(sourceIds) ? sourceIds : []);
  return c.json({ ok: true }, 201);
});

app.patch("/api/w/:token/apps/:appId", async (c) => {
  const { ledger, secret } = workspace(c);
  const { alertAfterMinutes, sourceIds } = await input(c);
  if (alertAfterMinutes !== undefined && ![1, 5, 15, 30].includes(alertAfterMinutes)) return bad(c, "Choose 1, 5, 15 or 30 minutes.");
  await ledger.updateApp(secret, c.req.param("appId"), { alertAfterMinutes, sourceIds: isIdList(sourceIds) ? sourceIds : undefined });
  return c.json({ ok: true });
});

app.delete("/api/w/:token/apps/:appId", async (c) => {
  const { ledger, secret } = workspace(c);
  await ledger.removeApp(secret, c.req.param("appId"));
  return c.json({ ok: true });
});

app.post("/api/w/:token/apps/:appId/probe", async (c) => {
  const { ledger, secret } = workspace(c);
  await ledger.probeNow(secret, c.req.param("appId"));
  return c.json({ ok: true });
});

app.put("/api/w/:token/apps/:appId/test-mode", async (c) => {
  const { ledger, secret } = workspace(c);
  const { mode, forMs } = await input(c);
  if (!["working", "failing", "slow", "refusing"].includes(mode)) return bad(c, "Unknown mode.");
  const duration = Number.isInteger(forMs) && forMs > 0 && forMs <= 3_600_000 ? forMs : null;
  await ledger.setTestMode(secret, c.req.param("appId"), mode as TestMode, duration);
  return c.json({ ok: true });
});

app.put("/api/w/:token/alert-url", async (c) => {
  const { ledger, secret } = workspace(c);
  const { url } = await input(c);
  if (url && urlProblem(String(url), ALERT_HOSTS)) return bad(c, "Paste a Slack or Discord webhook address. It starts with https://hooks.slack.com or https://discord.com.");
  await ledger.setAlertUrl(secret, url ? String(url) : null);
  return c.json({ ok: true });
});

app.post("/api/w/:token/reset", async (c) => {
  const { ledger, secret } = workspace(c);
  const { utcOffset, empty } = await input(c);
  await ledger.reset(secret, offset(utcOffset), empty === true);
  return c.json({ ok: true });
});

app.all("/api/*", (c) => bad(c, "No such address.", 404));
app.all("/in/*", (c) => c.json({ error: "Send events here with POST." }, 405));

export default app;
