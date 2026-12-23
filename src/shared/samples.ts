import type { SourceKind } from "./types";

/** Made-up events in the shape each service really sends. No real people. */
export interface Sample {
  headers: Record<string, string>;
  body: string;
}

const PEOPLE = [
  ["Asha", "Menon"], ["Tomás", "Rivera"], ["Wen", "Li"], ["Ingrid", "Solberg"], ["Kwame", "Boateng"],
  ["Noor", "Haddad"], ["Callum", "Reid"], ["Yuki", "Tanabe"], ["Mariana", "Costa-Figueiredo"], ["Dev", "Patel"],
  ["Lotte", "de Vries"], ["Samuel", "Okonkwo"], ["Freya", "Lindqvist"], ["Imran", "Qureshi"], ["Chloé", "Marchetti"],
  ["Bartholomew", "Featherstonehaugh-Smythe"], ["Ana", "Popescu"], ["Jonah", "Weiss"], ["Priya", "Raman"], ["Olu", "Adeyemi"],
] as const;

const PRODUCTS = [
  ["Stoneware mug, slate", "MUG-SLT-01", 1800], ["Linen apron", "APR-LIN-02", 4200], ["Walnut serving board", "BRD-WAL-01", 6400],
  ["Beeswax candle, set of 3", "CND-BWX-03", 2700], ["Enamel colander", "COL-ENM-01", 3500], ["Wool blanket, moss", "BLK-WOL-04", 11200],
  ["Brass measuring spoons", "SPN-BRS-01", 2400], ["Glass storage jar, 1.5 l", "JAR-GLS-15", 1600],
] as const;

const id = (length = 24) =>
  [...crypto.getRandomValues(new Uint8Array(length))].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const email = (first: string, last: string) =>
  `${first}.${last}@example.com`.normalize("NFD").replace(/[\u0300-\u036f\s]/g, "").toLowerCase();

let orderNumber = 4100 + Math.floor(Math.random() * 300);

function basket(size = 1 + Math.floor(Math.random() * 3)) {
  const items = Array.from({ length: size }, () => {
    const [title, sku, price] = pick(PRODUCTS);
    return { title, sku, quantity: 1 + Math.floor(Math.random() * 2), price };
  });
  return { items, total: items.reduce((sum, i) => sum + i.price * i.quantity, 0) };
}

function stripe(at: number): Sample {
  const [first, last] = pick(PEOPLE);
  const { total } = basket();
  const type = Math.random() < 0.86 ? "payment_intent.succeeded" : "charge.refunded";
  const refund = type === "charge.refunded";
  return {
    headers: { "content-type": "application/json; charset=utf-8", "user-agent": "Stripe/1.0 (sample)" },
    body: pretty({
      id: `evt_${id()}`,
      object: "event",
      type,
      created: Math.floor(at / 1000),
      livemode: false,
      data: {
        object: {
          id: `${refund ? "ch" : "pi"}_${id()}`,
          object: refund ? "charge" : "payment_intent",
          amount: total,
          ...(refund ? { amount_refunded: total } : {}),
          currency: "gbp",
          receipt_email: email(first, last),
          billing_details: { name: `${first} ${last}` },
          metadata: { order: `#${orderNumber}` },
          status: "succeeded",
        },
      },
    }),
  };
}

function shopify(at: number): Sample {
  const [first, last] = pick(PEOPLE);
  const topic = pick(["orders/create", "orders/create", "orders/create", "orders/updated", "orders/cancelled"]);
  // Now and then a very large order, because real payloads aren't tidy.
  const { items, total } = basket(Math.random() < 0.06 ? 48 : undefined);
  const name = `#${++orderNumber}`;
  return {
    headers: {
      "content-type": "application/json", "x-shopify-topic": topic, "x-shopify-webhook-id": crypto.randomUUID(),
      "x-shopify-shop-domain": "fern-and-kiln.example.com",
    },
    // Shopify sends it all on one line.
    body: JSON.stringify({
      id: 5_900_000_000_000 + orderNumber,
      name,
      created_at: new Date(at).toISOString(),
      currency: "GBP",
      total_price: (total / 100).toFixed(2),
      email: email(first, last),
      customer: { first_name: first, last_name: last },
      financial_status: "paid",
      line_items: items.map((i) => ({ ...i, price: (i.price / 100).toFixed(2) })),
      note: Math.random() < 0.15 ? "Please leave with the neighbour at no. 12 — the bell doesn’t work 🙂" : null,
    }),
  };
}

function github(at: number): Sample {
  const event = pick(["push", "deployment_status", "deployment_status"]);
  return {
    headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": crypto.randomUUID() },
    body: pretty({
      ...(event === "push"
        ? { ref: "refs/heads/main", commits: [{ id: id(40), message: pick(["Fix stock count on bundles", "Bump image sizes", "Tidy checkout copy"]) }] }
        : { deployment_status: { state: "success", environment: "production" } }),
      repository: { name: "storefront", full_name: "fern-and-kiln/storefront" },
      sender: { login: pick(["riya-sample", "marcus-sample", "elin-sample"]) },
      timestamp: new Date(at).toISOString(),
    }),
  };
}

export function sample(kind: SourceKind, at = Date.now()): Sample {
  switch (kind) {
    case "stripe": return stripe(at);
    case "shopify": return shopify(at);
    case "github": return github(at);
    case "other": return { headers: { "content-type": "application/json", "webhook-id": crypto.randomUUID() }, body: pretty({ type: "sample.event", at }) };
  }
}
