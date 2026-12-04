# Mission board: operating guide

The mission board shows the true state of the work from evidence, never from
hand-set flags. Progress moves only when a merge, a recorded test run or
another recorded act exists. The board only reads: it never writes project
state. Only the commands below, the people and the agents that run them write
the evidence files. The acceptance criteria are in the
[mission board spec](../specs/dashboard/mission-board.md).

## Set up

1. In the project, run `graph-engine mission init`. It creates the mission
   directory (default `.graph/mission`) and the empty logs. It never
   overwrites a log that exists.
2. Optionally write `.graph/mission.json` (not `.graph/project.json`). Every
   key is optional:

| Key                        | Default             | Meaning                                                        |
| -------------------------- | ------------------- | -------------------------------------------------------------- |
| `dir`                      | `.graph/mission`    | The mission directory, relative to the project                 |
| `roadmap`, `stories`       | `roadmap.json`, ... | File names inside the directory (also the log names below)     |
| `mainBranch`               | `main`              | The branch that counts as merged                               |
| `batchBranch`              | none                | Turns on the `pipeline` check for this branch                  |
| `github`                   | `false`             | Turns on reading open pull requests through `gh`               |
| `maxLiveJobs`              | `8`                 | Live jobs above this wake the orchestrator                     |
| `undispositionedAllowance` | `0`                 | Finished jobs allowed without a disposition                    |
| `checks`                   | see **Checks**      | Thresholds per check                                           |
| `accepted`                 | `[]`                | `{check, reason, until, at}` acceptances (see **Acceptances**) |
| `judgement`                | none                | `{command: [...], intervalMinutes}`, see the judgement agent   |
| `watchPort`                | derived             | The watcher's loopback port, an integer from 1024 to 65535     |

3. Start the watcher (see **Wire the watcher**).

### The evidence files

All files are inside the mission directory. Logs are JSON lines, append-only.

| File                  | Holds                                                                                           | Written by                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `roadmap.json`        | Milestones, items, weights, progress, evidence, and an optional `launch` block                  | The orchestrator, by hand                                  |
| `stories.json`        | Stories and their spec paths                                                                    | The orchestrator, by hand                                  |
| `architecture.json`   | Optional layout for the map view (people boxes, live-check bindings)                            | The orchestrator, by hand                                  |
| `jobs.jsonl`          | One line per worker job and its state                                                           | The job dispatcher                                         |
| `dispositions.jsonl`  | ACCEPT, FIX, REDO or NO-WORK per finished job                                                   | `mission disposition`                                      |
| `decisions.jsonl`     | Decisions and story reviews                                                                     | `mission review`, or by hand                               |
| `reviews.jsonl`       | Periodic orchestrator reviews with a score                                                      | The orchestrator                                           |
| `lessons.jsonl`       | Lessons learned, numbered                                                                       | `mission lesson`                                           |
| `anomalies.jsonl`     | Anomalies, each with an id and a class                                                          | `mission anomaly`, `mission judgement-record`, the watcher |
| `answers.jsonl`       | An answer per anomaly                                                                           | `mission answer`                                           |
| `receipts/<name>`     | A recorded command run for a commit                                                             | The orchestrator, after the full pre-check                 |
| `check-log.jsonl`     | Every check status change, and each poll while a noisy check is red (up to three)               | The watcher                                                |
| `accepted.jsonl`      | Acceptances of red checks                                                                       | `mission accept`                                           |
| `judgement-log.jsonl` | Every judgement run                                                                             | The watcher                                                |
| `score-history.jsonl` | The proven share over time, appended only when it changes                                       | The watcher                                                |
| `watch.lock`          | A status file for people: the watcher's pid, start and last poll. Not a lock; nothing trusts it | The watcher                                                |

## The evidence rule for progress

A roadmap item's progress counts only when its `evidence` is a single
reference that resolves, and the commit names the item:

- `commit:<sha>`: a commit on the main branch whose final trailer block has
  `Roadmap: <item-id>`.
- `pr:#<n>@<sha>`: a pull request's merge commit with the same trailer.
- `receipt:<name>`: a receipt in `receipts/` for a commit on the main branch
  that names the item. A receipt is JSON with `commit`, `item`, `command`,
  `exit`, `resultLine` and `at`.

Three more kinds are proven by the main branch's own content, with no
trailer. They are read with `git` from the main branch, never from the
working tree:

- `specs:<area>`: every spec file in `specs/<area>/` (the directory is the
  `specsDir` setting). A spec counts as met when its status is `implemented`,
  it has acceptance criteria, each criterion links a test, and each linked
  test file is on main.
- `spec:<path>`: one spec file, for example
  `spec:specs/dashboard/mission-board.md`, judged the same way.
- `tag:<name>`: a tag that exists and whose commit is on main.

An item with derived evidence counts the lower of its claimed progress and
the share of met specs (a tag is 0 or 100). A claim above that share is
flagged. Any other evidence text is "not a valid reference".

A commit that belongs to a story also carries `Story: <story-id>`. The two
trailers sit alone in the last paragraph of the commit message:

```text
feat(x): the change

Roadmap: some-item
Story: some-story
```

Anything else counts as 0 and is flagged. `graph-engine mission roadmap-check`
exits 1 on a claim above the counted progress.

## The launch block

`roadmap.json` may carry a `launch`: the definition of "ready to ship". It is
a name, a target date and lines, each with an id and text, and optionally
`items` (roadmap item ids) and `checks` (check ids):

```json
{
  "launch": {
    "name": "First release",
    "target": "2027-03-01",
    "definition": [
      {
        "id": "core",
        "text": "The core items are proven",
        "items": ["some-item"],
        "checks": ["merge-gap"]
      }
    ]
  }
}
```

A line is met only when every listed item is at 100% counted progress and
every listed check is green. A line that lists nothing is never met, and an
unknown id keeps its line open. The board shows a launch node on the map, and
`mission bars` starts with `To launch: <name> by <target>`. An invalid block
is reported as an error and never hides the roadmap.

## Checks

Each check reads named sources. A required log that is missing makes every
check that reads it red, with the text "`<file>` is missing; run
`graph-engine mission init`". A source that cannot be read (bad JSON, a
symlink, too large) makes its checks red with "could not read `<source>`, so
this check cannot pass". A check is never green because evidence is absent,
except where the table says so.

| Check                  | Red when                                                                                                                                                                    | Default                | Reads                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ----------------------- |
| `merge-gap`            | The last commit on main is older than the limit                                                                                                                             | 24 h                   | git                     |
| `score-24h`            | Proven progress gained less than the minimum since the newest review at least 24 h old with a score (`not-set-up` when there is no such review)                             | 0.5 points             | reviews                 |
| `undispositioned`      | Finished jobs without a disposition exceed the allowance                                                                                                                    | allowance 0            | jobs, dispositions      |
| `jobs-waiting`         | A live job has run longer than the limit                                                                                                                                    | 90 min                 | jobs                    |
| `pipeline`             | With `batchBranch` (`not-set-up` without one): a batch commit has no ACCEPT job, or too many commits                                                                        | 12 commits             | git, jobs, dispositions |
| `green-unmerged`       | With `github`: an open pull request has had green required checks longer than the limit and no decision holds it; a `gh` failure is red; `not-set-up` with GitHub reads off | 4 h                    | github, decisions       |
| `orphans`              | A process runs in the directory of a finished (or time-limited) job                                                                                                         | none                   | jobs, processes         |
| `roadmap-freshness`    | The roadmap `updated` stamp is before the last commit on main                                                                                                               | none                   | roadmap, git            |
| `fix-ratio`            | At least 4 dispositions in 7 days and the FIX and REDO share is above the limit                                                                                             | 0.5                    | dispositions            |
| `review-age`           | The newest review is older than the limit, or there is none                                                                                                                 | 2 h                    | reviews                 |
| `disk`                 | The free share of the disk is below the minimum                                                                                                                             | 10%                    | disk                    |
| `cpu-idle`             | Real CPU idle (not load average, sampled over one second) is below the minimum                                                                                              | 10%                    | cpu                     |
| `quiet-job`            | A starting or running job shows no changed file in its worktree and no CPU in its directory for the limit; its own heartbeat does not count                                 | 15 min                 | jobs, processes         |
| `watchdog`             | No live watcher (see below)                                                                                                                                                 | none                   | the watcher port        |
| `judgement`            | A judgement command is configured and its last run is missing, failed or older than twice its interval; `not-set-up` when none is configured                                | 2 x interval           | judgement log           |
| `unanswered-anomalies` | An anomaly of class `orchestrator` has no answer (`<n> anomalies need an answer`)                                                                                           | none                   | anomalies, answers      |
| `pr-checks-failing`    | An open pull request has a failing required check (`#<n>: <check names>`); `not-set-up` with GitHub reads off                                                               | none                   | github                  |
| `owner-items-aging`    | A note to the owner older than `maxDays` (default 7) has no acknowledgement (`mission owed --ack`); red wakes the watcher at most once per note per day                     | `anomalies`, `answers` | none                    |
| `malformed-log`        | Any evidence line could not be parsed                                                                                                                                       | none                   | all logs                |

Thresholds go in `checks` in `.graph/mission.json`, for example
`{"checks": {"merge-gap": {"maxHours": 12}}}`.

A watcher is **live** when it answers an authenticated handshake on its
loopback port. Each project has exactly one port: 49152 plus the first four
bytes of `sha256(real project path)` as an unsigned integer, modulo 16384,
unless `watchPort` in `.graph/mission.json` names another (an integer from
1024 to 65535). The watcher listens on `127.0.0.1` (never `0.0.0.0` or `::`).
Whoever holds the port is the watcher: exclusivity never depends on a
handshake succeeding, so a second watcher cannot start, however many
connections the first has open. The kernel releases the port when the process
dies, so no stale file is left to clear and nothing has to be reclaimed. A
firewall is irrelevant: the port accepts loopback connections only.

Whether the process behind the port is a watcher for this project is proved by
a key, not by any path. The key is 32 random bytes in the engine's per-user
data directory, in the file `mission-watch.key` (the directory is
`GRAPH_ENGINE_DATA_DIR` when set, else the per-user `agile-graph` data
folder). On every read the engine first checks the directory that holds the
key: it must be a real directory (not a symbolic link), owned by the current
user, with no group or other write bit; otherwise it refuses and names the
directory and the fix (`chmod go-w <directory>`). A directory the engine
creates is mode 0700. The key file is checked with `lstat` before it is
opened, and anything that is not a regular file (a FIFO, socket, device or
symbolic link) is refused without opening it; it is then opened with
`O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and the descriptor is checked again for
type, owner, size (exactly 32 bytes) and permissions (no group or other bit).
The key is created on first use, mode 0600 with `O_EXCL`. It is never printed
or logged. A reader sends one line `{"nonce":"<32 hex>","project":"<sha256 of
the real path, hex>"}`, a fixed size whatever the length of the path. A watcher
for that project replies with one line `{pid, intervalSeconds, lastPollAt,
judgement, mac}`, where `mac` is an HMAC-SHA256 under the key over the JSON
array `[nonce, project, pid, intervalSeconds, lastPollAt, judgement]`, so no
field can run into the next. The reader recomputes it with a timing-safe
comparison. A process that cannot read the key cannot pose as a watcher.

Limit: a process of the same user can read the key, so it can pose as a
watcher. That is the stated threat-model boundary of this check; it keeps
other users and unprivileged workers without access to the key out.

A reader makes one handshake on the project's port with a 500 ms
connect-and-answer limit. It then counts the watcher only when
`intervalSeconds` is a whole number from 5 to 3600, and `lastPollAt` is not
more than 5 seconds in the future and less than three intervals old (plus 130
seconds when a judgement command is configured, which covers one run's
deadline). The watcher, the `watchdog` check and the stop hook all use this
one rule. When the key cannot be read, the stop hook blocks with `the watcher
key could not be read` and the reason.

The server holds at most 16 connections, answers one request of at most 512
bytes per connection, closes malformed input, and cuts every connection one
second after accept however slowly bytes arrive. Errors on a connection never
stop the watcher.

`.graph/mission/watch.lock` is only a status file for people, rewritten after
every poll. Nothing reads it as evidence: a worker that writes one gains
nothing, and it is removed on exit only when it still names the watcher that
wrote it. It lists the pid, start time, port and last poll.

## Acceptances

An acceptance keeps a red check's detail and shows it as `accepted` until the
day in `until` ends. Acceptances come from `mission accept`
(`accepted.jsonl`) and from `accepted` in `.graph/mission.json`. Both are
checked where they are read, not only where they are written, because a
worker can write either file. An entry counts only when:

- it has an `at` timestamp (the config needs one too) that is not more than a
  day in the future;
- `until` is a date, `YYYY-MM-DD`, at most 14 days after `at`;
- its reason is not empty;
- its check is not `watchdog` or `judgement`. Those two watch the monitoring
  itself, so they can never be accepted: a missing watcher or a failed
  judgement run stays red (and a failed judgement run still wakes the
  orchestrator).

An invalid entry is ignored and listed in the board's errors as
`acceptance for <check> is invalid: <why>`.

## Commands

| Command                                                                                                                                                                 | What it does                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mission init`                                                                                                                                                          | Create the directory and the empty required logs, all or nothing: a failure removes what this run created. Never overwrites a log. Refuses configured log paths that coincide or nest                                                                                |
| `mission status`                                                                                                                                                        | Print red checks only (id and detail); exit 1 when any is red                                                                                                                                                                                                        |
| `mission bars`                                                                                                                                                          | Print the overall and per-milestone progress bars                                                                                                                                                                                                                    |
| `mission board --json`                                                                                                                                                  | The full board as JSON                                                                                                                                                                                                                                               |
| `mission roadmap-check`                                                                                                                                                 | Exit 1 on a roadmap claim the evidence does not prove                                                                                                                                                                                                                |
| `mission stories`                                                                                                                                                       | Each story and its current stage (spec, build, review, checks, merge, release)                                                                                                                                                                                       |
| `mission launch`                                                                                                                                                        | One line per launch definition line, `[met]` or `[open]` with the reason. Exit 1 when no launch is set, it has no lines, or any line is open                                                                                                                         |
| `mission disposition <job> <ACCEPT\|FIX\|REDO\|NO-WORK> --evidence <text>`                                                                                              | Record what was done with a finished job                                                                                                                                                                                                                             |
| `mission lesson --mistake <text> --rule <text> [--check <id>]`                                                                                                          | Record a numbered lesson                                                                                                                                                                                                                                             |
| `mission answer <anomaly> --note <text>`                                                                                                                                | Answer an anomaly of either class (the orchestrator records the owner's decision when the owner gives it)                                                                                                                                                            |
| `mission owed`                                                                                                                                                          | One line per unanswered `needs-owner` anomaly: `<id>  <what>  Next: <next>`. Exit 0                                                                                                                                                                                  |
| `mission review <story> <approve\|request-changes> --by <who> --basis <text> [--job <id>]`                                                                              | Record a story review in `decisions.jsonl`. The story must be in `stories.json`. A story lists each review round; a later review wins over an earlier one, including at equal times                                                                                  |
| `mission accept <check> --reason <text> --until <YYYY-MM-DD>`                                                                                                           | Accept a red check for at most 14 days. Refuses an unknown check, the `watchdog` and `judgement` checks, an empty reason, a past date or secret-shaped text (exit 2, nothing written). The check keeps its red detail and shows status `accepted` until the day ends |
| `mission watch [--interval <s>] [--once]`                                                                                                                               | The watcher (below)                                                                                                                                                                                                                                                  |
| `mission hook-stop`                                                                                                                                                     | The stop hook (below)                                                                                                                                                                                                                                                |
| `mission anomaly --what <t> --next <t> --class <orchestrator\|needs-owner>`                                                                                             | Record one anomaly; the id is `a-<time>-<8 hex>`                                                                                                                                                                                                                     |
| `mission job start --role <role> --story <id> --summary <t> --engine <e> --provider <p> --model <m> --effort <l> [--cwd <dir>] [--limit-minutes <n>] [--reviews <job>]` | Register a job and print its id (below)                                                                                                                                                                                                                              |
| `mission job beat <job> [--note <t>]`                                                                                                                                   | Heartbeat: when the job last showed life, and what it is doing                                                                                                                                                                                                       |
| `mission job finish <job> --exit <code> [--summary <t>] [--commit <sha>]...`                                                                                            | End a job; the engine audits it and computes the verdict and flags                                                                                                                                                                                                   |
| `mission review-log --finding "<severity>\|<finding>\|<action>"... [--score]`                                                                                           | Record the periodic orchestrator review; `--score` stores the proven share the board computes now                                                                                                                                                                    |
| `mission judgement-prompt`                                                                                                                                              | Print the judgement agent's prompt                                                                                                                                                                                                                                   |
| `mission judgement-record`                                                                                                                                              | Read `ANOMALY:` lines on standard input and record them                                                                                                                                                                                                              |

More commands:

- `mission disposition <job> ACCEPT --evidence <text> --break <text>` or `--no-break <reason>`: exactly one of the two on an ACCEPT. `--break` names the deliberate break that was tried and that the tests caught; `--no-break` says why no break is meaningful (documents, a lockfile-only update). An ACCEPT with neither is still recorded and counts as a re-run only.
- `mission owed --ack <id> --note <text>`: record that the owner has seen a note. It stays owed (an acknowledgement is not an answer) and stops `owner-items-aging`.
- `mission hold <pr> --under <pr> --reason <text>` and `mission hold <pr> --release`: stack a pull request under another (below).
- `mission job start ... (--cwd <dir> | --no-cwd <reason>) [--pid <n>]`: one of the two is required.

All commands take `--root <path>` (default: the current directory).

### The write-context guard

Evidence is written only from the orchestrator's own checkout. The commands
that write (`init`, `disposition`, `lesson`, `answer`, `review`,
`review-log`, `accept`, `anomaly`, `judgement-record`, `job start`, `job beat`,
`job finish` and `watch`) refuse, with exit 2 and nothing written, when the
working directory or the `--root` target is a linked git worktree, which is
where a worker runs, or when the process carries `GRAPH_ENGINE_WORKER` (the
engine sets it on every worker process it starts). Reading commands and `hook-stop` have
no such guard. Run the watcher from the primary checkout.

## The watcher

`graph-engine mission watch` polls the board every 60 seconds (`--interval`, a whole number of seconds,
from 5 to 3600). It stays quiet until there is a reason to wake the orchestrator,
then prints every current reason, one per line, and exits with code 10:

1. `board red check: <id> <detail>`: a red check that is not accepted. The
   `watchdog` check never wakes (a missing watcher cannot wake anyone), and
   `undispositioned` and `unanswered-anomalies` are left to reasons 2 and 4.
2. `unattended: <n> finished jobs need a disposition: <ids>` (first 8 ids):
   only above `undispositionedAllowance`.
3. `too many live jobs: <n> (cap <cap>)`.
4. `anomaly <id> [orchestrator]: <what>`: an anomaly of class `orchestrator`
   with no answer. Unanswered `needs-owner` anomalies never wake: they are
   owed to the product owner, which the orchestrating agent cannot answer.
   They stay in the board's `owed` list, are printed by `mission owed` and
   are counted in `headline.ownerOwed`. A note older than `maxDays` days with no
   acknowledgement turns the `owner-items-aging` check red, which wakes the
   watcher once per note per day (`owner-wakes.jsonl`). Every
   anomaly is read from the whole `anomalies.jsonl` and `answers.jsonl`, line
   by line, up to 64 MiB each. The board lists every unanswered anomaly (at
   most 5,000) and only the last 200 answered ones, so an old open anomaly
   always wakes however many answered entries follow it. A log over 64 MiB,
   or more than 5,000 unanswered anomalies, fails closed: the anomalies
   source is unreadable with `anomaly log is too large to evaluate; archive
answered entries`, `unanswered-anomalies` is red and the watcher wakes.
   Archive answered entries (move them out of `anomalies.jsonl` and
   `answers.jsonl`) to recover.
   The three passes must read one generation of both files: each file's
   device, inode, size and modification time are recorded before the passes
   and compared after the last one, and reads stop at the size recorded at the
   start. If either file changed, the read starts again once; if it changes
   again the source fails with `anomaly log changed while it was being read`,
   so the check is red and the watcher wakes.

With `--once` it polls once and exits 0 when there is nothing to report.
Exit codes:

- 3: another watcher for this project is running (`a watcher is already
running (pid <n>)`, or `... on port <n> ...; stop it before changing
watchPort`).
- 4: the project's port is in use and the holder did not prove it is this
  project's watcher (`port <n> is in use and did not prove it is this
project's watcher; if another program uses it, set watchPort in
.graph/mission.json`), or it may not be bound (`could not bind port <n>:
permission denied; choose another watchPort`). The watcher never moves to
  another port.
- 6: the configured port changed while the watcher ran; it released its port
  (`the watch port changed in the configuration; restart the watcher`).
- 5: an operation outlived the liveness window (`watcher poll exceeded its
deadline`); see below.
- 10: reasons to wake, or the configuration became invalid.

To start, the watcher listens on the project's one port. Success means this
process is the watcher. If the port is in use it does not start: it probes
once, exits 3 when an authenticated watcher for this project answers, and
exits 4 otherwise. Binding is atomic in the kernel and there is no other port
to fall through to, so a second watcher cannot run even when the first one's
connections are saturated.

Self-fencing: the timer is armed as soon as the port is held, so the first
status publication is inside it, and again before each poll. Its window is
three intervals, plus 130 seconds when a judgement command is configured. If
the operation has not finished when it fires, the watcher prints
`watcher poll exceeded its deadline`, sends SIGKILL to a running judgement
command's whole process group at once, waits at most 2 seconds for that to
settle, frees its port and exits 5. A responsive but stuck watcher therefore cannot block a
replacement for longer than the window. It leaves its status file behind;
nothing trusts that file.

Each poll loads and validates `.graph/mission.json` once, and collection,
evaluation, the wake thresholds and the judgement schedule all use that one
snapshot, so an edit takes effect at the next poll and never half-applies. A
configuration that becomes invalid ends the watcher with exit 10 and the
reason `board configuration is invalid: <why>`.

The watcher writes only its status file, `check-log.jsonl` (each check's status, the
first time it is seen and at every change, and each poll while a noisy check is red, up to three), `score-history.jsonl` and, when a judgement
command is configured, `anomalies.jsonl` and `judgement-log.jsonl`. It
closes its port and removes its status file on exit and on SIGINT,
SIGTERM and SIGHUP, and rewrites the status file after every poll. The reported last poll is always the last completed
poll: it is not refreshed while a judgement command runs, so a hung command
cannot keep the watcher looking alive. The liveness window allows for one run
instead (see **Checks**).

## The orchestrator's protocol

- Start `mission watch` as a background task and act on its wake reason
  first, before anything else.
- Never poll the page each turn. The watcher is the poll; the page is for the
  owner.
- End every owner message with the output of `mission bars`.
- Start long runs with their input closed (for example `< /dev/null`), so no
  run waits for input nobody will give.
- Claim readiness only from the full pre-check's pass line for the exact
  commit. Record that line as a receipt, and never claim for another commit.
- Hold the periodic review (every 2 hours by default), record it in
  `reviews.jsonl` with a score, and record each lesson with `mission lesson`.
- Disposition every finished job with evidence. Answer every anomaly: act, or
  record why not. Anything in the `needs-owner` class goes to the owner.
- A red check that cannot be fixed today is accepted with `mission accept`,
  for at most 14 days, with a reason.

## Wire the watcher into an agent harness

Run the watcher as a background task of the orchestrating agent, so that its
exit wakes the agent:

```text
graph-engine mission watch
```

When it exits with code 10 its output is the wake reason. Start it again once
the reason is handled.

`graph-engine mission hook-stop` is for the harness's Stop hook. With a live
watcher it prints nothing and exits 0. Without one it prints one line and
exits 0, which tells the harness to keep the turn going:

```json
{
  "decision": "block",
  "reason": "The mission watchdog is not running. Start it as a background task: graph-engine mission watch"
}
```

(The hook prints that as a single line.) In a project that does not use the
board (no `.graph/mission.json` and no mission directory) it prints nothing.
It does not fail open: when the board is set up but its configuration or the
watcher's state cannot be read, it blocks with the reason
`The mission board configuration could not be read: <why>`. An example for a Claude Code settings file; this
repository does not install it, and a project decides where it goes:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "graph-engine mission hook-stop" }
        ]
      }
    ]
  }
}
```

The hook reads the harness's JSON from standard input when it is not a
terminal (at most 64 KiB; empty or invalid input is ignored). When it says
`"stop_hook_active": true` the hook prints nothing, so it never blocks twice
in a row.

## The judgement agent

The judgement agent is a small model that reads a board snapshot and looks for
numbers that do not add up: a pass cited for the wrong commit, a count that
disagrees with a log, a process that belongs to no job, progress without
evidence. This repository makes no model call. It ships the prompt and the
recorder; the project supplies the command.

- `graph-engine mission judgement-prompt` prints the prompt. The model must
  answer only with lines `ANOMALY: <what> Next: <action> Class:
orchestrator|needs-owner`, or with the single line `NO-ANOMALIES` when
  nothing is wrong, never repeat an anomaly the snapshot lists as
  answered, and class as `needs-owner` anything that would change a system
  setting, delete data or act outside the machine.
- `graph-engine mission judgement-record` reads those lines on standard input
  and appends each as an anomaly. Lines that do not parse (or contain
  secret-shaped text) are counted and reported, never stored. A line whose
  text is already recorded is skipped.
- `graph-engine mission anomaly` records one anomaly by hand.
- An anomaly id is `a-<UTC milliseconds in base36>-<8 random hex digits>`, so
  two writers never share one. Ids written as `a<number>` by older versions
  still read. One schema serves both reading and `mission answer`: an
  anomaly line with any other id, an empty id or an id already seen is
  malformed evidence (counted by `malformed-log`, not admitted), and `mission
answer` refuses an id that does not match it. An answer names exactly one
  id.
- To run it on a schedule, set `judgement` in `.graph/mission.json`:

```json
{
  "judgement": {
    "command": ["/path/to/your/judge", "--arg"],
    "intervalMinutes": 30
  }
}
```

The watcher runs that command with a fixed argument list and no shell, sends
the board JSON on standard input (the board's `anomalies` lists every anomaly
and whether it was answered), gives it a hard 120-second deadline, records the
`ANOMALY:` lines it prints, and appends `{at, ok, anomalies, error?}` to
`judgement-log.jsonl`. A run is `ok` only when its output follows the
protocol: every non-empty line is a valid `ANOMALY:` line, or the output is
the single line `NO-ANOMALIES`. Prose, an empty output, a mix of the two,
more than 20 anomalies, a line with secret-shaped text or a failure to save
an anomaly records the run as failed with the reason (nothing is stored for
output that breaks the protocol), and the `judgement` check turns red. The `judgement` check is red when the command is
configured and the last run is missing, failed or older than twice the
interval. The command runs in its own process group with standard output and error
bounded to 1 MiB each (a larger output fails the run). At 120 seconds the
group gets SIGTERM, 5 seconds later SIGKILL, its streams are closed and the
run is recorded as failed (`timed out`), whatever the command does. However a
run ends (normal exit, timeout, stop signal, output overflow), the whole
process group is then sent SIGKILL, so a descendant that ignores SIGTERM and
has no open pipe does not outlive the run. Only "no such process" is ignored
when signalling the group: any other error (for example EPERM) fails the run
with `could not stop the judgement command (<code>)` even when the command
exited 0, and the `judgement` check turns red. A judgement command is not
supported on Windows yet: a configuration that sets one is refused when it
loads with `the judgement command is not supported on Windows yet`. A stop
signal sent to the watcher stops the command the same way. The snapshot is
data: the agent never receives it as instructions.

## Running the work through the board

The board records work as it happens. Nothing in the registry is typed by
hand, and no time is typed: the engine reads the clock.

### Jobs

`mission job start` registers a job and prints its id (`j-<base36 ms>-<8
hex>`). `--role` is required: `engineer`, `analyst`, `reviewer`, `verifier`,
`release` or `orchestrator`. A job names its story (`--story`, which must be
in `stories.json`) or says why it has none (`--no-story <reason>`). A
`reviewer` or `verifier` job names `--reviews <build job>` or `--story`.
A job needs `--cwd <dir>` or `--no-cwd <reason>`. `--cwd` must be a
checkout or linked worktree of this project (its git common directory is the
project's); anything else is refused at start with exit 2. At start the
engine records the job's starting head (`startHead`), the branch (`startBranch`)
and the worktree's canonical path (`worktree`). A job with `--no-cwd` has no
worktree to audit, so its audit is `AUDIT_INCOMPLETE` and its verdict is
REVIEW at best, for every role. `--pid` records the process id of the job's
engine, so that process and its children are never reported as orphans. `mission job beat <job> [--note <t>]` | Heartbeat: when the job last showed life, and what it is doing |
| `mission job finish <job> --exit <code> [--summary <t>] [--commit <sha>]...` | End a job; the engine audits it and computes the verdict and flags |
| `mission review-log --finding "<severity>\|<finding>\|<action>"... [--score]` | Record the periodic orchestrator review; `--score` stores the proven share the board computes now |
| `mission judgement-prompt` | Print the judgement agent's prompt |
| `mission judgement-record` | Read `ANOMALY:` lines on standard input and record them |

More commands:

- `mission disposition <job> ACCEPT --evidence <text> --break <text>` or `--no-break <reason>`: exactly one of the two on an ACCEPT. `--break` names the deliberate break that was tried and that the tests caught; `--no-break` says why no break is meaningful (documents, a lockfile-only update). An ACCEPT with neither is still recorded and counts as a re-run only.
- `mission owed --ack <id> --note <text>`: record that the owner has seen a note. It stays owed (an acknowledgement is not an answer) and stops `owner-items-aging`.
- `mission hold <pr> --under <pr> --reason <text>` and `mission hold <pr> --release`: stack a pull request under another (below).
- `mission job start ... (--cwd <dir> | --no-cwd <reason>) [--pid <n>]`: one of the two is required.

All commands take `--root <path>` (default: the current directory).

### The write-context guard

Evidence is written only from the orchestrator's own checkout. The commands
that write (`init`, `disposition`, `lesson`, `answer`, `review`,
`review-log`, `accept`, `anomaly`, `judgement-record`, `job start`, `job beat`,
`job finish` and `watch`) refuse, with exit 2 and nothing written, when the
working directory or the `--root` target is a linked git worktree, which is
where a worker runs, or when the process carries `GRAPH_ENGINE_WORKER` (the
engine sets it on every worker process it starts). Reading commands and `hook-stop` have
no such guard. Run the watcher from the primary checkout.

## The watcher

`graph-engine mission watch` polls the board every 60 seconds (`--interval`, a whole number of seconds,
from 5 to 3600). It stays quiet until there is a reason to wake the orchestrator,
then prints every current reason, one per line, and exits with code 10:

1. `board red check: <id> <detail>`: a red check that is not accepted. The
   `watchdog` check never wakes (a missing watcher cannot wake anyone), and
   `undispositioned` and `unanswered-anomalies` are left to reasons 2 and 4.
2. `unattended: <n> finished jobs need a disposition: <ids>` (first 8 ids):
   only above `undispositionedAllowance`.
3. `too many live jobs: <n> (cap <cap>)`.
4. `anomaly <id> [orchestrator]: <what>`: an anomaly of class `orchestrator`
   with no answer. Unanswered `needs-owner` anomalies never wake: they are
   owed to the product owner, which the orchestrating agent cannot answer.
   They stay in the board's `owed` list, are printed by `mission owed` and
   are counted in `headline.ownerOwed`. A note older than `maxDays` days with no
   acknowledgement turns the `owner-items-aging` check red, which wakes the
   watcher once per note per day (`owner-wakes.jsonl`). Every
   anomaly is read from the whole `anomalies.jsonl` and `answers.jsonl`, line
   by line, up to 64 MiB each. The board lists every unanswered anomaly (at
   most 5,000) and only the last 200 answered ones, so an old open anomaly
   always wakes however many answered entries follow it. A log over 64 MiB,
   or more than 5,000 unanswered anomalies, fails closed: the anomalies
   source is unreadable with `anomaly log is too large to evaluate; archive
answered entries`, `unanswered-anomalies` is red and the watcher wakes.
   Archive answered entries (move them out of `anomalies.jsonl` and
   `answers.jsonl`) to recover.
   The three passes must read one generation of both files: each file's
   device, inode, size and modification time are recorded before the passes
   and compared after the last one, and reads stop at the size recorded at the
   start. If either file changed, the read starts again once; if it changes
   again the source fails with `anomaly log changed while it was being read`,
   so the check is red and the watcher wakes.

With `--once` it polls once and exits 0 when there is nothing to report.
Exit codes:

- 3: another watcher for this project is running (`a watcher is already
running (pid <n>)`, or `... on port <n> ...; stop it before changing
watchPort`).
- 4: the project's port is in use and the holder did not prove it is this
  project's watcher (`port <n> is in use and did not prove it is this
project's watcher; if another program uses it, set watchPort in
.graph/mission.json`), or it may not be bound (`could not bind port <n>:
permission denied; choose another watchPort`). The watcher never moves to
  another port.
- 6: the configured port changed while the watcher ran; it released its port
  (`the watch port changed in the configuration; restart the watcher`).
- 5: an operation outlived the liveness window (`watcher poll exceeded its
deadline`); see below.
- 10: reasons to wake, or the configuration became invalid.

To start, the watcher listens on the project's one port. Success means this
process is the watcher. If the port is in use it does not start: it probes
once, exits 3 when an authenticated watcher for this project answers, and
exits 4 otherwise. Binding is atomic in the kernel and there is no other port
to fall through to, so a second watcher cannot run even when the first one's
connections are saturated.

Self-fencing: the timer is armed as soon as the port is held, so the first
status publication is inside it, and again before each poll. Its window is
three intervals, plus 130 seconds when a judgement command is configured. If
the operation has not finished when it fires, the watcher prints
`watcher poll exceeded its deadline`, sends SIGKILL to a running judgement
command's whole process group at once, waits at most 2 seconds for that to
settle, frees its port and exits 5. A responsive but stuck watcher therefore cannot block a
replacement for longer than the window. It leaves its status file behind;
nothing trusts that file.

Each poll loads and validates `.graph/mission.json` once, and collection,
evaluation, the wake thresholds and the judgement schedule all use that one
snapshot, so an edit takes effect at the next poll and never half-applies. A
configuration that becomes invalid ends the watcher with exit 10 and the
reason `board configuration is invalid: <why>`.

The watcher writes only its status file, `check-log.jsonl` (each check's status, the
first time it is seen and at every change, and each poll while a noisy check is red, up to three), `score-history.jsonl` and, when a judgement
command is configured, `anomalies.jsonl` and `judgement-log.jsonl`. It
closes its port and removes its status file on exit and on SIGINT,
SIGTERM and SIGHUP, and rewrites the status file after every poll. The reported last poll is always the last completed
poll: it is not refreshed while a judgement command runs, so a hung command
cannot keep the watcher looking alive. The liveness window allows for one run
instead (see **Checks**).

## The orchestrator's protocol

- Start `mission watch` as a background task and act on its wake reason
  first, before anything else.
- Never poll the page each turn. The watcher is the poll; the page is for the
  owner.
- End every owner message with the output of `mission bars`.
- Start long runs with their input closed (for example `< /dev/null`), so no
  run waits for input nobody will give.
- Claim readiness only from the full pre-check's pass line for the exact
  commit. Record that line as a receipt, and never claim for another commit.
- Hold the periodic review (every 2 hours by default), record it in
  `reviews.jsonl` with a score, and record each lesson with `mission lesson`.
- Disposition every finished job with evidence. Answer every anomaly: act, or
  record why not. Anything in the `needs-owner` class goes to the owner.
- A red check that cannot be fixed today is accepted with `mission accept`,
  for at most 14 days, with a reason.

## Wire the watcher into an agent harness

Run the watcher as a background task of the orchestrating agent, so that its
exit wakes the agent:

```text
graph-engine mission watch
```

When it exits with code 10 its output is the wake reason. Start it again once
the reason is handled.

`graph-engine mission hook-stop` is for the harness's Stop hook. With a live
watcher it prints nothing and exits 0. Without one it prints one line and
exits 0, which tells the harness to keep the turn going:

```json
{
  "decision": "block",
  "reason": "The mission watchdog is not running. Start it as a background task: graph-engine mission watch"
}
```

(The hook prints that as a single line.) In a project that does not use the
board (no `.graph/mission.json` and no mission directory) it prints nothing.
It does not fail open: when the board is set up but its configuration or the
watcher's state cannot be read, it blocks with the reason
`The mission board configuration could not be read: <why>`. An example for a Claude Code settings file; this
repository does not install it, and a project decides where it goes:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "graph-engine mission hook-stop" }
        ]
      }
    ]
  }
}
```

The hook reads the harness's JSON from standard input when it is not a
terminal (at most 64 KiB; empty or invalid input is ignored). When it says
`"stop_hook_active": true` the hook prints nothing, so it never blocks twice
in a row.

## The judgement agent

The judgement agent is a small model that reads a board snapshot and looks for
numbers that do not add up: a pass cited for the wrong commit, a count that
disagrees with a log, a process that belongs to no job, progress without
evidence. This repository makes no model call. It ships the prompt and the
recorder; the project supplies the command.

- `graph-engine mission judgement-prompt` prints the prompt. The model must
  answer only with lines `ANOMALY: <what> Next: <action> Class:
orchestrator|needs-owner`, or with the single line `NO-ANOMALIES` when
  nothing is wrong, never repeat an anomaly the snapshot lists as
  answered, and class as `needs-owner` anything that would change a system
  setting, delete data or act outside the machine.
- `graph-engine mission judgement-record` reads those lines on standard input
  and appends each as an anomaly. Lines that do not parse (or contain
  secret-shaped text) are counted and reported, never stored. A line whose
  text is already recorded is skipped.
- `graph-engine mission anomaly` records one anomaly by hand.
- An anomaly id is `a-<UTC milliseconds in base36>-<8 random hex digits>`, so
  two writers never share one. Ids written as `a<number>` by older versions
  still read. One schema serves both reading and `mission answer`: an
  anomaly line with any other id, an empty id or an id already seen is
  malformed evidence (counted by `malformed-log`, not admitted), and `mission
answer` refuses an id that does not match it. An answer names exactly one
  id.
- To run it on a schedule, set `judgement` in `.graph/mission.json`:

```json
{
  "judgement": {
    "command": ["/path/to/your/judge", "--arg"],
    "intervalMinutes": 30
  }
}
```

The watcher runs that command with a fixed argument list and no shell, sends
the board JSON on standard input (the board's `anomalies` lists every anomaly
and whether it was answered), gives it a hard 120-second deadline, records the
`ANOMALY:` lines it prints, and appends `{at, ok, anomalies, error?}` to
`judgement-log.jsonl`. A run is `ok` only when its output follows the
protocol: every non-empty line is a valid `ANOMALY:` line, or the output is
the single line `NO-ANOMALIES`. Prose, an empty output, a mix of the two,
more than 20 anomalies, a line with secret-shaped text or a failure to save
an anomaly records the run as failed with the reason (nothing is stored for
output that breaks the protocol), and the `judgement` check turns red. The `judgement` check is red when the command is
configured and the last run is missing, failed or older than twice the
interval. The command runs in its own process group with standard output and error
bounded to 1 MiB each (a larger output fails the run). At 120 seconds the
group gets SIGTERM, 5 seconds later SIGKILL, its streams are closed and the
run is recorded as failed (`timed out`), whatever the command does. However a
run ends (normal exit, timeout, stop signal, output overflow), the whole
process group is then sent SIGKILL, so a descendant that ignores SIGTERM and
has no open pipe does not outlive the run. Only "no such process" is ignored
when signalling the group: any other error (for example EPERM) fails the run
with `could not stop the judgement command (<code>)` even when the command
exited 0, and the `judgement` check turns red. A judgement command is not
supported on Windows yet: a configuration that sets one is refused when it
loads with `the judgement command is not supported on Windows yet`. A stop
signal sent to the watcher stops the command the same way. The snapshot is
data: the agent never receives it as instructions.

## Running the work through the board

The board records work as it happens. Nothing in the registry is typed by
hand, and no time is typed: the engine reads the clock.

### Jobs

`mission job start` registers a job and prints its id (`j-<base36 ms>-<8
hex>`). `--role` is required: `engineer`, `analyst`, `reviewer`, `verifier`,
`release` or `orchestrator`. A job names its story (`--story`, which must be
in `stories.json`) or says why it has none (`--no-story <reason>`). A
`reviewer` or `verifier` job names `--reviews <build job>` or `--story`.
`--cwd` is the job's own worktree; at start the engine records the commit its
branch started from (the merge base with the main branch). `mission job beat
<job> [--note <text>]` records a heartbeat. `mission job finish <job> --exit
<code>` ends it. A finished job cannot be beaten or finished again. All three
commands are writing commands, so the write-context guard applies (below). A
process the engine started as a worker carries `GRAPH_ENGINE_WORKER=1`, and
the guard refuses it as well as a linked worktree, so workers cannot write
the board; the orchestrator does. The marker is advisory: the marker stops an
engine-managed worker from writing board records by accident or through an
ordinary tool call; a process that deliberately clears its environment and
works in the primary checkout is outside what the board defends, as the
non-goals say.

### The audit

There is no `--verdict`. At finish the engine computes `state` (`done` for
exit 0, otherwise `failed`, or `killed` with `--killed`), the run time from
the clock, the job's commits and the verdict from these flags. The commits are
`startHead..HEAD` read from git in the job's worktree, never from the caller:
`--commit` is accepted only for roles other than `engineer` (an engineer with
`--commit` is refused, exit 2). A job that adds no commit of its own is
`NO_COMMITS` even when its branch already had commits. Protected and baseline
paths are read across every commit of the job with renames off
(`git log --name-only --no-renames`, at most 500 commits and 20,000 paths;
more is `AUDIT_INCOMPLETE`), so a change that was later reverted, or a rename,
still counts. Any fact the audit could not gather is `AUDIT_INCOMPLETE`, never
a clean default. Job lines written before `startHead` existed (they carry
`base`) are audited from `base` and are never clean.

| Flag                 | Means                                                                                                                                                                                                                                                                                                      | Verdict |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `ENGINE_EXIT`        | The exit code was not 0                                                                                                                                                                                                                                                                                    | REJECT  |
| `NO_COMMITS`         | An engineer job added no commit since its starting head                                                                                                                                                                                                                                                    | REVIEW  |
| `HISTORY_REWRITTEN`  | The starting head is no longer an ancestor of HEAD                                                                                                                                                                                                                                                         | REVIEW  |
| `WORKTREE_CHANGED`   | The worktree path or its branch is not the one the job started in                                                                                                                                                                                                                                          | REVIEW  |
| `DIRTY_WORKTREE`     | Uncommitted changes to tracked files were left                                                                                                                                                                                                                                                             | REVIEW  |
| `PROTECTED_PATH`     | Any commit touches a protected path (`protectedPaths`; default `.graph/project.json`, `.github/workflows/**`, `**/*baseline*.json`)                                                                                                                                                                        | REJECT  |
| `BASELINE_CHANGED`   | Any commit touches a recorded baseline (`baselinePaths`; default `**/baselines/**`, `**/__snapshots__/**`, `**/*.snap`)                                                                                                                                                                                    | REVIEW  |
| `TEST_DELETED`       | A test file was deleted                                                                                                                                                                                                                                                                                    | REVIEW  |
| `ASSERTIONS_REMOVED` | The diff removes more `expect(` or `assert` lines from test files (old names for removed lines, new names for added ones, deleted files included) than it adds                                                                                                                                             | REVIEW  |
| `SUPPRESSION_ADDED`  | The diff, read as text even for binary-looking files, adds `eslint-disable`, an inline `/* eslint rule: ... */`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `as any`, `.skip(`, `.only(` (with `If` or `.each`), `xit(`, `xdescribe(`, `xtest(` or `pytest.mark.skip`, or removes an `eslint-enable` | REVIEW  |
| `NO_SUMMARY`         | No result summary was given                                                                                                                                                                                                                                                                                | REVIEW  |
| `AUDIT_INCOMPLETE`   | No worktree was audited (`--no-cwd`), the diff is over 5 MiB, a bound was passed, or the worktree could not be read                                                                                                                                                                                        | REVIEW  |

Any REJECT flag gives REJECT, otherwise any REVIEW flag gives REVIEW, and no
flag gives CLEAN. A job line without a role (older lines) still loads; it is
shown as unassigned and carries the board flag `has no role`.

### A job seen from outside

A live job with a `cwd` is quiet only when ALL of its signs of life are older
than `quietMinutes`: its last heartbeat (`lastEventAt`), the newest change in
its worktree (tracked or untracked non-ignored files, one `git status` and at
most 200 `stat` calls, and the newest commit on its HEAD) and CPU in processes
whose folder is inside it. Any one being recent means the job is working (an
in-process worker has no process of its own there). A red `quiet-job` names,
per job, the age of each sign ("job <id>: no heartbeat for 22 min, no file
change for 25 min, no process"). The board reports `cpuPercent` and
`lastEventAt` (the newest of the heartbeat and the file changes). A job past its
`limitSeconds` is a separate reason (`jobs-waiting`).

If the folder cannot be observed (gone, not a repository, a git error) the job
carries `observation: "failed"` with `observationReason`, and `quiet-job` is red
for it ("cannot observe job <id>: <reason>") whatever its heartbeats say.

## Roles, flow, next and what is owed

`board.roles[]` has eight cards in a fixed order: owner, orchestrator,
engineer, analyst, reviewer, verifier, release, watch. Each card's `owes`
is what that role owes now, not a lifetime total:

- owner: unanswered `needs-owner` notes, plus roadmap items marked
  `"owner": true` that are not proven ("acts only the owner can take");
- orchestrator: finished jobs without a disposition, unanswered
  `orchestrator` anomalies, and one when the periodic review is overdue;
- engineer: stories whose latest review asked for changes, or whose latest
  disposition is FIX or REDO, with no live engineer job on them;
- analyst: stories with `"research": true` and no live analyst job;
- reviewer: stories built and not reviewed since their latest work, and
  stories reviewed only by a model that also wrote them;
- verifier: stories whose verify stage is waiting, blocked or partial
  ("results to verify"); its `today` counts the dispositions recorded today,
  filled by the configured orchestrator;
- release: pull requests ready to merge or release (every required check
  passed, none pending or failing; the story's latest review approves; not
  held by a decision and not stacked under an open pull request), and merged
  stories that no release tag contains;
- watch: red checks that are not accepted.

`board.stories[].independence` lists the author models and the reviewer
models (for display) and is `independent` only when the EFFECTIVE review is
not by an author. The effective review is the newest review record that is
newer than the finish of the story's newest engineer job and that comes from
a finished reviewer or verifier job (or names a person, with no job). Older
reviews stay in `independence.history`. A new build after an approval makes
the story owe a review again. `mission review --job <id>` requires a finished
reviewer or verifier job bound to the story (its `story`, or a `--reviews`
build job of that story) whose model did not build it; it refuses a running
or failed job, another role or story, and "the reviewer model is the author
model", writing nothing.

A role's `owes` is never zero when a source it depends on could not be read:
`RoleCard.incomplete` lists the sources, `owes.label` reads "unknown: could not
read <sources>", `owes.unknown` lists them and `owes.count` is what could be
established. `headline.ownerOwed` is then `null` with `ownerOwedUnknown` (the sources);
`headline.ownerOwedText` says "nothing is owed to the owner" only when every
source was read. Each card has a `kind` (`person`, `session`, `jobs`,
`service`). The orchestrator card is filled by `orchestrator` from
`.graph/mission.json` (`{"engine": "...", "model": "...", "effort": "..."}`),
or "the orchestrating session", and counts decisions today (dispositions,
reviews by the orchestrator, review-log entries) with `todayLabel`. The
watcher card reads "running for <span>, last poll <span> ago" (or "running,
last poll <span> ago") or "not running", never a raw timestamp.

### The verify stage

The lifecycle is spec, build, review, verify, checks, merge, release. Verify
is the lead's own check: owner "Orchestrator (lead)", gate "Tests re-run by the
lead and a deliberate break is caught". It takes two facts, and a re-run alone
never turns it green. From the story's newest engineer job and its newest
disposition recorded after that job finished: ACCEPT with `--break` is `done`;
ACCEPT with `--no-break` is `done` ("Break not applicable"); ACCEPT with
neither is `active` ("Partial: no break shown"); FIX
or REDO is `blocked`; a finished job with no disposition is `waiting`; no
finished engineer job is `todo`. The stage carries `verifiedBy`, `rerun` (what was re-run and its result),
`breakCaught` and `breakNotApplicable`.

`board.flow` counts today (the local calendar day): stories merged with a
`Story:` trailer, open pull requests, live jobs, rejections (request-changes
reviews and REJECT verdicts) and FIX or REDO dispositions, each with drawer
keys. `board.lead` has the newest review (age, overdue, findings, lessons
owed) and one stream of the last 50 decisions: dispositions, reviews,
decisions, merges and lessons. `mission review-log` records a review; the
score is the proven share the board computes, never a typed number.

`board.next[]` ranks what to do: red checks, then jobs needing a decision,
then roadmap items, unblocked before blocked (`after: [ids]` on an item),
then by `points`, the share of the whole score the item would add. Each entry
has `who` (`agent` or `owner`), `missing` (the first open stage of the stories
feeding the item, or `evidence`), `points`, `rank` and `blockedBy` (the unproven
items it comes `after`, owner acts included). The `why` of a roadmap entry says
what it needs next: "its story <title> waits for review", "no story yet: plan
it", or "needs the owner: <act>". The points of all
roadmap entries add up to what is left of the score. `board.owed[]` lists
notes (`kind: "note"`) and roadmap owner acts (`kind: "act"`); owed items
never wake the agent.

A story's pull request that GitHub reports MERGED, with the merge commit an
ancestor of the main branch (checked with git, at most 30 reads per read),
closes the checks and merge stages ("Merged, checks passed at merge"); a
`Story:` trailer still works without GitHub. Pull requests carry `checks`
(every required check by name and state), `title`, `createdAt`, `story`, `item`, `failing`,
`pending`, `passing`, `behind`, `findingsOpen`, `actor` (who moves it next) and
`why` (one sentence: why it is not merged). A pull request with no checks
reported yet (right after a push) has zero checks and is pending; it is not
a failed GitHub source. Story stages carry `since`, and blocked or waiting
ones `nextAction` and `who`; the lead's ACCEPT dispositions are on the verify stage; release reads "—" until the merge is done.
`board.scoreHistory` holds the last 90 points of the proven share, which the
watcher appends to `score-history.jsonl` only when the share changes.
Architecture boxes may be `"kind": "people"` with a `"role"` (progress is null
and `owes` comes from the role card), progress is the mean of the items
weighted by item weight, and `"live": {"check": "<id>"}` binds a box to a
self-check. Only roadmap items with no story and progress below 100 are `unplanned` on the map (a proven item with no story says "proven, no story"), and the
map has a `summary`. The timeline has one entry per job.

The `orphans` check names each process (command, age, folder). A process
that is, or descends from, a live job's recorded process (`--pid`), or whose
folder is inside a live job's `cwd`, is never an orphan. Every check detail says
how long ago, never a raw timestamp. A red check also carries `cause`, what is
wrong in at most 80 plain characters, and `causeKind` (`evidence` or
`external`, the latter only when every reason is an outside source failing);
`headline.checkCounts` is `{ pass, red, accepted, notSetUp, total }`. A job that
finished with no audit verdict carries `preAudit: true`.

### Stacked pull requests

When several pull requests are stacked, CI runs on the top one only and is
cancelled on the lower ones, which is the intended state. `mission hold <pr>
--under <pr> --reason <text>` appends a decision line (`kind: "hold"`,
`holdsPr`, `under`, `reason`, `by`, `at`; the two numbers must differ) and
`mission hold <pr> --release` appends a release line. While the lower pull
request is held and the one it is held under is still open, it is left out of
`pr-checks-failing`, `green-unmerged` and the release manager's debt, and its
`board.prs` entry carries `held: { under, reason }`, `why` "stacked under #<m>:
its checks run there" and `actor` that pull request. When the upper one is
merged or closed the hold excludes nothing any more: the lower pull request
must then be closed or re-run. A decision line with `holdsPr` and no `kind`
keeps its older meaning.

### Windows

Windows x64 is supported, with these differences. File modes and owners do not
exist there, so the watcher key file and its directory, and the private logs
and folders that `mission init` creates, are not checked for permission bits
(the user profile's ACL is the boundary), and nothing relies on
`process.getuid`. There are no POSIX signals or process groups, and the
judgement command is refused by the configuration there. `ps` and `lsof` do not
exist, so `orphans` and `quiet-job` are `not-set-up` with "process inspection
is not available on Windows yet" and the `processes` source stays healthy. Paths
compare case-insensitively. Windows may reserve parts of 49152-65535, so a
derived watcher port may be denied (exit 4, the message names `watchPort` and
says the system may reserve the port); set `watchPort` to a free port. Every
platform decision lives in `src/mission/platform.ts` with the platform
injectable.

### Checks that are not set up

`pr-checks-failing` is red when an open pull request has a failing required
check (`#<n>: <check names>`); it needs `github`. A check whose feature is not
configured reads `not-set-up` (grey): `judgement` without a command,
`pipeline` without a batch branch, `score-24h` before a review is 24 hours
old, `green-unmerged` and `pr-checks-failing` with GitHub reads off. It is
neither green nor red, it is left out of the pass count (`headline.checkCounts`)
and it never wakes the watcher. Numbers in details are rounded to one decimal.
`mission lesson --check <id>` ties a lesson to the check it answers; lessons
without one are notes.

### Wake rules

One bad sample proves nothing. `cpu-idle` samples the CPU for one second.
The watcher wakes on `cpu-idle`, `disk` and any check that is red only because
an outside source failed (GitHub, the process list, the CPU, the disk) only
after three polls in a row in that state, counted from the check log (the
watcher writes a line each poll while such a check is red). A check that is
red for evidence reasons (a missing or unreadable log, a wrong claim) wakes on
the first poll. Calls to `gh` time out after 30 seconds, and a timeout is a
real failure of the source.

### One watcher across a port change

A running watcher records the port it holds. At the start of every poll, if
the configured port (`watchPort`, or the derived default) is not that port, it
releases the port, prints "the watch port changed in the configuration;
restart the watcher" and exits 6. A starter, before binding, probes the other
ports a watcher of the project could hold (the derived default and the port
in `watch.lock`, which is untrusted and only says where to look); if an
authenticated watcher answers, it exits 3 with "a watcher is already running
on port <n> (pid <p>); stop it before changing watchPort". A port that may not
be bound (EACCES) exits 4 with "could not bind port <n>: permission denied;
choose another watchPort"; only EADDRINUSE means busy.

### Who writes anomalies

Anomalies are written by the orchestrator's checkout only (`mission anomaly`,
`mission judgement-record`, and the watcher's judgement run); the write guard
refuses a worker. Text that was already recorded is not recorded again, with
one exception: if the earlier report is class `needs-owner` (which never
wakes) and a later report of the same text is class `orchestrator`, the later
one is appended with `escalates: "<earlier id>"`. The earlier one is then
closed as superseded (not owed) and the new one is an unanswered orchestrator
anomaly, so it wakes. The reverse (orchestrator first, `needs-owner` later) is
a repeat and is dropped.

## Surviving a server restart

Start the server with `serve --token-file <path>` (for example a file under
your user data folder; see [platform.md](platform.md#keeping-the-dashboard-link-across-restarts)).
The token then survives restarts, so a board tab that is already open keeps
working. While the server is away the tab keeps the last data, shows
"Reconnecting" with the time of the last update and retries after 1s, 2s, 4s up
to every 15s, then recovers by itself. A tab whose key the server refuses
shows "This tab's key is no longer valid. Open the board link from the server
log or board.sh." and checks again every 15s. Without `--token-file` every
start makes a new key, so open the new link once.
