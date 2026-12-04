import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MissionPanel } from "../MissionPage";
import type { MissionBoard } from "../types";
import type { MissionTab } from "../view-model";
import {
  decisionActions,
  dispositionOf,
  dispositionText,
  duration,
  effortLabel,
  filterDecisions,
  groupJobsByRole,
  reviewLine,
} from "./board-model";
import { describeEntity } from "./describe";
import { fullBoard } from "./fixture";
import { depthBoard } from "./fixture-board";
import { filledByText } from "./RoleCards";

const panel = (
  tab: MissionTab,
  board: MissionBoard = depthBoard,
  level: "plain" | "developer" = "plain",
) =>
  renderToStaticMarkup(
    <MissionPanel board={board} tab={tab} level={level} query="" />,
  );
const job = (id: string) => depthBoard.jobs.find((j) => j.id === id)!;

describe("role cards", () => {
  const html = panel("Team");
  it("leads with a card per role, in the order sent", () => {
    const titles = depthBoard.roles!.map((role) => role.title);
    const at = titles.map((title) => html.indexOf(title));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html.indexOf("Product owner")).toBeLessThan(html.indexOf("Jobs ("));
  });
  it("shows what the role owes as the one big number, with its label", () => {
    expect(html).toContain('<b class="bd-big due">3</b><span>decisions owed');
    expect(html).toContain("fix rounds waiting");
    expect(html).toContain(
      '<b class="bd-big">0</b><span>ready to merge or release',
    );
  });
  it("lets the lead card span the row and each card open a drawer", () => {
    expect(html).toContain('class="bd-role kind-session lead"');
    expect(html.match(/ lead"/g)).toHaveLength(1);
    expect(html).toContain('data-entity="role:engineer"');
    expect(html).toContain("1 working now · 2 finished today (22 min)");
  });
  it("says who fills a role and leaves out an effort that is not a level", () => {
    expect(filledByText(depthBoard.roles![2]!)).toBe(
      "toy-engine · model-a · high (3 jobs)",
    );
    expect(effortLabel("default (not set)")).toBeUndefined();
    expect(effortLabel("xhigh")).toBe("xhigh");
  });
  it("shows the fallback and only the job list when roles are absent", () => {
    const old = panel("Team", fullBoard);
    expect(old).toContain("does not send role data");
    expect(old).not.toContain("bd-roles");
    expect(old).not.toContain("bd-lead");
    expect(old).toContain("toy-task");
    expect(old).not.toContain("lead: ");
  });
});

describe("flow tiles", () => {
  const html = panel("Team");
  it("shows the five tiles with their counts and opens each list", () => {
    for (const label of [
      "merged today",
      "open pull requests",
      "in progress",
      "rejected today",
      "fix rounds today",
    ])
      expect(html).toContain(`<span>${label}</span>`);
    expect(html).toContain('data-entity="flow:mergedToday"');
    expect(html).toContain('<b class="bd-big">2</b><span>merged today');
  });
  it("lists a tile's keys in its drawer", () => {
    const model = describeEntity(depthBoard, "flow:openPrs")!;
    expect(model.sections[0]!.links!.map((l) => l.key)).toEqual([
      "pr:7",
      "pr:9",
    ]);
    expect(describeEntity(fullBoard, "flow:openPrs")).toBeNull();
  });
});

describe("lead panel", () => {
  const html = panel("Team");
  it("marks an overdue periodic review in the bad colour", () => {
    expect(html).toContain('class="bd-review-line bd-bad"');
    expect(html).toContain("(overdue)");
    expect(html).toContain("1 finding");
    expect(html).toContain("1 lesson owed");
    expect(html).toContain("The toy reader has no error path");
  });
  it("shows the last 8 decisions and filters by action", () => {
    const all = depthBoard.lead!.decisions;
    expect(all).toHaveLength(10);
    expect(filterDecisions(all, null)).toHaveLength(8);
    expect(filterDecisions(all, "accept").map((d) => d.action)).toEqual([
      "accept",
      "accept",
      "accept",
    ]);
    expect(decisionActions(all)).toContain("request-changes");
    expect(html.match(/data-entity="decision:/g)).toHaveLength(8);
    expect(html).toContain('aria-pressed="true">all<');
  });
  it("opens a decision with its evidence", () => {
    const key = html.match(/data-entity="(decision:[^"]+)"/)![1]!;
    const model = describeEntity(depthBoard, key)!;
    expect(model.subtitle).toBe("Lead decision");
    expect(model.sections[0]!.paragraphs![0]).toContain("evidence for");
  });
});

describe("jobs grouped by role", () => {
  const groups = groupJobsByRole(depthBoard.roles!, depthBoard.jobs);
  it("groups in role order, live first then newest, with the unassigned last", () => {
    expect(groups.map((g) => g.id)).toEqual([
      "engineer",
      "reviewer",
      "unassigned",
    ]);
    expect(groups[0]!.jobs.map((j) => j.id)).toEqual([
      "j-build-1",
      "j-fix",
      "j-build-0",
    ]);
  });
  const html = panel("Team");
  it("leads a row with the plain summary, then the result when finished", () => {
    expect(html).toContain("Write the toy parser");
    expect(html).toContain("Write the toy reader: reader added with tests");
    expect(html).toContain("2 finished, 22 min run time");
    expect(html).toContain("Unassigned (older job lines without a role)");
  });
  it("puts the auditor verdict and flags beside the lead's decision", () => {
    expect(html).toContain("auditor: clean");
    expect(html).toContain("auditor: review");
    expect(html).toContain("no result was written down");
    expect(html).toContain("a lint or type check was switched off");
    expect(html).toContain("lead: accept");
    expect(html).toContain("lead: fix");
    expect(html).toContain("lead: not decided yet");
    expect(dispositionText(dispositionOf(depthBoard, job("j-old")))).toBe(
      "not decided yet",
    );
    expect(dispositionOf(fullBoard, job("j-old"))).toBeNull();
  });
  it("shows who, with the effort only when it is a real level", () => {
    expect(html).toContain("model-a · high · started");
    expect(html).toContain("model-a · started");
    expect(html).not.toContain("default (not set)");
  });
  it("shows the review job and its verdict, flagging the same model as the author", () => {
    const line = reviewLine(
      depthBoard,
      job("j-build-0"),
      depthBoard.stories!.find((s) => s.id === "toy-done"),
    )!;
    expect(line).toMatchObject({
      by: "model-a",
      verdict: "approve",
      sameModel: true,
    });
    expect(html).toContain("reviewed by model-a: approve");
    expect(html).toContain("same model as the author");
  });
  it("does not repeat the story and the roadmap item", () => {
    expect(html).not.toContain("builds “");
    expect(html).not.toContain("moves “");
    expect(html).toContain("Story: Toy build");
  });
  it("names durations in plain units", () => {
    expect(duration(40)).toBe("40 s");
    expect(duration(3900)).toBe("1 h 5 min");
  });
});

describe("drawers of the new entities", () => {
  it("opens a role with what it owes, its live jobs and finished work", () => {
    const model = describeEntity(depthBoard, "role:engineer")!;
    const titles = model.sections.map((s) => s.title);
    expect(titles).toContain("Owes now: fix rounds waiting");
    expect(titles).toContain("Working now");
    expect(titles).toContain("Latest finished work");
    const owed = model.sections.find((s) => s.title.startsWith("Owes"))!;
    expect(owed.links![0]!.key).toBe("story:toy-later");
    expect(
      model.sections.find((s) => s.title === "Working now")!.links![0]!.key,
    ).toBe("job:j-build-1");
  });
  it("describes a job in plain words with the audit, the lead and the run", () => {
    const fix = describeEntity(depthBoard, "job:j-fix")!;
    const text = JSON.stringify(fix.sections);
    expect(text).toContain("automatic audit says: review");
    expect(text).toContain("no result was written down");
    expect(text).toContain("The lead decided: fix.");
    const live = describeEntity(depthBoard, "job:j-build-1")!;
    const running = live.sections.find((s) => s.title === "Running now")!;
    expect(JSON.stringify(running.facts)).toContain("10 min");
    expect(JSON.stringify(running.facts)).toContain("33% used");
    expect(JSON.stringify(running.facts)).toContain("running the parser tests");
    const built = describeEntity(depthBoard, "job:j-build-0")!;
    expect(built.sections.find((s) => s.title === "Review")).toBeDefined();
  });
  it("describes a pull request with failing checks and the story's stages", () => {
    const model = describeEntity(depthBoard, "pr:7")!;
    const text = JSON.stringify(model.sections);
    expect(text).toContain("unit tests");
    expect(text).toContain("The unit tests fail");
    expect(
      model.sections.find((s) => s.title === "The story's stages")!.steps,
    ).toHaveLength(6);
  });
});
