import type { AttemptOutcome } from "../shared/types";

/** Headers that describe the hop from the sender to us, not the event. */
const HOP_HEADERS = /^(host|connection|content-length|transfer-encoding|accept-encoding|cookie|authorization|cf-.*|x-forwarded-.*|x-real-ip|cdn-loop)$/i;

export function keepHeaders(headers: Headers): Record<string, string> {
  return Object.fromEntries([...headers].filter(([name]) => !HOP_HEADERS.test(name)));
}

/**
 * Decide what an HTTP status means for the event.
 * "refused" means the app is up and rejected this event, so sending the same
 * bytes again won't help. "failed" means the app itself is in trouble.
 */
export function classify(status: number): Extract<AttemptOutcome, "delivered" | "refused" | "failed"> {
  if (status >= 200 && status < 300) return "delivered";
  if (status === 408 || status === 429 || status >= 500) return "failed";
  return "refused";
}

/** Returns a plain-language problem, or null if the address is allowed. */
export function urlProblem(raw: string, allowedHosts: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "That isn't a full web address. It should start with https://";
  }
  if (url.protocol !== "https:") return "The address must start with https://";
  if (url.username || url.password) return "Remove the username and password from the address.";
  if (url.port && url.port !== "443") return "Only the standard https port is allowed.";
  const host = url.hostname.toLowerCase();
  const isPublicName = /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) && !/\.(local|internal|localhost|test)$/.test(host);
  if (!isPublicName) return "Use a public hostname, not an IP address or an internal name.";

  const patterns = allowedHosts.split(",").map((p) => p.trim()).filter(Boolean);
  const allowed = patterns.some((p) => p === "*" || p === host || (p.startsWith("*.") && host.endsWith(p.slice(1))));
  if (allowed) return null;
  return `This public demo can only send to ${patterns.join(", ")}. That stops it being used to flood other people's sites.`;
}

/** Signs a delivery the way standardwebhooks.com describes. */
export async function sign(secret: string, id: string, timestamp: number, body: ArrayBuffer): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const prefix = encoder.encode(`${id}.${timestamp}.`);
  const message = new Uint8Array(prefix.length + body.byteLength);
  message.set(prefix);
  message.set(new Uint8Array(body), prefix.length);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

/** Reads at most `limit` bytes of a response, so a huge reply can't hurt us. */
export async function readSnippet(response: Response, limit = 600): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (text.length < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return text.slice(0, limit);
}
