# Self-attack defense

This page covers the gate that runs first: `graph-engine defense check-target`.
The defense operation attacks only a local sandbox that holds synthetic data
and has no route to anything else. `check-target` refuses every definition
that does not describe such a target.

**It checks a file, not a running target.** A pass means "the definition is
acceptable", never "it is safe to attack". Nothing in this command proves
that the target runs in a namespace with no route, that the declared image is
the one running, or that a loopback port belongs to the target. The result
says so (`runtime: "unverified"`), and the later `prove` and `round`
commands must prove isolation at run time before anything is sent (see
[What run time must still prove](#what-run-time-must-still-prove)).
The feature's acceptance criteria are in
[`specs/security/self-attack-defense.md`](../specs/security/self-attack-defense.md).
The file gates `check-matrix`, `check-report` and `check-ratchet` are
described in [The file gates](#the-file-gates). The other commands (`init`,
`admit`, `check-tool`, `prove`, `round` and `export`) are not built yet.

## What a project provides

1. A live target declared in `.graph/project.json` under
   `security.liveTargets`, with its digest-pinned image, port and written
   authorization ([live targets](../specs/security/live-targets.md)).
2. A target definition at `.graph/defense/targets/<target-id>.json`, in the
   format below. It is committed and reviewed like any project file.
3. Synthetic data in a fixture folder: `fixtures/`, `test/fixtures/`,
   `tests/fixtures/` or `.graph/defense/fixtures/`. A record cannot name
   its own fixture folders.

## The command

```
graph-engine defense check-target <target-id> [--json]
```

The command only reads the project configuration, the definition file and
the mounted fixture folders, and decides. It never connects to the target or
to any address it names, never starts a container and never runs the target.

The one thing it can send is a name lookup. Every host written as a name
(`localhost` or a `.localhost` name) in a URL, an absolute redirect, a
database address, an issuer, or an environment value of kind `url` or
`host`, is resolved once through the operating system's resolver
(`getaddrinfo`). That reads the hosts file first. On a system that does not
answer `.localhost` names itself, it can send a DNS query for that name to
the name servers the machine is configured with, and a search suffix can
change the name that is asked. A timeout stops the wait, not the lookup.
Address literals are never resolved, and no connection is made to any
answer. Every answer must be a canonical loopback address.

With `--no-resolve` the command sends nothing at all: there is no resolver,
a host name is refused (`name-resolution-disabled`), and only loopback
address literals (`127.x.y.z` and `[::1]`) pass.

### Exit codes

| Code | Meaning                                                                                     |
| ---- | ------------------------------------------------------------------------------------------- |
| 0    | Definition acceptable: no refusal reason. This is not permission to run anything.           |
| 1    | Refused: at least one reason is listed. Also commander's own usage errors (no target ID).   |
| 2    | Internal error: the check could not finish; nothing was accepted (reason `internal-error`). |

### JSON output

`--json` prints one object (`schemaVersion` 1) to standard output. Without it
the same facts print as text. Fields never change meaning within a schema
version.

```json
{
  "schemaVersion": 1,
  "command": "defense check-target",
  "targetId": "toy-shop",
  "decision": "refused",
  "definitionAccepted": false,
  "runtime": "unverified",
  "notice": "the definition is refused; nothing may be sent",
  "reasons": [
    {
      "code": "host-not-localhost",
      "field": "urls[0]",
      "message": "only localhost and .localhost names are allowed"
    }
  ],
  "truncated": false,
  "checkedAt": "2026-12-03T12:00:00.000Z"
}
```

`decision` is `definition-acceptable` (with `definitionAccepted: true` and the
notice "the definition is acceptable; isolation must be proven at run time
before anything is sent") only when `reasons` is empty, and `refused`
otherwise. `runtime` is always `"unverified"`. In text, a pass prints
`definition acceptable: <id>`, `runtime: unverified` and the same notice. At most 50 reasons are
listed; `truncated` is true when there were more. Messages quote at most 80
characters of any value.

## The target definition

```json
{
  "schemaVersion": 1,
  "targetId": "toy-shop",
  "namespace": "loopback-only",
  "authorization": {
    "authorizedBy": "Toy Owner",
    "authorizedOn": "2026-11-01",
    "expiresOn": "2027-01-01"
  },
  "data": { "synthetic": true },
  "ports": [3000, 5432, 9000],
  "urls": ["http://localhost:3000/"],
  "redirects": ["/login", "http://app.localhost:3000/home"],
  "databases": ["localhost:5432", "postgres://127.0.0.1:5432/toy"],
  "credentialIssuers": ["http://localhost:9000/issuer"],
  "mounts": [
    { "source": "tests/fixtures/toy-data", "target": "/data", "readOnly": true }
  ],
  "environment": [
    { "name": "SEED", "kind": "literal", "value": "toy seed 42" },
    { "name": "PGHOST", "kind": "host", "value": "127.0.0.1" },
    { "name": "PGPORT", "kind": "literal", "value": "5432" },
    {
      "name": "DATA_DIR",
      "kind": "fixture-path",
      "value": "tests/fixtures/toy-data"
    },
    { "name": "ISSUER", "kind": "url", "value": "http://localhost:9000/" }
  ]
}
```

- Every field above except `readOnly` is required, and no other field is
  allowed at any level. Lists may be empty except `urls`. Lists hold at most
  20 entries (`environment`: 50). All text is printable ASCII, and an object
  may not repeat a key.
- The file is at most 64 KiB, UTF-8 JSON without a byte-order mark, a regular
  file that is not a link (symbolic link or Windows junction), and its real
  path is inside the project.
- `authorization` must repeat the authorizer and date of the project's
  `security.liveTargets` entry exactly. `expiresOn` is a calendar date
  after `authorizedOn`, at most 366 days later. The authorization is valid
  from `authorizedOn` up to, not including, `expiresOn`, by UTC date.
- `ports` lists the ports the target's endpoints use: 1024 to 65535, at most
  10, and it must include the `port` of the project's `security.liveTargets`
  entry. Management ports (2375, 2376, 2377, 2379, 2380, 4243, 6443 and 10250) are always refused. Every endpoint writes its port. Each entry of
  `urls` must use the declared target's port; every other endpoint
  (redirects, databases, issuers and `url` environment values) must use a
  port in `ports`. So a service on an unrelated loopback port, such as
  `127.0.0.1:22`, is refused.
- `urls`, `redirects` and `credentialIssuers` are `http`, `https`, `ws` or
  `wss` URLs. A redirect may also be a path that starts with a single `/`.
  No URL carries userinfo (put credentials in `environment`, as synthetic
  literals). Percent-escapes in a URL are decoded (up to three rounds) for
  the production check; escapes that do not decode cleanly, or decode to
  non-ASCII, are refused.
- A database address is exactly `host:port`, `scheme://host:port` or
  `scheme://host:port/name`, with scheme `postgres`, `postgresql`, `mysql`,
  `mongodb` or `redis` in lower case and a name of letters, digits, `_` and
  `-`. A query string, fragment, extra path, host list, unix-socket path or
  percent-escape is refused, because drivers let such parts override the
  host.
- A host is `localhost`, a lowercase `.localhost` name (resolved, and every
  answer must be a canonical loopback address), an IPv4 literal in
  `127.0.0.0/8` written as four plain decimal parts, or `[::1]`.
- A mount `source` is a project-relative path with `/` only, inside a
  fixture folder, that exists and is a regular file or a directory. For a
  directory the check walks the tree (at most 10,000 entries and 32 levels;
  more is a refusal) and refuses any link, socket, pipe or device inside.
  Its container path `target` is absolute.
- An `environment` entry has a kind. `literal` is plain words or digits (at
  most 128 characters, no key- or token-shaped string, no number of more
  than five digits and no `0x` number, which can spell an address).
  `fixture-path` follows the mount rules. `url` follows the URL rules.
  `host` is a loopback address literal or a `localhost` name. Every kind is
  checked for secret-shaped values before validation, including percent-decoded
  URL userinfo, query, fragment and path components.
- A variable whose name contains `HOST`, `ADDR`, `URL`, `URI`, `DSN`,
  `PROXY`, `ENDPOINT`, `SERVER` or `SOCK`, or is `PGSERVICE` or
  `PGSERVICEFILE`, can carry a destination, so its kind must be `url` or
  `host`. Split host/port settings require a matching pair (`PGHOST` or
  `PGHOSTADDR` with `PGPORT`, or `*_HOST`, `*_HOSTADDR`, `*_ADDR`, `*_SERVER`
  with `*_PORT`). Ports are literal canonical digits in 1–65535, must be
  declared in `ports`, and cannot be management ports. Ambiguous or missing
  counterparts are refused. Standalone `PORT` and `APP_PORT` may name only
  the declared application port.
  Loader and search-path variables (`PATH`, `NODE_OPTIONS`, `LD_*`,
  `DYLD_*`, `PYTHONPATH`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and
  similar) are refused whatever their kind.

## Refusal reasons

Every reason names a `field` where it applies. Secret-shaped input is redacted
before quoting or truncation in target and matrix diagnostics, including
unsupported schemes, mismatched IDs and unknown surface or evidence references.

| Code                             | Meaning                                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `internal-error`                 | The check could not finish (a file system, clock or resolver failure).                                         |
| `project-config-unreadable`      | `.graph/project.json` is missing or invalid.                                                                   |
| `target-id-invalid`              | The ID is not a lowercase slug of 1 to 40 characters.                                                          |
| `target-not-declared`            | No `security.liveTargets` entry has this ID.                                                                   |
| `definition-missing`             | No file at `.graph/defense/targets/<id>.json`.                                                                 |
| `definition-symlink`             | The file, or a directory on its path, is a link or junction.                                                   |
| `definition-not-regular-file`    | The path is a directory or another non-file.                                                                   |
| `definition-outside-project`     | The file's real path is outside the project.                                                                   |
| `definition-too-large`           | The file is larger than 64 KiB.                                                                                |
| `definition-unreadable`          | The file cannot be read as UTF-8.                                                                              |
| `definition-not-json`            | The file is not valid JSON.                                                                                    |
| `definition-duplicate-key`       | An object repeats a key.                                                                                       |
| `definition-invalid`             | A required field is missing, has the wrong type or exceeds a bound.                                            |
| `definition-version-unsupported` | `schemaVersion` is not 1.                                                                                      |
| `unknown-field`                  | A field the format does not define.                                                                            |
| `non-ascii-value`                | A value has characters outside printable ASCII.                                                                |
| `target-id-mismatch`             | The record's `targetId` is not the ID asked for.                                                               |
| `authorization-missing`          | No written authorization in the configuration or the record.                                                   |
| `authorization-mismatch`         | The record's authorizer or date differs from the configuration.                                                |
| `authorization-invalid`          | A date is not a real `YYYY-MM-DD` day, or `expiresOn` is not after `authorizedOn`.                             |
| `authorization-not-yet-valid`    | `authorizedOn` is in the future.                                                                               |
| `authorization-expired`          | `expiresOn` is today or earlier (UTC).                                                                         |
| `authorization-window-too-long`  | More than 366 days between the two dates.                                                                      |
| `namespace-not-loopback-only`    | `namespace` is not `"loopback-only"`.                                                                          |
| `synthetic-data-not-declared`    | `data.synthetic` is not `true`.                                                                                |
| `production-looking`             | `prod`, `production` or `live` is a whole word in a value (see below).                                         |
| `url-malformed`                  | Not a plain `scheme://host` URL, or it has spaces, control characters or backslashes.                          |
| `url-userinfo`                   | Credentials before the host.                                                                                   |
| `url-scheme-not-allowed`         | A scheme outside the lists above.                                                                              |
| `url-port-invalid`               | A port outside 1 to 65535, with a leading zero, empty, or missing for a database.                              |
| `host-empty`                     | No host.                                                                                                       |
| `host-trailing-dot`              | A trailing dot, which makes a name absolute.                                                                   |
| `host-zone-id`                   | An IPv6 zone id or percent-encoding in a host.                                                                 |
| `host-ipv4-noncanonical`         | A decimal, octal, hex or short IPv4 form such as `2130706433`, `0x7f.1` or `127.1`.                            |
| `host-ipv4-mapped`               | An IPv4-mapped IPv6 address, to any IPv4 address.                                                              |
| `host-ipv6-noncanonical`         | An IPv6 spelling other than `::1`, or an invalid one.                                                          |
| `host-ipv6-unbracketed`          | An IPv6 host without brackets.                                                                                 |
| `host-unspecified`               | `0.0.0.0/8` or `::`.                                                                                           |
| `host-link-local`                | `169.254.0.0/16` or `fe80::/10`.                                                                               |
| `host-private`                   | `10/8`, `172.16/12`, `192.168/16`, `100.64/10` or `fc00::/7`.                                                  |
| `host-not-loopback`              | Any other address outside `127.0.0.0/8` and `::1`.                                                             |
| `host-invalid-name`              | A name that is not lowercase plain ASCII labels (no punycode).                                                 |
| `host-not-localhost`             | A name other than `localhost` and `.localhost` names. This is the "looks like production" rule for host names. |
| `address-resolves-elsewhere`     | A name resolved to any address that is not canonical loopback, even beside loopback ones.                      |
| `address-resolution-failed`      | A name did not resolve, resolved to nothing or timed out (3 seconds).                                          |
| `redirect-leaves-loopback`       | A redirect's host, or what it resolves to, is not loopback.                                                    |
| `redirect-not-absolute`          | A redirect that is neither a `/path` nor an absolute URL (including `//host`).                                 |
| `mount-outside-fixtures`         | A mount source outside the fixture folders, absolute, with `..`, or resolving outside.                         |
| `mount-source-invalid`           | A character, segment or Windows device name that is not allowed.                                               |
| `mount-source-missing`           | The mount source does not exist.                                                                               |
| `mount-source-symlink`           | A link on the mount source's path, even one that stays inside the fixtures.                                    |
| `mount-target-invalid`           | A container path that is not absolute and plain, or two mounts on one path.                                    |
| `environment-outside-fixtures`   | An environment value that is not a plain literal, a fixture path or a loopback URL.                            |
| `environment-secret-shaped`      | A literal that looks like a key or token.                                                                      |
| `environment-duplicate`          | A variable set twice.                                                                                          |
| `environment-name-refused`       | A loader, search-path or trust-store variable.                                                                 |
| `environment-network-literal`    | A variable that can carry a destination is not kind `url` or `host`.                                           |
| `definition-bom`                 | The file starts with a UTF-8 byte-order mark.                                                                  |
| `definition-changed`             | The opened file is not the one checked, or its real path changed during the read.                              |
| `port-not-declared`              | `ports` lacks the declared target's port.                                                                      |
| `port-refused`                   | A management port, in `ports` or in an endpoint.                                                               |
| `endpoint-port-not-target`       | A `urls` entry is not on the declared target's port.                                                           |
| `endpoint-port-not-declared`     | A redirect, database, issuer or `url` value uses a port not in `ports`.                                        |
| `url-port-missing`               | An endpoint without an explicit port.                                                                          |
| `url-encoding-ambiguous`         | Percent-escapes that do not decode cleanly in three rounds.                                                    |
| `database-url-invalid`           | A database address outside the strict grammar above.                                                           |
| `mount-source-special`           | The mount source is a socket, pipe or device.                                                                  |
| `mount-descendant-refused`       | A link or special file inside a mounted directory.                                                             |
| `mount-tree-too-large`           | A mounted tree of more than 10,000 entries or 32 levels.                                                       |
| `name-resolution-disabled`       | A host name under `--no-resolve`.                                                                              |

### Production-looking

A word is `prod`, `production` or `live`, found case-insensitively in any
value of the record, in the percent-decoded form of any URL (including paths, mounts, environment and the
authorizer) and in the configured target's ID, image and path. Any run of
non-letters separates words, and so does a change of case (`appLive`,
`APILive`; the plain reading is tried first, so `pRoD` and `lIvE` match too),
so `prod2` and `my-LIVE-db` match and `olive` or `product` do not.
Host names are also refused unless they are `localhost` or a `.localhost`
name. The check does not take the record's word for what it is: it also
reads the project's own declaration, resolves names itself, and compares real
paths.

## What run time must still prove

`check-target` reads files. The later `prove` and `round` commands run the
target, so before sending anything they must each, at run time:

1. Start the target themselves from the image digest in
   `security.liveTargets`, in a network namespace with only a loopback
   interface (live targets AC2), and run the existing isolation probe: no
   route, no gateway, no published ports, no host networking.
2. Check that the endpoints in the definition are served by that container,
   inside that namespace, and not by a host service: connect only after the
   probe, only inside the namespace.
3. Re-open and re-check the definition, the mounted trees and every
   resolved name at that moment, and bind the receipt to the definition's
   SHA-256, because this check can go stale.
4. Run the tool with the environment the definition names and nothing else.

## Residual gaps

The definition check cannot know:

- whether the target is actually isolated, or which process owns a loopback
  port (the `ports` binding only stops a definition naming a port outside
  its own declaration);
- whether a single-word `literal` value, such as `intranet` under a
  non-network name, is used by the target as a host name;
- whether a hard link inside a fixture folder points at a file outside it (a
  hard link is a regular file to every file system call);
- anything about a file after it was read: between the check and a later
  use, a file can be replaced.

The definition file is opened without following a final link (on systems
with `O_NOFOLLOW`), and the opened object is then compared with the real path
by device and inode, and the real path is resolved again after the read. A
parent directory swapped between those steps is caught by that comparison, not
prevented. On Windows there is no `O_NOFOLLOW`, so a link at the last
component is caught by the same comparison only. A swap that is undone before
the comparison is not seen. Mounted trees are walked once, at check time.

## Windows

The check uses the `path` module's Windows or POSIX rules by platform, and
both rules are tested on every operating system. It reads no file modes.

- Mount sources are portable relative paths with `/` only. Backslashes,
  drive letters (`C:`), UNC (`\\host\share`), device paths (`\\?\`, `\\.\`),
  alternate streams (`name:stream`), trailing dots or spaces and reserved
  names (`CON`, `NUL`, `COM1`, and so on) are refused on every platform.
- Containment compares paths case-insensitively on Windows only, and checks
  the path boundary (`C:\Proj` does not contain `C:\Project`).
- Real paths come from `realpath`. The `\\?\C:\` prefix is dropped; any
  other device or UNC form is refused. A junction or symbolic link anywhere
  on the path makes the real path differ from the expected one and is
  refused.
- Fixture folder names match case-insensitively on Windows and exactly on
  other systems.

## The file gates

```
graph-engine defense check-matrix [--file <path>] [--receipts <dir>] [--json]
graph-engine defense check-report [--file <path>] [--receipts <dir>] [--json]
graph-engine defense check-ratchet [--base <ref>] [--json]
```

Each reads project files (and, for the ratchet, Git objects of the local
repository), decides and exits. None sends traffic, starts a process other than
`git`, writes a file or reaches a remote. They are validators a project can
register as checks. The defense group stays excluded from automatic feedback.

Exit codes: 0 accepted, 1 refused, 2 internal error. `--json` prints
`schemaVersion: 1` with `command`, `file`, `decision`, `accepted`, `notice`,
`reasons` (`code`, `field`, `message`), `truncated` (more than 50 reasons were
found), `summary` and `checkedAt`. A reason never quotes the file's own text
beyond 60 characters of a name, and never a secret-shaped value.

All three read strict JSON: at most 256 KiB (1 MiB for a ratchet baseline), a
regular file inside the project with no link on its path, no byte-order mark, no
repeated key, no field the format does not name (`unknown-field`), printable
ASCII text, bounded lists (`too-many-entries`), and real calendar dates that are
not in the future. `--file` is a project-relative path of plain characters.

**Recorded receipts.** Both gates resolve every cited receipt against
`--receipts <dir>`, default `.graph/defense/receipts` under the project root.
An override is absolute or project-relative and may select engine-local state
outside the repository. The directory is a trusted, operator-controlled input:
never select a worker-writable store or accept hand-written evidence as an
engine record. These commands only read; they do not create receipts or prove
their producer's identity. `prove` and `round` are not built yet. Full AC6
producer isolation and execution provenance remain the responsibility of those
commands; file validation alone cannot establish them.

Each record is UTF-8 JSON named `<id>.json`, at most 64 KiB, a regular file
inside the selected directory, with no symlink or linked directory on its path,
no BOM, duplicate key or unknown field. Required fields are `id` (`rcpt_` and
64 lowercase hex digits, matching the filename), `row` (the citing matrix row,
finding or round ID), `command` (nonempty string or 1–100 nonempty argv strings,
each at most 4096 printable ASCII characters), `exitCode` (finite number, must
be 0), `at` (real ISO UTC time, no later than the check's exact current time),
and `resultLine` (nonempty printable ASCII, at most 4096 characters).
Optional fields are `commit`, `target`, `probeSha256` and `testSha256`; a report
round requires its matching commit, and a finding proof requires all four to
match its proof. A receipt cannot be cited by two different rows, including
across rounds, finding proofs and severity evidence. Every receipt is checked,
even for a partial or open matrix row.

Refusals distinguish `receipt-missing`, `receipt-invalid` (unreadable, unsafe,
malformed, mismatched ID/binding, invalid or future time, or missing command or
result line), `receipt-wrong-row`, `receipt-command-failed` and `receipt-reused`.
Diagnostics never echo receipt contents or secret-shaped input. A passing
report says `receipts: "verified"`; a refused report says `"unverified"`.
The matrix retains `evidence: "unverified"` because non-receipt evidence
(test-run, configuration export and rehearsal references) is still validated
by its existing rules, not resolved against a receipt store.

### check-matrix

Reads `.graph/defense/matrix.json`. Refusal codes: `row-missing` (one of the 27
minimum rows of the specification, by ID: `public-site`, `browser-app`, ...),
`row-duplicate`, `row-no-control-or-open-item`, `covered-with-open-item`,
`evidence-missing`, `evidence-unrelated` (the evidence does not name this row,
or names a row that does not exist), `evidence-not-successful` (anything but
`result: "pass"`, or a test run that did not exit 0), `evidence-hash-missing`
(a configuration export without its SHA-256), `evidence-test-missing`,
`evidence-receipt-invalid` (a receipt reference that is not `rcpt_` and 64 hex
digits), `evidence-rehearsal-unknown`, `last-test-missing`, `threat-surface-unknown`,
`advisory-missing`, `advisory-unmapped`, `tripwire-duplicate`,
`tripwire-signal-missing` (each of `request-burst`, `cloud-activity`,
`credential-change` and `large-transfer` needs a tripwire), `tripwire-incomplete`
(threshold and alert destination), `decoy-has-authority` (a decoy has authority
`none` and `hostileOnTouch: true`), `rehearsal-missing` and
`incident-rehearsal-missing`, plus the common file and shape codes.

### check-report

Reads `.graph/defense/report.json`. A closed finding must carry, all for the
report's commit: `requirement`, a `sweep` (a note and the other places
searched), a `proof`, an `author` and a `verifier`. The proof names the
revert-fail and restore-pass fields the engine will record: `testBeforeFix`
`fail`, `testReverted` `fail`, `testRestored` `pass`, `probeBefore`
`VULNERABLE`, `probeAfter` `NOT-VULNERABLE`, plus `receipt`, `commit`, `target`
and the probe and test SHA-256. Refusal codes: `requirement-missing`,
`sweep-missing`, `proof-missing`, `proof-receipt-invalid` (a malformed
receipt ID), `proof-result-wrong`, `indeterminate-counted` ("not-tested" and
"indeterminate" are never a pass, in a proof or a round), `commit-mismatch`,
`verifier-missing`, `verifier-same-as-author` (agent or run, ignoring case),
`verifier-approval-stale` (approval hashes differ from the proof's),
`finding-open`, `finding-duplicate`, `claim-no-result-line`,
`claim-command-failed`, `claim-command-unknown`, `secret-shaped-string`,
`final-field-missing` (target, tools, commands, timestamps, outputs, cleanup,
limits), `scanner-verification-on` and `scanner-redaction-off` (each scanner has its
own required flags: trufflehog `--no-verification` (it has no redaction
flag), gitleaks `--redact` or `--redact=100` (a lower percentage shows part of
the secret), detect-secrets `--no-verify` or `-n` without `--only-verified`,
ggshield without `--show-secrets`, secretlint without `--no-maskSecrets` or
`--maskSecrets=false` (it masks by default);
tokens after a bare `--` are paths, not flags; `scanner` must be a boolean),
`scanner-command-unsupported` (a scanner command with operators, quotes,
substitution or a wrapper in front of the scanner), `command-duplicate`,
`receipt-duplicate` (two rounds share a receipt), `verdict-duplicate` (a tool
or probe has two verdicts in a round), `target-mismatch` (a proof's target is
not the final report's target), `output-command-unknown`, `output-duplicate`
and `output-contradicts-result` (an output names a recorded command once, and
its PROBE line agrees with that command's result line), `clean-rounds-short`, `round-incomplete-clean`
and `round-duplicate`. Unknown fields and duplicate keys are reported by
position; the key's name is never shown.

Clean rounds: the count is the trailing run of `clean` rounds on the report's
commit. A round that is not clean, or is on another commit, ends the run. A
clean round is complete and every verdict is `NOT-VULNERABLE`; it also has a
verdict for every tool and probe any earlier round on the commit recorded.
Scanners are recognised by name (`gitleaks`, `trufflehog`, `detect-secrets` or
`detect_secrets`, `ggshield`, `secretlint`) or by `scanner: true`; a scanner run
under another name is a residual gap.

### check-ratchet

Compares the working tree with the merge base of `HEAD` and `origin/main` (then
`main`; `--base <ref>` names another branch or tag, never `HEAD` or the checked-out
branch other than `main`). Attached `main` works without `origin/main`, both
with the default base and explicit `--base main`. The base must resolve
unambiguously to a branch, remote branch or tag;
a pseudo-ref such as `ORIG_HEAD` or `FETCH_HEAD`, or a raw hash, is refused. A
base other than `main` or `origin/main` that points at `HEAD` or already
contains it (its merge base is `HEAD`) is refused as `base-unavailable`, so a
tag, a second branch or a detached checkout cannot compare `HEAD` with itself;
with such a base, commit the change first. Git runs with replace refs off,
without any inherited `GIT_*` variable (such as `GIT_DIR`, `GIT_GRAFT_FILE` or
`GIT_CONFIG_PARAMETERS`) and without system or global configuration. It reads the list of
protected files from `.graph/defense/ratchet.json` **at the merge base**, so a
change cannot remove its own protection. There is no approval that lets a
regression pass. A missing or disallowed base is a refusal (exit 1); Git spawn,
timeout or unexpected command failures are internal errors (exit 2).

```json
{
  "schemaVersion": 1,
  "protected": [
    { "file": "baselines/toy.json", "kind": "entries", "path": "findings" },
    {
      "file": "baselines/toy.json",
      "kind": "number",
      "path": "limits.coverage"
    },
    {
      "file": "baselines/toy.json",
      "kind": "ceiling",
      "path": "limits.warnings"
    },
    { "file": "baselines/toy.json", "kind": "allow-list", "path": "allow" }
  ]
}
```

- `baseline-entry-added`, `allow-list-entry-added`: the list or object gained
  or changed an entry. A baseline that is new in the change counts as empty.
- `baseline-lowered` (kind `number`), `ceiling-raised` (kind `ceiling`).
- `baseline-removed`, `baseline-invalid`, `ratchet-config-weakened`,
  `ratchet-config-invalid`.
- Report: `finding-removed`, `finding-reopened`, `severity-lowered` (allowed
  only with `severityEvidence` holding a receipt ID and the earlier severity),
  `proof-removed`, `clean-rounds-fewer`, `clean-rounds-required-lowered`,
  `round-history-rewritten` (rounds are append-only).
- Matrix: `row-removed`, `row-uncovered`, `last-test-regressed`,
  `tripwire-removed`, `rehearsal-removed`, `advisory-point-removed`.
- `head-file-missing`, `head-file-invalid`, `base-file-invalid` (fail closed),
  `base-ref-invalid`, `base-unavailable`.

A project with no report, matrix or ratchet list at the merge base has nothing
to ratchet and passes. The ratchet compares what parses: the rules of a file
are `check-matrix` and `check-report`, which a project registers alongside it.

## Not built yet

`init`, `admit`, `check-tool`, `prove`, `round` and `export`; the tool catalogue
and the admission order described in the specification come with them.
