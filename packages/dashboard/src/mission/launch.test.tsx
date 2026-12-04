import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MissionHeadlineText, MissionPanel } from "../MissionPage";
import { launchLinePlan, missionHeadline } from "../view-model";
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
      "1 job is working now; 1 self-evaluation check is red.",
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
    expect(
      renderToStaticMarkup(<LaunchLine board={launchBoard} compact />),
    ).not.toContain("proven done");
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
    expect(html).toContain("Released:");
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
    expect(html).toContain("check watchdog is red");
    expect(html).toContain('data-entity="item:proven-item"');
    expect(html).toContain("Proven item · 50%");
    expect(html).toContain('data-entity="check:watchdog"');
    expect(html).toContain("watchdog · red");
    expect(html).toContain("gone-item · not on the roadmap");
    expect(html).toContain('class="launch-line compact"');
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
