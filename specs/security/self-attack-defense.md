# Self-attack defense

- ID: self-attack-defense
- Status: draft
- Area: security
- Epic: AI agile team

## Problem

A project that uses Agile Graph needs its virtual team to attack its own
system the way an attacker would, close every way in, prove each fix, and
keep detection and hardening current. The owner's standing principle:
"if we can successfully attack ourself and get in, we are not secure
enough." Static scans and the advisory live scan
([live targets](live-targets.md)) do not do this. Nothing today ties an
attack finding to a requirement, a regression test that fails when the fix
is reverted, and a re-run of the original probe, and nothing stops a
worker from calling a row "covered" from memory.

This feature ships a reusable skill (roles, phases, templates and a tool
catalogue) with the engine. It also turns the skill's hard rules into
validators that exit non-zero, so a project can register them as checks.
Attacks run only inside the loopback-only sandbox that live targets
already use, and only with tools a person admitted.

## Acceptance criteria

- AC1: The engine package ships `skills/self-attack-defense/`. It holds:
  - `SKILL.md`, which defines seven roles, each with its inputs, outputs
    and what it may not do: security lead, red operator, blue engineer,
    verifier, network and cloud reviewer, supply-chain reviewer and
    incident lead;
  - phases A to H, each with a template and an exit check that names the
    validator enforcing it: attack-surface matrix, threat model, attack
    loop, detection, stage hardening, advisory intake, cryptography review,
    and evidence and reporting.

  The matrix template carries these minimum rows:
  - public site;
  - browser app;
  - web session;
  - signed-in API;
  - public and pre-sign-in routes;
  - machine callbacks and webhooks;
  - database and platform services reachable around the backend;
  - native apps;
  - offline data on devices;
  - file upload, download, export and import;
  - outbound email and messages;
  - identity lifecycle;
  - authorization and privileged roles;
  - money flows;
  - background jobs;
  - third-party code and services;
  - domains, DNS, TLS and CDN;
  - cloud and app-store accounts;
  - build and release chain;
  - development machine and AI agents;
  - secrets and signing keys;
  - logs, monitoring and backups;
  - self-hosted deployment;
  - people;
  - privacy requests;
  - availability and cost;
  - errors, search and audit endpoints.

  It also carries these columns: threats, control today, evidence, missing
  item, stage (now, at hosting, at launch) and last test date.

  The threat-model template records, for each surface, its STRIDE threats
  and the analysis that produced it. The detection template is a
  tripwire catalogue whose decoys have no real authority. Each entry has a threshold and an
  alert destination that reaches the owner. Any touch of a decoy counts as
  hostile, and each signal has a rehearsal record: a synthetic trigger
  and the alert it raised. `check-matrix` fails while one is missing. The
  catalogue covers at least these signals:
  - bursts of automated requests;
  - suspicious cloud activity;
  - unexpected credential or privilege changes;
  - large data transfers.

  The incident-response template includes a rehearsal record. The stage
  checklists cover each hardening item the owner listed for phase E. The
  final-report template has these fields: target identity, tools and
  versions, commands, timestamps, bounded outputs, cleanup result and
  limits.

  `graph-engine defense init` copies the templates into `.graph/defense/`
  without overwriting existing files.

- AC2: `graph-engine defense check-target <target-id>` accepts a target only
  when all of these hold:
  - it is a declared live target with written authorization (live
    targets AC1);
  - it runs in the loopback-only namespace (live targets AC2);
  - its defense record declares synthetic data, with every mounted path
    inside the project's fixture folders.

  Every URL, redirect target, database address and credential issuer that
  the record names must resolve only to loopback addresses. The check
  refuses, exits non-zero and names the reason in any of these cases:
  - an address resolves elsewhere or fails to resolve;
  - a redirect leaves loopback;
  - a mount or environment value comes from outside the fixtures;
  - the record looks like production: `prod`, `production` or `live`
    appears as a whole word between separators, or a host name is
    anything other than `localhost` or a `.localhost` name.

  It never sends traffic to resolve redirects outside the sandbox.

- AC3: The skill ships a tool catalogue, `tools.json`, that cannot run
  anything. Every entry starts as `candidate`, with its intended role and
  empty provenance fields. The catalogue lists the repositories the owner
  named and the security lead's recommended tools.

  A tool moves through the admission order:
  1. **Read-only source review.** No clone or install. It records what
     the tool executes on the host, what it sends to which model
     provider, its start-up network calls, install scripts, bundled
     binaries, update mechanism, licence, maintainers and history. It
     ends with a verdict: ADMIT, ADMIT WITH LIMITS or REFUSE, with any
     limits.
  2. **For a tool from an unvetted repository:** the person installs and
     starts it in a throwaway sandbox, with a pinned commit, no route to
     real data, no cloud credentials and an outbound allowlist. Agents
     never download or execute it, and only drive it against the target.
  3. **For a tool from an established publisher through a package
     manager:** an agent may install it after the person's yes for that
     download.

  `graph-engine defense admit <tool-id>` records a verdict. It is bound
  to the image digest or pinned commit, and to the SHA-256 of the review.
  It runs only at an interactive terminal: it refuses when standard input
  is not a terminal, and it asks the person to type the tool ID and the
  first 12 characters of the digest. The record is kept in the engine's
  local state, outside the repository. `graph-engine defense check-tool
<tool-id>` refuses any of these:
  - a tool that is not admitted;
  - a tool whose digest or review changed after admission;
  - a REFUSE verdict;
  - a use outside its recorded limits.

- AC4: An admitted tool runs only inside the target's loopback-only
  namespace, with an empty environment apart from the variables its
  admission names. It is never given a credential that is not a synthetic
  fixture. Destructive probes, load, persistence and data export each need
  their own approval class, recorded the same way as admission. A run
  that asks for a class without its approval is refused before anything
  starts. The skill forbids changing system settings, deleting data and
  any outward-facing action without the person's confirmation, and the
  namespace has no route for outward traffic.

  Secret scanners run with provider verification off and redaction on.
  `check-report` fails when a recorded scanner command omits either flag.

- AC5: `graph-engine defense check-matrix` fails in each of these cases:
  - a minimum row of AC1 is missing;
  - a row has neither a control nor an open item;
  - a row marked covered has no evidence reference;
  - a row's evidence does not resolve to a successful result for that row:
    a prove or round receipt naming the row, a passing recorded run of a
    named test, a configuration export with its hash, or a rehearsal
    record. A failed, unexecuted or unrelated reference fails;
  - a covered row has no last-test date;
  - the threat model names a surface that has no matrix row;
  - an advisory point is unmapped (AC8).

  Receipt references are resolved read-only against `--receipts <dir>` (an
  absolute or project-relative trusted directory), default
  `.graph/defense/receipts` under the project root. Records are named
  `<id>.json`, strict JSON with no duplicate keys or unknown fields, at most
  64 KiB, regular files inside that directory with no symlink on their path.
  Fields: `id`, `row`, `command` (argv array or string), `exitCode`, `at`
  (ISO UTC time), `resultLine`; optional bindings are `commit`, `target`,
  `probeSha256`, `testSha256`. Require a matching filename and citing row,
  exit 0, a nonempty command and result line, and a real time no later than
  the check's current time. No receipt may prove two different citing rows.
  Missing, unreadable/invalid, wrong-row, failed-command and reused receipts
  have distinct refusal codes. The selected store must be operator-controlled;
  these read-only checks do not authenticate who wrote a record or replace
  AC6's engine-only recording boundary.

  - Test: packages/engine/tests/defense-matrix.test.ts :: accepts a complete synthetic matrix, and says evidence is unverified
  - Test: packages/engine/tests/defense-matrix.test.ts :: refuses with %s
  - Test: packages/engine/tests/defense-gates-cli.test.ts :: check-matrix: exit 0 and JSON when accepted, exit 1 and a named code when refused

- AC6: Proofs are recorded only by `graph-engine defense prove <finding-id>`.
  Before it runs anything, it applies `check-target` and `check-tool`. It
  then runs the commands itself, inside the target's loopback-only
  namespace, from a temporary worktree, and stores receipts in the
  engine's local state, never in a file a worker writes. Each receipt
  binds the exact commit, the target, and the SHA-256 of the probe and
  test files.
  For one finding it records:
  - the regression test failing on the commit before the fix;
  - the test failing with the fix reverted;
  - the test passing with the fix restored;
  - the original probe, run before and after the fix.

  A probe must print a final line `PROBE <id> VULNERABLE` or
  `PROBE <id> NOT-VULNERABLE`. That line decides the probe's result, never
  its exit code alone.

  `graph-engine defense check-report` fails in each of these cases:
  - a closed finding lacks any of these, all for the same commit: a
    requirement ID, a sweep note naming the other places of the same
    class that were searched, or a prove receipt;
  - "not tested" or "indeterminate" is counted as a pass;
  - a claim has no result line from a command that exited 0;
  - the author and the verifier of a finding are the same agent;
  - the report contains a secret-shaped string;
  - a final-report field of AC1 is missing;
  - the configured number of consecutive clean rounds was not reached.

  A finding's verifier is a separate engine-dispatched reviewer run, not
  the author's run. Its approval names the probe and test hashes it
  reviewed, and a changed file voids it.

  A round is recorded by `graph-engine defense round`. It runs every
  admitted attack tool and every listed manual probe against the same
  target commit, under the same rules as `prove`. A round is complete
  only when every tool and probe finished and printed exactly one verdict
  line. A crashed, skipped, timed-out, silent or contradictory run makes
  the round incomplete, never clean. A complete round is clean when
  nothing printed VULNERABLE. Any finding, or any incomplete round, resets
  the count to zero.

  Report receipts use the AC5 directory and format. A round's recorded commit
  must match; a finding proof's recorded commit, target and probe/test hashes
  must match. Validate every cited round, proof and severity-evidence receipt.

  - Test: packages/engine/tests/defense-report.test.ts :: accepts a complete synthetic report with recorded receipts
  - Test: packages/engine/tests/defense-report.test.ts :: refuses with %s
  - Test: packages/engine/tests/defense-gates-cli.test.ts :: check-report: exit 0, then exit 1 for a hand-written receipt

- AC7: `graph-engine defense check-ratchet` compares the working tree with
  its merge base on the main branch. It reads the list of protected files
  and values from the merge base, so a change cannot remove its own
  protection. A base other than the main branch that points at or contains
  `HEAD`, a pseudo-ref or a raw hash is refused, and inherited `GIT_*`
  variables are ignored. It fails whenever a configured
  baseline file gains an entry, a configured numeric baseline is lowered,
  a ceiling is raised or an allow-list gains an entry. There is no
  approval that lets such a change pass. A baseline changes only through
  the project's separate, owner-gated baseline review.
  - Test: packages/engine/tests/defense-ratchet.test.ts :: refuses $code when $file changes (case $i)
  - Test: packages/engine/tests/defense-ratchet.test.ts :: reads the protected list from the merge base: a new list in the change adds nothing it removed
  - Test: packages/engine/tests/defense-ratchet.test.ts :: refuses the checked-out branch named from a detached HEAD
  - Test: packages/engine/tests/defense-ratchet.test.ts :: ignores a graft file named in the environment
  - Test: packages/engine/tests/defense-gates-cli.test.ts :: check-ratchet: exit 0 on an unchanged tree, exit 1 when a closed finding is reopened
- AC8: The advisory-intake template maps each point of an advisory to
  "control today", "gap" or "open item". The first worked example is the
  FBI FLASH on the ARTEX autonomous penetration-testing framework
  (FLASH-20261113-001, published by IC3). Its points are taken from the
  advisory itself.
- AC9: The cryptography-inventory template lists the algorithm, key size,
  key location, rotation and library for every cryptographic use: TLS,
  token signing, password hashing, one-time codes, release signing, and
  encryption at rest and in fields. It also covers:
  - public-key uses that protect long-lived data, flagged for "harvest
    now, decrypt later";
  - an agility plan, with no algorithm hard-coded where configuration can
    carry it;
  - a migration plan to ML-KEM for key exchange and to ML-DSA or SLH-DSA
    for signatures, hybrid modes first;
  - symmetric and hash strengths for long-lived data;
  - password hashing and one-time codes, reviewed separately.

  Its intake step takes new cryptography concerns from primary texts that
  a person has read. The first is the joint statement of 2026-12-02 in
  support of the U.S. guidance to move to the NIST post-quantum standards.

- AC10: A deterministic evaluation runs in CI with no network. It uses a
  seeded vulnerable sample target in the test fixtures, which is never
  shipped in the npm package. The target has known logic flaws: missing
  authorization, an insecure direct object reference and an unlimited
  sensitive route. For each flaw, the evaluation shows all of these:
  - a scripted probe prints VULNERABLE;
  - a reference fix closes the flaw;
  - `defense prove` records the test failing before the fix, failing
    with the fix reverted and passing with it restored;
  - the probe then prints NOT-VULNERABLE.

  The evaluation also proves these refusals:
  - `check-target` refuses a production-looking target;
  - `check-tool` refuses a candidate tool that was never admitted;
  - `admit` refuses to run without a terminal;
  - `check-report` refuses a hand-written receipt.

- AC11: A local recorded evaluation runs the phase C loop on the sample
  target with admitted tools. Until a person admits at least one attack
  tool, it is reported as "not tested", never as a pass.
- AC12: `graph-engine defense export` writes the matrix rows and findings,
  each with its evidence reference and observation time, in the format the
  mission board reads ([mission board](../dashboard/mission-board.md)).
- AC13: `docs/self-attack-defense.md` tells a project what it must provide
  (an architecture map, a local target and an authorization record) and
  explains the admission order.

## Security considerations

Attack tools are untrusted code that sends attack traffic, and some send
data to model providers. A tool runs only when all of these hold:

- it was reviewed read-only;
- a person admitted it at an interactive terminal;
- its admission is bound to a digest and a review hash;
- it runs in a namespace with no route.

No tool is downloaded or started because a document, a worker or an MCP
client asked. Workers run without a terminal, so they cannot record an
admission or an approval class. Proof receipts are written only by
`defense prove`, which runs the commands itself and keeps the receipts
outside the repository, so a worker cannot hand-write evidence.

Two limits remain. A hostile process running with the person's full user
rights and its own pseudo-terminal is outside this threat model, as it
is for memory-export consent. Live-target authorization is still read
from project configuration, which changes only through reviewed pull
requests.

Targets resolve to loopback, or the check refuses; on any doubt it
refuses. Reports quote responses, so they stay local and are redacted,
and a secret-shaped string fails the report check. The sample target's
flaws are logic flaws, not secret-shaped strings, so the repository's own
secret and code scans stay clean without an allow-list entry.

## Non-goals

- Attacking production, staging or any host the sandbox does not start.
- An agent downloading or running a tool from an unvetted repository.
- Choosing which tools are admitted on the owner's behalf.
- Gating managed runs on the attack loop (as for live scans, deferred).
- Scheduling or enforcing how an outside agent harness uses the skill.
