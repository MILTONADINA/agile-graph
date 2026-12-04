import type { MissionBoard, MissionCheck } from "../types";
import { missionAgo, missionMatches, missionTime } from "../view-model";
import { checkState, entityKey } from "./entities";
import { emptyText } from "./empty";
import {
  Empty,
  Hit,
  Observed,
  Pill,
  type Level,
  type ViewProps,
} from "./parts";

export function CheckRow({
  board,
  check,
  level,
}: {
  board: MissionBoard;
  check: MissionCheck;
  level: Level;
}) {
  const now = Date.parse(board.observedAt);
  return (
    <li className={`mission-check mission-check-${check.status}`}>
      <Hit entity={entityKey("check", check.id)}>
        <span className="mission-dot" aria-hidden="true" />
        <span className="mission-check-body">
          <span className="mission-check-head">
            <b>{check.title}</b>
            <Pill state={checkState(check)}>
              {check.status === "green" ? "pass" : check.status}
            </Pill>
            {check.lessonOwed && <Pill state="waiting">lesson owed</Pill>}
          </span>
          {check.status === "red" && check.failingSince && (
            <span className="mission-flag">
              failing since {missionAgo(check.failingSince, now)}
            </span>
          )}
          <span className="mission-evidence">{check.detail}</span>
          <span className="mission-why">{check.why}</span>
          {level === "developer" && (
            <small>
              {check.id} · <Observed at={check.observedAt} />
            </small>
          )}
        </span>
      </Hit>
    </li>
  );
}

export function SelfCheckView({ board, query, level }: ViewProps) {
  const checks = board.checks.filter((check) =>
    missionMatches(query, [check.id, check.title, check.detail, check.status]),
  );
  const passing = board.checks.filter((c) => c.status === "green").length;
  const lessons = board.lessons.filter((lesson) =>
    missionMatches(query, [lesson.mistake, lesson.rule, lesson.check]),
  );
  return (
    <div className="mission-self">
      <div>
        <h3 className="mission-sec">
          Self-check · {passing} pass · {board.checks.length - passing} not
          passing
        </h3>
        <ul className="mission-list">
          {checks.map((check) => (
            <CheckRow
              key={check.id}
              board={board}
              check={check}
              level={level}
            />
          ))}
        </ul>
      </div>
      <div>
        <h3 className="mission-sec">Lessons ({board.lessons.length})</h3>
        {lessons.length === 0 ? (
          <Empty>
            {emptyText({
              base: "No lesson is recorded yet.",
              noun: "lesson",
              unfiltered: board.lessons.length,
              filters: { query, milestone: false },
            })}
          </Empty>
        ) : (
          <ul className="mission-list">
            {lessons.map((lesson) => {
              const check = board.checks.find((c) => c.id === lesson.check);
              return (
                <li key={lesson.n} className="mission-item">
                  <Hit entity={entityKey("lesson", lesson.n)}>
                    <span className="mission-item-head">
                      <span>{lesson.mistake}</span>
                      <b>#{lesson.n}</b>
                    </span>
                    <span className="mission-evidence">
                      Rule: {lesson.rule}
                    </span>
                    <span className="mission-evidence">
                      {lesson.check
                        ? `Answers check: ${check?.title ?? lesson.check}`
                        : "Answers no check"}
                    </span>
                    <small>{missionTime(lesson.at)}</small>
                  </Hit>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
