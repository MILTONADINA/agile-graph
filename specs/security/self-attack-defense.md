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
([live targets](live-targets.md)) do not do this. Nothing today ties
attack findings to a requirement, a regression test that fails when the
fix is reverted, and a re-run of the original probe, and nothing stops a
worker from calling a row "covered" from memory.

This feature ships a reusable skill (roles, phases, templates) with the
engine, and turns its hard rules into validators that exit non-zero, so a
project can register them as checks. Attacks run only inside the
loopback-only sandbox that live targets already use, and only with tools
and targets a person approved on the command line.

## Acceptance criteria

- AC1: The engine package ships `skills/self-attack-defense/`. It holds
  `SKILL.md`, which defines seven roles (security lead, red operator, blue
  engineer, verifier, network and cloud reviewer, supply-chain reviewer and
  incident lead), each with its inputs, outputs and what it may not do,
  and phases A to H (attack-surface matrix, threat model, attack loop,
  detection, stage hardening, advisory intake, cryptography review,
  evidence and reporting), each with a template and an exit check that names
  the validator enforcing it. `graph-engine defense init` copies the
  templates into `.graph/defense/` without overwriting existing files.
- AC2: `graph-engine defense check-target <target-id>` accepts a target only
  when it is a declared live target with written authorization (live
  targets AC1) that runs in the loopback-only namespace (live targets
  AC2). Every URL, redirect target, database address and credential issuer
  the target record names must resolve only to loopback addresses. The
  check refuses, exits non-zero and names the reason when any address
  resolves elsewhere or fails to resolve, when a redirect leaves loopback,
  or when the record looks like production: a name or address containing
  `prod`, `production` or `live`, or a public domain. It never sends
  traffic to resolve redirects outside the sandbox.
- AC3: An attack tool is runnable only with an approval recorded by
  `graph-engine defense tool-approve <tool-id> --image <ref@sha256:…>
--provenance-sha256 <hash>` on the command line. No MCP tool or dashboard
  action can record one. The approval is bound to the image digest and to
  the SHA-256 of the tool's provenance record, which lists its maintainers,
  history, licence and what it sends to a model provider.
  `graph-engine defense check-tool <tool-id>` refuses an unapproved tool,
  a changed digest and a changed provenance record.
- AC4: An approved tool runs only inside the target's loopback-only
  namespace, with an empty environment except variables the approval
  names, and is never given a credential that is not a synthetic fixture.
  Destructive probes, load, persistence and data export each need their own
  approval class on the command line. A run that asks for a class without
  its approval is refused before anything starts.
- AC5: `graph-engine defense check-matrix` fails in each of these cases:
  - a minimum row of phase A is missing;
  - a row has neither a control nor an open item;
  - a row marked covered has no evidence reference;
  - a row's evidence reference does not resolve: a named test that does
    not exist, a missing file, or a receipt that is not recorded;
  - a covered row has no last-test date;
  - the threat model names a surface that has no matrix row.
- AC6: `graph-engine defense check-report` fails in each of these cases:
  - a closed finding lacks a requirement ID, a regression test, a
    revert-fail receipt and a restore-pass receipt for the same commit, or
    a re-run of the original probe with its result line;
  - "not tested" or "indeterminate" is counted as a pass;
  - a claim has no result line from a command that exited 0;
  - the author and the verifier of a finding are the same agent;
  - the report contains a secret-shaped string;
  - fewer consecutive clean rounds were recorded than the configured
    number.
- AC7: `graph-engine defense check-ratchet <base-commit>` fails when,
  against the base commit, a configured baseline file gains an entry or a
  configured numeric baseline is lowered or a ceiling raised, or an
  allow-list gains an entry, unless a person recorded an approval for that
  exact change on the command line.
- AC8: The advisory-intake template maps each point of an advisory to
  "control today", "gap" or "open item", and `check-matrix` fails while a
  point is unmapped. The first worked example is the FBI FLASH advisory on
  the ARTEX attack framework (IC3 CSA 2026-261113). Its points are taken
  from the advisory itself, once a person has read it.
- AC9: The cryptography-inventory template lists, for every use, the
  algorithm, key size, key location, rotation and library, and adds an
  agility plan. Its intake step takes newly published cryptography
  concerns from a source a person supplies.
  [NEEDS CLARIFICATION: the owner's reference for the recently published
  cryptography concerns]
- AC10: A deterministic evaluation runs in CI with no network. It uses a
  seeded vulnerable sample target in the test fixtures, which is never
  shipped in the npm package, with known logic flaws: missing
  authorization, an insecure direct object reference and an unlimited
  sensitive route. For each flaw, a scripted probe finds it, a reference
  fix closes it, its regression test fails when the fix is reverted and
  passes when it is restored, and the original probe then finds nothing.
  The evaluation also proves that `check-target` refuses a
  production-looking target and that `check-tool` refuses an unapproved
  tool.
- AC11: A local recorded evaluation runs the agent loop of phase C on the
  sample target with approved tools. It is reported as "not tested", never
  as a pass, until a person approves at least one attack tool.
  [NEEDS CLARIFICATION: which attack tools the owner approves]
- AC12: `graph-engine defense export` writes the matrix rows and findings,
  each with its evidence reference and observation time, in the format the
  mission board reads ([mission board](../dashboard/mission-board.md)).
- AC13: `docs/self-attack-defense.md` tells a project what it must provide:
  an architecture map, a local target and an authorization record.

## Security considerations

Attack tools are untrusted code that sends attack traffic, and some send
data to model providers. The tool must be approved by a person, bound to
an image digest and provenance record, and run in a namespace with no
route. That is the only way it runs. No tool is downloaded or started
because a document, a worker or an MCP client asked. Approvals and target
authorizations are recorded only on the command line. This follows
memory-export consent, so a worker that can write files cannot approve
itself. Targets resolve to loopback or the check refuses, and on any doubt
it refuses. Reports quote responses, so they stay local and are redacted,
and a secret-shaped string fails the report check. The sample target's
flaws are logic flaws, not secret-shaped strings, so the repository's own
secret and code scans stay clean without an allow-list entry.

Candidate tools are listed for review only. None is approved, and each
needs the provenance record of AC3. Read-only checks on 2026-12-03 found
the following:

- BaaRai/ARTEX: AGPL-3.0, created 2026-10-08. The original repository it
  continues, Autumn-27/ARTEX, returns not found, so its lineage cannot be
  verified.
- usestrix/strix: Apache-2.0.
- jiwoochris/artex-global: AGPL-3.0.
- BitterSecurity/Decepticon: Apache-2.0, a candidate for phase D.
- Infisical/infisical: mixed licence, a candidate for phase E key
  inventory.

## Non-goals

- Attacking production, staging or any host the sandbox does not start.
- Downloading, installing or running any attack tool without a person's
  approval on the command line.
- Guessing the cryptography-concerns reference or choosing attack tools on
  the owner's behalf.
- Gating managed runs on the attack loop (as for live scans, deferred).
