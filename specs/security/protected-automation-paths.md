# Protected automation paths

- ID: protected-automation-paths
- Status: implemented
- Area: security

## Problem

A worker's patch is applied in an isolated workspace and later published. Some files run
automatically on later Git operations or in CI (hooks, workflows, dev-container and package
manager configuration), and others instruct or configure AI agents (agent instruction files,
agent settings, MCP configuration). A change to one of them is not a change to the code under
test, so a project needs the engine to leave them to a person unless the project says otherwise.

## Acceptance criteria

- AC1: When a worker patch creates or changes a path on the default automation list (`DEFAULT_AUTOMATION_PATHS` in `packages/engine/src/policy.ts`: git hook directories, CI workflow and pipeline files, agent instruction and settings files and directories, MCP configuration, editor task files, dev-container files, `.gitmodules`, `.gitattributes`, package manager rc files, `.envrc`, `.pre-commit-config.yaml`, Lefthook files and directories, Yarn releases and plugins), then the system shall refuse the whole patch before writing anything and return it to the worker as feedback.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: names every path of the story, with a depth for each
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: every default automation path is refused when a patch creates it
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: every default automation path is refused when a patch changes it
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: refuses a patch whose second change is an automation path and writes neither
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: protects every file the security scanner recognises as agent configuration
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: protects the override, variant and tool-specific instruction files at any depth and case
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: refuses creating and modifying them at the root and the depth their tool reads them
- AC2: Each list entry applies either at the repository root only or at any depth; agent instruction files, editor and package manager settings and hook directories apply at any depth, and CI service files that the service reads only from the root apply there only.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: every default automation path is also refused in a subdirectory when its depth is any
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: every default automation path applies only at the repository root when its depth is root
- AC3: The system shall match the list case-insensitively on every platform, after resolving the patch path as a file system would (backslashes, `.` and `..` segments, empty segments, trailing dots and spaces, stream suffixes and NUL), so a different spelling of a listed path is refused.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: every default automation path is refused in another letter case
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: refuses every alternative spelling of a listed path and writes nothing
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: normalises a path the way a file system resolves it
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: applies case-insensitively and with backslashes as on Windows
- AC4: A patch that moves, copies or empties a listed file, or that writes through an existing symbolic link named for or pointing at a listed path, shall be refused with the workspace unchanged; the patch format has no entry for a symbolic link, a mode change or a rename.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: refuses a rename into an automation path (a creation there) and keeps the source
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: refuses a deletion of an automation file, whether it empties the file or not
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: refuses a change through an existing symlink named for, or pointing at, an automation path
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: cannot express a symlink, a mode change or a typed entry
- AC5: The refusal shall name the path and the setting `policy.workerEditableAutomationPaths` that would allow it.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: names the path and the setting that would allow it
- AC6: Where `policy.workerEditableAutomationPaths` lists a path (an exact path or a glob, matched case-insensitively against the whole path), the system shall allow a patch to that path and no other automation path, and the list shall never allow a path under `.git`, `.graph` or `node_modules`.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: allows a listed path and only that path
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: allows a path under a listed glob
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: cannot re-allow .graph, .git or node_modules, even in a policy that skipped validation
- AC7: The project policy shall accept at most 50 entries of at most 200 characters in `workerEditableAutomationPaths`, shall refuse entries that start with `!` or `/`, hold `..`, a backslash or a colon, and shall refuse a project configuration that lists a `.git`, `.graph` or `node_modules` path.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: is bounded: at most 50 entries of at most 200 characters
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: refuses entries that could invert or escape the match
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: is a validation error to list .graph, .git or node_modules
- AC8: A policy that does not set `workerEditableAutomationPaths` shall keep exactly the policy hash it had before the field existed, so existing plans and stored receipts stay valid.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: is unchanged for a policy that does not set the field
- AC9: Ordinary source, test and documentation paths, nested copies of root-only entries, and names that only resemble a listed path shall remain writable.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: still apply to source, tests and near-miss names
- AC10: When a run's change touches a `package.json` `scripts` table (including `preinstall`, `install`, `postinstall` and `prepare`), its `bin` entries or its `gypfile` or `directories.bin` setting, or a manifest that cannot be read as a JSON object, the run's review scope shall include security review. This is a flag for review, not a refusal.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: flags a change to scripts, lifecycle scripts and bin
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: does not flag a change that leaves what runs alone
  - Test: packages/engine/tests/execution.test.ts :: sends a change to what a package manifest runs to security review
  - Test: packages/engine/tests/execution.test.ts :: sends a manifest change in a directory that Git would quote to security review

- AC11: A patch path that contains a Windows 8.3 short-name shape (`~` followed by a digit, as in `CLAUDE~1`) or a Unicode default-ignorable code point (zero-width and bidirectional controls, variation selectors, tag characters, soft hyphen and the like, which HFS+ drops from names) shall be refused in any segment, whatever `workerEditableAutomationPaths` lists, because its file-system meaning cannot be matched by name.
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: refuses a Windows 8.3 short name in any segment
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: refuses U+%s inside or after a segment, and it is not allowed with a listed path
  - Test: packages/engine/tests/protected-automation-paths.test.ts :: still accepts a tilde that is not a short name and emoji without joiners

## Security considerations

The check runs in the one function that validates every worker patch before any write
(`prepareProposal`), so single-step runs, DAG steps, repairs and generator output all pass
through it. It compares a normalised spelling of the path, so a patch cannot reach a listed
file through case, separators or trailing characters. A project that lists a path accepts that
a worker may then change it; the setting is the project owner's, and it changes the policy
hash, which voids existing plans. `package.json` cannot be refused whole, so its executable
parts are flagged for review only.

## Non-goals

Files that a listed tool reads from other places (a Git `core.hooksPath` outside the
repository, user-level agent settings) and code that a build or test
already runs (source files, test files, `Makefile`, build scripts) are not covered. A worker
that changes such code is reviewed like any other change.

Short names and default-ignorable code points are refused, not resolved: the engine never asks
the file system which long name `CLAUDE~1` stands for, so an ordinary file whose name has `~`
followed by a digit, or a zero-width joiner or variation selector (as in some emoji sequences),
cannot be written by a worker either. Case folding follows Unicode full case folding with
compatibility composition, not a particular file system's upcase table, so a name that only
one file system's table folds differently (for example the dotted capital I, U+0130) is
matched by its Unicode folding.
