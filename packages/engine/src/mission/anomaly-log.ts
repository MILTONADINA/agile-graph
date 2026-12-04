import { z } from "zod";
import type { Anomaly } from "./types.js";

/** The one anomaly identifier: `a-<base36 ms>-<8 hex>`, or the legacy `a<digits>`. */
export const ANOMALY_ID = /^(?:a-[0-9a-z]{1,13}-[0-9a-f]{8}|a[0-9]{1,15})$/;
export const isAnomalyId = (value: unknown): value is string =>
  typeof value === "string" && ANOMALY_ID.test(value);

/** The largest anomalies or answers log that is evaluated in full. */
export const MAX_ANOMALY_LOG_BYTES = 64 * 1024 * 1024;
/** Unanswered anomalies kept; more than this fails closed. */
export const MAX_OUTSTANDING = 5000;
/** Answered anomalies kept for display. */
export const ANSWERED_KEPT = 200;
export const ANOMALY_LOG_TOO_LARGE =
  "anomaly log is too large to evaluate; archive answered entries";

const text = z.string();
const timestamp = text.refine(
  (value) => Number.isFinite(Date.parse(value)),
  "Invalid timestamp",
);
export const anomalyLineSchema = z.object({
  id: z.string().refine(isAnomalyId, "Invalid anomaly id"),
  class: z.enum(["orchestrator", "needs-owner"]),
  what: text,
  next: text,
  at: timestamp,
  escalates: z.string().refine(isAnomalyId, "Invalid anomaly id").optional(),
});
export const answerLineSchema = z.object({
  anomaly: text,
  note: text,
  at: timestamp,
  /** An acknowledgement: the owner has seen the item. It never closes it. */
  ack: z.boolean().optional(),
});

export interface Answer {
  anomaly: string;
  note: string;
  at: string;
  ack?: boolean;
}

/** A failure reading one of the two logs; names which. */
export class AnomalyLogError extends Error {
  constructor(
    readonly which: "anomalies" | "answers",
    readonly failure: unknown,
  ) {
    super(`${which} log unreadable`);
  }
}
/** A bound was exceeded: the logs cannot be evaluated in full. */
export class AnomalyBoundError extends Error {}

export interface Reduced {
  /** Every unanswered anomaly and the last answered ones, in file order. */
  anomalies: Anomaly[];
  /** The first answer of each kept answered anomaly. */
  answers: Answer[];
  /** The first acknowledgement of each outstanding anomaly. */
  acks: Answer[];
  /** Lines that were not valid evidence: bad JSON or shape, a bad or repeated id. */
  malformed: number;
}

/** What identifies one generation of a log file. */
export interface FileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}
const sameFile = (a: FileIdentity | null, b: FileIdentity | null): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs);
export const ANOMALY_LOG_CHANGED =
  "anomaly log changed while it was being read";

/** A source of lines; null when the log is not there. */
export type LineSource = AsyncIterable<string> | null;

async function* guarded(
  which: "anomalies" | "answers",
  lines: AsyncIterable<string>,
): AsyncGenerator<string> {
  try {
    yield* lines;
  } catch (error) {
    if (error instanceof AnomalyBoundError) throw error;
    throw new AnomalyLogError(which, error);
  }
}

/**
 * Reduce the whole anomalies and answers logs to outstanding state by
 * streaming, line by line. Memory is bounded by the unanswered set (at most
 * 5,000), 200 answered anomalies and the ids themselves (the logs are capped
 * at 64 MiB by the line source). An unanswered anomaly never drops out of view
 * however many answered ones follow it; past the bound it fails closed (throws
 * `AnomalyBoundError`) instead of dropping any.
 *
 * `open` is called once per pass and must give a fresh line source each time.
 */
export async function reduceAnomalyLogs(
  open: (which: "anomalies" | "answers") => Promise<LineSource>,
  /** The identity of each file now, or null when absent; enables the consistency check. */
  identify?: (which: "anomalies" | "answers") => Promise<FileIdentity | null>,
): Promise<Reduced> {
  const one = async (which: "anomalies" | "answers") => {
    try {
      return await identify!(which);
    } catch (error) {
      throw new AnomalyLogError(which, error);
    }
  };
  const both = async () =>
    identify ? ([await one("anomalies"), await one("answers")] as const) : null;
  // The three passes must read one generation of both files: if either file
  // changed meanwhile, start again once; a second change fails the source.
  for (let attempt = 0; ; attempt++) {
    const before = await both();
    const reduced = await reducePasses(open);
    const after = await both();
    if (
      !before ||
      !after ||
      (sameFile(before[0], after[0]) && sameFile(before[1], after[1]))
    )
      return reduced;
    if (attempt >= 1) throw new AnomalyBoundError(ANOMALY_LOG_CHANGED);
  }
}

async function reducePasses(
  open: (which: "anomalies" | "answers") => Promise<LineSource>,
): Promise<Reduced> {
  let malformed = 0;
  const lines = async (which: "anomalies" | "answers") => {
    try {
      const source = await open(which);
      return source ? guarded(which, source) : null;
    } catch (error) {
      if (error instanceof AnomalyBoundError) throw error;
      throw new AnomalyLogError(which, error);
    }
  };
  const parse = <T>(schema: z.ZodType<T>, line: string): T | null => {
    try {
      return schema.parse(JSON.parse(line));
    } catch {
      return null;
    }
  };

  // Pass 1: which anomalies have an answer.
  const answered = new Set<string>();
  const acked = new Map<string, Answer>();
  const answerLines = await lines("answers");
  if (answerLines)
    for await (const line of answerLines) {
      if (!line.trim()) continue;
      const answer = parse(answerLineSchema, line);
      if (!answer) malformed++;
      else if (answer.ack === true) {
        // An acknowledgement records that the item was seen; it closes nothing.
        if (!acked.has(answer.anomaly) && acked.size < MAX_OUTSTANDING * 2)
          acked.set(answer.anomaly, answer);
      } else answered.add(answer.anomaly);
    }

  // Pass 2: the anomalies; keep the unanswered ones and the last answered.
  const seen = new Set<string>();
  const escalatedBy = new Map<string, string>();
  const outstanding = new Map<string, { index: number; anomaly: Anomaly }>();
  const recent: { index: number; anomaly: Anomaly }[] = [];
  let index = 0;
  const anomalyLines = await lines("anomalies");
  if (anomalyLines)
    for await (const line of anomalyLines) {
      if (!line.trim()) continue;
      const anomaly = parse(anomalyLineSchema, line);
      if (!anomaly || seen.has(anomaly.id)) {
        malformed++;
        continue;
      }
      seen.add(anomaly.id);
      if (anomaly.escalates && anomaly.class === "orchestrator")
        escalatedBy.set(anomaly.escalates, anomaly.id);
      const entry = { index: index++, anomaly: anomaly as Anomaly };
      if (answered.has(anomaly.id)) {
        recent.push(entry);
        if (recent.length > ANSWERED_KEPT) recent.shift();
      } else {
        outstanding.set(anomaly.id, entry);
        if (outstanding.size > MAX_OUTSTANDING)
          throw new AnomalyBoundError(ANOMALY_LOG_TOO_LARGE);
      }
    }

  // An escalated anomaly is closed as superseded by the one that replaces it.
  for (const entry of [...outstanding.values(), ...recent]) {
    const by = escalatedBy.get(entry.anomaly.id);
    // Only a needs-owner anomaly can be closed this way.
    if (by && entry.anomaly.class === "needs-owner")
      entry.anomaly = { ...entry.anomaly, supersededBy: by };
  }
  const kept = [...outstanding.values(), ...recent].sort(
    (a, b) => a.index - b.index,
  );
  // Pass 3: the first answer of each kept answered anomaly, for display.
  const wanted = new Set(recent.map((entry) => entry.anomaly.id));
  const answers = new Map<string, Answer>();
  if (wanted.size) {
    const again = await lines("answers");
    if (again)
      for await (const line of again) {
        if (!line.trim()) continue;
        const answer = parse(answerLineSchema, line);
        if (
          answer &&
          answer.ack !== true &&
          wanted.has(answer.anomaly) &&
          !answers.has(answer.anomaly)
        )
          answers.set(answer.anomaly, answer);
      }
  }
  return {
    anomalies: kept.map((entry) => entry.anomaly),
    answers: [...answers.values()],
    acks: [...acked.values()].filter((entry) => outstanding.has(entry.anomaly)),
    malformed,
  };
}
