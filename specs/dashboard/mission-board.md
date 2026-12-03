# Mission board

- ID: mission-board
- Status: draft
- Area: dashboard
- Epic: AI agile team

## Problem

The owner and the orchestrating agent need to see the true state of the
work at a glance. The project board ([project board](project-board.md))
shows managed runs. It does not show the roadmap, the worker jobs an
orchestrator dispatches, their reviews, the pull requests waiting to merge,
or whether the team is keeping its own rules. When a number like progress
is hand-set, it drifts from the truth.

The mission board shows evidence, never hand-set flags. A number moves
only when a merge, a recorded test run or another recorded act exists. A
watchdog wakes the orchestrator when a check turns red, so a broken rule
is acted on instead of noticed later.

## Acceptance criteria

- AC1: `graph-engine serve` adds a Mission page and a `GET /api/mission`
  endpoint behind the dashboard's existing loopback binding, private
  token and origin checks (project board AC6). The page and the JSON carry
  the same data. Every observed value is stamped with its observation time,
  in the system clock's time zone.
- AC2: The board only reads. It derives everything from configured evidence
  files, from git and from the process list, and it never writes project
  state. It never reads the values of secret files, and no secret or
  personal data appears on the page or in the JSON.
- AC3: Locations and the check list come from `.graph/mission.json`, which
  is not `.graph/project.json`, so older engines are unaffected. The
  defaults cover:
  - a roadmap file;
  - append-only JSONL logs for decisions, reviews, lessons and job
    dispositions;
  - a job registry in JSONL;
  - this engine's own run store.
- AC4: The roadmap holds milestones with a target date. Each milestone has
  items with a name, weight, progress from 0 to 100 and an evidence note.
  An item whose progress is above 0 without an evidence note counts as 0,
  and the board flags it. The page shows the weighted overall bar, a bar per
  milestone and the count of finished items. `graph-engine mission bars`
  prints the same bars as text.
- AC5: The page has these sections: Now, Roadmap, Team, Pipeline, PRs,
  Timeline, Next, Errors and owed items, and Self-evaluation.
  - Team ties each job to the roadmap item it moves.
  - Pipeline shows whether each commit in a batch is accounted for by an
    accepted job, and enforces a commit cap per batch.
  - PRs shows open pull requests, their required checks, and the ones that
    are green but unmerged, read live with the `gh` CLI. When `gh` is
    unavailable, the section says so instead of showing nothing.
- AC6: Jobs are read from the registry with the states starting, running,
  auditing, done, killed and failed. Starting and auditing count as live.
  A job's verdict comes from a mechanical audit (CLEAN, REVIEW or REJECT,
  with flag codes), not from the worker's report. A job that ended on its
  time limit (exit -15) triggers a check for orphan processes whose working
  directory is that job's copy.
- AC7: `graph-engine mission disposition <job-id> <ACCEPT|FIX|REDO|NO-WORK>
--evidence <text>` and `graph-engine mission lesson --mistake <text>
--rule <text>` each append one line. A disposition outside the four
  values is refused.
- AC8: Self-evaluation runs mechanical checks, each red or green with a
  detail line:
  - time since the last merge;
  - score change over 24 hours against a target;
  - finished jobs without a disposition;
  - jobs waiting too long;
  - batch size and unaccounted commits;
  - green but unmerged pull requests;
  - orphan processes;
  - roadmap freshness after the last merge;
  - fix ratio;
  - age of the periodic orchestrator review;
  - disk and load;
  - a running bar quiet for N minutes with no CPU;
  - whether the watchdog is running.
    A long run's verdict is read from its final line or its per-section
    verdicts, never from a count of lines that look like failures.
- AC9: With fixture files, every self-evaluation check can be driven red
  and green by changing only the underlying evidence files.
- AC10: `graph-engine mission watch` polls the board's data. It exits
  non-zero, which wakes the orchestrator, in any of these cases:
  - a red check that is not on the configured ignore list;
  - a finished job with no disposition;
  - the live job count passes its cap.
    Otherwise it stays quiet.
- AC11: The repository ships a stop-hook script that refuses to end an
  orchestrator's turn while the watchdog is not running, a judgement-agent
  prompt whose findings are written as "ANOMALY: <what> Next: <action>"
  lines, and `docs/mission-board.md`, an operating guide that includes the
  periodic review.
- AC12: Matrix rows and findings exported by self-attack defense (AC12 of
  [self-attack defense](../security/self-attack-defense.md)) appear as
  evidence-backed rows. A row without evidence is shown as open, never as
  covered.

## Security considerations

The board renders text from logs that workers write, so all of it is
treated as untrusted. It is escaped on the page and never interpreted as
instructions. The judgement agent reads a snapshot as data. The server keeps
the dashboard's protections: loopback only, a private token compared in
constant time, hostile origins rejected and no-store responses. Process
and git reads use fixed argument lists with no shell, and log readers are
bounded in size and refuse symlinks. Secret files are never opened, and
values that look like secrets are redacted before they are shown.

## Non-goals

- Writing roadmap progress or dispositions from the page; changes are made
  by the commands and files that hold the evidence.
- Serving the board beyond this machine, or sending its data to any
  external service.
- Replacing the project board for managed runs.
