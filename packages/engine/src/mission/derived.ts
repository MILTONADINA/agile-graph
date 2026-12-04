import { parseSpec } from "../specs.js";
import { resolveBranchCommit } from "./git.js";
import { isDerivedKind, parseEvidence } from "./roadmap.js";
import type { DerivedFact } from "./types.js";

export const MAX_SPEC_FILES = 400;
export const MAX_SPEC_BYTES = 256 * 1024;
const MAX_REASONS = 20;
const READ_CONCURRENCY = 8;
const EXISTS_BATCH = 50;
const SAFE_PATH = /^[A-Za-z0-9_@+./-]{1,300}$/;
const FULL_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

type Git = (args: string[]) => Promise<{ code: number; stdout: string }>;
interface TreeEntry {
  type: string;
  mode: string;
  size: number;
  path: string;
}
const fact = (
  kind: DerivedFact["kind"],
  met: number,
  total: number,
  reasons: string[],
): DerivedFact => ({
  kind,
  met,
  total,
  reasons: reasons.slice(0, MAX_REASONS),
});

/** `git ls-tree -l -z` records: `<mode> <type> <object> <size>\t<path>`. */
function parseTree(output: string): TreeEntry[] {
  return output.split("\0").flatMap((record) => {
    const m = /^(\d+) (\w+) [0-9a-f]+ +(-|\d+)\t(.+)$/s.exec(record);
    return m
      ? [
          {
            mode: m[1]!,
            type: m[2]!,
            size: m[3] === "-" ? 0 : Number(m[3]),
            path: m[4]!,
          },
        ]
      : [];
  });
}
const regularFile = (entry: TreeEntry): boolean =>
  entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755");

/** Why a spec does not count as implemented and fully linked, or none. */
function specReasons(
  file: string,
  text: string,
  exists: (path: string) => boolean,
): string[] {
  const spec = parseSpec(file, text);
  if (spec.status !== "implemented")
    return [`status is ${spec.status || "missing"}`];
  const reasons: string[] = [];
  if (spec.criteria.length === 0) reasons.push("no acceptance criteria");
  for (const bad of spec.malformed)
    reasons.push(`line ${bad.line} is a malformed criterion`);
  for (const criterion of spec.criteria) {
    if (criterion.tests.length === 0)
      reasons.push(`${criterion.id} has no test link`);
    else if (!criterion.tests.some((test) => exists(test.path)))
      reasons.push(`${criterion.id} links no test file that is on main`);
  }
  return reasons;
}

export interface DerivedRead {
  facts: Record<string, DerivedFact>;
  /** Plain problems reading main, one per failed read. */
  errors: string[];
}

/**
 * Reads the derived evidence (`specs:`, `spec:`, `tag:`) named by the roadmap
 * from the main branch's tree with git, never from the working tree. Every
 * git call has a fixed argument vector; caches live for this one call.
 */
export async function readDerived(
  evidence: string[],
  options: {
    mainBranch: string;
    /** The main branch's commit when the caller resolved it already; null when it did not resolve. */
    mainCommit?: string | null;
    specsDir: string;
    git: Git;
    /** The most spec files read per area; the rest stay unmet. */
    maxSpecFiles?: number;
  },
): Promise<DerivedRead> {
  const { mainBranch, specsDir, git } = options;
  const limit = options.maxSpecFiles ?? MAX_SPEC_FILES;
  const facts: Record<string, DerivedFact> = Object.create(null) as Record<
    string,
    DerivedFact
  >;
  const errors: string[] = [];
  const wanted = [...new Set(evidence)].flatMap((text) => {
    const ref = parseEvidence(text, specsDir);
    return ref && isDerivedKind(ref.kind) ? [{ text, ref }] : [];
  });
  if (wanted.length === 0) return { facts, errors };
  const headId =
    options.mainCommit === undefined
      ? await resolveBranchCommit(git, mainBranch)
      : options.mainCommit;
  if (headId === null || !FULL_ID.test(headId)) {
    errors.push(`derived evidence: branch ${mainBranch} was not found`);
    for (const { text, ref } of wanted)
      facts[text] = fact(ref.kind as DerivedFact["kind"], 0, 0, [
        `branch ${mainBranch} was not found`,
      ]);
    return { facts, errors };
  }
  const tree = async (pathspec: string[]): Promise<TreeEntry[] | null> => {
    const result = await git([
      "ls-tree",
      "-r",
      "-l",
      "-z",
      "--end-of-options",
      headId,
      "--",
      ...pathspec,
    ]);
    return result.code === 0 ? parseTree(result.stdout) : null;
  };
  const texts = new Map<string, Promise<string | null>>();
  const read = (file: string): Promise<string | null> => {
    let cached = texts.get(file);
    if (!cached) {
      cached = git(["show", "--end-of-options", `${headId}:${file}`]).then(
        (r) => (r.code === 0 ? r.stdout : null),
      );
      texts.set(file, cached);
    }
    return cached;
  };
  const present = new Map<string, boolean>();
  const check = async (paths: string[]) => {
    const fresh = [
      ...new Set(paths.filter((p) => !present.has(p) && SAFE_PATH.test(p))),
    ].filter((p) => p.split("/").every((x) => x && x !== "." && x !== ".."));
    for (const p of paths) if (!SAFE_PATH.test(p)) present.set(p, false);
    for (let i = 0; i < fresh.length; i += EXISTS_BATCH) {
      const batch = fresh.slice(i, i + EXISTS_BATCH);
      const found = await tree(batch);
      const names = new Set(
        (found ?? []).filter(regularFile).map((entry) => entry.path),
      );
      if (found === null)
        errors.push("derived evidence: test files unreadable");
      for (const p of batch) present.set(p, names.has(p));
    }
  };
  /** Reads and judges spec files; the files are those of one listing. */
  const judge = async (
    files: TreeEntry[],
  ): Promise<{ reasons: string[]; met: number }> => {
    const parsed: { file: string; text: string | null }[] = [];
    const sizes = new Map(files.map((f) => [f.path, f.size]));
    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        const entry = files[next++]!;
        parsed.push({
          file: entry.path,
          text: entry.size > MAX_SPEC_BYTES ? null : await read(entry.path),
        });
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, worker),
    );
    parsed.sort((a, b) => a.file.localeCompare(b.file));
    const links = parsed.flatMap(({ file, text }) => {
      if (text === null) return [];
      try {
        return parseSpec(file, text).status === "implemented"
          ? parseSpec(file, text).criteria.flatMap((c) =>
              c.tests.map((t) => t.path),
            )
          : [];
      } catch {
        return [];
      }
    });
    await check(links);
    const reasons: string[] = [];
    let met = 0;
    for (const { file, text } of parsed) {
      let why: string[];
      if (text === null)
        why = [
          (sizes.get(file) ?? 0) > MAX_SPEC_BYTES
            ? "file exceeds 256 KiB"
            : "file could not be read",
        ];
      else {
        try {
          why = specReasons(file, text, (p) => present.get(p) === true);
        } catch {
          why = ["spec could not be parsed"];
        }
      }
      if (why.length === 0) met++;
      else reasons.push(...why.map((r) => `${file}: ${r}`));
    }
    return { reasons, met };
  };
  const areaCache = new Map<string, Promise<DerivedFact>>();
  const area = (name: string): Promise<DerivedFact> => {
    let cached = areaCache.get(name);
    if (!cached) {
      cached = (async () => {
        const listing = await tree([`${specsDir}/${name}/`]);
        if (listing === null) {
          errors.push(`derived evidence: specs in ${name} unreadable`);
          return fact("specs", 0, 0, [`specs in ${name} could not be read`]);
        }
        const all = listing
          .filter(
            (e) =>
              regularFile(e) &&
              e.path.endsWith(".md") &&
              e.path.split("/").at(-1) !== "README.md",
          )
          .sort((a, b) => a.path.localeCompare(b.path));
        const files = all.slice(0, limit);
        if (files.length === 0)
          return fact("specs", 0, 0, [
            `no specs in ${specsDir}/${name}/ on main`,
          ]);
        const { reasons, met } = await judge(files);
        // Specs past the limit stay in the denominator, unmet.
        return fact("specs", met, all.length, [
          ...(all.length > files.length
            ? [`only the first ${limit} specs in ${name} were read`]
            : []),
          ...reasons,
        ]);
      })();
      areaCache.set(name, cached);
    }
    return cached;
  };
  const one = async (file: string): Promise<DerivedFact> => {
    if (file.split("/").at(-1) === "README.md")
      return fact("spec", 0, 1, ["README.md is not a spec"]);
    const listing = await tree([file]);
    if (listing === null) {
      errors.push("derived evidence: spec unreadable");
      return fact("spec", 0, 1, ["the spec could not be read from main"]);
    }
    const entry = listing.find((e) => regularFile(e) && e.path === file);
    if (!entry) return fact("spec", 0, 1, [`${file} is not on main`]);
    const { reasons, met } = await judge([entry]);
    return fact(
      "spec",
      met,
      1,
      reasons.map((r) => r.slice(file.length + 2)),
    );
  };
  const tag = async (name: string): Promise<DerivedFact> => {
    const resolved = await git([
      "rev-parse",
      "--verify",
      "--end-of-options",
      `refs/tags/${name}^{commit}`,
    ]);
    const id = resolved.stdout.trim();
    if (resolved.code !== 0 || !FULL_ID.test(id))
      return fact("tag", 0, 1, [`tag ${name} does not exist`]);
    const ancestry = await git(["merge-base", "--is-ancestor", id, headId]);
    if (ancestry.code === 0) return fact("tag", 1, 1, []);
    if (ancestry.code === 1)
      return fact("tag", 0, 1, [`tag ${name} is not on main`]);
    errors.push("derived evidence: tag ancestry unreadable");
    return fact("tag", 0, 1, [`tag ${name} could not be checked against main`]);
  };
  for (const { text, ref } of wanted)
    facts[text] =
      ref.kind === "specs"
        ? await area(ref.ref)
        : ref.kind === "spec"
          ? await one(ref.ref)
          : await tag(ref.ref);
  return { facts, errors };
}
