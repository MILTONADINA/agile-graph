import type { MissionBoard, MissionMilestone } from "../types";
import { findItem, nextTarget, parseKey } from "./entities";

/** What the milestone filter keeps; a null set means nothing is filtered. */
export interface Scope {
  milestone: MissionMilestone | null;
  items: Set<string> | null;
  stories: Set<string> | null;
  jobs: Set<string> | null;
  prs: Set<number> | null;
}

export const NO_SCOPE: Scope = {
  milestone: null,
  items: null,
  stories: null,
  jobs: null,
  prs: null,
};

export function buildScope(
  board: MissionBoard,
  milestoneId: string | null,
): Scope {
  const milestone = board.milestones.find((m) => m.id === milestoneId) ?? null;
  if (!milestone) return NO_SCOPE;
  const items = new Set(milestone.items.map((item) => item.id));
  const stories = (board.stories ?? []).filter((story) =>
    items.has(story.item),
  );
  const storyIds = new Set(stories.map((story) => story.id));
  const jobs = board.jobs.filter((job) =>
    job.story
      ? storyIds.has(job.story)
      : items.has(findItem(board, job.roadmap_item)?.item.id ?? ""),
  );
  return {
    milestone,
    items,
    stories: storyIds,
    jobs: new Set(jobs.map((job) => job.id)),
    prs: new Set(
      stories.flatMap((story) => (story.pr === undefined ? [] : [story.pr])),
    ),
  };
}

export const inScope = <T>(set: Set<T> | null, id: T): boolean =>
  !set || set.has(id);

export type NextGroup = "scoped" | "project" | "hidden";

/**
 * Where a Next action falls under the milestone filter. Its target (item or
 * job) must belong to the selected milestone to stay; an action with no
 * milestone, such as a check or a job outside every item, is project-wide.
 */
export function nextGroup(
  board: MissionBoard,
  scope: Scope,
  entry: { kind: string; action: string; evidence: string },
): NextGroup {
  if (!scope.milestone) return "scoped";
  const target = nextTarget(board, entry);
  const parsed = target ? parseKey(target) : null;
  if (!parsed) return "project";
  if (parsed.kind === "item")
    return inScope(scope.items, parsed.id) ? "scoped" : "hidden";
  if (parsed.kind === "job") {
    if (inScope(scope.jobs, parsed.id)) return "scoped";
    const job = board.jobs.find((entry) => entry.id === parsed.id);
    const story = job?.story
      ? (board.stories ?? []).find((s) => s.id === job.story)
      : undefined;
    const item = findItem(board, story ? story.item : job?.roadmap_item);
    return item ? "hidden" : "project";
  }
  return "project";
}
