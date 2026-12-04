import { useEffect, useMemo, useRef, useState } from "react";
import type { Api } from "./api";
import { ErrorNotice, Loading, useResource } from "./components";
import type {
  MissionBoard,
  MissionCheck,
  MissionItem,
  MissionJob,
  MissionMilestone,
} from "./types";
import {
  missionAgo,
  missionHeadline,
  missionMatches,
  missionTicks,
  missionTime,
  type MissionHeadline,
} from "./view-model";

const REFRESH_MS = 15_000;
const TABS = [
  "Now",
  "Roadmap",
  "Team",
  "Pipeline",
  "PRs",
  "Activity",
  "Next",
  "Owed",
  "Self-evaluation",
] as const;
type Tab = (typeof TABS)[number];
type Level = "plain" | "developer";

const LIVE = new Set(["starting", "running", "auditing"]);

function Bar({ share, label }: { share: number; label: string }) {
  const clamped = Math.max(0, Math.min(100, share));
  return (
    <div
      className="mission-bar"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
    >
      <i style={{ width: `${clamped}%` }} />
    </div>
  );
}

function Observed({ at }: { at: string }) {
  return (
    <time className="mission-observed" dateTime={at}>
      observed {missionTime(at)}
    </time>
  );
}

export function MissionHeadlineText({
  headline,
}: {
  headline: MissionHeadline;
}) {
  return (
    <p className="mission-headline">
      This project is{" "}
      <strong className={`mission-tone-${headline.tone}`}>
        {headline.percent}% proven done
      </strong>
      . {headline.working}
      {headline.next && <> {headline.next}</>}
    </p>
  );
}

function MilestoneLine({ milestones }: { milestones: MissionMilestone[] }) {
  return (
    <ol className="mission-line" aria-label="Milestones">
      {milestones.map((milestone, index) => (
        <li key={milestone.id}>
          <div className="mission-line-head">
            <b>
              M{index + 1} · {Math.round(milestone.score)}%
            </b>
            <span>by {milestone.target}</span>
          </div>
          <Bar share={milestone.score} label={milestone.name} />
          <span className="mission-line-name">{milestone.name}</span>
        </li>
      ))}
    </ol>
  );
}

function CheckRow({ check, level }: { check: MissionCheck; level: Level }) {
  return (
    <li className={`mission-check mission-check-${check.status}`}>
      <span className="mission-dot" aria-hidden="true" />
      <div>
        <b>{check.title}</b>
        <span className="mission-status">
          {check.status === "green" ? "pass" : check.status}
        </span>
        <p>{check.detail}</p>
        <p className="mission-why">{check.why}</p>
        {level === "developer" && (
          <small>
            {check.id} · <Observed at={check.observedAt} />
          </small>
        )}
      </div>
    </li>
  );
}

function ItemRow({ item, level }: { item: MissionItem; level: Level }) {
  const flagged = item.flags.length > 0;
  return (
    <li className={flagged ? "mission-item flagged" : "mission-item"}>
      <div className="mission-item-head">
        <span>{item.name}</span>
        <b>{Math.round(item.countedProgress)}%</b>
      </div>
      <Bar share={item.countedProgress} label={item.name} />
      <p className="mission-evidence">
        {item.evidence ? `Evidence: ${item.evidence}` : "No evidence yet"}
        {item.note ? ` · ${item.note}` : ""}
      </p>
      {flagged && (
        <p className="mission-flag">
          Claimed {item.progress}% but counted {item.countedProgress}%:{" "}
          {item.flags.join("; ")}
        </p>
      )}
      {flagged && (
        <p className="mission-hint">
          Evidence must be a commit on the main branch whose message has the
          trailer <code>Roadmap: {item.id}</code>
        </p>
      )}
      {level === "developer" && (
        <small>
          id {item.id} · weight {item.weight}
        </small>
      )}
    </li>
  );
}

function JobRow({ job, level }: { job: MissionJob; level: Level }) {
  const live = LIVE.has(job.state);
  return (
    <li className={live ? "mission-job live" : "mission-job"}>
      <div className="mission-item-head">
        <span>
          {live && <span className="spinner" aria-hidden="true" />}
          {job.label}
        </span>
        <b
          className={`mission-verdict mission-verdict-${job.verdict ?? "none"}`}
        >
          {job.verdict ?? job.state}
        </b>
      </div>
      <p className="mission-evidence">
        {job.state} · {job.provider} {job.model}
        {job.roadmap_item
          ? ` · moves “${job.roadmap_item}”`
          : " · no roadmap item"}
      </p>
      {level === "developer" && (
        <>
          <small>
            {job.id} · started {missionTime(job.started)}
          </small>
          {(job.flags ?? []).map((flag) => (
            <p className="mission-flag" key={`${flag.code}-${flag.detail}`}>
              {flag.code}: {flag.detail}
            </p>
          ))}
        </>
      )}
    </li>
  );
}

function Empty({ children }: { children: string }) {
  return <p className="mission-empty">{children}</p>;
}

export function MissionPanel({
  board,
  tab,
  level,
  query,
}: {
  board: MissionBoard;
  tab: Tab;
  level: Level;
  query: string;
}) {
  const match = (...parts: (string | undefined)[]) =>
    missionMatches(query, parts);
  const red = board.checks.filter((check) => check.status === "red");
  const jobs = board.jobs.filter((job) =>
    match(job.label, job.id, job.roadmap_item, job.state, job.verdict),
  );

  if (tab === "Now") {
    const live = jobs.filter((job) => LIVE.has(job.state));
    return (
      <>
        <h3 className="mission-sec">Working now ({live.length})</h3>
        {live.length === 0 ? (
          <Empty>No job is running.</Empty>
        ) : (
          <ul className="mission-list">
            {live.map((job) => (
              <JobRow key={job.id} job={job} level={level} />
            ))}
          </ul>
        )}
        <h3 className="mission-sec">Red checks ({red.length})</h3>
        {red.length === 0 ? (
          <Empty>Every self-evaluation check is green.</Empty>
        ) : (
          <ul className="mission-list">
            {red.map((check) => (
              <CheckRow key={check.id} check={check} level={level} />
            ))}
          </ul>
        )}
      </>
    );
  }

  if (tab === "Roadmap")
    return (
      <>
        {board.milestones.map((milestone) => {
          const items = milestone.items.filter((item) =>
            match(item.name, item.evidence, item.note, milestone.name),
          );
          if (items.length === 0) return null;
          const finished = milestone.items.filter(
            (item) => item.countedProgress >= 100,
          ).length;
          return (
            <section key={milestone.id} className="mission-mile">
              <h3 className="mission-sec">
                {milestone.name} · {Math.round(milestone.score)}% · {finished}{" "}
                of {milestone.items.length} finished · by {milestone.target}
              </h3>
              <ul className="mission-list">
                {items.map((item) => (
                  <ItemRow key={item.name} item={item} level={level} />
                ))}
              </ul>
            </section>
          );
        })}
      </>
    );

  if (tab === "Team")
    return jobs.length === 0 ? (
      <Empty>No job is recorded.</Empty>
    ) : (
      <ul className="mission-list">
        {jobs.map((job) => (
          <JobRow key={job.id} job={job} level={level} />
        ))}
      </ul>
    );

  if (tab === "Pipeline") {
    const commits = board.pipeline.commits ?? [];
    return commits.length === 0 ? (
      <Empty>No batch branch is configured, or it holds no commits.</Empty>
    ) : (
      <ul className="mission-list">
        {commits
          .filter((commit) => match(commit.sha, commit.subject))
          .map((commit) => {
            const loose = board.pipeline.unaccounted.includes(commit.sha);
            return (
              <li
                key={commit.sha}
                className={loose ? "mission-item flagged" : "mission-item"}
              >
                <div className="mission-item-head">
                  <span>{commit.subject}</span>
                  <b>{loose ? "unaccounted" : "accounted"}</b>
                </div>
                <small>{commit.sha.slice(0, 10)}</small>
              </li>
            );
          })}
      </ul>
    );
  }

  if (tab === "PRs") {
    const prs = board.prs.filter((pr) => match(String(pr.number), pr.title));
    return prs.length === 0 ? (
      <Empty>
        No open pull request is recorded. If GitHub reads are off in
        .graph/mission.json, this list stays empty.
      </Empty>
    ) : (
      <ul className="mission-list">
        {prs.map((pr) => {
          const states = pr.requiredChecks.map((check) => check.state);
          const failing = states.filter((state) =>
            /fail|error|cancel/i.test(state),
          ).length;
          const passing = states.filter((state) =>
            /success|pass/i.test(state),
          ).length;
          const tone =
            failing > 0
              ? "bad"
              : states.length > 0 && passing === states.length
                ? "good"
                : "warn";
          return (
            <li key={pr.number} className="mission-item">
              <div className="mission-item-head">
                <span>
                  #{pr.number} {pr.title}
                </span>
                <b className={`mission-tone-${tone}`}>
                  {passing} of {states.length} required checks passed
                  {failing > 0 ? `, ${failing} failing` : ""}
                </b>
              </div>
              {level === "developer" && (
                <Observed at={pr.observedAt ?? board.observedAt} />
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  if (tab === "Activity") {
    const entries = board.timeline.filter((entry) =>
      match(entry.kind, entry.detail),
    );
    const now = Date.parse(board.observedAt);
    return entries.length === 0 ? (
      <Empty>Nothing is recorded yet.</Empty>
    ) : (
      <ul className="mission-feed">
        {entries.map((entry) => (
          <li key={`${entry.kind}-${entry.at}-${entry.detail}`}>
            <time dateTime={entry.at} title={missionTime(entry.at)}>
              {missionAgo(entry.at, now)}
            </time>
            <span
              className={`mission-kind mission-kind-${entry.kind}`}
              aria-hidden="true"
            />
            <span>{entry.detail}</span>
            {level === "developer" && <small>{entry.kind}</small>}
          </li>
        ))}
      </ul>
    );
  }

  if (tab === "Next") {
    const next = board.next.filter((entry) =>
      match(entry.action, entry.why, entry.evidence),
    );
    return next.length === 0 ? (
      <Empty>Nothing is queued.</Empty>
    ) : (
      <ol className="mission-next">
        {next.map((entry) => (
          <li key={`${entry.kind}-${entry.action}`}>
            <b>{entry.action}</b>
            <p>{entry.why}</p>
            <p className="mission-evidence">
              {entry.kind} · {entry.evidence} ·{" "}
              <Observed at={entry.observedAt} />
            </p>
          </li>
        ))}
      </ol>
    );
  }

  if (tab === "Owed")
    return (
      <>
        <h3 className="mission-sec">Owed to the owner ({board.owed.length})</h3>
        {board.owed.length === 0 ? (
          <Empty>Nothing is waiting on the owner.</Empty>
        ) : (
          <ul className="mission-list">
            {board.owed.map((anomaly) => (
              <li key={anomaly.id} className="mission-item flagged">
                <div className="mission-item-head">
                  <span>{anomaly.what}</span>
                  <b>{anomaly.id}</b>
                </div>
                <p className="mission-evidence">Next: {anomaly.next}</p>
              </li>
            ))}
          </ul>
        )}
        <h3 className="mission-sec">Errors ({board.errors.length})</h3>
        {board.errors.length === 0 ? (
          <Empty>No read error.</Empty>
        ) : (
          <ul className="mission-list">
            {board.errors.map((error) => (
              <li key={error} className="mission-item flagged">
                {error}
              </li>
            ))}
          </ul>
        )}
      </>
    );

  const checks = board.checks.filter((check) =>
    match(check.id, check.detail, check.status),
  );
  const passing = board.checks.filter(
    (check) => check.status === "green",
  ).length;
  return (
    <div className="mission-self">
      <div>
        <h3 className="mission-sec">
          Self-check · {passing} pass · {board.checks.length - passing} not
          passing
        </h3>
        <ul className="mission-list">
          {checks.map((check) => (
            <CheckRow key={check.id} check={check} level={level} />
          ))}
        </ul>
      </div>
      <div>
        <h3 className="mission-sec">Lessons ({board.lessons.length})</h3>
        {board.lessons.length === 0 ? (
          <Empty>No lesson is recorded yet.</Empty>
        ) : (
          <ul className="mission-list">
            {board.lessons
              .filter((lesson) => match(lesson.mistake, lesson.rule))
              .map((lesson) => (
                <li key={lesson.n} className="mission-item">
                  <div className="mission-item-head">
                    <span>{lesson.mistake}</span>
                    <b>#{lesson.n}</b>
                  </div>
                  <p className="mission-evidence">Rule: {lesson.rule}</p>
                  <small>{missionTime(lesson.at)}</small>
                </li>
              ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function MissionPage({ api, active }: { api: Api; active: boolean }) {
  const mission = useResource<MissionBoard>(
    api,
    active ? "/api/mission" : null,
  );
  const { reload } = mission;
  const [tab, setTab] = useState<Tab>("Now");
  const [level, setLevel] = useState<Level>("plain");
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!active) return;
    const focus = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        event.key !== "/" ||
        /INPUT|TEXTAREA|SELECT/.test(target?.tagName ?? "")
      )
        return;
      event.preventDefault();
      search.current?.focus();
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, [active]);
  useEffect(() => {
    if (!active) return;
    const interval = setInterval(reload, REFRESH_MS);
    return () => clearInterval(interval);
  }, [active, reload]);
  const board = mission.data;
  const headline = useMemo(
    () => (board ? missionHeadline(board) : null),
    [board],
  );
  const counts: Partial<Record<Tab, number>> = board
    ? {
        Roadmap: board.milestones.reduce(
          (sum, milestone) => sum + milestone.items.length,
          0,
        ),
        Team: board.jobs.length,
        PRs: board.prs.length,
        Activity: board.timeline.length,
        Next: board.next.length,
        Owed: board.owed.length + board.errors.length,
        "Self-evaluation": board.checks.filter(
          (check) => check.status === "red",
        ).length,
      }
    : {};

  return (
    <div className="mission">
      <header className="mission-top">
        <div>
          <div className="eyebrow">Mission board</div>
          <h1>Evidence, never hand-set flags.</h1>
          <p className="mission-intro">
            AI workers write the code; the orchestrator checks each piece and
            re-runs its tests before it counts. Only merged work with evidence
            that resolves moves the line below.
          </p>
        </div>
        <div className="mission-controls">
          {board && (
            <span className="mission-live">
              <span className="mission-dot" aria-hidden="true" />
              Live, <Observed at={board.observedAt} />
            </span>
          )}
          <div className="mission-toggle" role="group" aria-label="Detail">
            {(["plain", "developer"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={level === value}
                onClick={() => setLevel(value)}
              >
                {value === "plain" ? "Plain" : "Developer"}
              </button>
            ))}
          </div>
        </div>
      </header>
      <ErrorNotice message={mission.error} retry={reload} />
      {!board && !mission.error && <Loading />}
      {board && headline && (
        <>
          <MissionHeadlineText headline={headline} />
          <div className="mission-overall">
            <Bar share={headline.percent} label="Overall proven progress" />
            {missionTicks(board.milestones).map((left) => (
              <i key={left} style={{ left: `${left}%` }} aria-hidden="true" />
            ))}
          </div>
          <MilestoneLine milestones={board.milestones} />
          <dl className="mission-stats">
            {(
              [
                [board.headline.liveJobs, "jobs working"],
                [
                  `${board.milestones.flatMap((m) => m.items).filter((item) => item.countedProgress >= 100).length}/${board.milestones.flatMap((m) => m.items).length}`,
                  "roadmap items proven",
                ],
                [board.prs.length, "open pull requests"],
                [
                  board.checks.filter((check) => check.status === "red").length,
                  "red checks",
                ],
                [board.owed.length, "owed to the owner"],
              ] as const
            ).map(([value, label]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <div className="mission-tabs">
            <div role="tablist" aria-label="Mission board sections">
              {TABS.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={tab === name}
                  onClick={() => setTab(name)}
                >
                  {name}
                  {counts[name] !== undefined && <small>{counts[name]}</small>}
                </button>
              ))}
            </div>
            <input
              ref={search}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Find an item, job or PR  ( / )"
              aria-label="Filter the board"
            />
          </div>
          <section className="mission-panel" role="tabpanel" aria-label={tab}>
            <MissionPanel board={board} tab={tab} level={level} query={query} />
          </section>
        </>
      )}
    </div>
  );
}
