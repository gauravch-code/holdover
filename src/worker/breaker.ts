import type { LaneState } from "../shared/types";

/**
 * The rules for pausing an app and bringing it back.
 *
 *   healthy --3 failures in a row--> paused --timer--> probing
 *      ^                               ^                  |
 *      |                               +--- no answer ----+
 *      +-- backlog empty -- recovering <---- answered ----+
 *
 * Everything here is pure, so the rules can be read and tested without a
 * database or a network. lane.ts stores the result and does the sending.
 */
export interface Breaker {
  state: LaneState;
  failuresInARow: number;
  firstFailureAt: number | null;
  /** Probes sent since the app was paused. Sets the wait before the next one. */
  probes: number;
  nextProbeAt: number | null;
}

export const FAILURES_BEFORE_PAUSE = 3;
const PROBE_WAITS_MS = [5_000, 10_000, 20_000, 30_000, 60_000];

export const newBreaker = (): Breaker => ({
  state: "healthy",
  failuresInARow: 0,
  firstFailureAt: null,
  probes: 0,
  nextProbeAt: null,
});

export function probeWait(probes: number, scale: number): number {
  return PROBE_WAITS_MS[Math.min(probes, PROBE_WAITS_MS.length - 1)]! * scale;
}

/** The app gave an answer, even if that answer was a refusal. It is up. */
export function onAnswer(b: Breaker): Breaker {
  const wasDown = b.state === "paused" || b.state === "probing";
  return { ...newBreaker(), state: wasDown ? "recovering" : b.state };
}

/** The app was unreachable, timed out or returned a server error. */
export function onFailure(b: Breaker, now: number, scale: number): Breaker {
  const next: Breaker = {
    ...b,
    failuresInARow: b.failuresInARow + 1,
    firstFailureAt: b.firstFailureAt ?? now,
  };
  if (b.state === "probing") {
    return { ...next, state: "paused", probes: b.probes + 1, nextProbeAt: now + probeWait(b.probes + 1, scale) };
  }
  if (b.state !== "paused" && next.failuresInARow >= FAILURES_BEFORE_PAUSE) {
    return { ...next, state: "paused", probes: 0, nextProbeAt: now + probeWait(0, scale) };
  }
  return next;
}

export function startProbe(b: Breaker): Breaker {
  return { ...b, state: "probing", nextProbeAt: null };
}

/** We restarted while a probe was out. Its result is lost, so ask again now. */
export function afterRestart(b: Breaker, now: number): Breaker {
  return b.state === "probing" ? { ...b, state: "paused", nextProbeAt: now } : b;
}

export function onCaughtUp(b: Breaker): Breaker {
  return b.state === "recovering" ? newBreaker() : b;
}
