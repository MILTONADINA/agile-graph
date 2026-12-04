import type { EvaluatedStory, MissionBoard } from "../types";
import { formatPercent } from "../view-model";
import { entityKey } from "./entities";
import { emptyText } from "./empty";
import { inScope } from "./scope";
import { STAGE_ORDER, storyMatches } from "./Stories";
import { LifecycleCell } from "./LifecycleCell";
import { shownState } from "./lifecycle-cell-model";
import { Bar, Empty, Hit, Legend, NoData, type ViewProps } from "./parts";

/** Stories under their milestone, each group ordered by current stage. */
export function groupByMilestone(
  board: MissionBoard,
  stories: EvaluatedStory[],
): {
  id: string;
  name: string;
  score: number | null;
  stories: EvaluatedStory[];
}[] {
  const rank = (story: EvaluatedStory) => STAGE_ORDER.indexOf(story.current);
  const byStage = (list: EvaluatedStory[]) =>
    [...list].sort((a, b) => rank(a) - rank(b));
  const groups = board.milestones.map((milestone) => {
    const ids = new Set(milestone.items.map((item) => item.id));
    return {
      id: milestone.id,
      name: milestone.name,
      score: milestone.score as number | null,
      stories: byStage(stories.filter((story) => ids.has(story.item))),
    };
  });
  const known = new Set(groups.flatMap((g) => g.stories.map((s) => s.id)));
  const rest = stories.filter((story) => !known.has(story.id));
  if (rest.length > 0)
    groups.push({
      id: "none",
      name: "No known milestone",
      score: null,
      stories: byStage(rest),
    });
  return groups.filter((group) => group.stories.length > 0);
}

export function LifecycleView({ board, scope, query }: ViewProps) {
  const { lifecycle } = board;
  if (!lifecycle || !board.stories) return <NoData what="lifecycle" />;
  const stories = board.stories.filter(
    (story) =>
      inScope(scope.stories, story.id) && storyMatches(board, story, query),
  );
  const total = stories.length;
  const funnel = lifecycle.stages.map((stage) => {
    const states = stories.map((story) => {
      const entry = story.stages.find((found) => found.stage === stage.id);
      return entry ? shownState(entry) : undefined;
    });
    return {
      stage,
      done: states.filter((state) => state === "done").length,
      active: states.filter((state) => state === "active").length,
    };
  });
  return (
    <div className="mission-stack">
      <ol className="mission-funnel" aria-label="Funnel">
        {funnel.map(({ stage, done, active }) => (
          <li key={stage.id} className="mission-card">
            <b>{stage.title}</b>
            <span className="mission-evidence">
              {done} done · {active} active
            </span>
            <Bar
              share={total === 0 ? 0 : (done / total) * 100}
              label={`${stage.title}: ${done} of ${total} done`}
            />
          </li>
        ))}
      </ol>
      <h3 className="mission-sec">
        Every story, every stage ({total} {total === 1 ? "story" : "stories"})
      </h3>
      <Legend />
      {stories.length === 0 ? (
        <Empty>
          {emptyText({
            base: "No story matches.",
            noun: "story",
            unfiltered: board.stories.length,
            filters: { query, milestone: scope.milestone !== null },
          })}
        </Empty>
      ) : (
        <div
          className="mission-table-wrap"
          tabIndex={0}
          role="region"
          aria-label="Every story, every stage"
        >
          <table className="mission-table">
            <thead>
              <tr>
                <th scope="col">Story</th>
                {lifecycle.stages.map((stage) => (
                  <th scope="col" key={stage.id}>
                    <span className="mission-th-title">{stage.title}</span>
                    <span className="mission-th-sub">{stage.owner}</span>
                    <span className="mission-th-sub">{stage.gate}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {groupByMilestone(board, stories).map((group) => [
                <tr key={`g-${group.id}`} className="mission-group">
                  <th scope="colgroup" colSpan={lifecycle.stages.length + 1}>
                    <span className="mission-group-label">
                      {group.name}
                      {group.score === null
                        ? ""
                        : ` · ${formatPercent(group.score)}`}{" "}
                      <small>
                        {group.stories.length}{" "}
                        {group.stories.length === 1 ? "story" : "stories"}
                      </small>
                    </span>
                  </th>
                </tr>,
                ...group.stories.map((story) => (
                  <tr key={story.id}>
                    <th scope="row">
                      <Hit entity={entityKey("story", story.id)}>
                        <span>{story.title}</span>
                        <small className="mission-evidence">
                          {[
                            story.kind,
                            story.pr === undefined ? "" : `PR #${story.pr}`,
                          ]
                            .filter(Boolean)
                            .join(" · ") || "no PR yet"}
                        </small>
                      </Hit>
                    </th>
                    {lifecycle.stages.map((def) => {
                      const stage = story.stages.find(
                        (entry) => entry.stage === def.id,
                      );
                      return (
                        <td key={def.id}>
                          {stage ? (
                            <LifecycleCell
                              story={story}
                              stage={stage}
                              now={Date.parse(board.observedAt)}
                            />
                          ) : (
                            <span className="mission-evidence">n/a</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                )),
              ])}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
