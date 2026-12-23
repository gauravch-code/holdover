import type { EventSummary, SourceKind } from "../shared/types";

type Described = Pick<EventSummary, "type" | "title" | "customer" | "amount" | "currency"> & {
  /** The sender's own ID for the event. Used to spot the sender sending it twice. */
  providerId: string | null;
};

const text = (value: unknown): string | null => (typeof value === "string" && value ? value.slice(0, 200) : null);
const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP"]);

/**
 * Pull out what a person needs to recognise an event: what happened, to whom
 * and for how much. Payloads are untrusted, so anything unexpected falls back
 * to a plain label and never blocks the event from being stored.
 */
export function describe(kind: SourceKind, headers: Headers, body: string): Described {
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    json = null;
  }
  const plain: Described = { type: "event", title: "Event", customer: null, amount: null, currency: null, providerId: null };

  switch (kind) {
    case "stripe": {
      const object = json?.data?.object;
      const type = text(json?.type) ?? "event";
      const names: Record<string, string> = {
        "payment_intent.succeeded": "Payment",
        "payment_intent.payment_failed": "Failed payment",
        "charge.refunded": "Refund",
      };
      const amount = object?.amount_refunded || object?.amount;
      return {
        type,
        title: names[type] ?? type,
        customer: text(object?.billing_details?.name) ?? text(object?.shipping?.name) ?? text(object?.receipt_email),
        amount: Number.isInteger(amount) ? amount : null,
        currency: text(object?.currency)?.toUpperCase() ?? null,
        providerId: text(json?.id),
      };
    }
    case "shopify": {
      const type = text(headers.get("x-shopify-topic")) ?? "event";
      const names: Record<string, string> = {
        "orders/create": "New order", "orders/updated": "Order changed", "orders/cancelled": "Order cancelled",
      };
      const currency = text(json?.currency)?.toUpperCase() ?? null;
      const total = Number.parseFloat(json?.total_price);
      const customer = [json?.customer?.first_name, json?.customer?.last_name].filter(Boolean).join(" ");
      return {
        type,
        title: [names[type] ?? type, text(json?.name)].filter(Boolean).join(" "),
        customer: text(customer) ?? text(json?.email),
        amount: Number.isFinite(total) ? Math.round(total * (ZERO_DECIMAL.has(currency ?? "") ? 1 : 100)) : null,
        currency,
        providerId: text(headers.get("x-shopify-webhook-id")),
      };
    }
    case "github": {
      const type = text(headers.get("x-github-event")) ?? "event";
      const repo = text(json?.repository?.name);
      const names: Record<string, string> = { push: "Push", deployment_status: "Deploy", release: "Release" };
      return {
        ...plain,
        type,
        title: [names[type] ?? type, repo && `to ${repo}`].filter(Boolean).join(" "),
        customer: null,
        providerId: text(headers.get("x-github-delivery")),
      };
    }
    default:
      return { ...plain, type: text(json?.type) ?? plain.type, title: text(json?.type) ?? plain.title, providerId: text(headers.get("webhook-id")) };
  }
}
