import { describe, expect, it } from "vitest";
import { sample } from "../src/shared/samples";
import { describe as summarise } from "../src/worker/describe";
import { classify, keepHeaders, sign, urlProblem } from "../src/worker/outbound";

describe("what a status code means", () => {
  it.each([[200, "delivered"], [204, "delivered"], [302, "refused"], [400, "refused"], [422, "refused"],
    [408, "failed"], [429, "failed"], [500, "failed"], [503, "failed"]])("%i is %s", (status, meaning) => {
    expect(classify(status)).toBe(meaning);
  });
});

describe("where a public demo may send", () => {
  it.each(["http://a.com", "https://10.0.0.1/x", "https://localhost/x", "https://[::1]/", "https://db.internal/", "https://u:p@a.com/", "https://a.com:8080/", "nonsense"])(
    "refuses %s even when every host is allowed", (url) => expect(urlProblem(url, "*")).not.toBeNull());
  it("follows the allow list", () => {
    expect(urlProblem("https://x.ngrok.app/hook", "*.ngrok.app")).toBeNull();
    expect(urlProblem("https://evilngrok.app/hook", "*.ngrok.app")).not.toBeNull();
    expect(urlProblem("https://example.com/hook", "*.ngrok.app")).toContain("public demo");
  });
});

it("signs the way Standard Webhooks describes", async () => {
  const body = new TextEncoder().encode("{}").buffer as ArrayBuffer;
  const signature = await sign("secret", "evt_1", 1700000000, body);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("secret"), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const mac = Uint8Array.from(atob(signature.slice(3)), (ch) => ch.charCodeAt(0));
  expect(await crypto.subtle.verify("HMAC", key, mac, new TextEncoder().encode("evt_1.1700000000.{}"))).toBe(true);
});

it("passes on the sender's headers but not the hop's", () => {
  const kept = keepHeaders(new Headers({ "stripe-signature": "t=1", host: "x", "cf-ray": "y", cookie: "z", "content-type": "a/b" }));
  expect(Object.keys(kept).sort()).toEqual(["content-type", "stripe-signature"]);
});

describe("summaries", () => {
  it.each(["stripe", "shopify", "github"] as const)("reads the sender's ID from a %s event", (kind) => {
    const s = sample(kind);
    expect(summarise(kind, new Headers(s.headers), s.body).providerId).toBeTruthy();
  });
  it.each(["", "not json", "null", "[]", '{"data":null}', '{"data":{"object":7}}'])("never throws on %j", (body) => {
    for (const kind of ["stripe", "shopify", "github", "other"] as const) {
      expect(summarise(kind, new Headers(), body).title).toBeTruthy();
    }
  });
});
