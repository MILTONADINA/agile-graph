# Documentation

Start with [working as an AI agile team](agile-team.md), then the
[platform guide](platform.md). Feature specs with acceptance criteria live in
[`specs/`](../specs/README.md).

## Using the team

| Guide                                                 | What it covers                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------- |
| [Working as an AI agile team](agile-team.md)          | Roles, practices and the command behind each                           |
| [Platform guide](platform.md)                         | Configuration, policy and every command                                |
| [Project overview](project-overview.md)               | The dashboard board: what is running, done and waiting for you         |
| [Mission board](mission-board.md)                     | Operating guide: evidence files, checks, the watcher and its protocol  |
| [Proposed decomposition](decomposition.md)            | Turning an objective into a plan a person approves                     |
| [Code review](code-review.md)                         | The reviewer gate                                                      |
| [Security scanning](security-scanning.md)             | Tool selection, offline scans, baselines and the run gate              |
| [Threat model](threat-model.md)                       | Assets, untrusted inputs, trust boundaries and severity                |
| [Verification images](verification-images.md)         | Building the offline check image for Maven, Gradle, Node.js and Python |
| [Run outcomes](outcomes.md)                           | Recording acceptance and looking back at how runs ended                |
| [Feedback reports](feedback.md)                       | Default-on metadata-only difficulty reports, notice and opt-out        |
| [Knowledge packs](knowledge-packs.md)                 | Offline, cited documentation for workers                               |
| [Memory assertions](memory-assertions.md)             | Typed memory claims and contradiction checks                           |
| [Installed workers](installed-workers.md)             | Native AI clients as workers, and which AI can do what                 |
| [Connecting an AI client](mcp-clients.md)             | Using the graph over MCP from Claude Code, Codex, Cursor or any client |
| [Worker context excerpts](worker-context-excerpts.md) | How workers read large files within a budget                           |
| [Scaling](scaling.md)                                 | Working sets and limits for large repositories                         |
| [Context lifecycle](context-lifecycle.md)             | Indexing, summaries, cache, backup and restore                         |

## Plans and scheduling

| Guide                                   | What it covers                                          |
| --------------------------------------- | ------------------------------------------------------- |
| [Dependency scheduling](dag-runtime.md) | Multi-step plans, deadlines, generator steps and repair |

## Decisions and evidence

| Guide                                                                                                               | What it covers                                                  |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| [Decisions](decisions.md)                                                                                           | Shadow-mode Laya/Jev decisions and cost accounting              |
| [Promotion trust boundary](promotion-trust-boundary.md)                                                             | What evidence promotion would need                              |
| [Your promotion keys](promotion-keys.md)                                                                            | Creating, backing up and restoring owner keys                   |
| [Rekor witness adapter](promotion-rekor-witness.md)                                                                 | Reading owner statements back from Rekor (D6)                   |
| [Labelling decisions](labelling.md)                                                                                 | Labelling a packet with single keys, and collecting paired runs |
| [Calibration corpus](calibration-corpus.md)                                                                         | Real-task intake for evaluation                                 |
| [Paired cohort evaluation](paired-cohort-evaluation.md)                                                             | Baseline and candidate accounting                               |
| [Repository black-box boundary](repository-blackbox-boundary.md) and [v2 design](repository-execution-v2-design.md) | Sealed repository execution                                     |
| [Reference witness](reference-witness-protocol.md) and [signed adapter](signed-current-witness-adapter.md)          | Non-authorizing witness designs                                 |

## Project history and local setup

| Document                                                        | What it records                                          |
| --------------------------------------------------------------- | -------------------------------------------------------- |
| [Agent handover](claude-code-handover.md)                       | Owner requirements, state and next work                  |
| [Qwen handover](qwen-handover.md)                               | A short, step-by-step handover for a small local model   |
| [Dart and generator design](dart-and-generator-steps-design.md) | The next upgrades: Dart analysis and generator steps     |
| [Full wiring roadmap](full-wiring-roadmap.md)                   | Capability status against the agile-team goal            |
| [Completion checklist](completion-checklist.md)                 | The detailed chronological history                       |
| [Local validation](local-validation.md)                         | Measured local runs and pilots                           |
| [Publishing to npm](publishing.md)                              | How the owner releases the engine and contracts packages |
| [Upgrading](upgrading.md)                                       | Moving from 0.2.0 to the next release, and rolling back  |
| [Mac runbook](mac-local-runbook.md)                             | This development machine's setup                         |
