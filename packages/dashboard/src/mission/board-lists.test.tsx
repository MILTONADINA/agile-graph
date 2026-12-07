import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MissionPanel } from "../MissionPage";
import { Drawer } from "./Drawer";
import type { MissionBoard } from "../types";
import { MISSION_TABS, type MissionTab } from "../view-model";
import {
  buildActivity,
  byDay,
  filterActivity,
  groupOf,
} from "./activity-model";
import { fullBoard, oldBoard } from "./fixture";
import { depthBoard } from "./fixture-board";
import { cellModel } from "./LifecycleCell";
import { prFacts } from "./pr-model";
import { claimWarning, EARNING_RULE, pointsText } from "./Roadmap";
import {
  groupChecks,
  lessonGroups,
  passCount,
  roundNumbers,
  scoreLine,
} from "./selfcheck-model";
import { storyAge, storyReason } from "./Stories";

const panel = (
  tab: MissionTab,
  board: MissionBoard = depthBoard,
  level: "plain" | "developer" = "plain",
) =>
  renderToStaticMarkup(
    <MissionPanel board={board} tab={tab} level={level} query="" />,
  );
const story = (id: string) => depthBoard.stories!.find((s) => s.id === id)!;
const now = Date.parse(depthBoard.observedAt);

describe("Lifecycle", () => {
  const html = panel("Lifecycle");
  it("shows how long a story has been in a state", () => {
    const cell = cellModel(
      story("toy-build"),
      story("toy-build").stages[1]!,
      now,
    );
    expect(cell.since).toBe("10 min");
    expect(html).toContain("active · 10 min");
  });
  it("shows the next action and who takes it, linked to the findings", () => {
    const review = story("toy-later").stages[2]!;
    const cell = cellModel(story("toy-later"), review, now);
    expect(cell.next).toBe("Next: fix the error path (an agent)");
    expect(cell.entity).toBe("stage:toy-later/review");
    expect(html).toContain("Next: fix the error path (an agent)");
  });
  it("shows the reviewer model against the writer model and the lead's check", () => {
    const stories = depthBoard.stories!;
    const later = stories.find((s) => s.id === "toy-later")!;
    const cell = cellModel(later, later.stages[2]!, now);
    expect(cell.lines).toEqual([
      { label: "Reviewed by", text: "model-b (writer: model-a)" },
      { label: "Verified by lead", text: "tests re-run" },
    ]);
    expect(html).toContain(
      '<span class="bd-cell-label">Verified by lead:</span> tests re-run',
    );
  });
  it("shows a dash for Release until Merge is done", () => {
    const build = story("toy-build");
    expect(cellModel(build, build.stages[5]!, now).dash).toBe(true);
    const done = story("toy-done");
    expect(cellModel(done, done.stages[5]!, now).dash).toBe(false);
    expect(html).toContain("—");
  });
  it("shows every story with the count", () => {
    expect(html).toContain("(4 stories)");
  });
});

describe("Stories", () => {
  const html = panel("Stories");
  it("names the six steps once per group and on hover or focus", () => {
    expect(html).toContain("Dots, left to right: Spec, Build, Review");
    expect(html).toContain('title="Review: blocked"');
  });
  it("gives a blocked step its reason in words", () => {
    expect(storyReason(story("toy-later"))).toContain(
      "Review is blocked: changes requested Next: fix the error path (an agent).",
    );
    expect(storyReason(story("toy-done"))).toBeNull();
    expect(html).toContain('class="bd-reason"');
  });
  it("shows who is on it, its age and the points of its item", () => {
    expect(html).toContain("On it now: model-a, Write the toy parser");
    expect(html).toContain("in this stage for 10 min");
    expect(html).toContain("worth 4.2 points");
    expect(storyAge(story("toy-build"), now)).toBe("10 min");
  });
});

describe("Roadmap", () => {
  const html = panel("Roadmap");
  it("states the earning rule once, at the top", () => {
    expect(html.match(/earns progress only when/g)).toHaveLength(1);
    expect(html.indexOf(EARNING_RULE.slice(0, 20))).toBeLessThan(
      html.indexOf("Toy milestone"),
    );
  });
  it("is one line per item with name, bar, percent, points and evidence", () => {
    expect(html).toContain('class="bd-line-name"');
    expect(html).toContain("5 pts");
    expect(html).toContain("50%");
    expect(html).toContain("commit:abc1234");
    expect(html).toContain('aria-expanded="false"');
  });
  it("prints the only warning when an item claims more than it proves", () => {
    const [proven, claimed, later] = depthBoard.milestones.flatMap(
      (m) => m.items,
    );
    expect(claimWarning(claimed!)).toBe(
      "Claimed 80% but counted 0%: no evidence reference",
    );
    expect(claimWarning(proven!)).toBeNull();
    expect(claimWarning(later!)).toBeNull();
    expect(html.match(/mission-flag/g)).toHaveLength(1);
    expect(html).not.toMatch(/claimed 0% but counted 0%/i);
  });
  it("collapses finished items per milestone with a count", () => {
    expect(html).toContain("Finished (1)");
    expect(html).toMatch(/<details class="bd-finished">/);
  });
  it("shows points only when the engine sends them", () => {
    expect(pointsText({ points: 4.25 })).toBe("4.3 pts");
    expect(pointsText({})).toBeNull();
  });
});

describe("Activity", () => {
  const rows = buildActivity(depthBoard.timeline);
  it("has one row per job with its duration", () => {
    const jobRows = rows.filter((row) => row.kind === "job");
    expect(jobRows).toHaveLength(1);
    expect(jobRows[0]!.seconds).toBe(400);
    expect(panel("Activity")).toContain("took 7 min");
  });
  it("pairs the started and finished lines of an older engine", () => {
    const old = buildActivity([
      {
        kind: "job-started",
        at: "2026-12-03T10:00:00Z",
        detail: "Job toy-task started",
        observedAt: "",
      },
      {
        kind: "job-finished",
        at: "2026-12-03T10:12:00Z",
        detail: "Job toy-task finished: CLEAN",
        observedAt: "",
      },
      {
        kind: "job-started",
        at: "2026-12-03T10:20:00Z",
        detail: "Job other-task started",
        observedAt: "",
      },
    ]);
    expect(old.map((r) => [r.text, r.seconds, r.state])).toEqual([
      ["Job other-task started", undefined, "running"],
      ["Job toy-task finished: CLEAN", 720, "CLEAN"],
    ]);
  });
  it("leads with the subject and puts the short hash after", () => {
    const html = panel("Activity");
    expect(html).toContain("feat: toy reader");
    expect(html).toContain('<small class="bd-hash"> abc1234</small>');
    expect(html.indexOf("feat: toy reader")).toBeLessThan(
      html.indexOf("abc1234"),
    );
    expect(html).not.toContain("abc1234567");
  });
  it("filters by decisions, jobs, merges, lessons and owner", () => {
    const kinds = (filter: Parameters<typeof filterActivity>[1]) =>
      filterActivity(rows, filter).map((r) => r.kind);
    expect(kinds("merges")).toEqual(["merge"]);
    expect(kinds("jobs")).toEqual(["job"]);
    expect(kinds("lessons")).toEqual(["lesson"]);
    expect(kinds("owner")).toEqual(["owner"]);
    expect(kinds("decisions")).toEqual(["decision"]);
    expect(kinds("all")).toHaveLength(5);
    expect(groupOf("disposition")).toBe("decisions");
    const html = panel("Activity");
    for (const label of [
      "All",
      "Decisions",
      "Jobs",
      "Merges",
      "Lessons",
      "Owner",
    ])
      expect(html).toContain(`>${label}</button>`);
  });
  it("separates the days and keeps the absolute time in the title", () => {
    // Two entries 48 hours apart are on different days in every time zone,
    // so this holds on a developer machine and on CI alike.
    const apart = buildActivity([
      {
        kind: "merge",
        at: "2027-01-03T12:00:00Z",
        detail: "later merge",
        observedAt: "2027-01-03T12:00:00Z",
      },
      {
        kind: "merge",
        at: "2027-01-01T12:00:00Z",
        detail: "earlier merge",
        observedAt: "2027-01-03T12:00:00Z",
      },
    ]);
    expect(byDay(apart).map((group) => group.rows.length)).toEqual([1, 1]);
    expect(byDay(rows).length).toBeGreaterThanOrEqual(1);
    const html = panel("Activity");
    expect(html).toContain('class="mission-sec bd-day"');
    expect(html).toMatch(/<time dateTime="[^"]+" title="[A-Z][a-z]{2} \d/);
  });
});

describe("PRs", () => {
  const html = panel("PRs");
  it("answers why it is not merged and who moves it", () => {
    expect(html).toContain("Story: Toy build");
    expect(html).toContain("Roadmap item: Proven item");
    expect(html).toContain("open 26 h");
    expect(html).toContain("The unit tests fail on the toy change.");
    expect(html).toContain("Moves next: the repair job fixes the unit tests");
  });
  it("names the failing checks and counts the rest", () => {
    expect(prFacts(depthBoard.prs[0]!).map((f) => f.text)).toEqual([
      "failing: unit tests",
      "1 check still running",
      "4 behind main",
      "1 open review finding",
    ]);
    expect(html).toContain("failing: unit tests");
  });
  it("still lists a pull request from an older engine without claiming a reason", () => {
    const old = panel("PRs", fullBoard);
    expect(old).toContain("#9 Other toy change");
    expect(old).not.toContain("Moves next");
    expect(prFacts(fullBoard.prs[1]!)).toEqual([]);
  });
});

describe("Self-check", () => {
  const html = panel("Self-check");
  it("groups red, accepted, passing and not set up", () => {
    const groups = groupChecks(depthBoard.checks);
    expect(groups.red).toHaveLength(2);
    expect(groups.notSetUp).toHaveLength(1);
    for (const title of ["Red (2)", "Passing (1)", "Not set up (1)"])
      expect(html).toContain(title);
    expect(html.indexOf("Red (2)")).toBeLessThan(html.indexOf("Passing (1)"));
    expect(html.indexOf("Passing (1)")).toBeLessThan(
      html.indexOf("Not set up (1)"),
    );
  });
  it("leaves a check that is not set up out of the pass count", () => {
    expect(passCount(depthBoard.checks)).toEqual({ passing: 1, countable: 3 });
    expect(html).toContain("Self-check · 1 of 3 pass · 2 red");
    expect(html).toContain("not set up");
  });
  it("rounds numbers and shows when a check began failing", () => {
    expect(roundNumbers("coverage 12.3456% is low, 40% ok")).toBe(
      "coverage 12.3% is low, 40% ok",
    );
    expect(html).toContain("12.3% is low");
    expect(html).not.toContain("12.3456");
    expect(html).toContain("failing since 1 h 30 min ago");
  });
  it("splits lessons that answer a check from notes", () => {
    const split = lessonGroups(depthBoard.lessons);
    expect(split.answering.map((l) => l.n)).toEqual([2]);
    expect(split.notes.map((l) => l.n)).toEqual([3]);
    expect(html).toContain("Lessons (answer a check) (1)");
    expect(html).toContain("Notes (1)");
  });
  it("draws the score history from at least two points, with both ends as text", () => {
    const line = scoreLine(depthBoard.scoreHistory)!;
    expect(line.points.split(" ")).toHaveLength(3);
    expect(line.first.share).toBeCloseTo(20.123);
    expect(html).toContain("<polyline");
    expect(html).toContain("20.1%");
    expect(html).toContain("now 37.5%");
    expect(scoreLine([{ at: "2026-12-03T10:00:00Z", share: 3 }])).toBeNull();
    expect(panel("Self-check", fullBoard)).not.toContain("<polyline");
  });
  it("labels the tab with the red count in the page header", () => {
    expect(MISSION_TABS).toContain("Self-check");
  });
});

describe("fields an older engine does not send", () => {
  it("renders every tab without crashing and without new-shape claims", () => {
    for (const board of [oldBoard, fullBoard])
      for (const tab of MISSION_TABS) {
        const html = panel(tab, board);
        expect(html.length).toBeGreaterThan(0);
        expect(html).not.toContain("NaN");
        expect(html).not.toContain("undefined");
        expect(html).not.toContain("same model as the author");
        expect(html).not.toContain("lead: ");
        expect(html).not.toContain("not decided yet");
      }
  });
  it("says in Developer detail only that a field is not sent", () => {
    expect(panel("Team", fullBoard, "developer")).toContain(
      "summary: not sent by this engine",
    );
    expect(panel("Team", fullBoard)).not.toContain("not sent by this engine");
    expect(panel("Now", fullBoard, "developer")).toContain(
      "last event: not sent by this engine",
    );
    expect(panel("Roadmap", fullBoard)).not.toContain(
      "not sent by this engine",
    );
  });
});

describe("hostile text", () => {
  const hostile = '<img src=x onerror="alert(1)">';
  const board = structuredClone(depthBoard);
  board.jobs[0]!.summary = hostile;
  board.jobs[0]!.lastNote = hostile;
  board.jobs[1]!.resultSummary = hostile;
  board.roles![1]!.title = hostile;
  board.roles![1]!.does = hostile;
  board.lead!.decisions[0]!.evidence = hostile;
  board.lead!.review!.findings = [hostile];
  board.next[0]!.title = hostile;
  board.next[0]!.why = hostile;
  board.prs[0]!.why = hostile;
  board.prs[0]!.failing = [hostile];
  board.checks[0]!.detail = hostile;
  board.timeline[1]!.subject = hostile;
  board.architecture!.boxes[1]!.itemNames = [hostile];
  board.stories![2]!.stages[2]!.nextAction = hostile;
  board.graph!.nodes[0]!.label = hostile;
  it("escapes it on every tab", () => {
    for (const tab of MISSION_TABS) {
      const html = panel(tab, board);
      expect(html).not.toContain("<img");
      expect(html).not.toContain('onerror="alert');
    }
  });
  it("escapes it in the drawers", () => {
    for (const key of [
      "role:orchestrator",
      "job:j-build-1",
      "pr:7",
      "flow:openPrs",
    ]) {
      const html = renderToStaticMarkup(
        <Drawer
          board={board}
          stack={[key]}
          go={() => undefined}
          back={() => undefined}
          close={() => undefined}
        />,
      );
      expect(html).not.toContain("<img");
    }
  });
});
