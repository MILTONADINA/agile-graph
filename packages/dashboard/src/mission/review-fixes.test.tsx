import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MissionPanel } from "../MissionPage";
import type { MissionBoard } from "../types";
import type { MissionTab } from "../view-model";
import { Drawer } from "./Drawer";
import { emptyText } from "./empty";
import { describeEntity } from "./entities";
import { shouldReturnFocus } from "./focus";
import { at, fullBoard } from "./fixture";
import { buildScope, nextGroup } from "./scope";
import {
  headingX,
  panByKey,
  revealNode,
  topologyKey,
  type MapView,
} from "./viewport";

const panel = (
  board: MissionBoard,
  tab: MissionTab,
  query = "",
  milestone: string | null = null,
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

const entry = (kind: string, action: string, evidence: string) => ({
  kind,
  action,
  why: "because",
  evidence,
  observedAt: at,
});
const nextBoard: MissionBoard = {
  ...fullBoard,
  jobs: [
    ...fullBoard.jobs,
    {
      ...fullBoard.jobs[0]!,
      id: "job-3",
      label: "later-task",
      story: undefined,
      roadmap_item: "Later item",
    },
    {
      ...fullBoard.jobs[0]!,
      id: "job-4",
      label: "loose-task",
      story: undefined,
      roadmap_item: undefined,
    },
  ],
  next: [
    entry("roadmap", "Advance Proven item", "proven-item"),
    entry("roadmap", "Advance Later item", "later-item"),
    entry("undispositioned", "Disposition job-2", "job-2"),
    entry("undispositioned", "Disposition job-3", "job-3"),
    entry("undispositioned", "Disposition job-4", "job-4"),
    entry("check", "Resolve watchdog", "watchdog"),
    entry("other", "Something general", "-"),
  ],
};

describe("drawer focus containment", () => {
  const inside = new Set<Node>();
  const dialog = {
    contains: (node: Node | null) => !!node && inside.has(node),
  };
  const here = {} as Node;
  inside.add(here);
  const away = {} as Node;

  it("keeps focus that is inside the open dialog", () => {
    expect(shouldReturnFocus({ open: true, dialog, active: here })).toBe(false);
  });
  it("pulls focus back from the page and from nowhere", () => {
    expect(shouldReturnFocus({ open: true, dialog, active: away })).toBe(true);
    expect(shouldReturnFocus({ open: true, dialog, active: null })).toBe(true);
  });
  it("does nothing while the dialog is closed or missing", () => {
    expect(shouldReturnFocus({ open: false, dialog, active: away })).toBe(
      false,
    );
    expect(shouldReturnFocus({ open: true, dialog: null, active: away })).toBe(
      false,
    );
  });
  it("makes the heading focusable so focus can return to it", () => {
    const html = renderToStaticMarkup(
      <Drawer
        board={fullBoard}
        stack={["story:toy-build"]}
        go={() => undefined}
        back={() => undefined}
        close={() => undefined}
      />,
    );
    expect(html).toMatch(/<h2 id="drawer-title" tabindex="-1">/);
  });
});

describe("empty states reached through a filter", () => {
  const base = "Every self-evaluation check is green.";
  it("keeps the base text when nothing exists", () => {
    expect(
      emptyText({
        base,
        noun: "red check",
        unfiltered: 0,
        filters: { query: "zzz", milestone: false },
      }),
    ).toBe(base);
  });
  it("says the filter hid what exists", () => {
    expect(
      emptyText({
        base,
        noun: "red check",
        unfiltered: 1,
        filters: { query: "zzz", milestone: false },
      }),
    ).toBe("No red check matches this search.");
    expect(
      emptyText({
        base,
        noun: "job",
        unfiltered: 3,
        filters: { query: "", milestone: true, toggles: true },
      }),
    ).toBe("No job matches the selected milestone and the hide settings.");
  });
  it("Now reserves the green statement for the unfiltered board", () => {
    expect(panel(fullBoard, "Now", "zzz-nothing")).toContain(
      "No red check matches this search.",
    );
    expect(panel(fullBoard, "Now", "zzz-nothing")).not.toContain(
      "Every self-evaluation check is green.",
    );
    const green: MissionBoard = {
      ...fullBoard,
      checks: fullBoard.checks.map((c) => ({ ...c, status: "green" as const })),
    };
    expect(panel(green, "Now")).toContain(
      "Every self-evaluation check is green.",
    );
  });
  it("other views name the filter too", () => {
    expect(panel(fullBoard, "Stories", "zzz-nothing")).toContain(
      "No story matches this search.",
    );
    expect(panel(fullBoard, "Roadmap", "zzz-nothing")).toContain(
      "No item matches this search.",
    );
    expect(panel(fullBoard, "Team", "zzz-nothing")).toContain(
      "No job matches this search.",
    );
    expect(panel(fullBoard, "Map", "zzz-nothing")).toContain(
      "No node matches this search.",
    );
    expect(panel({ ...fullBoard, jobs: [] }, "Team")).toContain(
      "No job is recorded.",
    );
  });
});

describe("milestone filter on the Next list", () => {
  const scope = buildScope(nextBoard, "m2");
  const group = (e: (typeof nextBoard.next)[number]) =>
    nextGroup(nextBoard, scope, e);
  it("keeps everything when no milestone is selected", () => {
    const none = buildScope(nextBoard, null);
    expect(
      nextBoard.next.every((e) => nextGroup(nextBoard, none, e) === "scoped"),
    ).toBe(true);
  });
  it("keeps targets of the milestone and hides those of others", () => {
    expect(group(nextBoard.next[1]!)).toBe("scoped");
    expect(group(nextBoard.next[3]!)).toBe("scoped");
    expect(group(nextBoard.next[0]!)).toBe("hidden");
    expect(group(nextBoard.next[2]!)).toBe("hidden");
  });
  it("calls actions with no milestone project-wide", () => {
    expect(group(nextBoard.next[4]!)).toBe("project");
    expect(group(nextBoard.next[5]!)).toBe("project");
    expect(group(nextBoard.next[6]!)).toBe("project");
  });
  it("renders the scoped list and a labelled project-wide group", () => {
    const html = panel(nextBoard, "Now", "", "m2");
    expect(html).toContain("Next, in order (2)");
    expect(html).toContain("Advance Later item");
    expect(html).not.toContain("Advance Proven item");
    expect(html).not.toContain("Disposition job-2");
    expect(html).toContain("Project-wide (3)");
    expect(html).toContain("Resolve watchdog");
  });
  it("shows no project-wide group without a milestone filter", () => {
    const html = panel(nextBoard, "Now");
    expect(html).not.toContain("Project-wide");
    expect(html).toContain("Next, in order (7)");
  });
});

describe("map viewport", () => {
  const viewport = { w: 400, h: 300 };
  const view: MapView = { x: 0, y: 0, k: 1 };
  it("leaves a visible node alone, returning the same view", () => {
    expect(revealNode(view, viewport, { x: 50, y: 50, w: 190, h: 44 })).toBe(
      view,
    );
  });
  it("pans to a node below and to the right of the viewport", () => {
    const next = revealNode(view, viewport, { x: 500, y: 900, w: 190, h: 44 });
    expect(500 + next.x + 190).toBeLessThanOrEqual(viewport.w);
    expect(900 + next.y + 44).toBeLessThanOrEqual(viewport.h);
    expect(500 + next.x).toBeGreaterThanOrEqual(0);
    expect(next.k).toBe(1);
  });
  it("pans back to a node above and to the left, honouring zoom", () => {
    const moved: MapView = { x: -800, y: -800, k: 2 };
    const next = revealNode(moved, viewport, { x: 10, y: 10, w: 190, h: 44 });
    expect(next.x + 10 * 2).toBeGreaterThanOrEqual(0);
    expect(next.y + 10 * 2).toBeGreaterThanOrEqual(0);
    expect(next.k).toBe(2);
  });
  it("pans with the arrow keys and ignores other keys", () => {
    expect(panByKey(view, "ArrowDown").y).toBeLessThan(0);
    expect(panByKey(view, "ArrowRight").x).toBeLessThan(0);
    expect(panByKey(view, "ArrowLeft").x).toBeGreaterThan(0);
    expect(panByKey(view, "ArrowUp").y).toBeGreaterThan(0);
    expect(panByKey(view, "a")).toBe(view);
  });
  it("places a heading at view.x + column.x * view.k", () => {
    expect(headingX({ x: 30, y: 0, k: 0.5 }, 200)).toBe(130);
    expect(headingX({ x: -50, y: 9, k: 2 }, 100)).toBe(150);
  });
  const opts = { hideFinished: false, hideJobs: false, milestone: null };
  it("gives an identical-topology board the same key, in any order", () => {
    const a = fullBoard.graph!.nodes.map((n) => n.id);
    expect(topologyKey(a, opts)).toBe(topologyKey([...a].reverse(), opts));
    expect(topologyKey(a, opts)).toBe(topologyKey([...a], { ...opts }));
  });
  it("changes the key when a node, a toggle or the milestone changes", () => {
    const a = fullBoard.graph!.nodes.map((n) => n.id);
    const key = topologyKey(a, opts);
    expect(topologyKey(a.slice(1), opts)).not.toBe(key);
    expect(topologyKey(a, { ...opts, hideJobs: true })).not.toBe(key);
    expect(topologyKey(a, { ...opts, hideFinished: true })).not.toBe(key);
    expect(topologyKey(a, { ...opts, milestone: "m1" })).not.toBe(key);
  });
  it("offers every node as a button in a list under the map", () => {
    const html = panel(fullBoard, "Map");
    expect(html).toContain("List of map nodes");
    expect(html).toMatch(/<details class="mission-map-list"/);
    expect(html).toContain('aria-label="Map canvas.');
    expect(html).toContain('tabindex="0"');
  });
});

describe("review rounds", () => {
  const rounds = [
    {
      verdict: "request-changes" as const,
      by: "reviewer-a",
      basis: "missing test",
      at: "2026-12-03T16:00:00-06:00",
    },
    {
      verdict: "approve" as const,
      by: "reviewer-b",
      basis: "tests pass",
      at: "2026-12-03T17:30:00-06:00",
    },
  ];
  const withRounds: MissionBoard = {
    ...fullBoard,
    stories: fullBoard.stories!.map((s) =>
      s.id === "toy-build" ? { ...s, reviews: rounds } : s,
    ),
  };
  const facts = (board: MissionBoard, key: string) =>
    describeEntity(board, key)!.sections.find(
      (s) => s.title === "Review rounds",
    )!;

  it("lists every round in order on the story and on its review stage", () => {
    for (const key of ["story:toy-build", "stage:toy-build/review"]) {
      const section = facts(withRounds, key);
      expect(section.facts).toEqual([
        ["Round 1 · request-changes", "reviewer-a · missing test · 2 h ago"],
        ["Round 2 · approve", "reviewer-b · tests pass · 30 min ago"],
      ]);
      expect(section.paragraphs).toBeUndefined();
    }
  });
  it("falls back to the one-line detail when the field is absent", () => {
    for (const key of ["story:toy-build", "stage:toy-build/review"]) {
      const section = facts(fullBoard, key);
      expect(section.facts).toBeUndefined();
      expect(section.paragraphs).toEqual(["review is todo"]);
    }
  });
});
