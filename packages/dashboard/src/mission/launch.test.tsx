import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MissionHeadlineText, MissionPanel } from "../MissionPage";
import {
  assignLabelRows,
  defaultTab,
  formatMissionHash,
  launchLinePlan,
  missionHeadline,
  parseMissionHash,
} from "../view-model";
import { describeEntity } from "./describe";
import { fullBoard, launchBoard } from "./fixture";
import { LaunchLine, boardLinePlan } from "./LaunchLine";

const panel = (
  tab: Parameters<typeof MissionPanel>[0]["tab"],
  board = launchBoard,
) =>
  renderToStaticMarkup(
    <MissionPanel board={board} tab={tab} level="plain" query="" />,
  );

describe("headline with a launch", () => {
  it("leads with the launch, its target and the conditions met", () => {
    const headline = missionHeadline(launchBoard);
    const html = renderToStaticMarkup(
      <MissionHeadlineText headline={headline} />,
    );
    expect(html).toContain("60% of the way to launch");
    expect(html).toContain(": Toy 1.0, target 2027-06-01.");
    expect(html).toContain("1 of 2 launch conditions are met.");
    expect(html).toContain(
      "1 job is working now. 1 red self-check: no watcher is running.",
    );
    expect(html).not.toContain("proven done");
  });
  it("keeps the old sentence without a launch", () => {
    const html = renderToStaticMarkup(
      <MissionHeadlineText headline={missionHeadline(fullBoard)} />,
    );
    expect(html).toContain("This project is");
    expect(html).toContain("37.5% proven done");
    expect(html).toContain("Next milestone: Toy milestone");
    expect(html).not.toContain("of the way to launch");
  });
  it("shows proven done exactly once on the launch line", () => {
    const html = renderToStaticMarkup(<LaunchLine board={launchBoard} />);
    expect(html.match(/proven done/g)).toHaveLength(1);
    expect(panel("Launch")).not.toContain("proven done");
  });
});

describe("launch line plan", () => {
  const mile = (id: string, weights: number[], score = 0) => ({
    id,
    name: id,
    target: "t",
    score,
    items: weights.map((weight) => ({ weight })),
  });
  it("puts boundaries at cumulative weight", () => {
    const plan = launchLinePlan(
      [mile("a", [1, 1]), mile("b", [6]), mile("c", [2])],
      30,
    );
    expect(plan.markers.map((m) => m.left)).toEqual([20, 80, 100]);
    expect(plan.here).toBe(30);
  });
  it("splits the line equally when nothing has weight", () => {
    const plan = launchLinePlan([mile("a", [0]), mile("b", [])], 0);
    expect(plan.markers.map((m) => m.left)).toEqual([50, 100]);
  });
  it("clamps the you-are-here position and hangs the label inward", () => {
    expect(launchLinePlan([], 140).here).toBe(100);
    expect(launchLinePlan([], -5).here).toBe(0);
    expect(launchLinePlan([], Number.NaN).here).toBe(0);
    expect(launchLinePlan([], 3).align).toBe("start");
    expect(launchLinePlan([], 50).align).toBe("middle");
    expect(launchLinePlan([], 97).align).toBe("end");
  });
  it("places a tag at its milestone's end, or at the launch", () => {
    const plan = launchLinePlan([mile("a", [1]), mile("b", [3])], 10, [
      { id: "release:v1", label: "v1", milestones: ["a"] },
      { id: "release:v2", label: "v2", milestones: [] },
    ]);
    expect(plan.ticks.map((t) => [t.label, t.left])).toEqual([
      ["v1", 25],
      ["v2", 100],
    ]);
  });
  it("is built from the board and absent without a launch", () => {
    expect(boardLinePlan(fullBoard)).toBeNull();
    const plan = boardLinePlan(launchBoard)!;
    expect(plan.markers.map((m) => m.left)).toEqual([60, 100]);
    expect(plan.ticks).toEqual([
      { id: "release:v1.0.0", label: "v1.0.0", milestone: "m1", left: 60 },
    ]);
  });
  it("renders markers, the here label, the flag and released tags", () => {
    const html = renderToStaticMarkup(<LaunchLine board={launchBoard} />);
    expect(html).toContain("You are here: 60%");
    expect(html).toContain('data-entity="launch:launch"');
    expect(html).toContain("Toy 1.0");
    expect(html).toContain("target 2027-06-01");
    expect(html).toContain("M1</b> 49.9%");
    expect(html).toContain("Released: v1.0.0");
    expect(html).toContain('data-entity="release:v1.0.0"');
    expect(html).toContain('style="left:60%"');
  });
});

describe("Launch tab", () => {
  it("lists a card per definition line with its state and chips", () => {
    const html = panel("Launch");
    expect(html).toContain("1 of 2 conditions met");
    expect(html.match(/class="launch-card (met|open)"/g)).toEqual([
      'class="launch-card open"',
      'class="launch-card met"',
    ]);
    expect(html).toContain(">OPEN<");
    expect(html).toContain(">MET<");
    expect(html).toContain("The core flow works end to end");
    expect(html).toContain("Watchdog is running · red");
    expect(html).toContain('data-entity="item:proven-item"');
    expect(html).toContain("Proven item · 50%");
    expect(html).toContain('data-entity="check:watchdog"');
    expect(html).toContain("Watchdog is running · red");
    expect(html).toContain("gone-item · not on the roadmap");
    expect(html).not.toContain("launch-line");
    expect(html).not.toContain("You are here");
    expect(html).toContain("Open (3)");
    expect(html).toContain("Proven (2)");
    expect(html.match(/<details class="launch-proven"/g)).toHaveLength(1);
  });
  it("explains the roadmap launch block when there is no launch", () => {
    for (const board of [fullBoard, { ...fullBoard, launch: null }]) {
      const html = panel("Launch", board);
      expect(html).toContain("<code>launch</code>");
      expect(html).toContain("&quot;definition&quot;");
      expect(html).not.toContain("launch-card");
    }
  });
});

describe("launch line labels", () => {
  const at = [49, 52, 58, 60, 62, 97].map((left) => ({
    left,
    full: 62,
    short: 28,
  }));
  const rects = (
    labels: typeof at,
    slots: ReturnType<typeof assignLabelRows>,
    track: number,
  ) =>
    slots.flatMap((slot, i) => {
      if (slot.row < 0) return [];
      const width = slot.showPercent ? labels[i]!.full : labels[i]!.short;
      const centre = (labels[i]!.left / 100) * track;
      const from = Math.max(0, Math.min(track - width, centre - width / 2));
      return [{ row: slot.row, from, to: from + width }];
    });
  const overlaps = (list: { row: number; from: number; to: number }[]) =>
    list.some((a, i) =>
      list.some(
        (b, j) => j > i && a.row === b.row && a.from < b.to && b.from < a.to,
      ),
    );
  it("never overlaps two labels in one row, at any track width", () => {
    for (const track of [300, 500, 700, 900, 1100]) {
      const slots = assignLabelRows(at, track);
      expect(overlaps(rects(at, slots, track))).toBe(false);
      expect(slots.every((slot) => slot.row < 3)).toBe(true);
    }
  });
  it("keeps a lone label in row 0 with its percent", () => {
    expect(assignLabelRows([{ left: 40, full: 62, short: 28 }], 800)).toEqual([
      { row: 0, showPercent: true },
    ]);
  });
  it("stacks close labels in rows, then drops the percent, then the label", () => {
    const slots = assignLabelRows(at, 300);
    expect(slots[0]).toEqual({ row: 0, showPercent: true });
    expect(slots[1]!.row).toBe(1);
    expect(slots.some((slot) => !slot.showPercent)).toBe(true);
    const packed = assignLabelRows(
      Array.from({ length: 8 }, () => ({ left: 50, full: 62, short: 28 })),
      700,
    );
    expect(packed.filter((slot) => slot.row < 0).length).toBeGreaterThan(0);
  });
});

describe("default tab and legacy links", () => {
  it("opens Launch when the board has a launch, else Now", () => {
    expect(defaultTab(launchBoard)).toBe("Launch");
    expect(defaultTab(fullBoard)).toBe("Now");
    expect(defaultTab({ launch: null })).toBe("Now");
  });
  it("reads the renamed tabs, old names included", () => {
    expect(parseMissionHash("#m=PRs").tab).toBe("PRs");
    expect(parseMissionHash("#m=Pull requests").tab).toBe("PRs");
    expect(parseMissionHash("#m=How it works").tab).toBe("Architecture");
  });
});

describe("judgement anomalies", () => {
  const board = {
    ...fullBoard,
    anomalies: [
      {
        id: "a1",
        class: "needs-owner" as const,
        what: "A call needs the owner",
        next: "Decide it",
        at: "2026-12-03T10:00:00-06:00",
        answered: false,
      },
      {
        id: "a3",
        class: "orchestrator" as const,
        what: "An agent must answer this",
        next: "Answer it",
        at: "2026-12-03T10:30:00-06:00",
        answered: false,
      },
      {
        id: "a2",
        class: "orchestrator" as const,
        what: "Handled already",
        next: "Nothing",
        at: "2026-12-02T10:00:00-06:00",
        answered: true,
        answer: "Settled in review",
      },
    ],
  };
  const now = (level: "plain" | "developer") =>
    renderToStaticMarkup(
      <MissionPanel board={board} tab="Now" level={level} query="" />,
    );
  it("lists the agent's unanswered ones, each opening a drawer", () => {
    const html = now("plain");
    expect(html).toContain("Judgement anomalies (1)");
    expect(html).toContain('data-entity="anomaly:a3"');
    expect(html).not.toContain("Handled already");
  });
  it("shows a needs-owner anomaly once, under the owner", () => {
    const html = now("plain");
    expect(html.match(/A call needs the owner/g)).toHaveLength(1);
    expect(html).toContain("Owed to the owner (1)");
    expect(html.indexOf("A call needs the owner")).toBeGreaterThan(
      html.indexOf("Owed to the owner"),
    );
  });
  it("shows answered ones only to developers", () => {
    const html = now("developer");
    expect(html).toContain("Answered anomalies (1)");
    expect(html).toContain("Settled in review");
  });
  it("shows nothing for an older engine", () => {
    expect(
      renderToStaticMarkup(
        <MissionPanel board={fullBoard} tab="Now" level="plain" query="" />,
      ),
    ).not.toContain("Judgement anomalies");
  });
  it("describes an anomaly in the drawer", () => {
    const model = describeEntity(board, "anomaly:a2")!;
    expect(model.status.label).toBe("answered");
    expect(model.sections.map((s) => s.title)).toEqual(["Next step", "Answer"]);
    expect(describeEntity(board, "anomaly:a1")!.status.label).toBe(
      "needs the owner",
    );
    expect(describeEntity(fullBoard, "anomaly:a1")).toBeNull();
  });
});

describe("review fixes for the address bar and the headline", () => {
  it("accepts only real tab names, never inherited object properties", () => {
    for (const name of [
      "__proto__",
      "constructor",
      "toString",
      "hasOwnProperty",
    ])
      expect(parseMissionHash(`#m=${name}`).tab).toBeNull();
  });

  it("keeps an explicitly chosen tab in the hash, including Now", () => {
    expect(formatMissionHash("", "Now", null)).toBe("#m=Now");
    expect(formatMissionHash("#m=Launch", "Now", null)).toBe("#m=Now");
    expect(formatMissionHash("#m=Now", null, null)).toBe("");
    expect(parseMissionHash(formatMissionHash("", "Now", null)).tab).toBe(
      "Now",
    );
    expect(formatMissionHash("#token=abc&x=1", "Map", "item:a")).toBe(
      "#x=1&m=Map&e=item%3Aa",
    );
  });

  it("never announces 100% in the headline while work is unfinished", () => {
    const board = structuredClone(launchBoard);
    board.headline.provenShare = 99.96;
    const headline = missionHeadline(board);
    expect(headline.percent).toBe(99.96);
    const html = renderToStaticMarkup(
      <MissionHeadlineText headline={headline} />,
    );
    expect(html).toContain("99.9%");
    expect(html).not.toContain("100%");
  });
});
