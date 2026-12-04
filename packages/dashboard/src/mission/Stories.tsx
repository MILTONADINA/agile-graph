import type { EvaluatedStory, MissionBoard } from "../types";
import { missionAgo, missionMatches } from "../view-model";
import {
  LIVE,
  STAGE_TITLES,
  entityKey,
  findItem,
  stageKey,
  storyState,
} from "./entities";
import { emptyText } from "./empty";
import { inScope } from "./scope";
import { Empty, Hit, Legend, NoData, StateDot, type ViewProps } from "./parts";

export const STAGE_ORDER = [
  "spec",
  "build",
  "review",
  "verify",
  "checks",
  "merge",
  "release",
  "released",
] as const;

export function storyMatches(
  board: MissionBoard,
  story: EvaluatedStory,
  query: string,
): boolean {
  return missionMatches(query, [
    story.title,
    story.id,
    story.kind,
    story.item,
    findItem(board, story.item)?.item.name,
    story.pr === undefined ? undefined : `#${story.pr}`,
    story.current,
  ]);
}

/** Stories grouped by the stage they are in, in lifecycle order. */
export function groupStories(stories: EvaluatedStory[]) {
  return STAGE_ORDER.map((group) => ({
    group,
    stories: stories.filter((story) => story.current === group),
  })).filter((entry) => entry.stories.length > 0);
}

/** The stage that needs attention, and why, in words. */
export function storyReason(story: EvaluatedStory): string | null {
  const stage =
    story.stages.find((entry) => entry.state === "blocked") ??
    story.stages.find(
      (entry) => entry.stage === story.current && entry.state === "waiting",
    );
  if (!stage) return null;
  const who = stage.who === "owner" ? "the owner" : "an agent";
  return `${STAGE_TITLES[stage.stage] ?? stage.stage} is ${stage.state}: ${stage.detail}${
    stage.nextAction ? ` Next: ${stage.nextAction} (${who}).` : ""
  }`;
}

/** How long the story has been in its current stage, when the engine says. */
export function storyAge(story: EvaluatedStory, now: number): string | null {
  const stage = story.stages.find((entry) => entry.stage === story.current);
  return stage?.since ? missionAgo(stage.since, now).replace(" ago", "") : null;
}

export function Stepper({ story }: { story: EvaluatedStory }) {
  return (
    <ol className="mission-stepper" aria-label="Stages">
      {story.stages.map((stage) => (
        <li key={stage.stage}>
          <Hit
            entity={stageKey(story.id, stage.stage)}
            className={`mission-step st-${stage.state}`}
            label={`${STAGE_TITLES[stage.stage] ?? stage.stage}: ${stage.state}`}
            title={`${STAGE_TITLES[stage.stage] ?? stage.stage}: ${stage.state}`}
          >
            <span aria-hidden="true" />
          </Hit>
        </li>
      ))}
    </ol>
  );
}

export function StoriesView({ board, scope, query }: ViewProps) {
  if (!board.stories) return <NoData what="story" />;
  const stories = board.stories.filter(
    (story) =>
      inScope(scope.stories, story.id) && storyMatches(board, story, query),
  );
  if (stories.length === 0)
    return (
      <Empty>
        {emptyText({
          base: "No story matches. Stories come from stories.json.",
          noun: "story",
          unfiltered: board.stories.length,
          filters: { query, milestone: scope.milestone !== null },
        })}
      </Empty>
    );
  return (
    <div className="mission-stack">
      <Legend />
      {groupStories(stories).map(({ group, stories: list }) => (
        <section key={group}>
          <h3 className="mission-sec">
            {group === "released" ? "Released" : STAGE_TITLES[group]} (
            {list.length})
          </h3>
          <p className="mission-note bd-steps-key">
            Dots, left to right: {Object.values(STAGE_TITLES).join(", ")}.
          </p>
          <ul className="mission-cards">
            {list.map((story) => {
              const item = findItem(board, story.item)?.item;
              const live = board.jobs.find(
                (job) => job.story === story.id && LIVE.has(job.state),
              );
              const reason = storyReason(story);
              const age = storyAge(story, Date.parse(board.observedAt));
              const worker = story.liveJob ?? live;
              return (
                <li key={story.id} className="mission-card">
                  <Hit entity={entityKey("story", story.id)}>
                    <span className="mission-item-head">
                      <span>
                        <StateDot state={storyState(story)} /> {story.title}
                      </span>
                      <b>{story.kind ?? "story"}</b>
                    </span>
                    <span className="mission-evidence">
                      {item
                        ? `Item: ${item.name}`
                        : `Unknown item ${story.item}`}
                    </span>
                    <span className="mission-evidence">
                      {story.pr === undefined ? "No PR yet" : `PR #${story.pr}`}
                      {age ? ` · in this stage for ${age}` : ""}
                      {story.points !== undefined
                        ? ` · worth ${Math.round(story.points * 10) / 10} points`
                        : ""}
                    </span>
                    {worker && (
                      <span className="mission-evidence">
                        On it now: {worker.model ?? "an agent"}
                        {worker.summary ? `, ${worker.summary}` : ""}
                      </span>
                    )}
                    {reason && <span className="bd-reason">{reason}</span>}
                  </Hit>
                  <Stepper story={story} />
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
