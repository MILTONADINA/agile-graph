import { describe, expect, it } from "vitest";
import {
  ANOMALY_LOG_CHANGED,
  AnomalyBoundError,
  reduceAnomalyLogs,
  type FileIdentity,
} from "../src/mission/anomaly-log.js";

const at = "2026-12-03T10:00:00.000Z";
const anomaly = (n: number) =>
  JSON.stringify({
    id: `a${n}`,
    class: "orchestrator",
    what: "w",
    next: "n",
    at,
  });
const answer = (n: number) =>
  JSON.stringify({ anomaly: `a${n}`, note: "ok", at });
const identity = (size: number, ino = 1): FileIdentity => ({
  dev: 1,
  ino,
  size,
  mtimeMs: size,
});

/** Files whose content and identity can change between reads. */
function logs(initial: { anomalies: string[]; answers: string[] }) {
  const state = {
    anomalies: initial.anomalies,
    answers: initial.answers,
    opens: { anomalies: 0, answers: 0 },
    onOpen: (_which: "anomalies" | "answers", _count: number) => {},
  };
  const open = async (which: "anomalies" | "answers") => {
    state.opens[which]++;
    state.onOpen(which, state.opens[which]);
    const lines = [...state[which]];
    return (async function* () {
      yield* lines;
    })();
  };
  const identify = async (which: "anomalies" | "answers") =>
    identity(state[which].join("\n").length, 1);
  return { state, open, identify };
}

describe("the anomaly reducer's consistency", () => {
  it("reads a stable pair of files in three passes without retrying", async () => {
    const { state, open, identify } = logs({
      anomalies: [anomaly(1), anomaly(2)],
      answers: [answer(1)],
    });
    const reduced = await reduceAnomalyLogs(open, identify);
    expect(reduced.anomalies.map((a) => a.id)).toEqual(["a1", "a2"]);
    expect(state.opens).toEqual({ anomalies: 1, answers: 2 });
  });
  it("retries once from the start when a file changed meanwhile and reports the newer state", async () => {
    const many = Array.from({ length: 250 }, (_, i) => i + 1);
    const { state, open, identify } = logs({
      anomalies: many.map(anomaly),
      answers: many.map(answer),
    });
    // Truncated between pass 2 and pass 3 of the first attempt only.
    state.onOpen = (which, count) => {
      if (which === "answers" && count === 2) state.answers = [];
    };
    const reduced = await reduceAnomalyLogs(open, identify);
    // The retry saw the truncated answers consistently: all 250 are unanswered.
    expect(reduced.anomalies).toHaveLength(250);
    expect(reduced.answers).toEqual([]);
  });
  it("fails the source when the files change again during the retry", async () => {
    const { state, open, identify } = logs({
      anomalies: [anomaly(1)],
      answers: [answer(1)],
    });
    let flips = 0;
    state.onOpen = (which) => {
      if (which === "answers")
        state.answers = [...state.answers, answer(++flips + 10)];
    };
    const failure = await reduceAnomalyLogs(open, identify).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AnomalyBoundError);
    expect((failure as Error).message).toBe(ANOMALY_LOG_CHANGED);
    expect(ANOMALY_LOG_CHANGED).toBe(
      "anomaly log changed while it was being read",
    );
  });
});
