import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MissionHeadlineText, MissionPanel } from "./MissionPage";
import { at, oldBoard as board } from "./mission/fixture";
import {
  missionAgo,
  missionHeadline,
  missionMatches,
  missionTicks,
} from "./view-model";

const panel = (
  tab: Parameters<typeof MissionPanel>[0]["tab"],
  query = "",
  level: "plain" | "developer" = "plain",
) =>
  renderToStaticMarkup(
    <MissionPanel board={board} tab={tab} level={level} query={query} />,
  );

describe("mission board page", () => {
  it("leads with the proven share, the working jobs and the next milestone", () => {
    const headline = missionHeadline(board);
    expect(headline).toMatchObject({ percent: 37.5, tone: "bad" });
    const html = renderToStaticMarkup(
      <MissionHeadlineText headline={headline} />,
    );
    expect(html).toContain("37.5% proven done");
    expect(html).toContain("1 job is working now");
    expect(html).toContain("1 self-evaluation check is red");
    expect(html).toContain("Next milestone: Toy milestone, target 2027-01-10.");
  });

  it("shows a claimed item without evidence as counted 0 and flagged", () => {
    const html = panel("Roadmap");
    expect(html).toContain("Claimed 80% but counted 0%: no evidence reference");
    expect(html).toContain("Evidence: commit:abc1234");
    expect(html).toContain("No evidence yet");
    expect(html).toContain("0 of 2 finished");
  });

  it("tells a flagged item what evidence it needs, and shows the id to developers", () => {
    const html = panel("Roadmap");
    expect(html).toContain(
      "Evidence must be a commit on the main branch whose message has the trailer <code>Roadmap: claimed-item</code>",
    );
    expect(html.match(/Evidence must be a commit/g)).toHaveLength(1);
    expect(html).not.toContain("id claimed-item");
    const developer = panel("Roadmap", "", "developer");
    expect(developer).toContain("id proven-item · weight 3");
    expect(developer).toContain("id claimed-item · weight 1");
  });

  it("lists only live jobs and red checks under Now", () => {
    const html = panel("Now");
    expect(html).toContain("toy-task");
    expect(html).not.toContain("finished-task");
    expect(html).toContain("Watchdog is running");
    expect(html).toContain("Without it, red checks go unseen.");
    expect(html).not.toContain("40% free");
  });

  it("ties each job to its roadmap item and shows audit flags to developers", () => {
    expect(panel("Team")).toContain("moves “Proven item”");
    expect(panel("Team")).toContain("no roadmap item");
    expect(panel("Team")).not.toContain("UNGROUNDED_CLAIM");
    expect(panel("Team", "", "developer")).toContain(
      "UNGROUNDED_CLAIM: no result line",
    );
  });

  it("counts a pull request's passing and failing required checks", () => {
    expect(panel("Pull requests")).toContain(
      "1 of 2 required checks passed, 1 failing",
    );
  });

  it("shows each next action with the time its evidence was observed", () => {
    const html = panel("Now");
    expect(html).toContain("Resolve watchdog");
    expect(html).toContain(`dateTime="${at}"`);
  });

  it("shows the activity feed with how long ago each entry happened", () => {
    expect(panel("Activity")).toContain("7 min ago");
    expect(missionAgo("2026-12-03T15:00:00-06:00", Date.parse(at))).toBe(
      "3 h ago",
    );
    expect(missionAgo("2026-12-01T18:00:00-06:00", Date.parse(at))).toBe(
      "2 days ago",
    );
  });

  it("shows the self-check beside the lessons taken from it", () => {
    const html = panel("Self-check");
    expect(html).toContain("Self-check · 1 pass · 1 not passing");
    expect(html).toContain("Rule: Read the verdict line");
  });

  it("marks where each milestone ends on the overall bar", () => {
    expect(
      missionTicks([
        { items: [{ weight: 1 }, { weight: 1 }] },
        { items: [{ weight: 6 }] },
      ]),
    ).toEqual([25]);
    expect(missionTicks([])).toEqual([]);
  });

  it("filters items, jobs and pull requests by the search text", () => {
    expect(panel("Team", "FINISHED")).not.toContain("toy-task");
    expect(panel("Roadmap", "claimed")).not.toContain("Proven item");
    expect(panel("Pull requests", "nothing-matches")).toContain(
      "No open pull request",
    );
    expect(missionMatches("  ", ["x"])).toBe(true);
    expect(missionMatches("b", ["abc", undefined])).toBe(true);
    expect(missionMatches("z", ["abc", undefined])).toBe(false);
  });

  it("escapes text that came from logs", () => {
    const hostile = structuredClone(board);
    hostile.jobs[0]!.label = '<img src=x onerror="alert(1)">';
    const html = renderToStaticMarkup(
      <MissionPanel board={hostile} tab="Team" level="plain" query="" />,
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});
