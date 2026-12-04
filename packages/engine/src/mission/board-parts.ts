import {
  isLive,
  localDay,
  plainHolds,
  stackHolds,
  undispositioned,
} from "./checks.js";
import { span } from "./human.js";
import { watcherLiveness } from "./liveness.js";
import { LIFECYCLE_STAGES, finishedAtOf } from "./lifecycle.js";
import { round1 } from "./roadmap.js";
import {
  JOB_ROLES,
  ROLE_IDS,
  type BoardFlow,
  type BoardLead,
  type BoardOwed,
  type BoardPr,
  type EvaluatedItem,
  type EvaluatedStory,
  type Job,
  type LeadDecision,
  type MissionCheck,
  type MissionConfig,
  type MissionSnapshot,
  type NextAction,
  type RoleCard,
  type RoleId,
  type SourceId,
  type TimelineEntry,
} from "./types.js";

const PASS = /^(?:SUCCESS|PASSED|PASS)$/i;
const FAIL =
  /^(?:FAILURE|FAILED|FAIL|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED|STARTUP_FAILURE)$/i;
const time = (value: string | undefined): number => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : -Infinity;
};
const today = (at: string | undefined, now: Date): boolean =>
  Number.isFinite(time(at)) && localDay(new Date(at!)) === localDay(now);
export const isRole = (value: string | undefined): value is RoleId =>
  !!value && (JOB_ROLES as readonly string[]).includes(value);
const short = (sha: string) => sha.slice(0, 7);
const first = (text: string, max = 200) =>
  text.replace(/\s+/g, " ").trim().slice(0, max);

/** Reviews newest first; equal times go to the later record. */
export function latestReview(story: EvaluatedStory) {
  let best: (typeof story.reviews)[number] | undefined;
  for (const entry of story.reviews)
    if (!best || time(entry.at) >= time(best.at)) best = entry;
  return best;
}
/** The newest disposition among a story's jobs. */
function latestDisposition(snapshot: MissionSnapshot, story: EvaluatedStory) {
  return snapshot.dispositions
    .filter((entry) => story.jobs.includes(entry.id))
    .sort((a, b) => time(b.at) - time(a.at))[0];
}
const merged = (story: EvaluatedStory) =>
  story.stages.find((stage) => stage.stage === "merge")?.state === "done";
const stageState = (story: EvaluatedStory, id: string) =>
  story.stages.find((stage) => stage.stage === id)?.state;

export function evaluatePrs(
  snapshot: MissionSnapshot,
  stories: EvaluatedStory[],
  at: string,
): BoardPr[] {
  const held = new Map(
    snapshot.decisions
      .filter(
        (entry) =>
          entry.holdsPr !== undefined &&
          entry.kind !== "hold" &&
          entry.kind !== "hold-release",
      )
      .map((entry) => [entry.holdsPr!, entry]),
  );
  const stacked = stackHolds(snapshot);
  return snapshot.prs.map((pr) => {
    const story = stories.find((entry) => entry.pr === pr.number);
    const failing = pr.requiredChecks
      .filter((check) => FAIL.test(check.state))
      .map((check) => check.name ?? "unnamed check");
    const passing = pr.requiredChecks.filter((check) =>
      PASS.test(check.state),
    ).length;
    const pending = pr.requiredChecks.length - passing - failing.length;
    const review = story ? latestReview(story) : undefined;
    const findingsOpen = review?.verdict === "request-changes" ? 1 : 0;
    const hold = held.get(pr.number);
    let why: string;
    let actor: BoardPr["actor"];
    const stack = stacked.get(pr.number);
    if (stack) {
      why = `stacked under #${stack.under}: its checks run there`;
      actor = {
        kind: "pr",
        text: `Pull request #${stack.under} carries the checks`,
        pr: stack.under,
      };
    } else if (hold) {
      why = `Held by a decision: ${first(hold.decision, 120)}`;
      actor = { kind: "orchestrator", text: "The orchestrator lifts the hold" };
    } else if (failing.length) {
      why = `A required check is failing: ${failing.join("; ")}`;
      actor = { kind: "job", text: "An engineer job fixes the failing check" };
    } else if (pr.requiredChecks.length === 0) {
      why = "No checks have been reported yet";
      actor = {
        kind: "orchestrator",
        text: "The orchestrator waits for the checks",
      };
    } else if (pending > 0) {
      why = `${pending} required check${pending === 1 ? " is" : "s are"} still running`;
      actor = {
        kind: "orchestrator",
        text: "The orchestrator waits for the checks",
      };
    } else if (findingsOpen) {
      why = "The review asked for changes";
      actor = { kind: "job", text: "An engineer job fixes the findings" };
    } else if ((pr.behind ?? 0) > 0) {
      why = `The branch is ${pr.behind} commit${pr.behind === 1 ? "" : "s"} behind the main branch`;
      actor = {
        kind: "job",
        text: "An engineer job brings the branch up to date",
      };
    } else if (!review) {
      why = "It has not been reviewed yet";
      actor = {
        kind: "job",
        text: "A reviewer job from a different model reviews it",
      };
    } else {
      why = "Every check passes and it is approved; it waits for the merge";
      actor = { kind: "orchestrator", text: "The orchestrator merges it" };
    }
    return {
      ...pr,
      ...(story ? { story: story.id, item: story.item } : {}),
      failing,
      checks: pr.requiredChecks.map((check) => ({
        name: check.name ?? "unnamed check",
        state: PASS.test(check.state)
          ? ("pass" as const)
          : FAIL.test(check.state)
            ? ("fail" as const)
            : ("pending" as const),
      })),
      ...(stack ? { held: { under: stack.under, reason: stack.reason } } : {}),
      pending: Math.max(0, pending),
      passing,
      findingsOpen,
      ...(actor ? { actor } : {}),
      why,
      observedAt: pr.observedAt ?? at,
    };
  });
}

export function evaluateLead(
  snapshot: MissionSnapshot,
  config: MissionConfig,
  checks: MissionCheck[],
  now: Date,
): BoardLead {
  const newest = [...snapshot.reviews].sort(
    (a, b) => time(b.at) - time(a.at),
  )[0];
  const age = newest ? (now.getTime() - time(newest.at)) / 1000 : 0;
  const text = (finding: unknown): string => {
    if (typeof finding === "string") return first(finding, 300);
    const f = finding as { severity?: unknown; finding?: unknown } | null;
    return typeof f?.finding === "string"
      ? first(
          `${typeof f.severity === "string" ? `${f.severity}: ` : ""}${f.finding}`,
          300,
        )
      : first(JSON.stringify(finding) ?? "", 300);
  };
  const by = "orchestrator";
  const decisions: LeadDecision[] = [
    ...snapshot.dispositions.map((entry) => ({
      at: entry.at,
      action: entry.disposition.toLowerCase() as LeadDecision["action"],
      target: entry.id,
      key: `job:${entry.id}`,
      evidence: first(entry.evidence),
      by,
      ...(entry.break !== undefined ? { break: first(entry.break) } : {}),
      ...(entry.noBreak !== undefined ? { noBreak: first(entry.noBreak) } : {}),
    })),
    ...snapshot.decisions.map((entry): LeadDecision => {
      if (entry.kind === "review" && entry.verdict)
        return {
          at: entry.at,
          action: entry.verdict,
          target: entry.story ?? entry.id,
          key: `story:${entry.story ?? entry.id}`,
          evidence: first(entry.basis),
          by: entry.by,
        };
      return {
        at: entry.at,
        action: "decision",
        target: entry.id,
        key:
          entry.holdsPr !== undefined
            ? `pr:${entry.holdsPr}`
            : `decision:${entry.id}`,
        evidence: first(`${entry.decision}; ${entry.basis}`),
        by: entry.by,
      };
    }),
    ...snapshot.trailerIndex.flatMap((entry) =>
      entry.stories.map((story): LeadDecision => ({
        at: entry.at,
        action: "merge",
        target: story,
        key: `story:${story}`,
        evidence: `commit ${short(entry.sha)} on the main branch`,
        by,
      })),
    ),
    ...snapshot.lessons.map((entry): LeadDecision => ({
      at: entry.at,
      action: "lesson",
      target: entry.check ?? `lesson ${entry.n}`,
      key: entry.check ? `check:${entry.check}` : `lesson:${entry.n}`,
      evidence: first(entry.rule),
      by,
    })),
  ]
    .filter((entry) => Number.isFinite(time(entry.at)))
    .sort((a, b) => time(b.at) - time(a.at))
    .slice(0, 50);
  return {
    review: newest
      ? {
          at: newest.at,
          ageSeconds: Math.max(0, Math.round(age)),
          overdue: age > config.checks["review-age"].maxHours * 3600,
          findings: newest.findings.slice(0, 20).map(text),
          lessonsOwed: checks.filter(
            (check) => check.status === "red" && check.lessonOwed,
          ).length,
        }
      : null,
    decisions,
  };
}

export function evaluateFlow(snapshot: MissionSnapshot, now: Date): BoardFlow {
  const merged = [
    ...new Set(
      snapshot.trailerIndex
        .filter((entry) => today(entry.at, now))
        .flatMap((entry) => entry.stories),
    ),
  ].map((id) => `story:${id}`);
  const rejected = [
    ...new Set([
      ...snapshot.decisions
        .filter(
          (entry) =>
            entry.kind === "review" &&
            entry.verdict === "request-changes" &&
            today(entry.at, now),
        )
        .map((entry) => `story:${entry.story ?? entry.id}`),
      ...snapshot.jobs
        .filter(
          (job) => job.verdict === "REJECT" && today(finishedAtOf(job), now),
        )
        .map((job) => `job:${job.id}`),
    ]),
  ];
  const fixes = [
    ...new Set(
      snapshot.dispositions
        .filter(
          (entry) =>
            (entry.disposition === "FIX" || entry.disposition === "REDO") &&
            today(entry.at, now),
        )
        .map((entry) => `job:${entry.id}`),
    ),
  ];
  const open = snapshot.prs.map((pr) => `pr:${pr.number}`);
  const live = snapshot.jobs.filter(isLive).map((job) => `job:${job.id}`);
  const count = (keys: string[]) => ({ count: keys.length, keys });
  return {
    mergedToday: count(merged),
    openPrs: count(open),
    inProgress: count(live),
    rejectedToday: count(rejected),
    fixRoundsToday: count(fixes),
  };
}

const ROLE_TEXT: Record<
  RoleId,
  { title: string; does: string; label: string }
> = {
  owner: {
    title: "Product owner",
    does: "Decides what matters and takes the steps only a person can take.",
    label: "acts only the owner can take",
  },
  orchestrator: {
    title: "Orchestrator (lead)",
    does: "Plans the work, decides on every finished job and merges.",
    label: "decisions owed",
  },
  engineer: {
    title: "Engineers",
    does: "Build a story in their own worktree and commit it with tests.",
    label: "fix rounds waiting",
  },
  analyst: {
    title: "Analysts",
    does: "Research a question and write down what was found.",
    label: "research waiting",
  },
  reviewer: {
    title: "Code reviewers",
    does: "Review a change with a different model than the one that wrote it.",
    label: "changes waiting for review",
  },
  verifier: {
    title: "Verifier",
    does: "Checks that the checks and the audit results hold.",
    label: "results to verify",
  },
  release: {
    title: "Release manager",
    does: "Merges green pull requests and cuts releases.",
    label: "ready to merge or release",
  },
  watch: {
    title: "On-call watcher",
    does: "Polls the board and wakes the orchestrator when a check turns red.",
    label: "red checks",
  },
};

export function evaluateRoles(
  snapshot: MissionSnapshot,
  config: MissionConfig,
  now: Date,
  stories: EvaluatedStory[],
  items: EvaluatedItem[],
  checks: MissionCheck[],
  prs: BoardPr[],
  lead: BoardLead,
): RoleCard[] {
  const open = snapshot.anomalies.filter(
    (anomaly) =>
      !anomaly.supersededBy &&
      !snapshot.answers.some((answer) => answer.anomaly === anomaly.id),
  );
  const held = plainHolds(snapshot);
  const stacked = stackHolds(snapshot);
  const liveRole = (role: string, story?: string) =>
    snapshot.jobs.some(
      (job) =>
        isLive(job) && job.role === role && (!story || job.story === story),
    );
  const live = stories.filter((story) => !merged(story));
  const owes: Record<RoleId, { key: string; text: string; state?: string }[]> =
    {
      owner: [
        ...open
          .filter((anomaly) => anomaly.class === "needs-owner")
          .map((anomaly) => ({
            key: `owed:${anomaly.id}`,
            text: first(anomaly.what),
          })),
        ...items
          .filter((item) => item.owner && item.countedProgress < 100)
          .map((item) => ({
            key: `owed:act-${item.id}`,
            text: first(item.name),
          })),
      ],
      orchestrator: [
        ...undispositioned(snapshot).map((job) => ({
          key: `job:${job.id}`,
          text: `Decide on ${first(job.summary ?? job.label, 100)}`,
          state: job.verdict ?? job.state,
        })),
        ...open
          .filter((anomaly) => anomaly.class === "orchestrator")
          .map((anomaly) => ({
            key: `anomaly:${anomaly.id}`,
            text: first(anomaly.what),
          })),
        ...(lead.review === null || lead.review.overdue
          ? [
              {
                key: "check:review-age",
                text: "The periodic review is overdue",
              },
            ]
          : []),
      ],
      engineer: live
        .filter((story) => {
          const review = latestReview(story);
          const decision = latestDisposition(snapshot, story);
          const sent =
            review?.verdict === "request-changes" ||
            decision?.disposition === "FIX" ||
            decision?.disposition === "REDO";
          return sent && !liveRole("engineer", story.id);
        })
        .map((story) => ({
          key: `story:${story.id}`,
          text: `${first(story.title, 100)} needs a fix round`,
        })),
      analyst: live
        .filter((story) => story.research && !liveRole("analyst", story.id))
        .map((story) => ({
          key: `story:${story.id}`,
          text: `${first(story.title, 100)} needs research`,
        })),
      reviewer: live.flatMap((story) => {
        if (stageState(story, "build") !== "done") return [];
        const { effective, independent } = story.independence;
        if (!effective)
          return [
            {
              key: `story:${story.id}`,
              text: `${first(story.title, 100)} has changes waiting for review`,
            },
          ];
        if (!independent)
          return [
            {
              key: `story:${story.id}`,
              text: `${first(story.title, 100)} was reviewed by its own author`,
              state: "own author",
            },
          ];
        return [];
      }),
      verifier: live.flatMap((story) => {
        const verify = story.stages.find((stage) => stage.stage === "verify");
        if (!verify || !["waiting", "blocked", "active"].includes(verify.state))
          return [];
        return [
          {
            key: `story:${story.id}`,
            text: `${first(story.title, 100)} has results to verify`,
            state: verify.state === "active" ? "partial" : verify.state,
          },
        ];
      }),
      release: [
        ...prs
          .filter(
            (pr) =>
              !held.has(pr.number) &&
              !stacked.has(pr.number) &&
              pr.requiredChecks.length > 0 &&
              pr.failing.length === 0 &&
              pr.pending === 0 &&
              // Ready means every required check passed AND the review approves.
              (() => {
                const story = stories.find((entry) => entry.id === pr.story);
                return !!story && latestReview(story)?.verdict === "approve";
              })(),
          )
          .map((pr) => ({
            key: `pr:${pr.number}`,
            text: `#${pr.number} ${first(pr.title ?? "", 100)}`.trim(),
          })),
        ...stories
          .filter(
            (story) => merged(story) && stageState(story, "release") !== "done",
          )
          .map((story) => ({
            key: `story:${story.id}`,
            text: `${first(story.title, 100)} is merged but in no release`,
          })),
      ],
      watch: checks
        .filter((check) => check.status === "red")
        .map((check) => ({
          key: `check:${check.id}`,
          text: first(check.title),
          state: "red",
        })),
    };
  const reply = snapshot.watcher.reply;
  const lead_identity = config.orchestrator
    ? {
        engine: config.orchestrator.engine,
        model: config.orchestrator.model,
        ...(config.orchestrator.effort
          ? { effort: config.orchestrator.effort }
          : {}),
      }
    : { engine: "session", model: "the orchestrating session" };
  const orchestratorModel = config.orchestrator?.model;
  const decisionsToday =
    snapshot.dispositions.filter((entry) => today(entry.at, now)).length +
    snapshot.reviews.filter((entry) => today(entry.at, now)).length +
    snapshot.decisions.filter(
      (entry) =>
        entry.kind === "review" &&
        !entry.job &&
        today(entry.at, now) &&
        (entry.by.toLowerCase() === "orchestrator" ||
          entry.by === orchestratorModel),
    ).length;
  const failed = new Set<SourceId>(snapshot.failedSources);
  const absent = new Set<SourceId>(snapshot.missingSources);
  return ROLE_IDS.map((id) => {
    const mine: Job[] =
      id in ROLE_JOB ? snapshot.jobs.filter((job) => job.role === id) : [];
    const todays = mine.filter(
      (job) =>
        isLive(job) || today(job.started, now) || today(finishedAtOf(job), now),
    );
    const groups = new Map<
      string,
      { engine: string; model: string; effort?: string; jobs: number }
    >();
    for (const job of todays) {
      const key = `${job.engine}\0${job.model}\0${job.effort ?? ""}`;
      const group = groups.get(key) ?? {
        engine: job.engine,
        model: job.model,
        ...(job.effort ? { effort: job.effort } : {}),
        jobs: 0,
      };
      group.jobs++;
      groups.set(key, group);
    }
    const fixed: RoleCard["filledBy"] =
      groups.size > 0
        ? [...groups.values()]
        : id === "owner"
          ? [{ engine: "person", model: "the product owner", jobs: 0 }]
          : id === "watch"
            ? [
                {
                  engine: "watcher",
                  model: reply
                    ? `running since ${reply.startedAt ?? "an unknown time"}, last poll ${reply.lastPollAt}`
                    : "not running",
                  jobs: 0,
                },
              ]
            : [];
    const finished = mine.filter((job) => today(finishedAtOf(job), now));
    const items20 = owes[id].slice(0, 20);
    const unread = ROLE_SOURCES(id, config).filter(
      (source) => failed.has(source) || absent.has(source),
    );
    const card: RoleCard = {
      id,
      title: ROLE_TEXT[id].title,
      does: ROLE_TEXT[id].does,
      kind: ROLE_KIND[id],
      filledBy: fixed,
      owes: unread.length
        ? {
            count: owes[id].length,
            label: `unknown: could not read ${unread.join(", ")}`,
            unknown: unread,
          }
        : { count: owes[id].length, label: ROLE_TEXT[id].label },
      ...(unread.length ? { incomplete: unread } : {}),
      live: mine.filter(isLive).length,
      today: {
        jobs: finished.length,
        seconds: Math.round(
          finished.reduce((sum, job) => sum + (job.elapsed_s ?? 0), 0),
        ),
      },
      items: items20,
    };
    if (id === "orchestrator") {
      const n = decisionsToday;
      card.filledBy = [{ ...lead_identity, jobs: n }];
      card.today = { jobs: n, seconds: 0 };
      card.todayLabel = `${n} decision${n === 1 ? "" : "s"} today`;
    } else if (id === "verifier") {
      const n = snapshot.dispositions.filter((entry) =>
        today(entry.at, now),
      ).length;
      card.filledBy = n ? [{ ...lead_identity, jobs: n }] : [];
      card.today = { jobs: n, seconds: 0 };
    } else if (id === "watch") {
      const alive = watcherLiveness(
        snapshot.watcher,
        snapshot.projectRoot,
        now,
        !!config.judgement,
      );
      const started = reply?.startedAt ? Date.parse(reply.startedAt) : NaN;
      const lastPoll = alive.live ? `last poll ${span(alive.ageMs)} ago` : "";
      card.filledBy = [
        {
          engine: "watcher",
          model: alive.live
            ? Number.isFinite(started)
              ? `running for ${span(now.getTime() - started)}, ${lastPoll}`
              : `running, ${lastPoll}`
            : "not running",
          jobs: 0,
        },
      ];
    }
    return card;
  });
}
const ROLE_KIND: Record<RoleId, NonNullable<RoleCard["kind"]>> = {
  owner: "person",
  orchestrator: "session",
  engineer: "jobs",
  analyst: "jobs",
  reviewer: "jobs",
  verifier: "jobs",
  release: "jobs",
  watch: "service",
};
/** The evidence sources a role's debt is counted from. */
function ROLE_SOURCES(id: RoleId, config: MissionConfig): SourceId[] {
  switch (id) {
    case "owner":
      return ["anomalies", "answers", "roadmap"];
    case "orchestrator":
      return ["jobs", "dispositions", "anomalies", "answers", "reviews"];
    case "engineer":
      return ["stories", "decisions", "dispositions", "jobs"];
    case "analyst":
      return ["stories", "jobs"];
    case "reviewer":
      return ["stories", "jobs", "decisions"];
    case "verifier":
      return ["stories", "jobs", "dispositions"];
    case "release":
      return [
        "stories",
        "decisions",
        "git",
        ...(config.github ? (["github"] as SourceId[]) : []),
      ];
    case "watch":
      return [];
  }
}
const ROLE_JOB: Record<string, true> = Object.fromEntries(
  JOB_ROLES.map((role) => [role, true]),
);

export function evaluateOwed(
  snapshot: MissionSnapshot,
  items: EvaluatedItem[],
  at: string,
  config: MissionConfig,
  now: Date,
): BoardOwed[] {
  const notes = snapshot.anomalies
    .filter(
      (anomaly) =>
        anomaly.class === "needs-owner" &&
        !anomaly.supersededBy &&
        !snapshot.answers.some((answer) => answer.anomaly === anomaly.id),
    )
    .map((anomaly) => {
      const ack = snapshot.acks?.find((entry) => entry.anomaly === anomaly.id);
      const age = (now.getTime() - time(anomaly.at)) / 86_400_000;
      return {
        ...anomaly,
        observedAt: anomaly.observedAt ?? at,
        kind: "note" as const,
        key: `owed:${anomaly.id}`,
        ...(Number.isFinite(age)
          ? { ageDays: Math.max(0, Math.floor(age)) }
          : {}),
        aging:
          !ack &&
          Number.isFinite(age) &&
          age > config.checks["owner-items-aging"].maxDays,
        ...(ack ? { acknowledged: { at: ack.at, note: ack.note } } : {}),
      };
    });
  const acts = items
    .filter((item) => item.owner && item.countedProgress < 100)
    .map((item) => ({
      id: `act-${item.id}`,
      class: "needs-owner" as const,
      what: item.name,
      next: item.note ?? "Take the step that only the owner can take",
      at: snapshot.roadmap?.updated ?? at,
      observedAt: item.observedAt,
      kind: "act" as const,
      key: `owed:act-${item.id}`,
    }));
  return [...notes, ...acts];
}

const NEEDS: Record<string, (state: string) => string> = {
  spec: () => "needs a spec",
  build: (state) =>
    state === "active"
      ? "is being built"
      : state === "waiting"
        ? "has a pull request that could not be checked"
        : "waits to be built",
  review: (state) =>
    state === "blocked" ? "was sent back by review" : "waits for review",
  verify: (state) =>
    state === "blocked"
      ? "was sent back by the lead"
      : state === "active"
        ? "waits for a deliberate break to be shown"
        : "waits for the lead to verify it",
  checks: (state) =>
    state === "blocked" ? "has a failing check" : "waits for its checks",
  merge: () => "waits to be merged",
  release: () => "is merged and waits for a release tag",
};
/** What an unproven item needs next, in words, from its stories' first open stage. */
function whyItem(item: EvaluatedItem, feeding: EvaluatedStory[]): string {
  if (item.owner)
    return `needs the owner: ${first(item.note ?? item.name, 120)}`;
  if (feeding.length === 0) return "no story yet: plan it";
  const order = LIFECYCLE_STAGES.map((stage) => stage.id as string);
  const open = feeding
    .flatMap((story) => {
      const step = story.stages.find((entry) => entry.state !== "done");
      return step ? [{ story, step }] : [];
    })
    .sort((a, b) => order.indexOf(b.step.stage) - order.indexOf(a.step.stage));
  const furthest = open[0];
  if (!furthest)
    return (
      item.flags[0] ?? "its stories are released but the item is not proven"
    );
  const text = `its story ${first(furthest.story.title, 80)} ${(NEEDS[furthest.step.stage] ?? (() => "is open"))(furthest.step.state)}`;
  return open.length > 1 ? `${text} (+${open.length - 1} more)` : text;
}
const MISSING: Record<string, NextAction["missing"][number]> = {
  spec: "spec",
  build: "build",
  review: "review",
  verify: "verify",
  checks: "checks",
  merge: "merge",
  release: "release",
};

export function evaluateNext(
  snapshot: MissionSnapshot,
  checks: MissionCheck[],
  items: EvaluatedItem[],
  stories: EvaluatedStory[],
  unaccountedCommits: string[],
  at: string,
): NextAction[] {
  const base = { who: "agent" as const, missing: [], points: 0, blockedBy: [] };
  const lead: Omit<NextAction, "rank">[] = [
    ...checks
      .filter((check) => check.status === "red")
      .map((check) => ({
        ...base,
        kind: "check",
        action: `Resolve ${check.id}`,
        why: check.detail,
        evidence: check.id,
        observedAt: check.observedAt,
        key: `check:${check.id}`,
        title: check.title,
      })),
    ...unaccountedCommits.map((sha) => ({
      ...base,
      kind: "unaccounted",
      action: `Account for commit ${sha}`,
      why: "No ACCEPT job accounts for this batch commit",
      evidence: sha,
      observedAt:
        snapshot.batchCommits.find((entry) => entry.sha === sha)?.observedAt ??
        at,
      key: "check:pipeline",
      title: `Commit ${short(sha)} has no accepted job`,
    })),
    ...undispositioned(snapshot).map((job) => ({
      ...base,
      kind: "undispositioned",
      action: `Disposition job ${job.id}`,
      why: `Finished job is ${job.state} without a disposition`,
      evidence: job.id,
      observedAt: job.observedAt ?? at,
      key: `job:${job.id}`,
      title: first(job.summary ?? job.label, 100),
    })),
  ];
  const total = items.reduce((sum, item) => sum + Math.max(0, item.weight), 0);
  const proven = (id: string) =>
    (items.find((item) => item.id === id)?.countedProgress ?? 0) >= 100;
  const roadmap: Omit<NextAction, "rank">[] = items
    .filter((item) => item.countedProgress < 100 && item.weight > 0)
    .map((item) => {
      const feeding = stories.filter((story) => story.item === item.id);
      const missing = [
        ...new Set(
          feeding.flatMap((story) => {
            const step = story.stages.find((stage) => stage.state !== "done");
            return step ? [MISSING[step.stage]!] : [];
          }),
        ),
      ];
      return {
        kind: "roadmap",
        action: `Advance ${item.name}`,
        why: whyItem(item, feeding),
        evidence: item.evidence ?? "unresolved evidence",
        observedAt: item.observedAt,
        key: `item:${item.id}`,
        title: item.name,
        who: item.owner ? ("owner" as const) : ("agent" as const),
        missing: missing.length ? missing : ["evidence" as const],
        points:
          total > 0 ? (item.weight / total) * (100 - item.countedProgress) : 0,
        blockedBy: (item.needs ?? [])
          .filter((id) => !proven(id))
          .map((id) => ({
            key: `item:${id}`,
            title: items.find((entry) => entry.id === id)?.name ?? id,
          })),
      };
    })
    .sort(
      (a, b) =>
        Number(a.blockedBy.length > 0) - Number(b.blockedBy.length > 0) ||
        b.points - a.points,
    )
    .map((entry) => ({ ...entry, points: round1(entry.points) }));
  return [...lead, ...roadmap].map((entry, index) => ({
    ...entry,
    rank: index + 1,
  }));
}

export function evaluateTimeline(
  snapshot: MissionSnapshot,
  at: string,
): TimelineEntry[] {
  const storiesAt = new Map(
    snapshot.trailerIndex.map((entry) => [entry.sha, entry.stories[0]]),
  );
  return [
    ...snapshot.merges.map((entry) => {
      const [sha = "", ...subject] = entry.detail.split(" ");
      const story = storiesAt.get(sha);
      return {
        ...entry,
        sha,
        subject: subject.join(" "),
        ...(story ? { key: `story:${story}` } : {}),
      };
    }),
    ...snapshot.decisions.map((entry) => ({
      kind: entry.kind === "review" ? "review" : "decision",
      at: entry.at,
      detail:
        entry.kind === "review"
          ? `${entry.by}: ${entry.verdict ?? entry.decision} on ${entry.story ?? entry.id}; ${entry.basis}`
          : `${entry.id}: ${entry.decision}; ${entry.basis}`,
      observedAt: entry.observedAt ?? at,
      key:
        entry.kind === "review"
          ? `story:${entry.story ?? entry.id}`
          : `decision:${entry.id}`,
    })),
    // One entry per job: the finish when there is one, otherwise the start.
    ...snapshot.jobs.map((job) => {
      const ended = finishedAtOf(job);
      return {
        kind: "job",
        at: ended ?? job.started,
        detail: first(
          `${job.summary ?? job.label}${job.resultSummary ? `: ${job.resultSummary}` : ""}`,
          400,
        ),
        observedAt: job.observedAt ?? at,
        key: `job:${job.id}`,
        state: job.verdict && !isLive(job) ? job.verdict : job.state,
        ...(typeof job.elapsed_s === "number" && ended
          ? { durationSeconds: Math.round(job.elapsed_s) }
          : {}),
      };
    }),
    ...snapshot.dispositions.map((entry) => ({
      kind: "disposition",
      at: entry.at,
      detail: `${entry.disposition} ${entry.id}: ${entry.evidence}`,
      observedAt: entry.observedAt ?? at,
      key: `job:${entry.id}`,
    })),
    ...snapshot.lessons.map((entry) => ({
      kind: "lesson",
      at: entry.at,
      detail: `Lesson ${entry.n}: ${entry.rule}`,
      observedAt: entry.observedAt ?? at,
      key: entry.check ? `check:${entry.check}` : `lesson:${entry.n}`,
    })),
    ...snapshot.answers.map((entry) => ({
      kind: snapshot.anomalies.some(
        (a) => a.id === entry.anomaly && a.class === "needs-owner",
      )
        ? "owner"
        : "decision",
      at: entry.at,
      detail: `Answered ${entry.anomaly}: ${entry.note}`,
      observedAt: entry.observedAt ?? at,
      key: `anomaly:${entry.anomaly}`,
    })),
    ...Object.entries(snapshot.receipts).map(([name, entry]) => ({
      kind: "receipt",
      at: entry.at,
      detail: `${name}: ${entry.command}; exit ${entry.exit}; ${entry.resultLine}; ${entry.commit}`,
      observedAt: entry.observedAt ?? at,
    })),
  ]
    .filter((entry) => Number.isFinite(Date.parse(entry.at)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 40);
}
