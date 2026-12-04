import { entityKey, stageKey } from "./entities";
import { inScope } from "./scope";
import { storyMatches } from "./Stories";
import { Bar, Empty, Hit, Legend, NoData, type ViewProps } from "./parts";

export function LifecycleView({ board, scope, query }: ViewProps) {
  const { lifecycle } = board;
  if (!lifecycle || !board.stories) return <NoData what="lifecycle" />;
  const stories = board.stories.filter(
    (story) =>
      inScope(scope.stories, story.id) && storyMatches(board, story, query),
  );
  const total = stories.length;
  const funnel = lifecycle.stages.map((stage) => {
    const states = stories.map(
      (story) => story.stages.find((entry) => entry.stage === stage.id)?.state,
    );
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
      <h3 className="mission-sec">Every story, every stage</h3>
      <Legend />
      {stories.length === 0 ? (
        <Empty>No story matches.</Empty>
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
              {stories.map((story) => (
                <tr key={story.id}>
                  <th scope="row">
                    <Hit entity={entityKey("story", story.id)}>
                      {story.title}
                    </Hit>
                  </th>
                  {lifecycle.stages.map((def) => {
                    const stage = story.stages.find(
                      (entry) => entry.stage === def.id,
                    );
                    return (
                      <td key={def.id}>
                        {stage ? (
                          <Hit
                            entity={stageKey(story.id, def.id)}
                            className={`mission-cell st-${stage.state}`}
                          >
                            <b>{stage.state}</b>
                            <span>{stage.detail}</span>
                          </Hit>
                        ) : (
                          <span className="mission-evidence">n/a</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
