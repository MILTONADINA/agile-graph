import { describe, expect, it } from "vitest";
import {
  activityKey,
  describeEntity,
  entityKey,
  parseKey,
  stageKey,
} from "./entities";
import { fullBoard } from "./fixture";

const model = (key: string) => {
  const found = describeEntity(fullBoard, key);
  if (!found) throw new Error(`no entity ${key}`);
  return found;
};
const linked = (key: string) =>
  model(key).sections.flatMap((section) =>
    (section.links ?? []).map((l) => l.key),
  );
const titles = (key: string) => model(key).sections.map((s) => s.title);

describe("entity keys", () => {
  it("builds and parses kind:id keys, ids may hold colons", () => {
    expect(entityKey("story", "toy-build")).toBe("story:toy-build");
    expect(parseKey("stage:toy-build/spec")).toEqual({
      kind: "stage",
      id: "toy-build/spec",
    });
    expect(parseKey("nope:1")).toBeNull();
    expect(parseKey("story")).toBeNull();
  });

  it("keys an activity entry by its content, not its position", () => {
    const entry = fullBoard.timeline[0]!;
    expect(activityKey(entry)).toBe(activityKey({ ...entry }));
    expect(activityKey(entry)).not.toBe(
      activityKey({ ...entry, detail: "another detail" }),
    );
    expect(activityKey(entry)).not.toMatch(/activity:\d+$/);
  });
});

describe("entity model", () => {
  it("an item leads with its evidence and says why it counts", () => {
    expect(titles("item:proven-item").slice(0, 2)).toEqual([
      "Evidence",
      "Latest job",
    ]);
    const evidence = model("item:proven-item").sections[0]!;
    expect(evidence.paragraphs?.[0]).toContain("Counts");
    expect(evidence.facts).toContainEqual(["Evidence", "commit:abc1234"]);
    const unproven = model("item:claimed-item").sections[0]!;
    expect(unproven.paragraphs?.join(" ")).toContain("Does not count yet");
    expect(unproven.paragraphs?.join(" ")).toContain("Roadmap: claimed-item");
    expect(model("item:claimed-item").status.state).toBe("blocked");
  });

  it("an item links to its milestone, its stories and the latest job", () => {
    expect(linked("item:proven-item")).toEqual(
      expect.arrayContaining([
        "job:job-1",
        "story:toy-build",
        "story:toy-done",
        "milestone:m1",
        "box:page",
      ]),
    );
  });

  it("a story leads with evidence, then the job, review rounds, stages, then long text", () => {
    const sections = titles("story:toy-build");
    expect(sections.slice(0, 4)).toEqual([
      "Evidence",
      "Latest job",
      "Review rounds",
      "The six stages",
    ]);
    expect(sections[sections.length - 1]).toBe("Details");
    const latest = model("story:toy-build").sections[1]!;
    expect(latest.facts).toContainEqual(["Effort", "high"]);
    expect(latest.facts).toContainEqual([
      "Model",
      "example-provider example-model",
    ]);
    expect(linked("story:toy-build")).toEqual(
      expect.arrayContaining([
        "pr:7",
        "job:job-1",
        "item:proven-item",
        "stage:toy-build/spec",
        "stage:toy-build/release",
      ]),
    );
    const details = model("story:toy-build").sections.at(-1)!;
    expect(details.paragraphs).toContain("A long reason that comes last.");
  });

  it("a released story shows its commit and tag as evidence", () => {
    const evidence = model("story:toy-done").sections[0]!;
    expect(evidence.facts).toContainEqual(["Merge", "commit abc1234"]);
    expect(evidence.facts).toContainEqual(["Release", "tag v1.0.0"]);
    expect(model("story:toy-done").status.label).toBe("released");
  });

  it("flags a story that names an unknown item", () => {
    const orphan = model("story:toy-orphan");
    expect(JSON.stringify(orphan.sections)).toContain("unknown roadmap item");
  });

  it("a job shows verdict, model, effort and flags, and links story and item", () => {
    const job = model("job:job-2");
    const verdict = job.sections[0]!;
    expect(verdict.title).toBe("Verdict");
    expect(verdict.facts).toContainEqual(["Verdict", "REVIEW"]);
    expect(verdict.facts).toContainEqual(["Effort", "low"]);
    expect(verdict.paragraphs?.join(" ")).toContain("UNGROUNDED_CLAIM");
    expect(linked("job:job-2")).toEqual(["story:toy-done", "item:proven-item"]);
    expect(job.status.state).toBe("waiting");
    expect(model("job:job-1").status.state).toBe("active");
  });

  it("an old job line without a story still finds its item by name", () => {
    const old = structuredClone(fullBoard);
    delete old.jobs[0]!.story;
    old.jobs[0]!.roadmap_item = "Proven item";
    expect(
      describeEntity(old, "job:job-1")!
        .sections.flatMap((s) => s.links ?? [])
        .map((l) => l.key),
    ).toContain("item:proven-item");
  });

  it("a pull request lists its checks and the stories that name it", () => {
    expect(model("pr:7").sections[0]!.facts).toHaveLength(2);
    expect(linked("pr:7")).toEqual(["story:toy-build"]);
    expect(model("pr:7").status.state).toBe("blocked");
  });

  it("a check links to its lessons, and a lesson back to its check", () => {
    expect(linked("check:watchdog")).toEqual(["lesson:2"]);
    expect(model("check:watchdog").sections[0]!.facts).toContainEqual([
      "Lesson owed",
      "yes",
    ]);
    expect(linked("lesson:2")).toEqual(["check:watchdog"]);
    expect(model("check:disk").sections[1]!.empty).toContain("No lesson");
  });

  it("a box lists its items with their evidence and links them", () => {
    const box = model("box:page");
    expect(box.sections[0]!.facts).toContainEqual([
      "proven-item",
      "50% · commit:abc1234",
    ]);
    expect(linked("box:page")).toEqual(["item:proven-item"]);
    expect(model("box:lonely").status.state).toBe("blocked");
    expect(model("box:lonely").sections[1]!.empty).toContain("no roadmap item");
  });

  it("a milestone links its items; a stage links its story; a release its milestones", () => {
    expect(linked("milestone:m1")).toEqual([
      "item:proven-item",
      "item:claimed-item",
    ]);
    const stage = model(stageKey("toy-build", "build"));
    expect(stage.status.state).toBe("active");
    expect(stage.sections[1]!.facts).toContainEqual(["Owner", "Worker"]);
    expect(linked(stageKey("toy-build", "build"))).toEqual(["story:toy-build"]);
    expect(linked("release:v1")).toEqual(["milestone:m1", "milestone:m2"]);
  });

  it("an activity entry opens by its key", () => {
    const key = activityKey(fullBoard.timeline[0]!);
    expect(model(key).title).toBe("Job toy-task started");
  });

  it("returns null once the key is gone from the board", () => {
    expect(describeEntity(fullBoard, "item:gone")).toBeNull();
    expect(describeEntity(fullBoard, "garbage")).toBeNull();
    expect(describeEntity(fullBoard, "stage:toy-build/nope")).toBeNull();
  });

  it("does not throw on an older engine's board", () => {
    const old = structuredClone(fullBoard);
    delete old.stories;
    delete old.graph;
    delete old.architecture;
    delete old.lifecycle;
    expect(describeEntity(old, "item:proven-item")).not.toBeNull();
    expect(describeEntity(old, "story:toy-build")).toBeNull();
    expect(describeEntity(old, "box:page")).toBeNull();
  });
});
