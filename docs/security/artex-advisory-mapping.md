# Mapping of the ARTEX advisory to Agile Graph

Dated 2026-12-04. Story: op-advisory-mapping.

This maps each recommendation and detection point in the FBI FLASH on the
ARTEX autonomous penetration testing framework to what Agile Graph does
today, the gap, and a todo.

## Source

- Advisory: FBI FLASH-20261113-001, "Threat Overview of ARTEX Autonomous
  Penetration Testing Framework", dated 13 November 2026, marked TLP:CLEAR.
  Listed by the Internet Crime Complaint Center as CSA 2026-261113.
- Source quality for this mapping: **primary**. The full 13-page PDF was
  read as text on 2026-12-04. Every point below comes from the advisory's
  own Recommendations, Indicators and Information Requested sections. The
  advisory's indicator values (addresses and domains) are not reproduced
  here and are not part of this mapping.
- The advisory's summary: ARTEX is an open-source, LLM-driven agentic
  platform that threat actors use to automate intrusion steps from
  reconnaissance to data theft; some intrusions went from first targeting to
  privileged access in under three hours; it does best against overlooked
  systems such as partner portals, employee applications, legacy services
  and third-party integrations.

## Context

- **Agile Graph** is a local engine, CLI and MCP server with a loopback-only
  HTTP server. It has no multi-tenant web application, no cloud
  administration interface and no user accounts. Its exposed surfaces are
  the local server, its release pipeline and its published packages.
  Points that assume an internet-facing application, a tenant directory or
  a Microsoft cloud tenant are marked not applicable, with the reason.
  Status legend: Met, Partial, Open, N/A (not applicable, with reason).

## Recommendations: reduce external attack surface

| #   | Advisory point                                                                                                                                         | Agile Graph                                                                                                                                                                                                                                                                               | Gap and todo                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| R1  | Inventory all internet-facing applications, including peripheral systems (partner portals, mobile backends, legacy services, third-party integrations) | Partial. The only listener is the loopback server (`packages/engine/src/server.ts:217` rejects non-loopback hosts). Published packages and the repository are the other public surface                                                                                                    | Todo: keep a one-page inventory of every listener, hosted service, integration and published artifact, reviewed at each release |
| R2  | Restrict cloud administration, device management, publishing interfaces, hypervisors and backup platforms to trusted networks                          | N/A for cloud administration: the project operates no cloud estate. The publishing interface is the registry and the code host; see the stage checklists for the release environment approval and tag rules                                                                               | Todo: record the code-host and registry account settings as exported evidence                                                   |
| R3  | Disable basic publishing authentication; restrict deployment credentials and source-control management endpoints                                       | Met for the package registry: trusted publishing through OIDC, no stored token (`.github/workflows/release.yml:90,111`; `docs/publishing.md`)                                                                                                                                             | Todo: record that no long-lived deployment or registry credentials are stored, with an export of the repository secrets list    |
| R4  | Prefer deployment models such as run-from-package that reduce direct modification of deployed files                                                    | Met for the published artifact: tarballs are built once, checked by packing the same build twice (`scripts/pack-twice.mjs`) and published from the verified artifacts; the publish job installs, builds and runs nothing from the repository; it only upgrades npm for trusted publishing | None                                                                                                                            |
| R5  | Govern public IP allocation; architecture review before exposing workloads or management interfaces                                                    | N/A: no cloud workloads                                                                                                                                                                                                                                                                   | None                                                                                                                            |
| R6  | Move enterprise applications behind zero-trust access where feasible                                                                                   | N/A: no enterprise application. The local server is loopback only with a bearer token (`server.ts:146,217,231`)                                                                                                                                                                           | None                                                                                                                            |

## Recommendations: harden identity and access

| #   | Advisory point                                                                                                                | Agile Graph                                                                                                                                                                    | Gap and todo                                                                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| I1  | Least privilege for multi-tenant application permissions and consent grants                                                   | N/A: no multi-tenant application or consent grants. Closest analogue is repository permissions: workflow tokens default to `contents: read` (`ci.yml:10-11`, `release.yml:12`) | Todo: review third-party GitHub App and OAuth authorizations on the organization twice a year and record the list           |
| I2  | Monitor credential additions, privilege assignments and anomalous app-only activity                                           | Open for the code host and registry: no alerting is configured in the repository. Branch protection is applied by script (`scripts/protect-branches.mjs`)                      | Todo: enable and record notifications for new deploy keys, new tokens, collaborator changes and workflow permission changes |
| I3  | Review every tenant where affected vendor applications were installed or authorized                                           | N/A: concerns a specific vendor's Microsoft 365 integration; Agile Graph does not integrate with it                                                                            | None                                                                                                                        |
| I4  | Review successful and failed service-principal sign-ins separately                                                            | N/A: no identity provider tenant. Analogue: review workflow run history for unexpected triggers                                                                                | Todo: monthly review of workflow runs and release environment approvals                                                     |
| I5  | Review directory audit records for credential additions, new applications, role assignments and authentication-method changes | N/A: no directory. Analogue: the release environment and organization audit log on the code host                                                                               | Todo: export the code-host audit log monthly while the project has few maintainers                                          |
| I6  | Require approval and extended protection for higher-risk certificate enrollment; monitor unusual enrollment                   | N/A: no enterprise certificate authority. Signing certificates are short-lived, issued by a public service for release attestation (see the crypto inventory, AG-23)           | Todo: none beyond the crypto inventory                                                                                      |

## Recommendations: strengthen application protections

| #   | Advisory point                                                                                                                                                         | Agile Graph                                                                                                                                                                                        | Gap and todo                                                                                                                                      |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Guardrails on high-impact business APIs: rate limits, recipient limits, transaction thresholds; alert on abnormal volume                                               | Partial. Loopback server with bearer token (`server.ts:146,231`); cost limits for model use are policy settings (`maxCostUsd`, see `AGENTS.md`). No request rate limiter on the local server       | Todo: add a request ceiling on the local server's write routes                                                                                    |
| A2  | On portals, alert on sequential lookups and high record counts per session; rate limit; enforce server-side authorization; return only needed fields                   | N/A for portals. Server-side checks: the local server requires the token on every route (`server.ts:231`)                                                                                          | None                                                                                                                                              |
| A3  | Avoid detailed stack traces, compiler messages, SQL errors, internal paths and framework details to unauthenticated users                                              | Met. The server error handler returns a redacted message and never a stack or path for unexpected faults (`server.ts:163,239-242`)                                                                 | Todo: add a test that a forced fault returns no path or stack text on every route family                                                          |
| A4  | Review configurations, environment variables, infrastructure-as-code, scripts, CI/CD and databases for embedded secrets; scan continuously; rotate exposed credentials | Met for repositories: full-history Gitleaks in CI (`ci.yml:206-230`), managed scan catalog (`docs/security-scanning.md`), baseline for findings. Partial for rotation: no written rotation runbook | Todo: write a short credential-exposure runbook (revoke, rotate, check logs, record); scan container images and build artifacts as well as source |

## Recommendations: preserve evidence and respond

| #   | Advisory point                                                                                                                      | Agile Graph                                                                                                                                                          | Gap and todo                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| E1  | Preserve sign-in and audit records, SIEM data and telemetry; do not delay containment waiting for exports                           | Partial. The engine records structured run events and evidence (`docs/platform.md`, run history). No external log store; code-host audit log is retained by the host | Todo: define which logs are kept off the machine and for how long; keep them where the application cannot rewrite them |
| E2  | Review activity from the campaign start date forward, including failed authentications and volume anomalies                         | N/A: the date relates to a specific vendor campaign                                                                                                                  | None                                                                                                                   |
| E3  | After preserving evidence, have an authorized responder remove unauthorized credentials, grants, owners and identities              | Open. No written incident response plan for the project                                                                                                              | Todo: write an incident plan naming who may revoke tokens, tags and releases, and the order of evidence then removal   |
| E4  | Keep affected vendor connections disabled until restoration instructions; do not delete enterprise applications as a first response | N/A: specific to one vendor's integration. The general rule (disable, preserve, then remove) belongs in the incident plan in E3                                      | Include the rule in the E3 plan                                                                                        |

## Detection: behavioural and network indicators

The advisory lists behaviours that defenders should watch for. They map to
the four detection signals the project cares about: bursts of automated
requests, suspicious cloud activity, unexpected credential or privilege
changes, and large data transfers.

| #   | Advisory indicator                                                                                              | Agile Graph                                                                                                                                                       | Gap and todo                                                                |
| --- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| D1  | High-frequency automated requests with sequential enumeration against login and search endpoints                | N/A: no login or search endpoints on a public host. Loopback server only                                                                                          | None                                                                        |
| D2  | Outbound calls to large-model provider endpoints that are unexpected                                            | Met by design: cloud calls only to hosts in the policy allow-list over HTTPS (`packages/engine/src/policy.ts:631,648`); cloud export needs explicit authorization | None                                                                        |
| D3  | Outbound transfers of structured data over HTTPS to unauthorized destinations                                   | Partial: export allow-list and per-memory export authorization limit what a cloud client can receive (`docs/platform.md`; `AGENTS.md`)                            | Todo: define an egress allow-list and a size alarm for CI                   |
| D4  | Web shells (`.aspx` or `.jsp` files) in unexpected web application paths                                        | N/A: no web application server or such file types                                                                                                                 | None                                                                        |
| D5  | Compressed bursts of activity; many failed attempts with small changes; duplicated requests from several agents | N/A on a public host. Locally, run budgets and cost caps bound automated model activity                                                                           | None                                                                        |
| D6  | Unusual token consumption or API billing anomalies; unfamiliar LLM proxies or resellers in egress logs          | Partial: model cost is capped per run and per session by settings; usage ledger exists (`docs/platform.md`, `backup` and usage ledger)                            | Todo: alert when daily spend exceeds a set multiple of the trailing average |
| D7  | Newly created accounts, application credential changes, new SSH keys, unexpected virtual machine launches       | Open for the code host (see I2)                                                                                                                                   | See I2                                                                      |

## The speed point

The advisory stresses that intrusions can reach privileged access in under
three hours and that the detection window is short. The practical response
for the project is to shorten the time from alert to containment: a
written incident plan with named authority (E3), notifications that reach a
person quickly (I2), and revocation steps rehearsed once.

## Gaps

Dated 2026-12-04.

- No written incident response or credential-exposure runbook (E3, A4).
- No alerting configured or recorded for credential, token and collaborator
  changes on the code host and registry (I2, D7).
- No surface inventory kept in the repository (R1).
- No egress allow-list or size alarm for CI (D3).
- No spend or volume anomaly alert (A1, D6).
- No test asserts the generic-error behaviour on every route family (A3).
