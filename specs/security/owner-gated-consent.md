# Owner-gated consent needs a person at a terminal

- ID: owner-gated-consent
- Status: implemented
- Area: security

## Problem

Three actions belong to the project's owner: `memory-export-authorize
--sha256` (allow one memory's stored text to go to a cloud client),
`memory-accept` (make a proposed memory a binding project requirement) and
`plan-approve --yes` (approve a plan so a run of it may start and publish).
They were ordinary commands, so any process able to run a shell command,
including a mistaken or manipulated AI agent, could take them without a
person. One shared check now stands in front of all three and asks for a person
at a terminal.

## Acceptance criteria

- AC1: When a person at a terminal types back the code the gate printed, exactly, within 60 seconds, the gate allows the action and reports the `terminal` channel. The prompt is one sentence naming what will be allowed and the exact item.
  - Test: packages/engine/tests/owner-gate.test.ts :: passes through the terminal channel when the printed code is typed back
- AC2: The gate refuses with `worker` when `GRAPH_ENGINE_WORKER` is set to any non-empty value, and prints no code.
  - Test: packages/engine/tests/owner-gate.test.ts :: refuses with worker when GRAPH_ENGINE_WORKER is set to anything
  - Test: packages/engine/tests/owner-gate.test.ts :: does not refuse for an empty GRAPH_ENGINE_WORKER
  - Test: packages/engine/tests/installed.test.ts :: uses the approved absolute Claude executable for every probe and dispatch
  - Test: packages/engine/tests/installed.test.ts :: uses the approved absolute Codex executable for schema probes and spawn
  - Test: packages/engine/tests/installed.test.ts :: launches a sanitized scratch runner with only exportable context and an explicit user key
- AC3: The gate refuses with `ci` when `CI` is set to anything other than empty, `0` or `false` (case-insensitive), and does not refuse for those three values.
  - Test: packages/engine/tests/owner-gate.test.ts :: refuses with ci when CI is set to a value other than empty, 0 or false
  - Test: packages/engine/tests/owner-gate.test.ts :: does not refuse for CI=false, CI=FALSE, CI=0 or an empty CI
- AC4: The gate refuses with `no-terminal` when standard input or standard error is not a terminal, and prints no code.
  - Test: packages/engine/tests/owner-gate.test.ts :: refuses with no-terminal when stdin or stderr is not a terminal
- AC5: The gate checks worker, then CI, then terminal, in that order.
  - Test: packages/engine/tests/owner-gate.test.ts :: checks worker, then ci, then terminal, in that order
- AC6: The gate allows one attempt: a code that is wrong, differs in case, or has other characters around it refuses with `challenge-failed`.
  - Test: packages/engine/tests/owner-gate.test.ts :: refuses with challenge-failed for a wrong code, with one attempt
  - Test: packages/engine/tests/owner-gate.test.ts :: refuses a code that differs only in case or has extra characters
- AC7: The gate refuses with `challenge-timeout` when no line arrives within 60 seconds, when the input ends first, or when the right code arrives after the 60 seconds.
  - Test: packages/engine/tests/owner-gate.test.ts :: refuses with challenge-timeout when no line arrives or the input ends
  - Test: packages/engine/tests/owner-gate.test.ts :: refuses with challenge-timeout when the right code arrives after 60 seconds
  - Test: packages/engine/tests/owner-gate.test.ts :: asks the line reader for the 60 second limit
- AC8: The code is six characters from an alphabet without `0`, `O`, `1`, `I` and `L`, differs between calls, comes from a random source the caller injects (the command line injects a cryptographic one), is printed once to the terminal, and is never taken from an argument or the environment. There is no bypass flag and no environment override.
  - Test: packages/engine/tests/owner-gate.test.ts :: prints a six character code from the unambiguous alphabet
  - Test: packages/engine/tests/owner-gate.test.ts :: generates a different code on each call from the random source
  - Test: packages/engine/tests/owner-gate.test.ts :: takes no code from the environment or an argument
  - Test: packages/engine/tests/owner-gate.test.ts :: prints the code only to the terminal, once
- AC9: `memory-accept` asks the gate, naming the memory ID and the first 12 hex characters of its content hash, before it accepts a proposal. A refusal changes nothing, prints a message that names the reason and the command to run in a terminal, and exits non-zero. Accepting a memory that is already accepted asks nothing.
  - Test: packages/engine/tests/owner-commands.test.ts :: accepts a proposed memory for a person at a terminal, naming the memory and its content hash
  - Test: packages/engine/tests/owner-commands.test.ts :: refuses %s and leaves the memory proposed
  - Test: packages/engine/tests/owner-commands.test.ts :: refuses a wrong code and a timeout and leaves the memory proposed
  - Test: packages/engine/tests/owner-commands.test.ts :: does not ask again for a memory that is already accepted
  - Test: packages/engine/tests/owner-commands.test.ts :: memory-accept refuses on the command line with piped stdio, changing nothing
  - Test: packages/engine/tests/owner-commands.test.ts :: memory-accept refuses on the command line in a worker or CI environment, even without prompting
- AC10: `memory-export-authorize --sha256` runs every refusal that does not depend on the person (not accepted, not shared, a credential in the text, no source evidence inside `exportPaths`, a mismatched hash) first, then asks the gate naming the memory ID and the first 12 hex characters of its content hash, and records consent only on success. A refusal records nothing. The form without `--sha256` only shows the text and its hash, and works without a terminal.
  - Test: packages/engine/tests/owner-commands.test.ts :: records consent for a person at a terminal, naming the memory and its content hash
  - Test: packages/engine/tests/owner-commands.test.ts :: refuses %s and records no consent
  - Test: packages/engine/tests/owner-commands.test.ts :: refuses a wrong code and records no consent
  - Test: packages/engine/tests/owner-commands.test.ts :: refuses a hash that does not match before asking anything
  - Test: packages/engine/tests/owner-commands.test.ts :: memory-export-authorize refuses on the command line with piped stdio, changing nothing, and still reviews without a terminal
- AC11: `plan-approve --yes` asks the gate, naming each plan ID and the first 12 hex characters of its `planSha256`, before it approves, after any `--expect` mismatch is refused. A refusal approves nothing. Showing a plan without `--yes` works without a terminal.
  - Test: packages/engine/tests/owner-commands.test.ts :: approves for a person at a terminal, records the terminal channel and names the plan
  - Test: packages/engine/tests/owner-commands.test.ts :: refuses %s and approves nothing
  - Test: packages/engine/tests/owner-commands.test.ts :: refuses a wrong code and a timeout and approves nothing
  - Test: packages/engine/tests/owner-commands.test.ts :: refuses an --expect that does not match before asking anything
  - Test: packages/engine/tests/owner-commands.test.ts :: plan-approve refuses on the command line with piped stdio, changing nothing, and still shows the plan
  - Test: packages/engine/tests/cli.test.ts :: approves several plans only with --expect giving each plan's current planSha256, and none when one is missing or differs
- AC12: The channel a plan approval records (`approvedVia`) is the channel the gate reported, handed to the store by the caller; the store makes no check of its own, so `owner-gate` is recorded only after the gate allowed the action, and the command line records it only through `planApproveCommand`. Only an `owner-gate` approval authorizes a run: `terminal`, `non-interactive` and null, which an older version stored, are refused wherever an approval is required, with a message to re-approve at a terminal. `plan-status` reports `approved: false` for these legacy approvals, including a missing channel, and shows the stored channel in `approval.approvedVia` (null when absent). `approvalMatchesPlan` compares content hashes only; a matching hash is not owner consent.
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: records the channel the caller names, and the command line can record the owner-gate channel only through planApproveCommand
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses approvals that did not come through the owner gate: non-interactive, null and legacy terminal, wherever an approval is required
  - Test: packages/engine/tests/plan-status.test.ts :: reports a legacy %s approval as not approved and shows its channel
  - Test: packages/engine/tests/owner-commands.test.ts :: approves for a person at a terminal, records the terminal channel and names the plan
- AC13: The gate treats a carriage return before the line end, as a Windows console adds it, as part of the line ending and not of the code. On Windows, standard input and standard error count as terminals only when Node reports a console (`isTTY`); a shell that gives Node a pipe instead (some MSYS terminals without a pseudo-console) is refused as `no-terminal`.
  - Test: packages/engine/tests/owner-gate.test.ts :: accepts the code with the line ending a Windows console adds

- AC14: `graph-engine run <planId>` on a plan that publishes, with no stored approval of the plan's exact current content (none, changed, or expired), refuses with exit 1, runs nothing, records no approval and no run, and names `graph-engine plan-approve <planId> --yes` at a terminal. Starting a run never records an approval, from the command line or any other caller; plans that need no approval run as before.
  - Test: packages/engine/tests/cli.test.ts :: refuses graph-engine run of a plan that publishes until a person has approved it, recording nothing, and runs it once approved at a terminal
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to start a plan that publishes until a person approves it
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses to start a publishing plan whose approval expired, and records no replacement, until a person approves it again
- AC15: The dashboard route `POST /api/memories/:id/accept` accepts nothing: it answers 403 with `{ "error": "owner-terminal-required", "command": "graph-engine memory-accept <id>" }` and changes nothing, with or without the access token's other rights. No dashboard route accepts a memory, authorizes export or approves a plan.
  - Test: packages/engine/tests/server-auth.test.ts :: blocks memory state changes without the token, allows them with it, and leaves accepting to a terminal
- AC16: The dashboard's Memory page offers "Copy command" in place of Accept: it copies exactly `graph-engine memory-accept <id>`, shows the text "Run this in your terminal to accept", and falls back to a visible read-only field holding the command when the clipboard is unavailable.
  - Test: packages/dashboard/e2e/fixture-actions.pw.ts :: the page hands over the accept command instead of accepting, and repository sharing and plan creation persist through the real API
- AC17: A shared memory file under `.graph/knowledge/` is imported, by `memory-import` and by every index run, as `proposed` when the record is new to this database and the file claims `accepted` or `conflicted`; a person accepts it with `memory-accept`. A superseded file keeps that non-binding status, and an identical record the database already holds as accepted stays accepted. A differing file may mark only an already-accepted record as `conflicted`, retaining its previously accepted text as mandatory context, never the file's changed text. Proposed, rejected, superseded and already-conflicted records keep their stored status and text. New conflicted files and differing files for proposals or rejected records must not introduce either file text or unaccepted stored text into `getContext().mandatory`.
  - Test: packages/engine/tests/context.test.ts :: imports an untracked shared memory new to this database as proposed, never accepted, from index and from memory-import
  - Test: packages/engine/tests/context.test.ts :: keeps a new conflicted shared requirement out of mandatory context through %s
  - Test: packages/engine/tests/context.test.ts :: does not make a %s constraint mandatory when a shared file disagrees
  - Test: packages/engine/tests/context.test.ts :: marks conflicting shared content and blocks private or sensitive export
- AC18: `memory-accept` names the memory's kind, the memory it retires (when it supersedes one) and the first line of its text in the sentence the person confirms, and accepts the record exactly as it was read before the gate: if the record changed while the person was confirming, nothing is accepted.
  - Test: packages/engine/tests/owner-commands.test.ts :: names the kind, the memory it retires and the first line of its text in the sentence the person confirms
  - Test: packages/engine/tests/owner-commands.test.ts :: refuses when the memory changed while the person was confirming, and accepts nothing
- AC19: The real terminal's line reader returns the first line typed, returns null when the input ends first, and returns null when no line arrives within the time.
  - Test: packages/engine/tests/owner-gate.test.ts :: resolves the first line typed and ignores the rest
  - Test: packages/engine/tests/owner-gate.test.ts :: resolves null when the input ends before a line
  - Test: packages/engine/tests/owner-gate.test.ts :: resolves null when no line arrives within the time

## Security considerations

This is deliberate friction, not a security boundary. Its purpose is to stop
a mistaken or manipulated AI agent that has shell access from taking an
owner-only action as a side effect of running commands, without a person
seeing what is being consented to. It does not stop a determined program: a
process can allocate a pseudo-terminal, read the printed code from it and
type it back, and a person can always be talked into typing a code. Nothing
here proves who is at the terminal. A factor only the owner holds (a hardware
key, a passphrase the agent cannot read, an out-of-band confirmation) is
separate, later work, and must not be assumed to exist.

What it does protect: the code is generated for each call from a
cryptographic source, printed once to the terminal, and never logged, written
to a file or accepted from an argument or the environment, so a process that
cannot read the terminal cannot learn it. There is one attempt and a 60
second limit. `GRAPH_ENGINE_WORKER` and `CI` refuse before anything is
printed, so a Graph-managed worker or a CI job never reaches a prompt. There
is no bypass flag and no environment override, and the gate adds no way to
act on the owner's behalf. The recorded channel (`approvedVia`) comes from
the gate's verdict.

Other paths. The gate sits in the command line; the routes that could
perform the same change are closed. The dashboard accept route refuses (AC15),
and `graph-engine run` no longer records an approval (AC14). Still open:

- The public service methods (`acceptMemory`, `authorizeMemoryExport`,
  `approvePlans`) are callable by any code that opens the engine in process.
- The stores in the data directory (`plan_approvals`,
  `memory_export_authorizations`, `memories`) can be written directly by any
  process that can open the SQLite files, and `graph-engine restore` of a
  crafted backup into a new data directory, followed by
  `GRAPH_ENGINE_DATA_DIR`, carries the same state in. Neither involves the
  gate.
- A shared memory file under `.graph/knowledge/` need not be committed. It is
  imported as a proposal when the record is new to the database (AC17), so it
  binds nothing until `memory-accept`; an identical record the database
  already holds as accepted stays accepted.

MCP exposes no tool for any of the three actions. Windows: terminal detection
and line reading are Node's (`isTTY` on the console, `readline`), so a native
console works and a pipe is refused; the line-ending handling is AC13.

## Non-goals

Proving who is at the terminal; a hardware key or passphrase; a stored
session or "remember this machine" mode; any flag or variable that skips the
check; gating the in-process service methods or `memory-import`.
