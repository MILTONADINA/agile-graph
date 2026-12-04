import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MissionPanel } from "../MissionPage";
import {
  LAUNCH_NODE_ID,
  formatPercent,
  layoutMap,
  mapColumnOf,
  mapFit,
  MAP_LAUNCH,
  MAP_MIN_SCALE,
  MAP_NODE,
} from "../view-model";
import { Drawer } from "./Drawer";
import { describeEntity } from "./describe";
import { derivedKindLabel } from "./entities";
import { fullBoard, launchBoard } from "./fixture";
import { launchConditions, mapGraph, nodeFact } from "./MapView";
import { NO_SCOPE } from "./scope";

const panel = (
  tab: Parameters<typeof MissionPanel>[0]["tab"],
  board = launchBoard,
) =>
  renderToStaticMarkup(
    <MissionPanel board={board} tab={tab} level="plain" query="" />,
  );
const drawer = (key: string, board = launchBoard) =>
  renderToStaticMarkup(
    <Drawer
      board={board}
      stack={[key]}
      go={() => undefined}
      back={() => undefined}
      close={() => undefined}
    />,
  );

describe("percent formatting", () => {
  it("shows one decimal only when it is not a whole number", () => {
    expect(formatPercent(99.0)).toBe("99%");
    expect(formatPercent(49.9)).toBe("49.9%");
    expect(formatPercent(37.5)).toBe("37.5%");
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(100)).toBe("100%");
  });
  it("never rounds unfinished work up to 100 and clamps", () => {
    expect(formatPercent(99.96)).toBe("99.9%");
    expect(formatPercent(-4)).toBe("0%");
    expect(formatPercent(250)).toBe("100%");
    expect(formatPercent(Number.NaN)).toBe("0%");
  });
  it("shows milestone cards with the decimal", () => {
    const html = panel("Roadmap");
    expect(html).toContain("Toy milestone · 49.9%");
    expect(html).toContain("Second toy milestone · 99%");
  });
});

describe("launch and tag drawers", () => {
  it("describes the launch with each line, its reasons and the milestones", () => {
    const model = describeEntity(launchBoard, "launch:launch")!;
    expect(model.title).toBe("Toy 1.0");
    expect(model.subtitle).toBe("Launch · target 2027-06-01");
    expect(model.status.label).toBe("60% of the way");
    expect(model.sections.map((s) => s.title)).toEqual([
      "Overall",
      "1. The core flow works end to end (OPEN)",
      "2. The first tag is released (MET)",
      "Milestones, in order",
    ]);
    expect(model.sections[1]!.paragraphs).toContain(
      "Item Proven item is at 50%.",
    );
    expect(model.sections[1]!.paragraphs).toContain("Check watchdog is red.");
    expect(model.sections[3]!.links!.map((l) => l.label)).toEqual([
      "Toy milestone (49.9%)",
      "Second toy milestone (99%)",
    ]);
  });
  it("opens the launch from the map node key too", () => {
    expect(describeEntity(launchBoard, "release:launch")!.kind).toBe("launch");
    expect(drawer("release:launch")).toContain("Toy 1.0");
    expect(describeEntity(fullBoard, "launch:launch")).toBeNull();
  });
  it("describes a tag with its state and the milestones that link to it", () => {
    const model = describeEntity(launchBoard, "release:v1.0.0")!;
    expect(model.title).toBe("v1.0.0");
    expect(model.subtitle).toBe("Release tag");
    expect(model.status.label).toBe("released");
    const milestones = model.sections.find((s) => s.title === "Milestones")!;
    expect(milestones.links!.map((l) => l.key)).toEqual(["milestone:m1"]);
    expect(drawer("release:v1.0.0")).toContain("Tag");
  });
});

describe("derived items", () => {
  it("names the evidence kind in plain words", () => {
    expect(derivedKindLabel("specs:toy-area")).toBe("specs in toy-area");
    expect(derivedKindLabel("tag:v1.0.0")).toBe("release tag v1.0.0");
    expect(derivedKindLabel("spec:specs/toy.md")).toBe("spec specs/toy.md");
    expect(derivedKindLabel("commit:abc1234")).toBeNull();
  });
  it("shows what the main branch says in the roadmap view", () => {
    const html = panel("Roadmap");
    expect(html).toContain(
      "Derived from the main branch: 2 of 3 (specs in toy-area)",
    );
    expect(html).toContain("spec toy-b is not implemented");
    expect(html).toContain(
      "Derived from the main branch: 1 of 1 (release tag v1.0.0)",
    );
    expect(html.match(/trailer <code>Roadmap: derived-item/g)).toBeNull();
  });
  it("shows it in the item drawer", () => {
    const html = drawer("item:derived-item");
    expect(html).toContain("Derived from the main branch: 2 of 3");
    expect(html).toContain("Not met: spec toy-b is not implemented");
    expect(html).toContain("specs in toy-area");
    expect(html).not.toContain("Evidence must be a commit");
  });
});

describe("map with a launch", () => {
  const graph = mapGraph(launchBoard, NO_SCOPE, "", {
    hideFinished: false,
    hideJobs: false,
  });
  const layout = layoutMap(graph.nodes, graph.edges);
  it("puts tags between the milestones and the launch", () => {
    expect(layout.columns.map((c) => c.column)).toEqual([
      "job",
      "story",
      "item",
      "milestone",
      "tag",
      "launch",
    ]);
    const x = (id: string) => layout.nodes.find((p) => p.node.id === id)!.x;
    expect(x("milestone:m1")).toBeLessThan(x("release:v1.0.0"));
    expect(x("release:v1.0.0")).toBeLessThan(x(LAUNCH_NODE_ID));
  });
  it("draws the launch node larger", () => {
    const launch = layout.nodes.find((p) => p.node.id === LAUNCH_NODE_ID)!;
    expect([launch.w, launch.h]).toEqual([MAP_LAUNCH.w, MAP_LAUNCH.h]);
    expect(MAP_LAUNCH.w).toBeGreaterThan(MAP_NODE.w);
    expect(launch.y).toBe(MAP_NODE.pad);
    expect(launch.y + launch.h).toBeLessThanOrEqual(layout.height);
  });
  it("counts the whole width, launch column included", () => {
    const launch = layout.nodes.find((p) => p.node.id === LAUNCH_NODE_ID)!;
    expect(layout.width).toBe(launch.x + launch.w + MAP_NODE.pad);
  });
  it("fits every column when the minimum scale allows it", () => {
    const viewport = { w: Math.ceil(layout.width * MAP_MIN_SCALE) + 4, h: 700 };
    const fit = mapFit(viewport, layout);
    expect(fit.k).toBeGreaterThanOrEqual(MAP_MIN_SCALE);
    expect(fit.x + layout.width * fit.k).toBeLessThanOrEqual(viewport.w);
    expect(fit.x).toBeGreaterThanOrEqual(0);
  });
  it("fits at the 1440 px page's map width, tags and launch included", () => {
    const fit = mapFit({ w: 1070, h: 700 }, layout);
    expect(fit.x).toBeGreaterThanOrEqual(0);
    expect(fit.x + layout.width * fit.k).toBeLessThanOrEqual(1070);
    const launch = layout.nodes.find((p) => p.node.id === LAUNCH_NODE_ID)!;
    expect(fit.x + (launch.x + launch.w) * fit.k).toBeLessThanOrEqual(1070);
  });
  it("starts at the left edge only when even the minimum scale cannot fit", () => {
    const fit = mapFit({ w: 300, h: 700 }, layout);
    expect(fit.k).toBe(MAP_MIN_SCALE);
    expect(fit.x).toBe(0);
  });
  it("omits the Releases column when there are no tag nodes", () => {
    const bare = launchBoard.graph!.nodes.filter(
      (n) => n.id !== "release:v1.0.0",
    );
    const flat = layoutMap(bare, []);
    expect(flat.columns.map((c) => c.column)).toEqual([
      "job",
      "story",
      "item",
      "milestone",
      "launch",
    ]);
    expect(flat.width).toBeLessThan(layout.width);
    const html = panel("Map");
    expect(html).toContain("Releases</span>");
    expect(html).toContain("Launch</span>");
    expect(html).not.toContain("Release</span>");
  });
  it("shows a lone release node as the last column, as before", () => {
    const old = layoutMap(fullBoard.graph!.nodes, fullBoard.graph!.edges);
    expect(old.columns.at(-1)!.column).toBe("launch");
    expect(mapColumnOf({ id: "release:v1", type: "release" }, true)).toBe(
      "tag",
    );
    expect(mapColumnOf({ id: "release:v1", type: "release" }, false)).toBe(
      "launch",
    );
  });
  it("states the launch node's percent and conditions, and milestones' target", () => {
    const node = launchBoard.graph!.nodes.find((n) => n.id === LAUNCH_NODE_ID)!;
    expect(nodeFact(launchBoard, node)).toBe("60% proven");
    expect(launchConditions(launchBoard)).toBe("1 of 2 conditions met");
    expect(launchConditions(fullBoard)).toBeNull();
    const html = panel("Map");
    expect(html).toContain("1 of 2 conditions met");
    expect(html).toContain("map-node st-active destination");
    const m1 = launchBoard.graph!.nodes.find((n) => n.id === "milestone:m1")!;
    expect(nodeFact(launchBoard, m1)).toBe("37.5% · 2027-01-10");
  });
});
