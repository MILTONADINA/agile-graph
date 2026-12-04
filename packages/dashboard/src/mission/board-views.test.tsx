import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MissionHeadlineText, MissionPanel } from "../MissionPage";
import type { MissionBoard } from "../types";
import { missionHeadline, type MissionTab } from "../view-model";
import { boxText, statusesInUse } from "./arch-model";
import { fullBoard } from "./fixture";
import { depthBoard } from "./fixture-board";
import {
  badgeText,
  jobBadges,
  mapGraph,
  nodeFact,
  wrapLabel,
} from "./map-model";
import { normalizeNext, visibleNext } from "./next-model";
import { NO_SCOPE } from "./scope";

const panel = (tab: MissionTab, board: MissionBoard = depthBoard, query = "") =>
  renderToStaticMarkup(
    <MissionPanel board={board} tab={tab} level="plain" query={query} />,
  );

describe("header sentence", () => {
  const headline = missionHeadline(depthBoard);
  const html = renderToStaticMarkup(
    <MissionHeadlineText headline={headline} />,
  );
  it("is the heading and names what is running and what is red", () => {
    expect(html.startsWith('<h1 class="mission-headline">')).toBe(true);
    expect(html).toContain("60% of the way to launch");
    expect(html).toContain("target 2027-06-01");
    expect(html).toContain("1 of 2 launch conditions are met.");
    expect(html).toContain("1 job is working now.");
    expect(html).toContain(
      "2 red self-checks: no watcher is running and #7: unit tests failing",
    );
  });
  it("counts the red self-checks from the list it names", () => {
    expect(headline.red).toContain("2 red self-checks");
    expect(missionHeadline(fullBoard).red).toBe(
      "1 red self-check: no watcher is running.",
    );
  });
  it("names at most three red checks and counts the rest", () => {
    const many = {
      ...depthBoard,
      headline: { ...depthBoard.headline, redChecks: 5 },
      checks: Array.from({ length: 5 }, (_, i) => ({
        ...depthBoard.checks[0]!,
        id: `c${i}`,
        title: `Check ${i}`,
        detail: `problem ${i}`,
        status: "red" as const,
      })),
    };
    expect(missionHeadline(many).red).toBe(
      "5 red self-checks: problem 0, problem 1, problem 2 and 2 more.",
    );
  });
  it("names a red check by its cause, else its detail, never its title", () => {
    const check = (extra: object) => ({
      ...depthBoard.checks[0]!,
      title: "A passing-sounding title",
      status: "red" as const,
      ...extra,
    });
    const line = (checks: object[]) =>
      missionHeadline({ ...depthBoard, checks: checks as never }).red;
    const withCause = line([
      check({ cause: "the watcher crashed", detail: "other words" }),
    ]);
    expect(withCause).toBe("1 red self-check: the watcher crashed.");
    expect(
      line([check({ cause: undefined, detail: "queue is stuck. More." })]),
    ).toBe("1 red self-check: queue is stuck.");
    expect(withCause).not.toContain("passing-sounding");
    const long = line([
      check({ cause: undefined, detail: "word ".repeat(30) }),
    ]);
    expect(long).toContain("…");
    expect(long.length).toBeLessThan(90);
  });
  it("counts and names the same list: no accepted, not-set-up or owner-owed check", () => {
    const base = depthBoard.checks[0]!;
    const checks = [
      { ...base, id: "a", status: "red" as const, detail: "alpha broke" },
      {
        ...base,
        id: "b",
        status: "accepted" as const,
        detail: "beta accepted",
      },
      { ...base, id: "c", status: "not-set-up" as const, detail: "gamma off" },
      {
        ...base,
        id: "owner-owed",
        status: "red" as const,
        detail: "delta owed",
      },
      { ...base, id: "e", status: "red" as const, detail: "epsilon broke" },
    ];
    const text = missionHeadline({ ...depthBoard, checks }).red;
    expect(text).toBe("2 red self-checks: alpha broke and epsilon broke.");
    for (const word of ["beta", "gamma", "delta"])
      expect(text).not.toContain(word);
  });
});

describe("Now", () => {
  const html = panel("Now");
  it("shows the elapsed time against the limit with a thin bar", () => {
    expect(html).toContain("running 10 min of 30 min");
    expect(html).toContain('class="bd-thin"');
    expect(html).toContain('aria-valuenow="33"');
    expect(html).toContain(
      "last sign of life 2 min ago: running the parser tests",
    );
  });
  it("says so when no limit is set", () => {
    const board = {
      ...depthBoard,
      jobs: depthBoard.jobs.map((job) => ({ ...job, limitSeconds: undefined })),
    };
    expect(panel("Now", board)).toContain("(no limit set)");
  });
  it("shows the top 5 of Next with a control to show all", () => {
    const rows = depthBoard.next.map((entry, i) =>
      normalizeNext(depthBoard, entry, i),
    );
    expect(rows).toHaveLength(7);
    expect(visibleNext(rows, false)).toHaveLength(5);
    expect(visibleNext(rows, true)).toHaveLength(7);
    expect(html).toContain("Show all (7)");
    expect(html.match(/class="bd-next-head"/g)).toHaveLength(5);
  });
  it("gives each step no verb prefix, a reason, missing parts and points", () => {
    expect(html).toContain("<b>Proven item</b>");
    expect(html).not.toContain("Advance");
    expect(html).toContain("Toy reason 1");
    expect(html).toContain("needs the build");
    expect(html).toContain("needs a review");
    expect(html).toContain("adds 1.5 points");
  });
  it("sets owner steps apart and names what blocks a step", () => {
    expect(html).toContain('class="bd-next-owner"');
    expect(html).toContain("for you, the owner");
    expect(html).toContain("an agent can do this");
    expect(html).toContain("blocked by");
  });
  it("still reads an older Next entry", () => {
    const old = normalizeNext(fullBoard, fullBoard.next[0]!, 0);
    expect(old).toMatchObject({
      title: "Resolve watchdog",
      who: "agent",
      ranked: false,
      points: null,
    });
  });
});

describe("Launch", () => {
  const html = panel("Launch");
  it("drops the raw-id sentence and counts the checks", () => {
    expect(html).not.toContain("item proven-item is at 50%");
    expect(html).toContain("0 of 1 check green");
    expect(html).toContain("1 of 1 check green");
    expect(html).toContain("Open (");
    expect(html).toContain("Proven (");
  });
  it("lists the check names on expand, keeping Open first and Proven collapsed", () => {
    expect(html).toContain('class="launch-checks"');
    expect(html).toContain("Free disk space · passing");
    expect(html.indexOf("Open (")).toBeLessThan(html.indexOf("Proven ("));
    expect(html).toMatch(/<details class="launch-proven">/);
    expect(html).not.toMatch(/<details class="launch-proven" open/);
  });
});

describe("Architecture", () => {
  const html = panel("Architecture");
  const page = depthBoard.architecture!.boxes[1]!;
  it("shows two item names, then how many more, with weighted percent", () => {
    const text = boxText(depthBoard, page);
    expect(text.names).toBe("Proven item, Claimed item +1 more");
    // weights 3, 1, 2 with proven 50, 0, 0: (3 * 50) / 6
    expect(text.percent).toBe(25);
    expect(text.proven).toBe("0 of 3 items proven");
    expect(html).toContain("Proven item, Claimed item +1 more");
    expect(html).toContain("25%");
    expect(html).not.toContain(">proven-item<");
  });
  it("shows what a people box owes instead of a percent", () => {
    const people = depthBoard.architecture!.boxes[0]!;
    expect(boxText(depthBoard, people)).toMatchObject({
      percent: null,
      owes: "3 fix rounds waiting",
    });
    expect(html).toContain("3 fix rounds waiting");
  });
  it("shows the state of a live check a box is bound to", () => {
    expect(html).toContain("Live check: Watchdog is running, red");
    expect(html).toContain("mission-box st-blocked");
  });
  it("shows only the legend entries in use", () => {
    const used = statusesInUse(
      depthBoard.architecture!.boxes.filter((b) => b.id !== "reader"),
      depthBoard,
    );
    expect(used).toEqual(["active", "flagged"]);
    expect(html).not.toContain(">done<");
  });
  it("draws the arrows behind opaque boxes", () => {
    expect(html).toContain("mission-arch-arrows");
  });
});

describe("Map", () => {
  const options = { hideFinished: true, hideJobs: true };
  const graph = mapGraph(depthBoard, NO_SCOPE, "", options);
  it("hides finished stories and has no Jobs column by default", () => {
    const ids = graph.nodes.map((n) => n.id);
    expect(ids).not.toContain("story:toy-done");
    expect(ids.filter((id) => id.startsWith("job:"))).toEqual([]);
    expect(panel("Map")).not.toContain(">Jobs</span>");
  });
  it("counts the jobs of a story on its node, the live ones highlighted", () => {
    const badge = jobBadges(depthBoard).get("story:toy-build")!;
    expect(badgeText(badge)).toBe("2 jobs");
    expect(badge.live).toBe(1);
    const html = panel("Map");
    expect(html).toContain("2 jobs");
    expect(html).toContain('class="map-badge live"');
  });
  it("shows the Jobs column on request", () => {
    const open = mapGraph(depthBoard, NO_SCOPE, "", {
      ...options,
      hideJobs: false,
    });
    expect(open.nodes.some((n) => n.id === "job:job-1")).toBe(true);
  });
  it("dashes only unplanned items and explains the dash in the legend", () => {
    const html = panel("Map");
    expect(html).toContain("map-node st-todo unplanned");
    expect(html).toContain("not planned yet (no story, not finished)");
    expect(
      nodeFact(
        depthBoard,
        graph.nodes.find((n) => n.unplanned)!,
      ),
    ).toBe("not planned yet");
    expect(panel("Map", fullBoard)).not.toContain("not planned yet");
  });
  it("says how many nodes are shown of how many", () => {
    expect(panel("Map")).toMatch(/Showing \d+ of 13 nodes/);
  });
  it("wraps a label to two lines and never cuts a word", () => {
    expect(wrapLabel("default (not set)", 160)).toEqual(["default (not set)"]);
    const lines = wrapLabel("Account for every unmerged batch commit", 160);
    expect(lines).toHaveLength(2);
    for (const line of lines)
      for (const word of line.replace("…", "").split(" "))
        expect("Account for every unmerged batch commit").toContain(word);
    const long = wrapLabel(
      "a very long roadmap item name that cannot possibly fit on two lines",
      160,
    );
    expect(long).toHaveLength(2);
    expect(long[1]!.endsWith("…")).toBe(true);
    expect(long[1]!.replace("…", "").trim().split(" ").every(Boolean)).toBe(
      true,
    );
  });
  it("dims the rest hard enough to read one path", () => {
    const css = readCss();
    expect(css).toMatch(/\.has-focus \.map-edge\.dim \{\s*opacity: 0\.08;/);
  });
});

const readCss = (): string =>
  readFileSync(new URL("../styles.css", import.meta.url), "utf8");
