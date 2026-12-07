import { useSyncExternalStore } from "react";
import { ApiError } from "./api";

/** Why a request failed in a way that retrying can fix. */
export type Outage = "down" | "unauthorized";

export const RETRY_FIRST_MS = 1000;
export const RETRY_MAX_MS = 15_000;

export const UNAUTHORIZED_MESSAGE =
  "This tab's key is no longer valid. Open the board link from the server log or board.sh.";

/**
 * A failure the page should ride out: the server is unreachable (network
 * error) or answering 5xx, or the tab's key was refused (401). Anything else
 * (a 4xx refusal, an aborted request) is a real error for the caller.
 */
export function classifyOutage(cause: unknown): Outage | null {
  if (cause instanceof ApiError) {
    if (cause.status === 401) return "unauthorized";
    return cause.status >= 500 ? "down" : null;
  }
  if (cause instanceof Error && cause.name === "AbortError") return null;
  return cause instanceof TypeError ? "down" : null;
}

/** 1s, 2s, 4s ... up to 15s; a refused key is retried every 15s. */
export function retryDelayMs(outage: Outage, attempt: number): number {
  if (outage === "unauthorized") return RETRY_MAX_MS;
  return Math.min(RETRY_FIRST_MS * 2 ** attempt, RETRY_MAX_MS);
}

export type ConnectionState = {
  outage: Outage | null;
  /** When any request last succeeded, in ms since the epoch; null before the first. */
  lastOk: number | null;
};

const failing = new Map<string, Outage>();
let lastOk: number | null = null;
let snapshot: ConnectionState = { outage: null, lastOk: null };
const listeners = new Set<() => void>();

function publish() {
  const outage = [...failing.values()].includes("unauthorized")
    ? "unauthorized"
    : failing.size > 0
      ? "down"
      : null;
  if (outage === snapshot.outage && lastOk === snapshot.lastOk) return;
  snapshot = { outage, lastOk };
  for (const listener of listeners) listener();
}

export function reportOutage(source: string, outage: Outage) {
  failing.set(source, outage);
  publish();
}

export function reportOk(source: string) {
  failing.delete(source);
  lastOk = Date.now();
  publish();
}

/** A resource that went away says nothing more about the server. */
export function forgetSource(source: string) {
  if (failing.delete(source)) publish();
}

export function resetConnection() {
  failing.clear();
  lastOk = null;
  publish();
}

export function useConnection(): ConnectionState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => snapshot,
  );
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** A small status line while the server is away; nothing when all is well. */
export function ConnectionBanner() {
  const { outage, lastOk: seen } = useConnection();
  if (!outage) return null;
  return (
    <div
      className={`connection-banner ${outage}`}
      role="status"
      aria-live="polite"
    >
      {outage === "unauthorized"
        ? UNAUTHORIZED_MESSAGE
        : `Reconnecting…${seen === null ? "" : ` Last updated ${clock(seen)}.`}`}
    </div>
  );
}

/** What a resource remembers between loads. */
export type LoadControl = { attempts: number; outage: Outage | null };

export const newLoadControl = (): LoadControl => ({
  attempts: 0,
  outage: null,
});

/**
 * A resource that is switched off, or now names another thing, leaves its old
 * outage behind: the banner forgets it and the next load starts its backoff
 * over. Retries of the same resource never call this.
 */
export function releaseResource(control: LoadControl, source: string) {
  control.attempts = 0;
  control.outage = null;
  forgetSource(source);
}

/**
 * The path a resource has loaded, after this render's `path`: when it changed
 * (including to null) the old resource is released, so its outage and backoff
 * are forgotten; a retry of the same path keeps both. Returns the new loaded path.
 */
export function followPath(
  loaded: string | null,
  path: string | null,
  control: LoadControl,
  source: string,
): string | null {
  if (loaded !== path) releaseResource(control, source);
  return path;
}

/**
 * One load of a resource, riding out an outage: on success the outage ends and
 * the data goes to `ok`; on a network error, a 5xx or a 401 the last data is
 * left alone (`outage` is told) and `retry` is called after the backoff;
 * any other failure goes to `fail`. Returns the cleanup that cancels it.
 */
export function runLoad<T>(
  control: LoadControl,
  source: string,
  load: (signal: AbortSignal) => Promise<T>,
  on: {
    ok: (value: T) => void;
    fail: (cause: unknown) => void;
    outage: () => void;
    retry: () => void;
  },
): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  load(controller.signal).then(
    (value) => {
      if (controller.signal.aborted) return;
      control.attempts = 0;
      control.outage = null;
      reportOk(source);
      on.ok(value);
    },
    (cause) => {
      if (controller.signal.aborted) return;
      const kind = classifyOutage(cause);
      if (!kind) return on.fail(cause);
      control.outage = kind;
      reportOutage(source, kind);
      on.outage();
      timer = setTimeout(on.retry, retryDelayMs(kind, control.attempts++));
    },
  );
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
