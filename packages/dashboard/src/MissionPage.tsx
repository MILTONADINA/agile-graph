import { useEffect, useMemo, useState } from "react";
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
  missionHeadline,
  missionMatches,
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
  "Timeline",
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
        <b>{check.id}</b>
        <span className="mission-status">{check.status}</span>
        <p>{check.detail}</p>
        {level === "developer" && <Observed at={check.observedAt} />}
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
      {level === "developer" && <small>weight {item.weight}</small>}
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

  if (tab === "Timeline") {
    const entries = board.timeline.filter((entry) =>
      match(entry.kind, entry.detail),
    );
    return entries.length === 0 ? (
      <Empty>Nothing is recorded yet.</Empty>
    ) : (
      <ul className="mission-list">
        {entries.map((entry) => (
          <li key={`${entry.at}-${entry.detail}`} className="mission-item">
            <div className="mission-item-head">
              <span>{entry.detail}</span>
              <b>{entry.kind}</b>
            </div>
            <small>{missionTime(entry.at)}</small>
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
  return (
    <ul className="mission-list mission-checks">
      {checks.map((check) => (
        <CheckRow key={check.id} check={check} level={level} />
      ))}
    </ul>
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
        Timeline: board.timeline.length,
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
          <Bar share={headline.percent} label="Overall proven progress" />
          <MilestoneLine milestones={board.milestones} />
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
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Find an item, job or PR"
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
