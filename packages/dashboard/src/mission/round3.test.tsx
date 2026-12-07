import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MilestoneLine, MissionPanel } from "../MissionPage";
import type { MissionBoard, RoleCard } from "../types";
import { MISSION_TABS, chipColumns, type MissionTab } from "../view-model";
import { boxText, isPeople } from "./arch-model";
import {
  noStoryIds,
  badgeText,
  jobBadges,
  mapGraph,
  nodeFact,
  nodeLabel,
} from "./map-model";
import { cellModel, shownState } from "./lifecycle-cell-model";
import { preAuditCount, preAuditText } from "./board-model";
import { humanizeTimes, plainWatchState } from "./plain-time";
import { ownerRows, unansweredForAgent } from "./now-model";
import { normalizeNext } from "./next-model";
import { behindText, checkStateWord, prCheckLines } from "./pr-model";
import { roleKind, roleView, unknownSources } from "./role-model";
import { NO_SCOPE } from "./scope";
import { bareBoard, minutesAgo, noon, round3Board } from "./fixture-round3";

const panel = (
  tab: MissionTab,
  board: MissionBoard = round3Board,
  level: "plain" | "developer" = "plain",
) =>
  renderToStaticMarkup(
    <MissionPanel board={board} tab={tab} level={level} query="" />,
  );
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const story = (id: string, board = round3Board) =>
  board.stories!.find((entry) => entry.id === id)!;
const now = Date.parse(noon);
const verifyOf = (id: string) =>
  story(id).stages.find((entry) => entry.stage === "verify")!;
const card = (id: RoleCard["id"], board = round3Board) =>
  board.roles!.find((entry) => entry.id === id)!;
/** The markup of one role card. */
const roleHtml = (html: string, id: string) => {
  const at = html.indexOf(`data-role="${id}"`);
  const start = html.lastIndexOf("<li", at);
  const next = html.indexOf('<li class="bd-role', at);
  return html.slice(start, next < 0 ? html.indexOf("</ul>", at) : next);
};

describe("Lifecycle: the Verify stage", () => {
  const html = panel("Lifecycle");
  it("adds a Verify column owned by the lead, after Review", () => {
    expect(html).toContain("Verify");
    expect(html).toContain("Orchestrator (lead)");
    expect(html).toContain(
      "Tests re-run by the lead and a deliberate break is caught",
    );
    expect(html.indexOf('mission-th-title">Review')).toBeLessThan(
      html.indexOf('mission-th-title">Verify'),
    );
    expect(html.indexOf('mission-th-title">Verify')).toBeLessThan(
      html.indexOf('mission-th-title">Checks'),
    );
  });
  it("shows what the lead verified and the break the tests caught", () => {
    const cell = cellModel(story("toy-done"), verifyOf("toy-done"), now);
    expect(cell.state).toBe("done");
    expect(cell.lines).toEqual([
      { label: "Verified by lead", text: "412 tests re-run and green" },
      {
        label: "Break caught",
        text: "removed the null guard; the reader test failed",
      },
    ]);
    expect(text(html)).toContain("Break caught: removed the null guard");
  });
  it("says a break is not applicable, with the reason", () => {
    const cell = cellModel(story("toy-docs"), verifyOf("toy-docs"), now);
    expect(cell.state).toBe("done");
    expect(cell.lines.at(-1)).toEqual({
      label: "Break not applicable",
      text: "documents only, no behaviour to break",
    });
  });
  it("is amber and partial when only a re-run is shown, even if the engine says done", () => {
    const stageOf = verifyOf("toy-partial");
    expect(stageOf.state).toBe("done");
    expect(shownState(stageOf)).toBe("active");
    const cell = cellModel(story("toy-partial"), stageOf, now);
    expect(cell.state).toBe("active");
    expect(cell.lines.at(-1)).toEqual({
      label: "Partial",
      text: "no break shown",
    });
    expect(text(html)).toContain("Partial: no break shown");
  });
  it("never counts a re-run alone as done in the funnel", () => {
    const funnel = html.slice(html.indexOf('aria-label="Funnel"'));
    const verify = funnel.slice(funnel.indexOf("<b>Verify</b>"));
    // toy-done and toy-docs are done; toy-partial is active.
    expect(text(verify.slice(0, 200))).toContain("2 done · 1 active");
  });
  it("leaves the review cell with at most three labelled lines and no long sentence", () => {
    const review = story("toy-done").stages.find((s) => s.stage === "review")!;
    const cell = cellModel(story("toy-done"), review, now);
    expect(cell.lines.length).toBeLessThanOrEqual(3);
    expect(cell.lines.map((line) => line.label)).toEqual([
      "Reviewed by",
      "Findings",
    ]);
    expect(cell.lines[0]!.text).toContain("(writer: model-a)");
    expect(cell.lines[1]!.text).toBe("1 round, latest: approved");
    expect(cell.detail).toBeNull();
  });
  it("shows the six stages it has when the engine sends no verify stage", () => {
    const bare = panel("Lifecycle", bareBoard);
    expect(bare).not.toContain("Verify");
    expect(bare).not.toContain("Break caught");
    expect(bare.match(/<th scope="col"/g)).toHaveLength(7);
  });
  it("explains the two facts in the stage drawer", () => {
    const html = renderToStaticMarkup(
      <MissionPanel board={round3Board} tab="Stories" level="plain" query="" />,
    );
    expect(html).toContain("Verify");
  });
});

describe("Team: role cards by kind", () => {
  const html = panel("Team");
  it("gives a person no working-now line", () => {
    const owner = roleHtml(html, "owner");
    expect(owner).toContain("Product owner");
    expect(owner).not.toContain("working now");
    expect(owner).not.toContain("finished today");
    expect(owner).toContain("acts only the owner can take");
  });
  it("names the orchestrating session and counts its decisions", () => {
    const lead = text(roleHtml(html, "orchestrator"));
    expect(lead).toContain("toy-session · model-lead · max");
    expect(lead).toContain("50 decisions today");
    expect(lead).not.toContain("Nobody has run a job");
    expect(lead).not.toContain("finished today");
    const view = roleView(round3Board, {
      ...card("orchestrator"),
      todayLabel: undefined,
      today: { jobs: 7, seconds: 0 },
    });
    expect(view.today).toBe("7 decisions today");
    const unnamed = roleView(round3Board, {
      ...card("orchestrator"),
      filledBy: [],
    });
    expect(unnamed.filled.top).toEqual(["the orchestrating session"]);
  });
  it("shows the watcher as a plain state, never a raw timestamp", () => {
    const watcher = text(roleHtml(html, "watch"));
    expect(watcher).toContain("running for 2 h, last poll 3 min ago");
    expect(watcher).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(watcher).not.toContain("unknown time");
    expect(
      plainWatchState(
        "running since an unknown time, last poll " + minutesAgo(3),
        now,
      ),
    ).toBe("running, last poll 3 min ago");
    expect(plainWatchState("not running", now)).toBe("not running");
  });
  it("shows the top two who filled it, the rest behind +n more", () => {
    const engineers = roleHtml(html, "engineer");
    expect(engineers).toContain("model-a");
    expect(engineers).toContain("model-b");
    expect(engineers).toContain("+2 more");
    const more = engineers.slice(engineers.indexOf("<details"));
    expect(more).toContain("model-c");
    expect(more).toContain("model-d");
    expect(engineers.slice(0, engineers.indexOf("<details"))).not.toContain(
      "model-c",
    );
  });
  it("keeps a worker role's working-now and finished-today line", () => {
    expect(text(roleHtml(html, "engineer"))).toContain(
      "1 working now · 2 finished today (22 min)",
    );
  });
  it("dims a role with nothing owed and nothing live to one line with its idle evidence", () => {
    const analyst = roleHtml(html, "analyst");
    expect(analyst).toContain("bd-role idle");
    expect(text(analyst)).toBe("Analysts no job recorded yet");
    const old = {
      ...round3Board,
      jobs: [
        ...round3Board.jobs,
        {
          ...round3Board.jobs[0]!,
          id: "j-analyst",
          role: "analyst",
          state: "done" as const,
          finishedAt: minutesAgo(60 * 24 * 2),
        },
      ],
    };
    expect(roleView(old, card("analyst")).dimmed).toBe(
      "no job today; last one 2 days ago",
    );
  });
  it("never dims the lead, the verifier or the release manager", () => {
    for (const id of ["orchestrator", "verifier", "release"] as const) {
      const empty: RoleCard = {
        ...card(id),
        owes: { count: 0, label: "x" },
        live: 0,
        today: { jobs: 0, seconds: 0 },
      };
      expect(roleView(round3Board, empty).dimmed, id).toBeNull();
    }
    expect(roleHtml(html, "release")).not.toContain("idle");
    expect(roleHtml(html, "orchestrator")).not.toContain("idle");
  });
  it("says so in the warn colour when a debt is unknown, never 0", () => {
    const reviewer = roleHtml(html, "reviewer");
    expect(reviewer).toContain('class="bd-unknown"');
    expect(text(reviewer)).toContain("unknown: could not read GitHub");
    expect(reviewer).not.toContain('<b class="bd-big">0</b>');
    expect(reviewer).not.toContain("bd-role idle");
    const incomplete = roleView(round3Board, {
      ...card("analyst"),
      incomplete: true,
    });
    expect(incomplete.unknown).toBe("unknown: could not read its sources");
    expect(incomplete.count).toBe("?");
    expect(incomplete.dimmed).toBeNull();
    expect(unknownSources(card("analyst"))).toBeNull();
  });
  it("guesses a kind from the role when the engine sends none", () => {
    expect(roleKind(card("owner", bareBoard))).toBe("person");
    expect(roleKind(card("watch", bareBoard))).toBe("service");
    expect(roleKind(card("engineer", bareBoard))).toBe("jobs");
    expect(roleKind(card("orchestrator", bareBoard))).toBe("session");
  });
});

describe("Team: jobs recorded before the audit", () => {
  const html = panel("Team");
  it("says it once at the top of the list and not on each row", () => {
    expect(preAuditCount(round3Board, round3Board.jobs)).toBe(2);
    expect(html.match(/recorded before the audit existed/g)).toHaveLength(1);
    expect(text(html)).toContain(
      "2 jobs today were recorded before the audit existed",
    );
    expect(html.indexOf("recorded before the audit existed")).toBeGreaterThan(
      html.indexOf("Jobs ("),
    );
    expect(html.indexOf("recorded before the audit existed")).toBeLessThan(
      html.indexOf("old-a"),
    );
    expect(html.toLowerCase()).not.toContain("not audited");
  });
  it("is silent when every job has a verdict, and singular for one", () => {
    expect(preAuditText(1)).toBe(
      "1 job today was recorded before the audit existed",
    );
    const clean = { ...round3Board, jobs: round3Board.jobs.slice(0, 3) };
    expect(panel("Team", clean)).not.toContain("before the audit existed");
  });
});

describe("Now", () => {
  const html = panel("Now");
  it("lists an owner item once, under the owner", () => {
    expect(html.match(/Answer a toy question/g)).toHaveLength(1);
    expect(html.indexOf("Answer a toy question")).toBeGreaterThan(
      html.indexOf("Owed to the owner"),
    );
    expect(html).toContain("Owed to the owner (2)");
  });
  it("lists only the agent's unanswered anomalies as judgement anomalies", () => {
    expect(html).toContain("Judgement anomalies (1)");
    expect(html).toContain("An agent must answer this");
    expect(
      unansweredForAgent(round3Board.anomalies!, round3Board.owed).map(
        (entry) => entry.id,
      ),
    ).toEqual(["a3"]);
  });
  it("adds a needs-owner anomaly the owed list lacks to the owner group, once", () => {
    const rows = ownerRows(
      [
        ...round3Board.anomalies!,
        {
          id: "o9",
          class: "needs-owner",
          what: "Only an anomaly",
          next: "Do it",
          at: noon,
          answered: false,
        },
      ],
      round3Board.owed,
      (kind, id) => `${kind}:${id}`,
    );
    expect(rows.map((row) => row.id)).toEqual(["o1", "o2", "o9"]);
    expect(rows[2]!.entity).toBe("anomaly:o9");
  });
  it("shows each Next row with its rank, its reason and what blocks it", () => {
    expect(html).toContain('data-rank="1"');
    expect(html).toContain('data-rank="3"');
    expect(html).toContain("no story yet: plan it");
    expect(html).toContain("its story Toy later waits for review");
    expect(text(html)).toContain("blocked by Proven item");
  });
  it("sets a blocked row back and no other", () => {
    expect(html.match(/bd-next-blocked/g)).toHaveLength(1);
    const blocked = html.slice(html.indexOf("bd-next-blocked"));
    expect(blocked.slice(0, 120)).toContain('data-rank="3"');
  });
  it("falls back to the position when the engine sends no rank", () => {
    const row = normalizeNext(round3Board, { kind: "check", action: "x" }, 4);
    expect(row.rank).toBe(5);
    expect(row.blocked).toBe(false);
  });
  it("does not list the owed-to-the-owner line among red checks", () => {
    const red = html.slice(
      html.indexOf("Red checks"),
      html.indexOf("Next, in"),
    );
    expect(red).not.toContain("Items owed to the owner");
    expect(red).toContain("No owner item is older than 7 days");
  });
});

describe("Map", () => {
  const html = panel("Map");
  const graph = mapGraph(round3Board, NO_SCOPE, "", {
    hideFinished: true,
    hideJobs: true,
  });
  it("has no Jobs column by default and a count badge on each story", () => {
    expect(html).not.toContain(">Jobs</span>");
    expect(graph.nodes.some((n) => n.type === "job")).toBe(false);
    const badge = jobBadges(round3Board).get("story:toy-build")!;
    expect(badgeText(badge)).toBe("2 jobs");
    expect(html).toContain("2 jobs");
    expect(html).toContain('class="map-badge live"');
    expect(badgeText(jobBadges(round3Board).get("story:toy-done")!)).toBe(
      "1 job",
    );
    expect(jobBadges(round3Board).get("story:toy-done")!.live).toBe(0);
  });
  it("offers a toggle for the Jobs column", () => {
    expect(html).toContain("Show the Jobs column");
    const shown = mapGraph(round3Board, NO_SCOPE, "", {
      hideFinished: true,
      hideJobs: false,
    });
    expect(shown.nodes.some((n) => n.id === "job:job-1")).toBe(true);
  });
  it("names a job by its summary and model when the column is shown", () => {
    const job = {
      ...round3Board.jobs[0]!,
      id: "job-1",
      summary: "Write the toy parser",
      model: "model-a",
      effort: undefined,
    };
    const board = { ...round3Board, jobs: [job] };
    const node = board.graph!.nodes.find((n) => n.id === "job:job-1")!;
    expect(nodeLabel(board, node)).toBe("Write the toy parser");
    expect(nodeFact(board, node)).toBe("model-a");
    expect(nodeLabel({ ...board, jobs: [] }, node)).toBe(node.label);
  });
  it("dashes only unplanned items; a proven item with no story is solid with a note", () => {
    expect(noStoryIds(round3Board)).toEqual(new Set(["item:found-item"]));
    const dashed = graph.nodes.filter((node) => node.unplanned);
    expect(dashed.map((node) => node.id)).toEqual([
      "item:claimed-item",
      "item:fresh-item",
    ]);
    expect(html.match(/map-node st-\w+ unplanned/g)).toHaveLength(2);
    expect(html).toMatch(/map-node st-done nostory"/);
    const found = graph.nodes.find((n) => n.id === "item:found-item")!;
    expect(nodeFact(round3Board, found)).toBe("100% proven · no story");
    const fresh = graph.nodes.find((n) => n.id === "item:fresh-item")!;
    expect(nodeFact(round3Board, fresh)).toBe("not planned yet");
  });
  it("shows a legend only for what is drawn", () => {
    expect(html).toContain("dashed: not planned yet");
    expect(html).toContain("solid, no story");
    expect(html).toContain("n jobs on a story");
    const plain = {
      ...round3Board,
      graph: {
        ...round3Board.graph!,
        nodes: round3Board.graph!.nodes.filter(
          (n) =>
            ![
              "item:found-item",
              "item:fresh-item",
              "item:claimed-item",
            ].includes(n.id),
        ),
      },
    };
    const less = panel("Map", plain);
    expect(less).not.toContain("not planned yet");
    expect(less).not.toContain("solid, no story");
  });
});

describe("Architecture", () => {
  const html = panel("Architecture");
  const boxHtml = (id: string) => {
    const start = html.indexOf(`data-box="${id}"`);
    return html.slice(start, html.indexOf("</div>", start));
  };
  it("shows a people box as '<n> <label>' with no percent and no items proven", () => {
    const team = boxHtml("team");
    expect(team).toContain("3 fix rounds waiting");
    expect(team).not.toContain("%");
    expect(team).not.toContain("proven");
    expect(team).not.toContain("no item");
    expect(boxHtml("owner-box")).toContain("2 acts only the owner can take");
    expect(boxHtml("page")).toContain("items proven");
  });
  it("treats a box that names a role as a people box even without a kind", () => {
    const box = { ...round3Board.architecture!.boxes[0]!, kind: undefined };
    expect(isPeople(box)).toBe(true);
    expect(boxText(round3Board, box).owes).toBe("3 fix rounds waiting");
    expect(boxText(round3Board, box).percent).toBeNull();
  });
  it("says a people box's debt is unknown instead of 0", () => {
    const box = {
      ...round3Board.architecture!.boxes[0]!,
      owes: { count: 0, label: "x", unknown: ["GitHub"] },
    };
    expect(boxText(round3Board, box).owes).toBe(
      "unknown: could not read GitHub",
    );
  });
  it("draws one svg for the arrows, measured in the browser", () => {
    expect(html).toContain("mission-arch-arrows");
  });
});

describe("Self-check", () => {
  const html = panel("Self-check");
  it("keeps the owed-to-the-owner line out of the check list and counts", () => {
    expect(html).not.toContain("Items owed to the owner");
    expect(text(html)).toContain("Owed to the owner: 2");
    expect(text(html)).toContain("information, not a check");
    // Four checks of the depth board plus the aging check; owner-owed is not one.
    const listed = round3Board.checks.filter((c) => c.id !== "owner-owed");
    const passing = listed.filter((c) => c.status === "green").length;
    const countable = listed.filter((c) => c.status !== "not-set-up").length;
    expect(html).toContain(`${passing} of ${countable} pass`);
  });
  it("shows the aging check like any check, with its cause", () => {
    expect(html).toContain("No owner item is older than 7 days");
    expect(text(html)).toContain("Cause: note o2 has waited since 9 days ago");
  });
  it("writes every time as a human age", () => {
    expect(text(html)).toContain("roadmap updated 5 h ago, last merge 3 h ago");
    expect(html).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(humanizeTimes(`at ${minutesAgo(120)}`, now)).toBe("at 2 h ago");
    expect(humanizeTimes("no time here", now)).toBe("no time here");
  });
  it("says unknown when the engine could not count what is owed", () => {
    const unknown = {
      ...round3Board,
      headline: {
        ...round3Board.headline,
        ownerOwed: null,
        ownerOwedUnknown: ["notes"],
      },
    };
    expect(text(panel("Self-check", unknown))).toContain(
      "Owed to the owner: unknown: could not read notes",
    );
  });
});

describe("Roadmap", () => {
  const html = panel("Roadmap");
  const row = (name: string) => {
    const start = html.indexOf(`</span> ${name}</span>`);
    const from = html.lastIndexOf("<li", start);
    return html.slice(from, html.indexOf("</li>", start));
  };
  it("gives an item not started a grey dot", () => {
    const fresh = row("Fresh item");
    expect(fresh).toContain("mission-state st-todo");
    expect(fresh).not.toContain("st-blocked");
    expect(fresh).not.toContain("flagged");
  });
  it("makes the dot red only for a claim above what is counted", () => {
    const claimed = row("Claimed item");
    expect(claimed).toContain("mission-state st-blocked");
    expect(claimed).toContain("flagged");
    expect(claimed).toContain("Claimed 80% but counted 0%");
  });
  it("says no evidence yet once per item", () => {
    expect(row("Fresh item").match(/no evidence/gi)).toHaveLength(1);
  });
});

describe("Header and pull requests", () => {
  it("splits milestone chips evenly or keeps one row", () => {
    expect(chipColumns(6, 6)).toBe(6);
    expect(chipColumns(6, 3)).toBe(3);
    expect(chipColumns(6, 2)).toBe(2);
    expect(chipColumns(4, 3)).toBe(2);
    expect(chipColumns(5, 3)).toBe(3);
    expect(chipColumns(1, 3)).toBe(1);
    expect(chipColumns(0, 3)).toBe(1);
    const html = renderToStaticMarkup(
      <MilestoneLine milestones={round3Board.milestones} />,
    );
    expect(round3Board.milestones).toHaveLength(6);
    expect(html).toContain("--cols:6");
    expect(html).toContain("--cols-mid:3");
    expect(html).toContain("--cols-narrow:2");
  });
  const html = panel("PRs");
  it("lists the required checks by name with their state on expand", () => {
    const first = html.slice(html.indexOf("#7"), html.indexOf("#9"));
    expect(first).toContain('aria-expanded="false"');
    expect(first).toContain("Show checks of #7");
    const names = text(first);
    expect(names).toContain("failing unit tests");
    expect(names).toContain("running lint");
    expect(names).toContain("passed build");
    expect(names).toContain("Behind main by 4");
    expect(checkStateWord("COMPLETED")).toBe("completed");
  });
  it("copes with an engine that sends no check names or no behind count", () => {
    const second = html.slice(html.indexOf("#9"));
    expect(second).toContain("sent no check names");
    expect(second).not.toContain("Behind main");
    expect(behindText({ number: 1, requiredChecks: [], behind: 0 })).toBe(
      "Up to date with main",
    );
    expect(
      prCheckLines({ number: 1, requiredChecks: [], failing: ["lint"] }),
    ).toEqual({
      named: false,
      lines: [{ name: "lint", state: "failing", tone: "bad" }],
    });
  });
});

describe("every round 3 field is optional", () => {
  it.each(MISSION_TABS)("renders the %s tab without them", (tab) => {
    for (const level of ["plain", "developer"] as const) {
      expect(() => panel(tab, bareBoard, level)).not.toThrow();
      expect(() => panel(tab, round3Board, level)).not.toThrow();
    }
  });
  it("makes no round 3 claim when the fields are absent", () => {
    const bare = [
      panel("Team", bareBoard),
      panel("Lifecycle", bareBoard),
    ].join();
    expect(bare).not.toContain("unknown: could not read");
    expect(bare).not.toContain("Partial: no break shown");
    expect(panel("PRs", bareBoard)).toContain("sent no check names");
  });
  it("copes with a headline that has no owed count", () => {
    const board = structuredClone(round3Board);
    delete board.headline.ownerOwed;
    expect(() => panel("Self-check", board)).not.toThrow();
    expect(text(panel("Self-check", board))).toContain("Owed to the owner: 2");
  });
});
