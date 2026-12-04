# Plan approval for AI-started runs

- ID: plan-approval
- Status: implemented
- Area: integration
- Epic: AI agile team

## Problem

A connected AI client can create and start plans. When the project publishes
commits or draft pull requests, a run the AI starts could publish without any
person having agreed to the plan. A person must approve such a plan first.

A plan that does not publish needs no approval by default, so an AI agent
that drives the command line can start any plan that does not publish without
a person agreeing to it. A plan that publishes needs a stored approval from
`plan-approve --yes` at a terminal, and `graph-engine run` never records one. A project that wants a person's agreement
before any run can require it with `policy.requirePlanApproval`, and anyone
checking a plan or a run needs to see which approval, if any, covers it.

## Acceptance criteria

- AC1: A plan that publishes cannot be started until a person approves it, whether from MCP or the dashboard API, and the refusal names the approval command.
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to start a plan that publishes until a person approves it
  - Test: packages/engine/tests/mcp.test.ts :: lets a connected client plan, start, follow, list and cancel runs only when enabled
- AC2: `graph-engine plan-approve <id>` shows the whole plan (its objective and acceptance criteria; each step's objective, dependencies, provider, effort and write limits; verification; publication; routing; the spec it implements; when set, its export side; and its `planSha256`, the SHA-256 of its stored content, so a tool can bind to it instead of hashing printed text) and approves it only with `--yes`, bound to the plan's exact content as shown, so nothing the approval covers is hidden from the person. Without `--yes` it prints the plan alone, with no approval state, and the next step: `graph-engine plan-approve <id> --yes --expect <planSha256>`, which approves exactly the content just reviewed, and `plan-status`, which reports the stored approval (AC6). Unless the project requires plan approval (AC3), starting with `graph-engine run` is the person's approval and is recorded; a stored approval of the same content is kept rather than replaced, so how a person approved it stays on record.
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to start a plan that publishes until a person approves it
  - Test: packages/engine/tests/mcp.test.ts :: lets a connected client plan, start, follow, list and cancel runs only when enabled
  - Test: packages/engine/tests/cli.test.ts :: shows everything plan-approve's approval covers, including each step's effort
  - Generator steps additionally show their ID and complete frozen registration (revision, image, argv, outputs, reads and limits); the same plan hash binds those fields.
  - Test: packages/engine/tests/cli.test.ts :: shows the frozen generator registration in plan-approve
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: keeps a person's terminal approval of a publishing plan when graph-engine run starts it, rather than replacing it with the command's own
- AC3: When the project policy sets `requirePlanApproval: true`, no run of any plan starts until a stored approval of its exact content exists, including a plan that does not publish, whether `start` is called directly, from `graph-engine run`, MCP `run_start` or the dashboard API. `graph-engine run` does not count as the approval, and the refusal says approval is required and names `graph-engine plan-approve <id> --yes`. Once a person approves the plan, it starts. A plan made before the policy was set is refused as planned under another policy, not sent to a person for an approval that could not let it start. Without the setting (it is absent by default), a plan that does not publish starts without approval from the command line or the dashboard API; a run an MCP client starts always needs a stored approval ([MCP governance](mcp-governance.md) AC1). The setting is part of the policy hash, so any change to it, turning it on or off or writing `false` where it was absent, voids every existing plan and the resumption of runs started from them.
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to start a plan that does not publish, from any caller, until a person approves it when the project requires plan approval
  - Test: packages/engine/tests/cli.test.ts :: refuses graph-engine run of a plan that does not publish until plan-approve --yes when the project requires plan approval, and the run records that approval as made by a person at a terminal
  - Test: packages/engine/tests/mcp.test.ts :: refuses a connected client's run_start and the dashboard's start of a plan that does not publish until a person approves it when the project requires plan approval
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses a plan made before the project required plan approval as planned under another policy, not as unapproved
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: records the approval a publishing run starts under, and none for a plan that does not publish, when the project does not require plan approval
- AC4: Under that policy, a plan whose stored content changed after it was approved is refused until a person approves it as it now stands, and a stopped run resumes (`resume --reconciled`, `review-approve` or the dashboard) only while the stored approval's `planSha256` is the hash of the plan the run holds: an approval removed, or replaced by one of other content, since the run started stops it resuming.
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to start a plan whose content changed after it was approved when the project requires plan approval
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to resume a run once its plan's approval no longer matches the plan the run holds when the project requires plan approval
- AC5: `plan-approve` takes several plan IDs and then prints an array. Approving several at once needs `--expect` with each plan's current `planSha256`, comma-separated in the order the plans are named, so a person reviews the listing and approves exactly those hashes. A missing `--expect`, a wrong number of hashes or any hash that differs approves none of them, and the refusal lists the current hashes; a plan named twice is refused as well. `--expect` is also accepted with one plan, and a hash given without `--yes` is still checked.
  - Test: packages/engine/tests/cli.test.ts :: approves several plans only with --expect giving each plan's current planSha256, and none when one is missing or differs
- AC6: `graph-engine plan-status <id...>` prints, for each plan, `planId`, `planSha256`, `approved` (approved in exactly its stored form), `approval` (the stored record or null) and `approvalMatchesPlan`. It reads the run database through a read-only connection, without opening the engine or running recovery, and never approves. It changes no run data: the database file is byte for byte as it was, though SQLite may create its companion files beside it (an empty `-wal` file and a `-shm` index) when no other connection has the database open. A missing database, one a newer engine wrote, and a plan ID that is not in this project are refused, the last naming the plan.
  - Test: packages/engine/tests/plan-status.test.ts :: reports each plan's approval without changing the run database, which gains at most SQLite's empty companion files
  - Test: packages/engine/tests/plan-status.test.ts :: names a plan that does not exist in this project
  - Test: packages/engine/tests/plan-status.test.ts :: refuses a missing run database without creating it
  - Test: packages/engine/tests/plan-status.test.ts :: refuses a run database written by a newer engine
  - Test: packages/engine/tests/cli.test.ts :: refuses graph-engine run of a plan that does not publish until plan-approve --yes when the project requires plan approval, and the run records that approval as made by a person at a terminal
  - Test: packages/engine/tests/cli.test.ts :: approves several plans only with --expect giving each plan's current planSha256, and none when one is missing or differs
- AC7: Every approval records `approvedVia`: `owner-gate` when the owner gate verified a person at a terminal, written only by `plan-approve --yes`. `terminal`, `non-interactive` and null were stored by an older version, which could not tell a person from an agent, and no longer authorize anything: wherever an approval is required (`run`, dashboard and MCP starts, resumes, publication) they are refused as if absent, and the refusal tells the person to re-approve with `graph-engine plan-approve <id> --yes` at a terminal. A run records the approval it started or resumed under as a `plan.approval_used` event with its `planSha256`, `approvedAt` and `approvedVia`, which `inspect` and `run-receipt` show: under the policy for every run and resume, otherwise for a run and resume of a plan that publishes and for a resume of a run that started under a stored approval.
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to start a plan that does not publish, from any caller, until a person approves it when the project requires plan approval
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: records the approval a publishing run starts under, and none for a plan that does not publish, when the project does not require plan approval
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: records the channel the caller names, and the command line can record the owner-gate channel only through planApproveCommand
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses approvals that did not come through the owner gate: non-interactive, null and legacy terminal, wherever an approval is required
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to resume a run once its plan's approval no longer matches the plan the run holds when the project requires plan approval
  - Test: packages/engine/tests/cli.test.ts :: refuses graph-engine run of a plan that does not publish until plan-approve --yes when the project requires plan approval, and the run records that approval as made by a person at a terminal
- AC8: Replacing the policy with `graph-engine policy --file` warns on standard error, without refusing, when the current policy sets `requirePlanApproval` to true and the new one does not (off or absent), saying plan approval will no longer be enforced.
  - Test: packages/engine/tests/cli.test.ts :: warns, without refusing, when a new policy stops requiring plan approval
- AC9: When the policy sets `approvalTtlHours` (an integer from 1 to 8760; absent by default and not in `DEFAULT_POLICY`, so policies without it keep their hash), a stored approval older than that many hours no longer authorizes a run to start or resume, and the refusal says the approval expired and names `graph-engine plan-approve <id>`; an approval within the TTL still authorizes, and approving the plan again lets the run start or resume. Starting a run of a publishing plan, with `graph-engine run` or otherwise, never records an approval: with none, or an expired one, it is refused and runs nothing until a person approves the plan again at a terminal. Without the setting approvals do not expire. An approval dated more than five minutes in the future counts as expired. Besides every run under `requirePlanApproval`, a resume of a run whose plan publishes, or of a run that started under a stored approval (as MCP `run_start` requires), is refused while that approval is missing, of other content or expired, before any more worker budget is spent.
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to start or resume once the stored approval is older than approvalTtlHours, naming plan-approve
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to start a publishing plan whose approval expired, and records no replacement, until a person approves it again
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: keeps an old approval valid when the policy sets no approvalTtlHours
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses an approval dated more than five minutes in the future when approvalTtlHours is set
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to resume a publishing run once its approval expired when the project does not require plan approval
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to resume a run that started under a stored approval once that approval expired, even when its plan does not publish
  - Test: packages/engine/tests/mcp-governance.test.ts :: refuses an MCP start once the stored approval is older than approvalTtlHours, saying it expired
- AC10: Immediately before publication (the commit, git push and pull request), the run re-checks what authorized it: the current policy hash must equal the plan's `policyHash`, and for a plan that publishes, the stored approval must still be of exactly the plan the run holds and within `approvalTtlHours`. Otherwise the run fails before `publication.started`, nothing is committed or pushed, and the refusal names `graph-engine plan-approve <id>`. When the re-check passes for a publishing plan, the approval it found is recorded as another `plan.approval_used` event before `publication.started`.
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: records the approval re-checked before publication, so gates after it are bound to that approval
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: re-checks the plan approval immediately before publication and publishes nothing once it expired or no longer matches
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses publication when the plan approval was replaced by one of other content during the run
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses publication when the policy baseline changed after the last execution check
- AC11: The `run-receipt` evidence ledger records the policy baseline hash (the run plan's `policyHash`) and, on each gate stage (verification, review, security), that hash and the approval last recorded as used before that result (at a start, a resume or the re-check before publication) (`planSha256`, `approvedAt`, `approvedVia` from its `plan.approval_used` event), or null when it had none.
  - Test: packages/engine/tests/store-receipt.test.ts :: binds each gate stage of the receipt to the policy baseline and the approval the run last started or resumed under
  - Test: packages/engine/tests/store-receipt.test.ts :: reads a project-scoped run and ordered events without recovering an active run

## Security considerations

Approval is a person's command-line action and is not offered over MCP or the
dashboard API, so a connected AI client cannot approve its own plan; `run_start`
and the dashboard's start go through the same check and are refused like any
other caller. An approval is bound to the SHA-256 of the stored plan, so an
altered plan is no longer approved, and approving several plans at once must
name each plan's current hash, so a plan that changed between review and
approval is not approved with the rest.

Without `requirePlanApproval`, plans that do not publish can still be started
by a connected AI, because their results stay in an isolated workspace until
a person accepts them. The setting closes both: no run starts or resumes without a
stored approval of its exact plan. It is part of the hashed policy, so any
change to it, turning it on or off or writing `false` where it was absent,
voids every existing plan: plans made without it cannot run unapproved once it
is on, and plans approved under it cannot run once it is off. Turning it off
removes the requirement for every later plan, so `graph-engine policy --file`
warns when a new policy does; an edit of `.graph/project.json` by hand gets no
warning.

The setting does not make skipping approval impossible. `plan-approve --yes`
asks for a person at a terminal (the [owner-gated consent
spec](../security/owner-gated-consent.md)), which is friction against an
automated process with shell access, not a boundary: a program can run the
command in a pseudo-terminal. What the setting does is make approval explicit
and recorded: it is a separate command, it records the channel it came through
(`approvedVia`), and every run records the approval it started under, so
`inspect` and `run-receipt` show which channel approved it; only an owner-gate approval authorizes a run.
`approvedVia` is evidence, not authentication.

## Non-goals

Approving plans from the dashboard, or proving who approved a plan:
`approvedVia` records the channel, not who was at it.
