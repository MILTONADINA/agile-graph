import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataAge, MilestoneLine, MissionPanel } from "../MissionPage";
import type { MissionBoard } from "../types";
import type { MissionTab } from "../view-model";
import { Drawer } from "./Drawer";
import { fullBoard, oldBoard } from "./fixture";
import { mapGraph, nodeFact } from "./MapView";
import { buildScope, NO_SCOPE } from "./scope";
import { groupByMilestone } from "./Lifecycle";
import { groupStories } from "./Stories";

const panel = (
  tab: MissionTab,
  query = "",
  milestone: string | null = null,
  board: MissionBoard = fullBoard,
) =>
  renderToStaticMarkup(
    <MissionPanel
      board={board}
      tab={tab}
      level="plain"
      query={query}
      milestone={milestone}
    />,
  );
const drawer = (stack: string[], board: MissionBoard = fullBoard) =>
  renderToStaticMarkup(
    <Drawer
      board={board}
      stack={stack}
      go={() => undefined}
      back={() => undefined}
      close={() => undefined}
    />,
  );

describe("drawer", () => {
  it("is a labelled modal dialog with a Close button", () => {
    const html = drawer(["story:toy-build"]);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="drawer-title"');
    expect(html).toContain('id="drawer-title"');
    expect(html).toContain(">Close<");
    expect(html).not.toContain("Back");
  });

  it("shows Back only when something was followed, and links as buttons", () => {
    const html = drawer(["item:proven-item", "story:toy-build"]);
    expect(html).toContain("← Back");
    expect(html).toContain("Toy build");
    expect(drawer(["item:proven-item"])).toContain("<button");
  });

  it("says when the entity is no longer on the board", () => {
    expect(drawer(["story:gone"])).toContain(
      "This item is no longer on the board",
    );
  });

  it("renders nothing when closed and escapes hostile text", () => {
    expect(drawer([])).toBe("");
    const hostile = structuredClone(fullBoard);
    hostile.stories![0]!.title = '<img src=x onerror="alert(1)">';
    const html = drawer(["story:toy-build"], hostile);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

describe("milestone filter and search", () => {
  it("narrows every view to the chosen milestone", () => {
    expect(panel("Roadmap", "", "m2")).toContain("Later item");
    expect(panel("Roadmap", "", "m2")).not.toContain("Proven item");
    expect(panel("Stories", "", "m2")).toContain("Toy later");
    expect(panel("Stories", "", "m2")).not.toContain("Toy build");
    expect(panel("Lifecycle", "", "m2")).not.toContain("Toy build");
    expect(panel("Team", "", "m2")).toContain(
      "No job matches the selected milestone.",
    );
    expect(panel("Team", "", "m1")).toContain("toy-task");
    expect(panel("PRs", "", "m2")).toContain(
      "No open pull request matches the selected milestone.",
    );
    expect(panel("PRs", "", "m1")).toContain("#7");
    expect(panel("Now", "", "m2")).not.toContain("toy-task");
    expect(panel("Activity", "", "m2")).toContain("not tied to a milestone");
  });

  it("narrows the map and the architecture", () => {
    const scope = buildScope(fullBoard, "m2");
    const ids = mapGraph(fullBoard, scope, "", {
      hideFinished: false,
      hideJobs: false,
    }).nodes.map((n) => n.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "item:later-item",
        "milestone:m2",
        "story:toy-later",
        "release:v1",
      ]),
    );
    expect(ids).not.toContain("item:proven-item");
    expect(panel("Architecture", "", "m2")).not.toContain("Board page");
  });

  it("ignores a milestone that is no longer on the board", () => {
    expect(buildScope(fullBoard, "gone")).toBe(NO_SCOPE);
  });

  it("filters every view by the search text", () => {
    expect(panel("Stories", "orphan")).toContain("Toy orphan");
    expect(panel("Stories", "orphan")).not.toContain("Toy build");
    expect(panel("Lifecycle", "later")).not.toContain("Toy orphan");
    expect(panel("Team", "high")).toContain("toy-task");
    expect(panel("Team", "high")).not.toContain("finished-task");
    expect(panel("Architecture", "lonely")).not.toContain("Board page");
    expect(panel("Self-check", "watchdog")).not.toContain("Free disk space");
    expect(panel("Roadmap", "zzz")).toContain("No item matches");
    const found = mapGraph(fullBoard, NO_SCOPE, "toy build", {
      hideFinished: false,
      hideJobs: false,
    }).nodes.map((n) => n.id);
    expect(found).toEqual(
      expect.arrayContaining([
        "story:toy-build",
        "job:job-1",
        "item:proven-item",
        "release:v1",
      ]),
    );
    expect(found).not.toContain("story:toy-later");
  });

  it("marks the chosen milestone card as pressed", () => {
    const html = renderToStaticMarkup(
      <MilestoneLine milestones={fullBoard.milestones} selected="m2" />,
    );
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(1);
    expect(html).toContain("Details of Toy milestone");
  });
});

describe("lifecycle view", () => {
  it("shows a funnel card per stage with done and active counts", () => {
    const html = panel("Lifecycle");
    for (const title of [
      "Spec",
      "Build",
      "Review",
      "Checks",
      "Merge",
      "Release",
    ])
      expect(html).toContain(`<b>${title}</b>`);
    expect(html).toContain("3 done · 0 active");
    expect(html).toContain("2 done · 1 active");
    expect(html).toContain('aria-valuenow="75"');
  });

  it("has a header with each stage's owner and gate and a row per story", () => {
    const html = panel("Lifecycle");
    expect(html).toContain("Product owner");
    expect(html).toContain("Required checks pass");
    expect(
      html.match(/<tbody>[\s\S]*<\/tbody>/)![0].match(/<tr>/g),
    ).toHaveLength(4);
    expect(html).toContain('data-entity="story:toy-build"');
    expect(html).toContain('data-entity="stage:toy-build/build"');
  });

  it("colours each cell by state, with the state in words", () => {
    const html = panel("Lifecycle");
    expect(html).toContain("mission-cell st-done");
    expect(html).toContain("mission-cell st-active");
    expect(html).toContain("mission-cell st-blocked");
    expect(html).toContain("mission-cell st-todo");
    expect(html).toContain("<b>blocked</b>");
    expect(html).toContain("review is blocked");
    expect(html).toContain("waiting");
  });

  it("says so when the engine sends no lifecycle data", () => {
    expect(panel("Lifecycle", "", null, oldBoard)).toContain(
      "This engine does not send lifecycle data yet",
    );
  });
});

describe("stories view", () => {
  it("groups stories by current stage in lifecycle order", () => {
    expect(groupStories(fullBoard.stories!).map((g) => g.group)).toEqual([
      "spec",
      "build",
      "review",
      "released",
    ]);
  });

  it("shows title, kind, a six-step stepper, item, PR and live job", () => {
    const html = panel("Stories");
    expect(html).toContain("Toy build");
    expect(html).toContain("feature");
    expect(html).toContain("Item: Proven item");
    expect(html).toContain("PR #7");
    expect(html).toContain("On it now: example-model");
    expect(html).toContain("Unknown item missing-item");
    const stepper = html.match(/<ol class="mission-stepper"[\s\S]*?<\/ol>/)![0];
    expect(stepper.match(/mission-step /g)).toHaveLength(6);
    expect(html.indexOf("Spec (")).toBeLessThan(html.indexOf("Released ("));
  });

  it("says so when the engine sends no stories", () => {
    expect(panel("Stories", "", null, oldBoard)).toContain(
      "This engine does not send story data yet",
    );
  });
});

describe("map view", () => {
  it("draws every node as a button and animates only live edges", () => {
    const html = panel("Map");
    expect(html.match(/role="button"/g)).toHaveLength(8);
    // The jobs, and with them the only live edge, are folded into badges.
    expect(html).not.toContain('class="map-edge live"');
    expect(html).toContain('class="map-edge"');
    expect(
      mapGraph(fullBoard, NO_SCOPE, "", {
        hideFinished: true,
        hideJobs: false,
      }).edges.filter((edge) => edge.live),
    ).toHaveLength(1);
    expect(html).toContain("Hide finished stories");
    expect(html).toContain("Show the Jobs column");
    expect(html).toContain("Fit");
    expect(html).toContain("stories in build");
    expect(html).toContain("in review");
    expect(html).not.toContain("items proven");
    expect(html).toContain('class="mission-map-heads"');
    for (const title of ["Stories", "Roadmap items", "Milestones", "Launch"])
      expect(html).toContain(`>${title}</span>`);
    expect(html).toContain("50% proven");
    expect(html).toContain("37.5% · 2027-01-10");
  });

  it("hides finished stories and jobs on request", () => {
    const ids = (hideFinished: boolean, hideJobs: boolean) =>
      mapGraph(fullBoard, NO_SCOPE, "", { hideFinished, hideJobs }).nodes.map(
        (n) => n.id,
      );
    expect(ids(true, false)).not.toContain("story:toy-done");
    expect(ids(true, false)).not.toContain("job:job-2");
    expect(ids(true, false)).toContain("job:job-1");
    expect(ids(false, true).some((id) => id.startsWith("job:"))).toBe(false);
    expect(ids(false, false)).toHaveLength(11);
  });

  it("copes with 150 nodes", () => {
    const big = structuredClone(fullBoard);
    for (let i = 0; i < 150; i++)
      big.graph!.nodes.push({
        id: `story:bulk-${i}`,
        type: "story",
        label: `Bulk ${i}`,
        status: "todo",
      });
    expect(panel("Map", "", null, big).match(/role="button"/g)).toHaveLength(
      158,
    );
  });

  it("says so when the engine sends no graph", () => {
    expect(panel("Map", "", null, oldBoard)).toContain(
      "This engine does not send map data yet",
    );
  });
});

describe("how it works view", () => {
  it("lays boxes out in their bands, coloured by computed status", () => {
    const html = panel("Architecture");
    expect(html.indexOf("Interface")).toBeLessThan(html.indexOf("Core"));
    expect(html).toContain("mission-box st-active");
    expect(html).toContain("mission-box st-done");
    expect(html).toContain("mission-box st-todo");
    expect(html).toContain("mission-box st-blocked");
    expect(html).toContain("50%");
    expect(html).toContain("no item");
    expect(html).toContain("Proven item");
    expect(html).toContain("lists no roadmap item");
    expect(html).toContain('data-entity="box:page"');
    expect(html).toContain("Done already");
  });

  it("explains the file to add when there is no architecture", () => {
    const none = { ...fullBoard, architecture: null };
    const html = panel("Architecture", "", null, none);
    expect(html).toContain("architecture.json");
    expect(html).toContain("mission folder");
    expect(html).toContain("&quot;bands&quot;");
  });

  it("says so when the engine does not send architecture", () => {
    expect(panel("Architecture", "", null, oldBoard)).toContain(
      "This engine does not send architecture data yet",
    );
  });
});

describe("team and self-check", () => {
  it("shows engine, provider, model, effort, story and item per job", () => {
    const html = panel("Team");
    expect(html).toContain("example-model · high");
    expect(html).toContain("Story: Toy build");
    expect(html).toContain("Roadmap item: Proven item");
    expect(html).toContain("example-model · low");
    expect(html).toContain("ungrounded claim");
  });

  it("shows how long a check has been failing and that a lesson is owed", () => {
    const html = panel("Self-check");
    expect(html).toContain("failing since 3 h ago");
    expect(html).toContain("lesson owed");
    expect(html.match(/lesson owed/g)).toHaveLength(1);
  });

  it("shows which check each lesson answers", () => {
    expect(panel("Self-check")).toContain("Answers check: Watchdog is running");
    expect(panel("Self-check", "", null, oldBoard)).toContain("Notes (1)");
  });
});

describe("older engines and hostile text", () => {
  it("renders every tab of an old board without throwing", () => {
    for (const tab of [
      "Now",
      "Architecture",
      "Map",
      "Lifecycle",
      "Team",
      "Stories",
      "Roadmap",
      "Activity",
      "PRs",
      "Self-check",
    ] as const)
      expect(() => panel(tab, "", null, oldBoard)).not.toThrow();
  });

  it("shows no data age line when the engine sends no sources", () => {
    expect(renderToStaticMarkup(<DataAge board={oldBoard} now={0} />)).toBe("");
  });

  it("names the oldest source's age and each source that is not ok", () => {
    const html = renderToStaticMarkup(
      <DataAge
        board={fullBoard}
        now={Date.parse("2026-12-03T18:00:00-06:00")}
      />,
    );
    expect(html).toContain("oldest source read 2 h ago");
    expect(html).toContain(
      '<span class="mission-tone-bad">not reading: github</span>',
    );
  });

  it("escapes hostile text in every new view", () => {
    const hostile = structuredClone(fullBoard);
    const bad = '<img src=x onerror="alert(1)">';
    hostile.stories![0]!.title = bad;
    hostile.graph!.nodes[0]!.label = bad;
    hostile.architecture!.boxes[0]!.title = bad;
    hostile.lifecycle!.stages[0]!.gate = bad;
    hostile.checks[0]!.title = bad;
    hostile.lessons[0]!.mistake = bad;
    hostile.jobs[0]!.effort = bad;
    for (const tab of [
      "Architecture",
      "Map",
      "Lifecycle",
      "Team",
      "Stories",
      "Self-check",
      "Now",
    ] as const) {
      const html = panel(tab, "", null, hostile);
      expect(html).not.toContain("<img");
    }
    expect(panel("Stories", "", null, hostile)).toContain("&lt;img");
  });
});

describe("depth polish", () => {
  it("groups the lifecycle table by milestone, ordered by current stage", () => {
    const groups = groupByMilestone(fullBoard, fullBoard.stories!);
    expect(groups.map((g) => g.name)).toEqual([
      "Toy milestone",
      "Second toy milestone",
      "No known milestone",
    ]);
    expect(groups[0]!.stories.map((s) => s.id)).toEqual([
      "toy-build",
      "toy-done",
    ]);
    const html = panel("Lifecycle");
    expect(html.match(/class="mission-group"/g)).toHaveLength(3);
    expect(html).toContain("feature · PR #7");
    expect(html.indexOf("Toy milestone")).toBeLessThan(
      html.indexOf("Toy build"),
    );
  });

  it("states each node's own fact on its second line", () => {
    const fact = (id: string) =>
      nodeFact(
        fullBoard,
        fullBoard.graph!.nodes.find((n) => n.id === id)!,
      );
    expect(fact("job:job-1")).toBe("example-model · high");
    expect(fact("story:toy-build")).toBe("build · active");
    expect(fact("story:toy-done")).toBe("released");
    expect(fact("item:proven-item")).toBe("50% proven");
    expect(fact("milestone:m1")).toBe("37.5% · 2027-01-10");
  });

  it("opens Now with working jobs, then red checks, then the ranked next list", () => {
    const html = panel("Now");
    const at = (text: string) => html.indexOf(text);
    expect(at("Working now")).toBeLessThan(at("Red checks"));
    expect(at("Red checks")).toBeLessThan(at("Next, in order"));
    expect(html).toContain("example-model · high");
    expect(html).toContain("story: Toy build");
    expect(html).toContain('data-entity="check:watchdog"');
    expect(html).toContain('data-entity="job:job-1"');
  });

  it("makes each Next row clickable when it names something on the board", () => {
    const html = panel("Now");
    expect(
      html.match(
        /<li [^>]*data-rank[^>]*><button[^>]*data-entity="check:watchdog"/g,
      ),
    ).toHaveLength(1);
  });

  it("shows how many of a box's items are proven, with a thin bar", () => {
    const html = panel("Architecture");
    expect(html).toContain("0 of 1 items proven");
    expect(html).toContain('class="mission-bar"');
  });
});
