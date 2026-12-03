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
  read from the system clock and shown in its time zone.
- AC2: The board only reads. It derives everything from configured evidence
  files, from git and from the process list, and it never writes project
  state. It never reads the values of secret files, and no secret or
  personal data appears on the page or in the JSON.
- AC3: Locations and the check list come from `.graph/mission.json`, which
  is not `.graph/project.json`, so older engines are unaffected. The
  defaults cover:
  - a roadmap file with an `updated` stamp;
  - append-only JSONL logs for decisions, reviews, lessons, job
    dispositions and answered anomalies;
  - a job registry in JSONL;
  - this engine's own run store.
- AC4: The roadmap holds milestones with a target date. Each milestone has
  items with a name, weight, progress from 0 to 100 and an evidence note.
  Each item has a stable ID. Progress counts only when its note names
  evidence that resolves and that names the item: a commit on the main
  line, or a pull request's merge commit, whose message carries the trailer
  `Roadmap: <item-id>`, or a receipt for a commit on the main line that
  names the item. When an item lists criteria, each with its own
  evidence, its counted progress is never more than the share of
  criteria whose evidence resolves. Anything else counts as 0 and is flagged.
  `graph-engine mission roadmap-check` exits non-zero on such an item, so
  a project can register it as a check. `graph-engine mission bars` prints
  the weighted overall bar and one bar per milestone in at most a few
  lines.
- AC5: The page leads with one sentence: the share of roadmap weight proven
  done, how many jobs are working now, and the next milestone and its target
  date. Under it, a milestone line shows each milestone's proven share. Tabs
  follow: Now, Roadmap, Team, Pipeline, PRs, Timeline, Next, Errors and
  owed items, and Self-evaluation. A Plain view and a Developer view show
  the same data at two levels of detail, and a search box filters items,
  jobs and pull requests. The page is dark by default, uses system fonts
  and inline SVG, and loads no font, script or style from another host.
  - Team ties each job to the roadmap item it moves.
  - Pipeline shows whether each commit in a batch is accounted for by an
    accepted job, and enforces a commit cap per batch.
  - PRs shows open pull requests, their required checks, and the ones that
    are green but unmerged, read live with the `gh` CLI. When `gh` is
    unavailable, the section says so instead of showing nothing.
  - Next ranks actions, each with its kind, action, reason and evidence,
    and the evidence's observation time, so a stale hint is visible as
    stale.
- AC6: Jobs are read from the registry with the states starting, running,
  auditing, done, killed and failed. Starting and auditing count as live.
  A job's verdict comes from a mechanical audit (CLEAN, REVIEW or REJECT,
  with flag codes), not from the worker's report. A job ended by its
  time limit triggers a check for orphan processes whose working
  directory is that job's copy.
- AC7: These commands each append one line, recording the git author and
  working directory. They refuse to run from a linked worktree or under an
  engine-managed worker, because the records belong to the orchestrator
  working in the main checkout:
  - `graph-engine mission disposition <job-id> <disposition> --evidence <text>`,
    where the disposition is ACCEPT, FIX, REDO or NO-WORK. Any other value
    is refused, and so is ACCEPT for a job whose audit verdict is REJECT or
    that has no verdict.
  - `graph-engine mission lesson --mistake <text> --rule <text>`.
  - `graph-engine mission answer <anomaly-id> --note <text>`.
  - `graph-engine mission accept <check-id> --reason <text> --until <date>`,
    which refuses a date more than 14 days ahead.
- AC8: Self-evaluation runs mechanical checks, each red or green with a
  detail line. A long run's verdict is read from its final line or its
  per-section verdicts, never from a count of lines that look like
  failures. A check accepted with `mission accept` stays red on the page
  with the acceptance beside it, and the acceptance expires on its date.
  Each check's inputs, formula, default threshold and behaviour on missing
  evidence (red, never green) are listed in `docs/mission-board.md`, and
  AC9's fixtures include boundary values and missing evidence for each.
  The checks are:
  - time since the last merge;
  - score change over 24 hours against a target;
  - finished jobs without a disposition;
  - jobs waiting too long;
  - batch size and unaccounted commits;
  - green but unmerged pull requests, except those held by a recorded
    decision;
  - orphan processes;
  - roadmap freshness: the `updated` stamp is after the last merge;
  - fix ratio;
  - age of the periodic orchestrator review;
  - free disk and real CPU idle, not the load average;
  - a running job quiet for N minutes with no CPU;
  - whether the watchdog is running.
- AC9: With fixture files, every self-evaluation check can be driven red
  and green by changing only the underlying evidence files.
- AC10: `graph-engine mission status` prints only the red checks, each as
  its ID and a detail cut to 160 characters, and nothing when all are
  green.
- AC11: `graph-engine mission watch` reads the board's data about once a
  minute and exits with a one-line reason, which wakes the orchestrator,
  in any of the cases below, and otherwise stays quiet. A second watcher for
  the same project refuses to start. The cases:
  - a red check that is not accepted;
  - finished jobs without a disposition beyond the configured allowance;
  - the live job count passes its cap;
  - an unanswered anomaly.

  Finished jobs without a disposition wake the watcher only past the
  allowance, even though their check is red. The watcher holds a lock file
  with its process ID, the process start time and the project root, and
  it writes a heartbeat after every poll. The watchdog check and the stop
  hook count the watcher as running only when that process still exists
  with the same start time and the heartbeat is less than three intervals
  old. When a judgement command is configured, the watcher runs it on its
  configured interval and records each result against its snapshot. A
  missing, failed or overdue judgement turns the `judgement` check red.

- AC12: The repository ships a stop-hook script that refuses to end an
  orchestrator's turn while no watcher is running, a judgement-agent prompt
  and `docs/mission-board.md`, an operating guide. The guide sets out the orchestrator's protocol:
  act on the wake reason first, never poll the page each turn, end every
  owner message with `mission bars`, start long runs with their input
  closed, claim readiness only from the full pre-check's pass line for the
  exact commit, and hold the periodic review. The judgement agent reads a snapshot and writes
  "ANOMALY: <what> Next: <action>" lines, each with an ID and a class:
  `orchestrator` or `needs-owner`. It never repeats an anomaly recorded
  as answered, and it never proposes a system-setting change, a deletion
  or an outward-facing action as an orchestrator action.
- AC13: Matrix rows and findings exported by self-attack defense (AC12 of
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
- Defending the board's records against a hostile process that runs in
  the orchestrator's own checkout with its rights; the judgement agent
  cross-checks the records instead.
- Scheduling the judgement agent or installing the stop hook inside an
  outside agent harness; the repository ships them, and a project wires
  them up.
