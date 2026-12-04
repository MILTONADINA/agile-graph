# Project memory lifecycle

- ID: memory-lifecycle
- Status: implemented
- Area: context

## Problem

A team wants durable project knowledge (requirements, constraints, observations) to reach every worker, but only after a person has agreed to it. Operators need proposals from workers and AI clients to stay private until accepted, sharing to be an explicit act, replacements to keep the history of what they replaced, and conflicts to be surfaced rather than silently resolved. Mandatory memory must never leave the machine for a cloud model unless an operator authorized that exact text.

## Acceptance criteria

- AC1: A proposed memory stays private until a person accepts it, sharing is a separate explicit step, and superseding a memory preserves the record it replaces.
  - Test: packages/engine/tests/context.test.ts :: proposes privately, requires acceptance, shares explicitly and preserves supersession
- AC2: Conflicting shared memory content is marked as a conflict, and private or sensitive memory is blocked from export.
  - Test: packages/engine/tests/context.test.ts :: marks conflicting shared content and blocks private or sensitive export
- AC3: Reviewed typed assertions are stored separately from acceptance and cannot be changed after the memory is accepted.
  - Test: packages/engine/tests/memory-assertions-integration.test.ts :: persists reviewed assertions separately from acceptance and refuses changes after acceptance
- AC4: Memory review flags stale evidence and contradictory required memories without superseding or dropping either of them.
  - Test: packages/engine/tests/context-maintenance.test.ts :: flags stale and potentially contradictory memories without superseding or omitting constraints
  - Test: packages/engine/tests/memory-assertions.test.ts :: flags opposite exclusive values symmetrically, preserving both required constraints
- AC5: Supersession is explicit and chronological: a later successor is allowed without silently changing either record, and an acceptance with backwards chronology is refused leaving both records unchanged.
  - Test: packages/engine/tests/memory-assertions.test.ts :: allows an explicit later successor without silently changing either record
  - Test: packages/engine/tests/memory-assertions-integration.test.ts :: rejects explicit acceptance with backwards chronology and leaves both required records unchanged
  - Test: packages/engine/tests/memory-valid-from.test.ts :: refuses a successor whose validFrom precedes its predecessor's and leaves both records unchanged
- AC6: Cloud context and cloud worker packets refuse mandatory memory unless its exact current text has been authorized for export; private mandatory memory can never be authorized. A revoked authorization refuses the next cloud worker turn of a run already in progress.
  - Test: packages/engine/tests/mcp.test.ts :: cloud context_get refuses shared mandatory memory unless its exact text is currently authorized
  - Test: packages/engine/tests/mcp.test.ts :: cloud context_get refuses private mandatory memory and it cannot be authorized
  - Test: packages/engine/tests/policy-export.test.ts :: refuses cloud worker packets with unauthorized, altered or unattributed mandatory memory
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses the next cloud turn once a memory's export authorization is revoked mid-run
- AC7: Snapshot retention preserves the source evidence of every memory, and a memory write whose evidence is pruned concurrently is refused.
  - Test: packages/engine/tests/context-maintenance.test.ts :: previews retention and preserves current, external pins, and all memory provenance
  - Test: packages/engine/tests/context-maintenance.test.ts :: rejects memory writes whose evidence is concurrently pruned before pinning
- AC7a: When `snapshots-prune --apply` removes at least one snapshot, the system shall checkpoint the WAL and run `VACUUM` outside the delete transaction and report `vacuum.bytesBefore`, `bytesAfter` and `reclaimedBytes` for `context.sqlite` plus its `-wal`.
  - Test: packages/engine/tests/context-maintenance.test.ts :: shrinks the database after an applied prune and reports reclaimedBytes
- AC7b: While `--no-vacuum` is given, or on a dry run, the system shall not vacuum.
  - Test: packages/engine/tests/context-maintenance.test.ts :: skips the vacuum with vacuum: false
  - Test: packages/engine/tests/context-maintenance.test.ts :: never vacuums on a dry run
- AC7c: If another connection holds the database so that the vacuum cannot run, then the system shall complete the prune, report `vacuum.reclaimed: false` with a reason, and not fail.
  - Test: packages/engine/tests/context-maintenance.test.ts :: reports not reclaimed, without failing the prune, when another connection holds the write lock
- AC8: A person can reject a proposal with a reason; a rejected memory is kept on record, never retrieved, and can never be accepted.
  - Test: packages/engine/tests/hygiene.test.ts :: declines a proposal with a reason, and it can never be accepted

- AC9: From the dashboard, a person can reject a proposed memory with a reason (at most 2,000 characters); an empty reason is refused, and the rejected memory shows its reason.
  - Test: packages/engine/tests/server-memory-reject.test.ts :: proposes a memory, rejects it through the route with a reason, and sees status rejected
  - Test: packages/engine/tests/server-memory-reject.test.ts :: refuses an empty reason when rejecting a memory
  - Test: packages/dashboard/e2e/fixture-actions.pw.ts :: a person rejects a memory proposal with a reason
- AC10: An operator can make a mandatory memory exportable from the command line. `memory-add --source <path>#L<start>-L<end>` cites lines resolved against a fresh index snapshot, `--supersedes <id>` names the accepted memory that accepting the successor retires, and after `memory-share` and `memory-export-authorize --sha256` a cloud MCP `context_get` receives the memory. A source that does not exist, is not indexed or cites lines past the end of the file is refused, and so is a successor of a memory that is not accepted. A final newline ends a file's last line rather than starting another, so a two-line file ending in a newline can be cited at lines 1-2 only, and an empty file has no lines to cite. In a project that allows cloud inference, `memory-add` warns when a requirement or constraint cites no source inside `exportPaths`, and `memory-export-authorize` refuses such a memory, naming the source outside `exportPaths` and the replacement command.
  - Test: packages/engine/tests/memory-export-flow.test.ts :: an operator sources a mandatory memory, retires the unsourced one it replaces and authorizes its export, and cloud context_get then receives it
  - Test: packages/engine/tests/memory-export-flow.test.ts :: memory-add refuses a source it cannot resolve and a successor of a memory that is not accepted, and mandatory memory without exportable evidence is flagged and refused authorization
  - Test: packages/engine/tests/util.test.ts :: counts the lines a person can cite, with a final newline ending the last line
- AC11: A cloud refusal of mandatory memory names each blocked memory by ID and the operator command that unblocks it (`memory-share`, `memory-export-authorize`, or a sourced `memory-add --supersedes` successor), and never carries the memory's text, the text's hash or a source path.
  - Test: packages/engine/tests/memory-export-flow.test.ts :: an operator sources a mandatory memory, retires the unsourced one it replaces and authorizes its export, and cloud context_get then receives it
  - Test: packages/engine/tests/policy-export.test.ts :: names each blocked mandatory memory and the operator command that unblocks it, without its text, hash or private source path
- AC12: From the dashboard, a person can propose a memory that cites file lines as sources and names a memory it supersedes. The route resolves each source's content hash and snapshot itself, and refuses a caller-supplied hash, a missing file, lines past the end of the file (counted as in AC10, so the empty line after a final newline is not a line), a line of an empty file, and a successor of a memory that is not accepted.
  - Test: packages/engine/tests/server-memory-sources.test.ts :: proposes a sourced memory that supersedes an accepted one through the dashboard route, and refuses a source it cannot resolve
- AC13: A memory may carry an optional expiry, `validUntil`, an ISO 8601 date-time with a time zone stored in UTC. A person sets it with `memory-add --valid-until <iso>` or `memory-accept <id> --valid-until <iso>`, which sets or replaces the proposed expiry; the MCP `memory_propose` tool may propose one, and acceptance stays a person's act. A malformed expiry, one already passed, accepting a proposal whose expiry has passed without a later one, and changing the expiry of an accepted memory are refused; a successor (`memory-add --supersedes`) changes it. A shared file that changes a memory's expiry marks the memory conflicted.
  - Test: packages/engine/tests/memory-expiry.test.ts :: refuses a malformed or past expiry and an expiry change after acceptance, while acceptance may set or replace it
  - Test: packages/engine/tests/memory-expiry.test.ts :: memory-add and memory-accept take --valid-until, and memory-review --within-days lists expiring memory
  - Test: packages/engine/tests/mcp.test.ts :: memory_propose takes an optional validUntil and refuses a malformed or past one, and the proposal stays proposed
  - Test: packages/engine/tests/memory-expiry.test.ts :: marks a shared memory conflicted when its shared file changes the expiry, instead of silently keeping either
- AC14: A memory is expired from the instant its own `validUntil` passes, and only then: a reviewed assertion's `validUntil` says when that claim held and never expires the memory. A context packet built after that instant leaves an expired memory out of the mandatory set, its export checks and the retrieved items, and the local packet's warnings name each expired memory by ID, never by text. The record and its status are kept. A run already in progress keeps the mandatory memory it started with, including after it resumes: a resumed run keeps each expired requirement or constraint recorded in its first `context.memories` event, under the same export checks and authorization by exact-text hash, with a warning naming it by ID, and never gains memory it did not start with; a run started after the expiry does not get it. A stored or shared memory whose `validUntil` is at or before its own `createdAt` is refused, as is a date that does not exist on the calendar.
  - Test: packages/engine/tests/memory-expiry.test.ts :: expires a memory only at its own validUntil, never because its reviewed claims' windows have ended
  - Test: packages/engine/tests/memory-expiry.test.ts :: keeps an expired memory out of the mandatory set and retrieved items, naming only its ID
  - Test: packages/engine/tests/memory-expiry.test.ts :: keeps an expired mandatory memory only for a run that started with it, under the same export checks
  - Test: packages/engine/tests/outcomes.test.ts :: keeps a run's starting mandatory memory after it expires and the run resumes
  - Test: packages/engine/tests/memory-expiry.test.ts :: refuses a shared memory whose expiry is at or before its own creation
- AC15: `memory-review` flags each accepted or conflicted memory that has expired (`expired`) or expires within a window (`expiring`, default 14 days, set with `--within-days`), giving its ID and the date only.
  - Test: packages/engine/tests/memory-expiry.test.ts :: memory-review flags expired and expiring memories by ID and date within a configurable window
  - Test: packages/engine/tests/memory-expiry.test.ts :: memory-add and memory-accept take --valid-until, and memory-review --within-days lists expiring memory
- AC16: Expiry only removes memory from a cloud packet. An expired mandatory memory is absent from a cloud `context_get` packet, with no text, hash or ID of it, and the rest of the packet is unchanged; an expired memory that was never authorized stops refusing the packet, and export authorization of every other memory is still checked against its exact text.
  - Test: packages/engine/tests/mcp.test.ts :: cloud context_get leaves out expired mandatory memory and changes nothing else
- AC17: A memory may carry `validFrom`, an ISO 8601 date-time with a time zone stored in UTC, set with `memory-add --valid-from <iso>` or `memory-accept <id> --valid-from <iso>`. Before that instant the memory is absent from local and cloud context packets (mandatory set, export checks and retrieved items) and a cloud packet adds no text, hash or ID of it; the local packet's warnings name it by ID. A `validFrom` that is malformed, not a real calendar date, or at or after the memory's `validUntil` is refused, as is changing it after acceptance. Only the memory's own `validFrom` hides it, never a reviewed claim's `validFrom`. A successor's `validFrom` shall not precede its predecessor's: accepting such a successor is refused, leaving both records unchanged. The MCP `memory_propose` tool may propose a `validFrom` under the same rules, returns it, and leaves acceptance to a person; it can name no predecessor, and accepting a successor still retires its predecessor at once, even before the successor starts.
  - Test: packages/engine/tests/memory-valid-from.test.ts :: leaves a memory out of the packet before its validFrom and includes it from that instant
  - Test: packages/engine/tests/memory-valid-from.test.ts :: refuses a malformed validFrom, one at or after validUntil, and a change after acceptance
  - Test: packages/engine/tests/memory-valid-from.test.ts :: refuses a successor whose validFrom precedes its predecessor's and leaves both records unchanged
  - Test: packages/engine/tests/memory-valid-from.test.ts :: hides a memory only by its own validFrom, never by a reviewed claim's window
  - Test: packages/engine/tests/mcp.test.ts :: cloud context_get leaves out mandatory memory before its validFrom and changes nothing else
  - Test: packages/engine/tests/mcp.test.ts :: memory_propose takes an optional validFrom, refuses a malformed one or one not before validUntil, and the proposal stays proposed
- AC18: When `memory_propose` creates a memory, the system shall store `proposedBy` (`cloud` or `local`, the kind of the MCP client that proposed it) on the record. The record returned by `memory-accept` and the entry `memory-review` prints for it carry the same field, and the call log entry for that call carries its `memoryId`. A memory a person adds with `memory-add` has no `proposedBy`. The `memory_id` column is added to an existing call log in place (`ALTER TABLE`, still schema version 5, nullable), so older entries and an older engine still read it. (#295)
  - Test: packages/engine/tests/mcp-memory-origin.test.ts :: a cloud requirement proposal records proposedBy cloud through review and acceptance, and the call log names it
  - Test: packages/engine/tests/mcp-memory-origin.test.ts :: a local client's proposal records proposedBy local
  - Test: packages/engine/tests/mcp-memory-origin.test.ts :: a memory a person adds directly has no proposedBy
  - Test: packages/engine/tests/mcp-call-definition.test.ts :: adds the memory ID column to an existing call log in place and keeps older entries readable (#295)
- AC19: When several context engines on one database import the same shared memory file at the same time, as parallel plan steps do, the system shall store that memory once, and none of the imports shall fail. (#379)
  - Test: packages/engine/tests/context.test.ts :: imports one shared memory once when engines on the same database import it at the same time
- AC20: When a cloud worker step waits for a worker slot and the operator withdraws a mandatory memory's export authorization during that wait, the system shall refuse the step before it reserves an inference call. (#375)
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses a cloud step whose consent is revoked while it waits for a worker slot, before reserving a call
- AC21: When a decomposition whose planner or implementer is a cloud provider waits for a worker slot and the operator withdraws a mandatory memory's export authorization during that wait, the system shall refuse the decomposition before it reserves a planner call or calls the planner.
  - Test: packages/engine/tests/managed-dag-safety.test.ts :: refuses a cloud planner whose consent is revoked while it waits for a worker slot, before reserving a call

## Security considerations

Memory proposals can come from models and connected AI clients, so they are untrusted until a person accepts them; accepted requirements and constraints become mandatory context, which makes acceptance a trust decision. Export authorization is bound to a hash of the exact text, so editing an authorized memory revokes its authorization, and private memory cannot be authorized at all. Only the operator's command line records it; no MCP tool or dashboard route can. Source evidence is resolved by the engine from its own index snapshot, never taken from the caller, and a cloud refusal names memories by ID only, because it reaches the refused client. Expiry is computed when context is read and only ever removes memories, so it cannot add text to a cloud packet or extend an export authorization, which stays bound to the exact text; cloud packets keep their fixed warnings and do not name expired memories. Memory text is screened for credentials. Assertion metadata is validated against prototype keys, getters, cycles and oversized input because it is structured data supplied by callers.

## Non-goals

The engine does not resolve contradictions between memories on its own, does not infer aliases or successors from free text, and never accepts or supersedes a memory without an explicit human action.
