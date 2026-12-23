import { describe, expect, it } from "vitest";
import { type Breaker, afterRestart, newBreaker, onAnswer, onCaughtUp, onFailure, startProbe } from "../src/worker/breaker";

const fail = (b: Breaker, times: number, now = 1_000) => {
  for (let i = 0; i < times; i++) b = onFailure(b, now + i, 1);
  return b;
};

describe("pausing an app", () => {
  it("waits for three failures in a row", () => {
    expect(fail(newBreaker(), 2).state).toBe("healthy");
    expect(fail(newBreaker(), 3)).toMatchObject({ state: "paused", firstFailureAt: 1_000, nextProbeAt: 6_002 });
  });

  it("starts the count again after any answer", () => {
    expect(fail(onAnswer(fail(newBreaker(), 2)), 2).state).toBe("healthy");
  });

  it("probes less often the longer it stays down, up to a minute", () => {
    let b = fail(newBreaker(), 3, 0);
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      b = onFailure(startProbe(b), 0, 1);
      waits.push(b.nextProbeAt!);
    }
    expect(waits).toEqual([10_000, 20_000, 30_000, 60_000, 60_000, 60_000]);
  });
});

describe("bringing it back", () => {
  it("goes paused, probing, recovering, healthy", () => {
    const probing = startProbe(fail(newBreaker(), 3));
    expect(probing.state).toBe("probing");
    const recovering = onAnswer(probing);
    expect(recovering).toMatchObject({ state: "recovering", failuresInARow: 0 });
    expect(onCaughtUp(recovering).state).toBe("healthy");
  });

  it("pauses again if the app relapses while refilling", () => {
    expect(fail(onAnswer(startProbe(fail(newBreaker(), 3))), 3).state).toBe("paused");
  });

  it("asks again at once if we restarted during a probe", () => {
    expect(afterRestart(startProbe(fail(newBreaker(), 3)), 99)).toMatchObject({ state: "paused", nextProbeAt: 99 });
  });
});
