import { sample } from "../shared/samples";
import type { Source } from "../shared/types";
import type { Store } from "./store";

/** The public address a service posts to. It never reveals the workspace link. */
export const addressOf = (store: Store, source: Source) => `/in/${store.token.slice(0, 10)}/${source.key}`;

/** Sends one made-up event the way the real service would. Null if it wasn't accepted. */
export async function sendSample(store: Store, source: Source): Promise<number | null> {
  const { headers, body } = sample(source.kind);
  try {
    const response = await fetch(addressOf(store, source), { method: "POST", headers, body });
    return response.ok ? ((await response.json()) as { seq: number }).seq : null;
  } catch {
    return null;
  }
}
