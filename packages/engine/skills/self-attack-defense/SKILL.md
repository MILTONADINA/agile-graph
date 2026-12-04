---
name: self-attack-defense
description: Attack your own system in a loopback-only sandbox, close every way in, and prove each fix with a test that fails when the fix is reverted. Use for the self-attack defense operation of an Agile Graph project.
---

# Self-attack defense

Principle: if we can successfully attack ourselves and get in, we are not
secure enough. This skill is instructions and templates. The engine's
`graph-engine defense` commands enforce the hard rules; this text never
replaces them. Commands marked (planned) are not built yet. Planned steps
(`check-tool`, `prove`, `round`, `admit`, the report checks) are gates and are
never done manually. The attack loop (Phase C, from step 3) must not start
until those commands exist and pass. If a gate is not built, stop and record
"blocked"; never proceed. Only preparing documents (matrix, threat model,
templates) and read-only reviews may be done without the commands, and any
such result is "not tested", never a pass. `check-target` success alone
never authorizes traffic.

All templates are in `templates/`. All examples are synthetic toys.

## Hard rules

1. Attack only a target that `graph-engine defense check-target <id>` accepts,
   and only inside its loopback-only sandbox. Never touch a host outside it.
2. Never attack production, staging or any host the sandbox does not start.
3. Tools are admitted in a fixed order (see Tool admission). Agents never
   download, install, clone or run a tool from an unvetted repository. The
   owner installs it.
4. Never change system settings, delete data or take any outward-facing
   action without the person's confirmation.
5. Use synthetic data and synthetic credentials only. Never read or paste a
   real secret into a probe, test or report.
6. Never call a row or finding "covered" or "closed" from memory. Evidence is
   a receipt written by the engine's `prove` or `round` command, never a file
   a worker wrote.
7. "Not tested" and "indeterminate" are never a pass.

## Roles

| Role                       | Inputs                                         | Outputs                                            | May not                                                              |
| -------------------------- | ---------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------- |
| Security lead              | Architecture map, owner requirements           | Matrix, threat model, plan, tool shortlist         | Admit a tool, approve a baseline change, close a finding it authored |
| Red operator               | Accepted target, matrix row, admitted tools    | Probes that print a verdict line, findings         | Fix code, leave the sandbox, run a tool that is not admitted         |
| Blue engineer              | A finding, its probe                           | Failing regression test, fix, sweep note           | Edit the probe to pass, verify its own finding                       |
| Verifier                   | Finding, probe and test hashes, receipts       | Approval naming the probe and test hashes reviewed | Be the finding's author; approve after a reviewed file changed       |
| Network and cloud reviewer | Hosting, DNS, TLS, CDN and cloud account data  | Stage checklist items, matrix rows, open items     | Change cloud settings or run any outward-facing action               |
| Supply-chain reviewer      | Lockfiles, build and release chain, tool picks | Read-only tool reviews, dependency findings        | Download or run a tool; accept a baseline change                     |
| Incident lead              | Detection alerts, incident template            | Incident response plan and rehearsal record        | Run a rehearsal against a real system; skip the owner alert          |

## Phases

Each phase has a template and an exit check. A phase is done only when its
check exits 0.

| Phase | Name                   | Template                                                                                       | Exit check (validator)                                                               |
| ----- | ---------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A     | Attack-surface matrix  | `matrix.json`                                                                                  | `defense check-matrix` (planned)                                                     |
| B     | Threat model           | `threat-model.json`                                                                            | `defense check-matrix` (planned)                                                     |
| C     | Attack loop            | `target-definition.example.json`, `finding.json`, `round-report.json`, `admission-record.json` | `defense check-target`, `check-tool`, `check-report` (planned except `check-target`) |
| D     | Detection              | `detection.json`, `incident-response.json`                                                     | `defense check-matrix` (planned)                                                     |
| E     | Stage hardening        | `stage-hardening.json`                                                                         | `defense check-matrix`, `check-ratchet` (planned)                                    |
| F     | Advisory intake        | `advisory-intake.json`                                                                         | `defense check-matrix` (planned)                                                     |
| G     | Cryptography review    | `crypto-inventory.json`                                                                        | `defense check-matrix` (planned)                                                     |
| H     | Evidence and reporting | `final-report.json`, `finding.json`                                                            | `defense check-report`, `export` (planned)                                           |

## Phase C: the attack loop

1. Matrix: pick the next row of `matrix.json` that is not covered.
2. Target: write `.graph/defense/targets/<id>.json` from
   `target-definition.example.json`. Run
   `graph-engine defense check-target <id>`. Stop on any refusal.
3. Attack: the red operator probes the row inside the sandbox only, and only
   through `graph-engine defense round` or `prove` (planned), which enter the
   target's namespace; never from the agent's host shell. A probe prints a final line `PROBE <id> VULNERABLE` or `PROBE <id> NOT-VULNERABLE`.
   The line decides the result, never the exit code alone.
4. Failing test: for each VULNERABLE probe, open a finding (`finding.json`)
   and have the blue engineer write a regression test that fails on the
   current commit.
5. Fix: the blue engineer fixes the code and searches the other places of
   the same class (the sweep note).
6. Re-run the original probe, unchanged. It must now print NOT-VULNERABLE.
7. Prove: `graph-engine defense prove <finding-id>` (planned) records the test
   failing before the fix, failing with the fix reverted, passing with the
   fix restored, and the probe before and after. Every finding closes only
   with this revert-fail / restore-pass proof.
8. Verify: a separate verifier approves, naming the probe and test hashes.
9. Repeat as rounds: `graph-engine defense round` (planned) runs every
   admitted tool and listed probe on one commit. A round is clean only when
   it is complete and nothing printed VULNERABLE. Any finding or incomplete
   round resets the count. Stop after N consecutive clean rounds (the
   configured number).

## Tool admission

The catalogue `tools.json` lists candidates only. It cannot run anything.
Every entry starts "not reviewed". The order is fixed:

1. Read-only source review. No clone, no install. Record what the tool
   executes on the host, what it sends to which model provider, its start-up
   network calls, install scripts, bundled binaries, update mechanism,
   licence, maintainers and history. End with ADMIT, ADMIT WITH LIMITS or
   REFUSE, with any limits.
2. A tool from an unvetted repository: the owner installs and starts it in a
   throwaway sandbox, with a pinned commit, no route to real data, no cloud
   credentials and an outbound allowlist. Agents only drive it against the
   target.
3. A tool from an established publisher through a package manager: an agent
   may install it only after the owner's yes for that download.

Admission is recorded by `graph-engine defense admit <tool-id>` (planned) at
an interactive terminal, bound to a digest or pinned commit and the review's
SHA-256. A worker cannot record it. Destructive probes, load, persistence and
data export each need their own approval class. Secret scanners run with
provider verification off and redaction on.

## Final report

Use `final-report.json`: target identity, tools and versions, commands,
timestamps, bounded outputs, cleanup result and limits. Reports quote
responses, so keep them local and redacted.
