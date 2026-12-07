import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import {
  ConnectionBanner,
  UNAUTHORIZED_MESSAGE,
  classifyOutage,
  newLoadControl,
  followPath,
  releaseResource,
  resetConnection,
  retryDelayMs,
  runLoad,
} from "./connection";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-02T10:00:00Z"));
  resetConnection();
});
afterEach(() => vi.useRealTimers());

const banner = () =>
  renderToStaticMarkup(<ConnectionBanner />).replaceAll("&#x27;", "'");

/** A page's poller: `poll` is a reload; a failed load retries by itself. */
function poller(responses: Array<() => Promise<string>>) {
  const control = newLoadControl();
  const seen = { data: null as string | null, failures: [] as unknown[] };
  let calls = 0;
  let stop = () => {};
  const poll = () => {
    stop();
    stop = runLoad(
      control,
      "page",
      () => responses[Math.min(calls++, responses.length - 1)](),
      {
        ok: (value) => (seen.data = value),
        fail: (cause) => seen.failures.push(cause),
        outage: () => undefined,
        retry: poll,
      },
    );
  };
  poll();
  return { seen, calls: () => calls, stop: () => stop(), poll, control };
}

const down = () => Promise.reject(new TypeError("fetch failed"));
const up = (value: string) => () => Promise.resolve(value);

describe("reconnecting to a restarted server", () => {
  it("classifies what a restart looks like", () => {
    expect(classifyOutage(new TypeError("fetch failed"))).toBe("down");
    expect(classifyOutage(new ApiError("x", 502))).toBe("down");
    expect(classifyOutage(new ApiError("x", 500))).toBe("down");
    expect(classifyOutage(new ApiError("x", 401))).toBe("unauthorized");
    expect(classifyOutage(new ApiError("x", 404))).toBeNull();
    expect(classifyOutage(new ApiError("x", 400))).toBeNull();
    expect(classifyOutage(new DOMException("a", "AbortError"))).toBeNull();
  });

  it("backs off 1s, 2s, 4s, 8s and stops growing at 15s; a refused key waits 15s", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((n) => retryDelayMs("down", n))).toEqual([
      1000, 2000, 4000, 8000, 15000, 15000, 15000,
    ]);
    expect(retryDelayMs("unauthorized", 0)).toBe(15000);
  });

  it("keeps the data, says it is reconnecting with the last update time, and recovers silently", async () => {
    const p = poller([up("board one"), down, down, up("board two")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.seen.data).toBe("board one");
    expect(banner()).toBe("");

    p.poll(); // the page's own timer fires and the server is gone
    await vi.advanceTimersByTimeAsync(0);
    expect(p.seen.data).toBe("board one"); // last data stays
    expect(p.seen.failures).toEqual([]);
    expect(banner()).toContain("Reconnecting");
    expect(banner()).toContain("Last updated");
    expect(p.calls()).toBe(2);

    await vi.advanceTimersByTimeAsync(999);
    expect(p.calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1); // after 1s: fails again
    expect(p.calls()).toBe(3);
    await vi.advanceTimersByTimeAsync(1999);
    expect(p.calls()).toBe(3);
    await vi.advanceTimersByTimeAsync(1); // after 2 more: the server is back
    expect(p.calls()).toBe(4);
    expect(p.seen.data).toBe("board two");
    expect(banner()).toBe("");
    expect(p.control).toMatchObject({ attempts: 0, outage: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.calls()).toBe(4);
  });

  it("treats a 5xx like a missing server", async () => {
    const p = poller([() => Promise.reject(new ApiError("x", 503)), up("ok")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(banner()).toContain("Reconnecting");
    await vi.advanceTimersByTimeAsync(1000);
    expect(p.seen.data).toBe("ok");
    expect(banner()).toBe("");
  });

  it("shows one clear message on 401, retries every 15s and recovers when the key works again", async () => {
    const refused = () => Promise.reject(new ApiError("nope", 401));
    const p = poller([refused, refused, up("back")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.seen.failures).toEqual([]);
    expect(banner()).toContain(UNAUTHORIZED_MESSAGE);
    expect(banner()).not.toContain("Reconnecting");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(p.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.calls()).toBe(2);
    expect(banner()).toContain(UNAUTHORIZED_MESSAGE);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(p.seen.data).toBe("back");
    expect(banner()).toBe("");
  });

  it("hands a real refusal (a 400) to the page instead of retrying", async () => {
    const p = poller([() => Promise.reject(new ApiError("bad", 400)), up("x")]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(p.seen.failures).toHaveLength(1);
    expect(p.calls()).toBe(1);
    expect(banner()).toBe("");
  });

  it("stops retrying when the page goes away", async () => {
    const p = poller([down, up("x")]);
    await vi.advanceTimersByTimeAsync(0);
    p.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.calls()).toBe(1);
  });

  it("a page switched off while the server is away takes its outage and its backoff with it", async () => {
    const page = poller([down]);
    await vi.advanceTimersByTimeAsync(0);
    expect(banner()).toContain("Reconnecting");
    expect(page.control.outage).toBe("down");
    // The page goes inactive: its retry is cancelled and it is released.
    page.stop();
    releaseResource(page.control, "page");
    expect(banner()).toBe("");
    expect(page.control).toEqual(newLoadControl());
  });

  it("the path-change rule used by the resource hook: a switched-off or changed path releases, a retry keeps", async () => {
    const page = poller([down]);
    await vi.advanceTimersByTimeAsync(0);
    expect(banner()).toContain("Reconnecting");
    // The same path again (a retry render) keeps the outage.
    expect(followPath("/a", "/a", page.control, "page")).toBe("/a");
    expect(page.control.outage).toBe("down");
    expect(banner()).toContain("Reconnecting");
    // The path switches to null: the outage and backoff go.
    page.stop();
    expect(followPath("/a", null, page.control, "page")).toBeNull();
    expect(banner()).toBe("");
    expect(page.control).toEqual(newLoadControl());
  });

  it("a changed path releases the old resource too", async () => {
    const page = poller([down]);
    await vi.advanceTimersByTimeAsync(0);
    page.stop();
    expect(followPath("/a", "/b", page.control, "page")).toBe("/b");
    expect(banner()).toBe("");
    expect(page.control).toEqual(newLoadControl());
  });
});
