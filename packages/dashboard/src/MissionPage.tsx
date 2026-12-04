import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { Api } from "./api";
import "./mission/board.css";
import { ErrorNotice, Loading, useResource } from "./components";
import type { MissionBoard, MissionMilestone } from "./types";
import {
  MISSION_TABS,
  chipColumns,
  dataAge,
  defaultTab,
  drawerReducer,
  formatPercent,
  formatMissionHash,
  missionHeadline,
  missionTicks,
  parseMissionHash,
  type MissionHeadline,
  type MissionTab,
} from "./view-model";
import { ActivityView } from "./mission/Activity";
import { Drawer } from "./mission/Drawer";
import { entityKey } from "./mission/entities";
import { HowItWorksView } from "./mission/HowItWorks";
import { LaunchView } from "./mission/Launch";
import { LaunchLine } from "./mission/LaunchLine";
import { LifecycleView } from "./mission/Lifecycle";
import { MapView } from "./mission/MapView";
import {
  Bar,
  OpenContext,
  Observed,
  type Level,
  type ViewProps,
} from "./mission/parts";
import { NowView } from "./mission/Now";
import { PullRequestsView } from "./mission/PullRequests";
import { RoadmapView } from "./mission/Roadmap";
import { buildScope, inScope, type Scope } from "./mission/scope";
import { SelfCheckView } from "./mission/SelfCheck";
import { ownerOwedOf, redCountOf } from "./mission/selfcheck-model";
import { StoriesView } from "./mission/Stories";
import { TeamView } from "./mission/Team";

const REFRESH_MS = 15_000;
const VIEWS: Record<MissionTab, (props: ViewProps) => React.ReactNode> = {
  Launch: LaunchView,
  Now: NowView,
  Architecture: HowItWorksView,
  Map: MapView,
  Lifecycle: LifecycleView,
  Team: TeamView,
  Stories: StoriesView,
  Roadmap: RoadmapView,
  Activity: ActivityView,
  PRs: PullRequestsView,
  "Self-check": SelfCheckView,
};

export function MissionHeadlineText({
  headline,
}: {
  headline: MissionHeadline;
}) {
  if (headline.launch) {
    const { name, target, met, total } = headline.launch;
    return (
      <h1 className="mission-headline">
        <strong className={`mission-tone-${headline.tone}`}>
          {formatPercent(headline.percent)} of the way to launch
        </strong>
        : {name}, target {target}. {met} of {total} launch conditions are met.{" "}
        {headline.working} {headline.red}
      </h1>
    );
  }
  return (
    <h1 className="mission-headline">
      This project is{" "}
      <strong className={`mission-tone-${headline.tone}`}>
        {formatPercent(headline.percent)} proven done
      </strong>
      . {headline.working} {headline.red}
      {headline.next && <> {headline.next}</>}
    </h1>
  );
}

export function MilestoneLine({
  milestones,
  selected,
  onSelect,
  onDetails,
}: {
  milestones: MissionMilestone[];
  selected?: string | null;
  onSelect?: (id: string) => void;
  onDetails?: (key: string) => void;
}) {
  return (
    <ol
      className="mission-line"
      aria-label="Milestones"
      style={
        {
          "--cols": chipColumns(milestones.length, 6),
          "--cols-mid": chipColumns(milestones.length, 3),
          "--cols-narrow": chipColumns(milestones.length, 2),
        } as React.CSSProperties
      }
    >
      {milestones.map((milestone, index) => (
        <li
          key={milestone.id}
          className={selected === milestone.id ? "on" : ""}
        >
          <button
            type="button"
            className="mission-hit mission-mile-card"
            aria-pressed={selected === milestone.id}
            title={`${milestone.name} · by ${milestone.target}. Show only this milestone`}
            onClick={() => onSelect?.(milestone.id)}
          >
            <span className="mission-line-head">
              <b>
                M{index + 1} · {formatPercent(milestone.score)}
              </b>
              <span className="mission-line-name">
                {milestone.name} · by {milestone.target}
              </span>
            </span>
            <Bar share={milestone.score} label={milestone.name} decorative />
          </button>
          <button
            type="button"
            className="mission-details"
            aria-label={`Details of ${milestone.name}`}
            title="Details"
            onClick={() => onDetails?.(entityKey("milestone", milestone.id))}
          >
            i
          </button>
        </li>
      ))}
    </ol>
  );
}

export function DataAge({ board, now }: { board: MissionBoard; now: number }) {
  if (!board.sources || board.sources.length === 0) return null;
  const age = dataAge(board.sources, now);
  return (
    <p className="mission-age">
      Data age: {age.oldest ? `oldest source read ${age.oldest}` : "unknown"}
      {age.failing.length > 0 && (
        <>
          {" · "}
          <span className="mission-tone-bad">
            not reading: {age.failing.join(", ")}
          </span>
        </>
      )}
    </p>
  );
}

export function MissionPanel({
  board,
  tab,
  level,
  query,
  milestone = null,
  scope: given,
}: {
  board: MissionBoard;
  tab: MissionTab;
  level: Level;
  query: string;
  milestone?: string | null;
  /** A scope the page already built, so the views see one stable object. */
  scope?: Scope;
}) {
  const View = VIEWS[tab];
  const own = useMemo(() => buildScope(board, milestone), [board, milestone]);
  return (
    <View board={board} scope={given ?? own} query={query} level={level} />
  );
}

export function MissionPage({ api, active }: { api: Api; active: boolean }) {
  const mission = useResource<MissionBoard>(
    api,
    active ? "/api/mission" : null,
  );
  const { reload, tick } = mission;
  // Null until a tab is chosen or named in the address; then the default
  // follows the board (Launch when it has one).
  const [chosen, setTab] = useState<MissionTab | null>(
    () => parseMissionHash(window.location.hash).tab,
  );
  const [stack, dispatch] = useReducer(drawerReducer, undefined, () => {
    const entity = parseMissionHash(window.location.hash).entity;
    return entity ? [entity] : [];
  });
  const [level, setLevel] = useState<Level>("plain");
  const [query, setQuery] = useState("");
  const [milestone, setMilestone] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const top = stack[stack.length - 1] ?? null;
  const tab: MissionTab =
    chosen ?? (mission.data ? defaultTab(mission.data) : "Now");

  useEffect(() => {
    if (!active) return;
    const focus = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        event.key !== "/" ||
        stack.length > 0 ||
        /INPUT|TEXTAREA|SELECT/.test(target?.tagName ?? "")
      )
        return;
      event.preventDefault();
      search.current?.focus();
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, [active, stack.length]);
  useEffect(() => {
    if (!active) return;
    const interval = setInterval(tick, REFRESH_MS);
    return () => clearInterval(interval);
  }, [active, tick]);

  useEffect(() => {
    if (!active) return;
    const next = formatMissionHash(
      window.location.hash,
      chosen ?? (top ? tab : null),
      top,
    );
    if (next !== window.location.hash)
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.search + next,
      );
  }, [active, chosen, tab, top]);
  useEffect(() => {
    if (!active) return;
    const onHash = () => {
      const parsed = parseMissionHash(window.location.hash);
      if (parsed.tab) setTab(parsed.tab);
      dispatch(
        parsed.entity
          ? { type: "open", key: parsed.entity }
          : { type: "close" },
      );
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [active]);

  // While the drawer is open the page behind it cannot be reached by Tab,
  // pointer or assistive technology. A layout effect so the attribute is gone
  // before the effect that returns focus to the opener runs.
  const drawerOpen = top !== null;
  useLayoutEffect(() => {
    const node = content.current;
    if (!node || !drawerOpen) return;
    node.setAttribute("inert", "");
    return () => node.removeAttribute("inert");
  }, [drawerOpen]);

  const open = useCallback((key: string, from?: HTMLElement | null) => {
    opener.current =
      from ?? (document.activeElement as HTMLElement | null) ?? null;
    dispatch({ type: "open", key });
  }, []);
  const wasOpen = useRef(stack.length > 0);
  useEffect(() => {
    if (wasOpen.current && stack.length === 0) {
      const target = opener.current;
      if (target?.isConnected) target.focus();
    }
    wasOpen.current = stack.length > 0;
  }, [stack.length]);

  const board = mission.data;
  const headline = useMemo(
    () => (board ? missionHeadline(board) : null),
    [board],
  );
  const selected =
    board?.milestones.find((entry) => entry.id === milestone) ?? null;
  const selectedId = selected?.id ?? null;
  const scope = useMemo(
    () => (board ? buildScope(board, selectedId) : null),
    [board, selectedId],
  );
  const redCount = board ? redCountOf(board) : 0;
  const ownerOwed = board ? ownerOwedOf(board) : 0;
  // Tab counts follow the milestone filter, like the lists they label.
  const counts: Partial<Record<MissionTab, number>> =
    board && scope
      ? {
          Roadmap: board.milestones
            .filter((entry) => !scope.milestone || entry.id === selectedId)
            .reduce((sum, entry) => sum + entry.items.length, 0),
          Team: board.jobs.filter((job) => inScope(scope.jobs, job.id)).length,
          PRs: board.prs.filter((pr) => inScope(scope.prs, pr.number)).length,
          Activity: board.timeline.length,
          "Self-check": redCount,
          ...(board.stories
            ? {
                Stories: board.stories.filter((story) =>
                  inScope(scope.stories, story.id),
                ).length,
              }
            : {}),
        }
      : {};
  const allItems = board?.milestones.flatMap((entry) => entry.items) ?? [];

  return (
    <div className="mission">
      <div className="mission-content" ref={content}>
        <header className="mission-top">
          <div>
            <div className="eyebrow">Mission board</div>
            <p className="mission-motto">Evidence, never hand-set flags.</p>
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
          <OpenContext.Provider value={open}>
            <MissionHeadlineText headline={headline} />
            {board.launch ? (
              <LaunchLine board={board} />
            ) : (
              <div className="mission-overall">
                <Bar share={headline.percent} label="Overall proven progress" />
                {missionTicks(board.milestones).map((left) => (
                  <i
                    key={left}
                    style={{ left: `${left}%` }}
                    aria-hidden="true"
                  />
                ))}
              </div>
            )}
            <MilestoneLine
              milestones={board.milestones}
              selected={selected?.id ?? null}
              onSelect={(id) => setMilestone((now) => (now === id ? null : id))}
              onDetails={open}
            />
            {selected && (
              <p className="mission-chip">
                Showing {selected.name} ·{" "}
                <button type="button" onClick={() => setMilestone(null)}>
                  clear
                </button>
              </p>
            )}
            <div className="mission-strip">
              <DataAge board={board} now={Date.now()} />
              <dl className="mission-chips">
                {(
                  [
                    [board.headline.liveJobs, "jobs working"],
                    [
                      `${allItems.filter((item) => item.countedProgress >= 100).length}/${allItems.length}`,
                      "roadmap items proven",
                    ],
                    [board.prs.length, "open pull requests"],
                    [
                      redCount,
                      redCount === 1 ? "red self-check" : "red self-checks",
                    ],
                    [
                      ownerOwed === null ? "unknown" : ownerOwed,
                      "owed to the owner",
                    ],
                  ] as const
                ).map(([value, label]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
            <p className="mission-note bd-weighting">
              The percent is weighted by points: a bigger item moves it more.
              The roadmap count is finished items only.
            </p>
            <div className="mission-tabs">
              <div role="tablist" aria-label="Mission board sections">
                {MISSION_TABS.map((name) => (
                  <button
                    key={name}
                    type="button"
                    role="tab"
                    aria-selected={tab === name}
                    onClick={() => setTab(name)}
                  >
                    {name === "Self-check" && counts[name] !== undefined ? (
                      <>
                        {name} · {counts[name]} red
                      </>
                    ) : (
                      <>
                        {name}
                        {counts[name] !== undefined && (
                          <small>{counts[name]}</small>
                        )}
                      </>
                    )}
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
              <MissionPanel
                board={board}
                tab={tab}
                level={level}
                query={query}
                milestone={selectedId}
                scope={scope ?? undefined}
              />
            </section>
          </OpenContext.Provider>
        )}
      </div>
      {board && (
        <Drawer
          board={board}
          stack={stack}
          go={(key) => dispatch({ type: "push", key })}
          back={() => dispatch({ type: "back" })}
          close={() => dispatch({ type: "close" })}
        />
      )}
    </div>
  );
}
