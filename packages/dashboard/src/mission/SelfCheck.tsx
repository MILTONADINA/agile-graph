import type { MissionBoard, MissionCheck } from "../types";
import {
  formatPercent,
  missionAgo,
  missionMatches,
  missionTime,
} from "../view-model";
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
import { humanizeTimes } from "./plain-time";
import {
  CHART,
  groupChecks,
  listedChecks,
  ownerOwedOf,
  ownerOwedUnknownText,
  redCountOf,
  lessonGroups,
  passCount,
  roundNumbers,
  scoreLine,
} from "./selfcheck-model";

export const checkLabel = (status: MissionCheck["status"]): string =>
  status === "green" ? "pass" : status === "not-set-up" ? "not set up" : status;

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
            <Pill state={checkState(check)}>{checkLabel(check.status)}</Pill>
            {check.lessonOwed && <Pill state="waiting">lesson owed</Pill>}
          </span>
          {check.status === "red" && check.failingSince && (
            <span className="mission-flag">
              failing since {missionAgo(check.failingSince, now)}
            </span>
          )}
          <span className="mission-evidence">
            {roundNumbers(humanizeTimes(check.detail, now))}
          </span>
          {check.cause && (
            <span className="mission-flag">
              Cause: {humanizeTimes(check.cause, now)}
            </span>
          )}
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

function Group({
  title,
  note,
  checks,
  board,
  level,
}: {
  title: string;
  note?: string;
  checks: MissionCheck[];
  board: MissionBoard;
  level: Level;
}) {
  if (checks.length === 0) return null;
  return (
    <section className="bd-group">
      <h4 className="bd-group-title">
        {title} ({checks.length})
      </h4>
      {note && <p className="mission-note">{note}</p>}
      <ul className="mission-list">
        {checks.map((check) => (
          <CheckRow key={check.id} board={board} check={check} level={level} />
        ))}
      </ul>
    </section>
  );
}

export function ScoreChart({
  history,
}: {
  history: MissionBoard["scoreHistory"];
}) {
  const line = scoreLine(history);
  if (!line) return null;
  return (
    <figure className="bd-score">
      <figcaption>
        Proven share over time: {formatPercent(line.first.share)} on{" "}
        {missionTime(line.first.at)}, now {formatPercent(line.last.share)}
      </figcaption>
      <svg
        viewBox={`0 0 ${CHART.w} ${CHART.h}`}
        role="img"
        aria-label={`Proven share went from ${formatPercent(line.first.share)} to ${formatPercent(line.last.share)}`}
      >
        <polyline points={line.points} className="bd-score-line" />
      </svg>
    </figure>
  );
}

function LessonList({
  board,
  lessons,
}: {
  board: MissionBoard;
  lessons: MissionBoard["lessons"];
}) {
  return (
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
              <span className="mission-evidence">Rule: {lesson.rule}</span>
              {lesson.check && (
                <span className="mission-evidence">
                  Answers check: {check?.title ?? lesson.check}
                </span>
              )}
              <small>{missionTime(lesson.at)}</small>
            </Hit>
          </li>
        );
      })}
    </ul>
  );
}

export function SelfCheckView({ board, query, level }: ViewProps) {
  const listed = listedChecks(board.checks);
  const checks = listed.filter((check) =>
    missionMatches(query, [check.id, check.title, check.detail, check.status]),
  );
  const groups = groupChecks(checks);
  const { passing, countable } = passCount(listed);
  const red = redCountOf(board);
  const owed = ownerOwedOf(board);
  const lessons = board.lessons.filter((lesson) =>
    missionMatches(query, [lesson.mistake, lesson.rule, lesson.check]),
  );
  const split = lessonGroups(lessons);
  return (
    <div className="mission-self">
      <div>
        <h3 className="mission-sec">
          Self-check · {passing} of {countable} pass · {red} red
        </h3>
        <p className="mission-note bd-owed-info">
          Owed to the owner:{" "}
          <b>{owed === null ? ownerOwedUnknownText(board) : owed}</b>. This is
          information, not a check: it shows in the header and on the owner
          card.
        </p>
        <ScoreChart history={board.scoreHistory} />
        {checks.length === 0 && (
          <Empty>
            {emptyText({
              base: "No self-check is configured.",
              noun: "check",
              unfiltered: listed.length,
              filters: { query, milestone: false },
            })}
          </Empty>
        )}
        <Group title="Red" checks={groups.red} board={board} level={level} />
        <Group
          title="Accepted"
          note="Known and accepted, with a reason and an expiry."
          checks={groups.accepted}
          board={board}
          level={level}
        />
        <Group
          title="Passing"
          checks={groups.passing}
          board={board}
          level={level}
        />
        <Group
          title="Not set up"
          note="These checks are switched off or have nothing to look at yet. They do not count as passing."
          checks={groups.notSetUp}
          board={board}
          level={level}
        />
      </div>
      <div>
        <h3 className="mission-sec">
          Lessons (answer a check) ({split.answering.length})
        </h3>
        {split.answering.length === 0 ? (
          <Empty>
            {emptyText({
              base: "No lesson answers a check yet.",
              noun: "lesson",
              unfiltered: board.lessons.filter((l) => l.check).length,
              filters: { query, milestone: false },
            })}
          </Empty>
        ) : (
          <LessonList board={board} lessons={split.answering} />
        )}
        <h3 className="mission-sec">Notes ({split.notes.length})</h3>
        {split.notes.length === 0 ? (
          <Empty>No note is recorded.</Empty>
        ) : (
          <LessonList board={board} lessons={split.notes} />
        )}
      </div>
    </div>
  );
}
