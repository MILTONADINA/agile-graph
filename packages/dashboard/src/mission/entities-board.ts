import type { MissionBoard, MissionJob } from "../types";
import { missionTime } from "../view-model";
import {
  agoOf,
  decisionKey,
  dispositionOf,
  dispositionText,
  duration,
  effortLabel,
  elapsedAgainstLimit,
  flagWords,
  isLive,
  jobSentence,
  labelOfKey,
  reviewLine,
  storyOfJob,
  AUDIT_WORDS,
} from "./board-model";
import { FLOW_TILES } from "./RoleCards";
import {
  STAGE_TITLES,
  entityKey,
  facts,
  jobState,
  jobStatusLabel,
  parseKey,
  stageKey,
  storiesOf,
  type DrawerModel,
  type Link,
  type Section,
} from "./entities";

/** Links for the keys that open something; the rest become plain text. */
function linksAndText(
  board: MissionBoard,
  entries: { key: string; text: string }[],
): { links: Link[]; paragraphs: string[] } {
  const links: Link[] = [];
  const paragraphs: string[] = [];
  for (const entry of entries)
    if (parseKey(entry.key))
      links.push({
        key: entry.key,
        label: entry.text || labelOfKey(board, entry.key),
      });
    else paragraphs.push(entry.text);
  return { links, paragraphs };
}

const jobLinks = (jobs: MissionJob[]): Link[] =>
  jobs.map((job) => ({
    key: entityKey("job", job.id),
    label: `${jobSentence(job)} (${jobStatusLabel(job)})`,
    state: jobState(job),
  }));

export function describeRole(
  board: MissionBoard,
  id: string,
): DrawerModel | null {
  const role = board.roles?.find((entry) => entry.id === id);
  if (!role) return null;
  const mine = board.jobs.filter((job) => job.role === role.id);
  const owed = linksAndText(board, role.items);
  const finished = mine
    .filter((job) => !isLive(job))
    .sort(
      (a, b) =>
        Date.parse(b.finishedAt ?? b.started) -
        Date.parse(a.finishedAt ?? a.started),
    )
    .slice(0, 5);
  return {
    key: entityKey("role", role.id),
    kind: "role",
    title: role.title,
    status: {
      state: role.owes.count > 0 ? "waiting" : "done",
      label: `${role.owes.count} ${role.owes.label}`,
    },
    subtitle: "Role",
    sections: [
      {
        title: "What this role does",
        paragraphs: [role.does],
        facts: facts(
          ["Working now", role.live],
          ["Finished today", role.today.jobs],
          [
            "Run time today",
            role.today.seconds > 0 ? duration(role.today.seconds) : undefined,
          ],
          ...role.filledBy.map((entry): [string, string] => [
            "Filled by",
            `${entry.engine} · ${entry.model}${effortLabel(entry.effort) ? ` · ${entry.effort}` : ""} · ${entry.jobs} ${entry.jobs === 1 ? "job" : "jobs"}`,
          ]),
        ),
      },
      {
        title: `Owes now: ${role.owes.label}`,
        links: owed.links,
        paragraphs: owed.paragraphs,
        empty: "Nothing is owed right now.",
      },
      {
        title: "Working now",
        links: jobLinks(mine.filter(isLive)),
        empty: "No job of this role is running.",
      },
      {
        title: "Latest finished work",
        links: jobLinks(finished),
        empty: "No finished job of this role is recorded.",
      },
    ],
  };
}

export function describeFlow(
  board: MissionBoard,
  id: string,
): DrawerModel | null {
  const tile = FLOW_TILES.find((entry) => entry.key === id);
  const value = board.flow?.[id as keyof NonNullable<MissionBoard["flow"]>];
  if (!tile || !value) return null;
  const list = linksAndText(
    board,
    value.keys.map((key) => ({ key, text: labelOfKey(board, key) })),
  );
  return {
    key: entityKey("flow", id),
    kind: "flow",
    title: `${value.count} ${tile.label}`,
    status: {
      state: value.count > 0 ? "active" : "todo",
      label: String(value.count),
    },
    subtitle: "Flow today",
    sections: [
      {
        title: "The list",
        links: list.links,
        paragraphs: list.paragraphs,
        empty: "Nothing is in this list.",
      },
    ],
  };
}

export function describeDecision(
  board: MissionBoard,
  id: string,
): DrawerModel | null {
  const entry = board.lead?.decisions.find((d) => decisionKey(d) === id);
  if (!entry) return null;
  const target = parseKey(entry.key)
    ? [{ key: entry.key, label: labelOfKey(board, entry.key) }]
    : [];
  return {
    key: entityKey("decision", id),
    kind: "decision",
    title: `${entry.action}: ${labelOfKey(board, entry.key)}`,
    status: { state: "done", label: entry.action },
    subtitle: "Lead decision",
    sections: [
      {
        title: "Evidence",
        paragraphs: [entry.evidence],
        facts: facts(
          ["When", missionTime(entry.at)],
          ["By", entry.by],
          ["About", entry.target],
        ),
      },
      {
        title: "Open",
        links: target,
        empty: "What it was about is no longer on the board.",
      },
    ],
  };
}

/** What a job drawer shows beyond the older sections, when the engine sends it. */
export function extraJobSections(
  board: MissionBoard,
  job: MissionJob,
): Section[] {
  const now = Date.parse(board.observedAt);
  const sections: Section[] = [];
  const story = storyOfJob(board, job);
  if (job.summary || job.resultSummary)
    sections.push({
      title: "What it was for",
      paragraphs: [
        job.summary,
        job.resultSummary ? `Result: ${job.resultSummary}` : undefined,
      ].filter((text): text is string => Boolean(text)),
      facts: facts(["Role", job.role]),
    });
  if (job.verdict || (job.flags ?? []).length > 0)
    sections.push({
      title: "Auditor",
      paragraphs: [
        job.verdict
          ? `The engine's automatic audit says: ${AUDIT_WORDS[job.verdict] ?? job.verdict}.`
          : "No audit verdict yet.",
        ...(job.flags ?? []).map(
          (flag) => `${flagWords(flag.code)} (${flag.code}): ${flag.detail}`,
        ),
      ],
    });
  const decision = dispositionOf(board, job);
  if (decision !== null)
    sections.push({
      title: "The lead's decision",
      paragraphs:
        decision === "undecided"
          ? ["The lead has not decided on this job yet."]
          : [
              `The lead decided: ${dispositionText(decision)}.`,
              decision.evidence,
            ],
      facts:
        decision === "undecided"
          ? []
          : facts(["When", missionTime(decision.at)]),
    });
  if (isLive(job)) {
    const run = elapsedAgainstLimit(job, now);
    sections.push({
      title: "Running now",
      facts: facts(
        ["Running for", duration(run.elapsed)],
        [
          "Limit",
          run.limit
            ? `${duration(run.limit)} (${Math.round(run.share ?? 0)}% used)`
            : undefined,
        ],
        [
          "Last event",
          job.lastEventAt ? agoOf(board, job.lastEventAt) : undefined,
        ],
        ["Doing", job.lastNote],
      ),
    });
  }
  const review = reviewLine(board, job, story);
  if (review)
    sections.push({
      title: "Review",
      paragraphs: [
        `Reviewed by ${review.by}: ${review.verdict}.${review.sameModel ? " Same model as the author." : ""}`,
      ],
      links: jobLinks([review.job]),
    });
  return sections;
}

const prStages = (board: MissionBoard, number: number, storyId?: string) =>
  storiesOf(board).filter(
    (story) => story.pr === number || story.id === storyId,
  );

export function extraPrSections(
  board: MissionBoard,
  pr: MissionBoard["prs"][number],
): Section[] {
  const sections: Section[] = [];
  const now = Date.parse(board.observedAt);
  if (pr.why || pr.actor)
    sections.push({
      title: "Why it is not merged",
      paragraphs: [
        pr.why,
        pr.actor ? `Next: ${pr.actor.text} (${pr.actor.kind}).` : undefined,
      ].filter((text): text is string => Boolean(text)),
    });
  sections.push({
    title: "Checks and review",
    facts: facts(
      [
        "Failing required checks",
        pr.failing?.length ? pr.failing.join(", ") : undefined,
      ],
      ["Still running", pr.pending],
      ["Passing", pr.passing],
      ["Behind main by", pr.behind ? `${pr.behind} commits` : undefined],
      ["Open review findings", pr.findingsOpen],
      [
        "Opened",
        pr.createdAt
          ? `${agoOf(board, pr.createdAt)} (${missionTime(pr.createdAt)})`
          : undefined,
      ],
    ),
  });
  const stories = prStages(board, pr.number, pr.story);
  if (stories.length > 0)
    sections.push({
      title: "The story's stages",
      steps: stories.flatMap((story) =>
        story.stages.map((stage) => ({
          key: stageKey(story.id, stage.stage),
          label: `${STAGE_TITLES[stage.stage] ?? stage.stage}: ${stage.state}`,
          state: stage.state,
        })),
      ),
    });
  void now;
  return sections;
}

export const hasPrExtras = (pr: MissionBoard["prs"][number]): boolean =>
  Boolean(pr.why || pr.actor || pr.failing || pr.story || pr.createdAt);
export const hasJobExtras = (job: MissionJob): boolean =>
  Boolean(job.summary || job.role || job.resultSummary || job.lastEventAt);
