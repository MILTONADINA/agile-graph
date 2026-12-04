import type { EvaluatedStory, MissionBoard } from "../types";
import { missionMatches } from "../view-model";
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

export function Stepper({ story }: { story: EvaluatedStory }) {
  return (
    <ol className="mission-stepper" aria-label="Stages">
      {story.stages.map((stage) => (
        <li key={stage.stage}>
          <Hit
            entity={stageKey(story.id, stage.stage)}
            className={`mission-step st-${stage.state}`}
            label={`${STAGE_TITLES[stage.stage] ?? stage.stage}: ${stage.state}`}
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
          <ul className="mission-cards">
            {list.map((story) => {
              const item = findItem(board, story.item)?.item;
              const live = board.jobs.find(
                (job) => job.story === story.id && LIVE.has(job.state),
              );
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
                      {live ? ` · live job ${live.label}` : ""}
                    </span>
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
