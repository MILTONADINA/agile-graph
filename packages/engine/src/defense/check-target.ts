import type { LiveTarget } from "@agile-graph/contracts";
import { classifyHost, isLoopbackAddress } from "./address.js";
import {
  MAX_REASONS,
  productionReasons,
  quote,
  readRecord,
  recordStrings,
  type DefenseRecord,
  type Reason,
  type RefusalCode,
} from "./definition.js";
import { parseStrictJson } from "./json-strict.js";
import { hasSecretShape, redactSecretText } from "./redaction.js";
import {
  FIXTURE_ROOTS,
  fixtureRootOf,
  isInside,
  mountSourceProblem,
  normalizeReal,
  pathFor,
  samePath,
  type Platform,
} from "./paths.js";
import {
  parseDatabaseUrl,
  parseHostPort,
  parseUrl,
  type ParsedEndpoint,
} from "./url.js";

export const DEFINITION_DIR = [".graph", "defense", "targets"] as const;
export const MAX_DEFINITION_BYTES = 65_536;
/** Longest authorization a record may carry, in days. */
export const MAX_AUTHORIZATION_DAYS = 366;
export const TARGET_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export interface FileInfo {
  kind: "file" | "directory" | "symlink" | "other";
  size: number;
}
/** The file system the check reads. Injected; the check never writes. */
export interface DefenseFs {
  /** Undefined when the path does not exist. Never follows a link. */
  lstat(file: string): Promise<FileInfo | undefined>;
  realpath(file: string): Promise<string>;
  /**
   * Opens `file` without following a link, checks the opened object (a
   * regular file whose identity matches `expectedReal`), reads at most
   * `maxBytes` and refuses a byte-order mark. Error codes: TOO_LARGE, BOM,
   * CHANGED, ELOOP; anything else is unreadable.
   */
  readText(
    file: string,
    maxBytes: number,
    expectedReal: string,
  ): Promise<string>;
  /** The entries of a directory, at most `limit + 1` of them. Never follows links. */
  list(
    dir: string,
    limit: number,
  ): Promise<{ name: string; kind: FileInfo["kind"] }[]>;
}
export interface DefenseDeps {
  platform: Platform;
  now(): Date;
  /**
   * Resolves a name to its addresses; called only for localhost names.
   * Absent: names are refused and the check sends nothing at all.
   */
  resolve?: (name: string) => Promise<string[]>;
  fs: DefenseFs;
  /** Longest wait for one name; default 3000. */
  resolveTimeoutMs?: number;
}
export interface CheckTargetInput {
  root: string;
  targetId: string;
  liveTargets: readonly LiveTarget[];
}
export interface CheckTargetResult {
  schemaVersion: 1;
  command: "defense check-target";
  targetId: string;
  /** `definition-acceptable` is not permission to run anything. */
  decision: "definition-acceptable" | "refused";
  definitionAccepted: boolean;
  /** Always unverified: this command checks a file, not a running target. */
  runtime: "unverified";
  notice: string;
  reasons: Reason[];
  /** True when more than the listed reasons were found. */
  truncated: boolean;
  checkedAt: string;
}

export const ACCEPTED_NOTICE =
  "the definition is acceptable; isolation must be proven at run time before anything is sent";
export const REFUSED_NOTICE = "the definition is refused; nothing may be sent";
/** Well-known management ports no definition may name, even in `ports`. */
const REFUSED_PORTS = new Set([
  2375, 2376, 2377, 2379, 2380, 4243, 6443, 10250,
]);
export const MAX_TREE_ENTRIES = 10_000;
export const MAX_TREE_DEPTH = 32;
const LEAVING = new Set<string>([
  "host-not-loopback",
  "host-not-localhost",
  "host-private",
  "host-link-local",
  "host-unspecified",
  "address-resolves-elsewhere",
]);
const WEB = ["http", "https", "ws", "wss"] as const;
const DATABASE = [
  "postgres",
  "postgresql",
  "mysql",
  "mongodb",
  "redis",
] as const;

function parseDay(text: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return undefined;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const time = Date.UTC(y, m - 1, d);
  const back = new Date(time);
  return back.getUTCFullYear() === y &&
    back.getUTCMonth() === m - 1 &&
    back.getUTCDate() === d
    ? time / 86_400_000
    : undefined;
}

export async function checkTarget(
  input: CheckTargetInput,
  deps: DefenseDeps,
): Promise<CheckTargetResult> {
  const reasons: Reason[] = [];
  let truncated = false;
  const add = (code: RefusalCode, field: string, message: string) => {
    if (reasons.length >= MAX_REASONS) truncated = true;
    else reasons.push({ code, field, message: redactSecretText(message) });
  };
  let checkedAt = new Date(0);
  try {
    checkedAt = deps.now();
    await run(input, deps, add, checkedAt);
  } catch {
    // Fail closed: a dependency that throws is a refusal, never a pass.
    add(
      "internal-error",
      "",
      "the check could not complete; nothing was accepted",
    );
  }
  return {
    schemaVersion: 1,
    command: "defense check-target",
    targetId: redactSecretText(input.targetId).slice(0, 80),
    decision: reasons.length === 0 ? "definition-acceptable" : "refused",
    definitionAccepted: reasons.length === 0,
    runtime: "unverified",
    notice: reasons.length === 0 ? ACCEPTED_NOTICE : REFUSED_NOTICE,
    reasons,
    truncated,
    checkedAt: checkedAt.toISOString(),
  };
}

type Add = (code: RefusalCode, field: string, message: string) => void;

async function run(
  input: CheckTargetInput,
  deps: DefenseDeps,
  add: Add,
  now: Date,
): Promise<void> {
  const { targetId } = input;
  if (!TARGET_ID.test(targetId)) {
    add(
      "target-id-invalid",
      "targetId",
      "a target ID is a lowercase slug of 1 to 40 characters",
    );
    return;
  }
  const live = input.liveTargets.find((entry) => entry.id === targetId);
  if (!live) {
    add(
      "target-not-declared",
      "targetId",
      "the target is not declared in security.liveTargets",
    );
    return;
  }
  const configAuthorized =
    typeof live.authorizedBy === "string" &&
    live.authorizedBy.trim() !== "" &&
    parseDay(String(live.authorizedOn)) !== undefined;
  if (!configAuthorized)
    add(
      "authorization-missing",
      "security.liveTargets",
      "the declared target has no written authorization",
    );
  productionReasons(
    [
      ["security.liveTargets.id", live.id],
      ["security.liveTargets.image", live.image],
      ["security.liveTargets.path", live.path ?? ""],
    ].filter(([, text]) => text !== "") as [string, string][],
  ).forEach((reason) => add(reason.code, reason.field, reason.message));

  const rootReal = normalizeReal(
    await deps.fs.realpath(input.root),
    deps.platform,
  );
  if (!rootReal) {
    add(
      "definition-outside-project",
      "",
      "the project root has no usable real path",
    );
    return;
  }
  const text = await readDefinition(input.root, rootReal, targetId, deps, add);
  if (text === undefined) return;
  const parsed = parseStrictJson(text);
  if (!parsed.ok) {
    if (parsed.code === "duplicate-key")
      add(
        "definition-duplicate-key",
        "",
        "a key appears twice in one object; its name is not shown",
      );
    else add("definition-not-json", "", "the definition is not valid JSON");
    return;
  }
  const record = readRecord(parsed.value, add);
  if (!record) return;
  if (record.targetId !== targetId)
    add(
      "target-id-mismatch",
      "targetId",
      `the record names ${quote(redactSecretText(record.targetId))}, not ${quote(redactSecretText(targetId))}`,
    );
  if (configAuthorized) checkAuthorization(record, live, now, add);
  productionReasons(recordStrings(record)).forEach((reason) =>
    add(reason.code, reason.field, reason.message),
  );

  // Endpoints are tied to the project's declaration: the target's own URLs
  // use its declared port, and every other endpoint uses a port the record
  // lists, which must include that port.
  const declared = new Set(record.ports);
  if (!declared.has(live.port))
    add(
      "port-not-declared",
      "ports",
      "ports must include the declared target's port",
    );
  for (const [i, port] of record.ports.entries())
    if (REFUSED_PORTS.has(port))
      add("port-refused", `ports[${i}]`, "a management port is never allowed");
  const ctx: Ctx = {
    add,
    resolver: makeResolver(deps),
    livePort: live.port,
    declared,
  };
  for (const [i, raw] of record.urls.entries())
    await checkUrl(`urls[${i}]`, raw, false, "target", ctx);
  for (const [i, raw] of record.redirects.entries())
    await checkUrl(`redirects[${i}]`, raw, true, "declared", ctx);
  for (const [i, raw] of record.credentialIssuers.entries())
    await checkUrl(`credentialIssuers[${i}]`, raw, false, "declared", ctx);
  for (const [i, raw] of record.databases.entries()) {
    const parsed = raw.includes("://")
      ? parseDatabaseUrl(raw, DATABASE)
      : parseHostPort(raw);
    await checkEndpoint(`databases[${i}]`, parsed, false, "declared", ctx);
  }

  const fixtures: Fixtures = {
    root: input.root,
    rootReal,
    deps,
    walked: new Map(),
  };
  const targets = new Set<string>();
  for (const [i, mount] of record.mounts.entries()) {
    const field = `mounts[${i}]`;
    const problem = await fixturePathProblem(mount.source, fixtures);
    if (problem) add(problem.code, `${field}.source`, problem.message);
    const target = mount.target;
    if (
      !/^\/[A-Za-z0-9._/-]+$/.test(target) ||
      target
        .split("/")
        .some(
          (part, n) => n > 0 && (part === "" || part === "." || part === ".."),
        )
    )
      add(
        "mount-target-invalid",
        `${field}.target`,
        "a container path is absolute, plain and canonical",
      );
    else if (targets.has(target))
      add(
        "mount-target-invalid",
        `${field}.target`,
        "two mounts share one container path",
      );
    targets.add(target);
  }
  const names = new Set<string>();
  for (const [i, env] of record.environment.entries()) {
    const field = `environment[${i}]`;
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(env.name))
      add(
        "definition-invalid",
        `${field}.name`,
        "a variable name is upper-case letters, digits and _",
      );
    if (names.has(env.name))
      add("environment-duplicate", `${field}.name`, "a variable is set twice");
    names.add(env.name);
    await checkEnvironment(field, env, record.environment, fixtures, ctx);
  }
}

async function readDefinition(
  root: string,
  rootReal: string,
  targetId: string,
  deps: DefenseDeps,
  add: Add,
): Promise<string | undefined> {
  const p = pathFor(deps.platform);
  const file = p.join(root, ...DEFINITION_DIR, `${targetId}.json`);
  const info = await deps.fs.lstat(file);
  if (!info)
    return void add(
      "definition-missing",
      "",
      `no definition at .graph/defense/targets/${targetId}.json`,
    );
  if (info.kind === "symlink")
    return void add(
      "definition-symlink",
      "",
      "the definition is a symbolic link or junction",
    );
  if (info.kind !== "file")
    return void add(
      "definition-not-regular-file",
      "",
      "the definition is not a regular file",
    );
  if (info.size > MAX_DEFINITION_BYTES)
    return void add(
      "definition-too-large",
      "",
      `the definition is larger than ${MAX_DEFINITION_BYTES} bytes`,
    );
  const real = normalizeReal(await deps.fs.realpath(file), deps.platform);
  if (!real || !isInside(rootReal, real, deps.platform))
    return void add(
      "definition-outside-project",
      "",
      "the definition resolves outside the project",
    );
  if (
    !samePath(
      real,
      p.join(rootReal, ...DEFINITION_DIR, `${targetId}.json`),
      deps.platform,
    )
  )
    return void add(
      "definition-symlink",
      "",
      "a directory on the definition's path is a link",
    );
  let text: string;
  try {
    text = await deps.fs.readText(file, MAX_DEFINITION_BYTES, real);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "TOO_LARGE")
      add(
        "definition-too-large",
        "",
        `the definition is larger than ${MAX_DEFINITION_BYTES} bytes`,
      );
    else if (code === "BOM")
      add(
        "definition-bom",
        "",
        "the definition starts with a UTF-8 byte-order mark",
      );
    else if (code === "CHANGED")
      add(
        "definition-changed",
        "",
        "the opened file is not the one that was checked",
      );
    else if (code === "ELOOP")
      add("definition-symlink", "", "the definition is a symbolic link");
    else
      add(
        "definition-unreadable",
        "",
        "the definition cannot be read as UTF-8 text",
      );
    return undefined;
  }
  // The path may have been swapped while it was read: resolve it again.
  const after = normalizeReal(await deps.fs.realpath(file), deps.platform);
  if (!after || !samePath(after, real, deps.platform)) {
    add(
      "definition-changed",
      "",
      "the definition's real path changed while it was read",
    );
    return undefined;
  }
  return text;
}

function checkAuthorization(
  record: DefenseRecord,
  live: LiveTarget,
  now: Date,
  add: Add,
): void {
  const auth = record.authorization;
  const on = parseDay(auth.authorizedOn);
  const until = parseDay(auth.expiresOn);
  if (on === undefined || until === undefined) {
    add(
      "authorization-invalid",
      "authorization",
      "authorizedOn and expiresOn are real dates as YYYY-MM-DD",
    );
    return;
  }
  if (
    auth.authorizedBy !== live.authorizedBy ||
    auth.authorizedOn !== live.authorizedOn
  )
    add(
      "authorization-mismatch",
      "authorization",
      "the record's authorizer or date differs from security.liveTargets",
    );
  const today = Math.floor(now.getTime() / 86_400_000);
  if (until <= on)
    add(
      "authorization-invalid",
      "authorization.expiresOn",
      "expiresOn must be after authorizedOn",
    );
  else if (until - on > MAX_AUTHORIZATION_DAYS)
    add(
      "authorization-window-too-long",
      "authorization.expiresOn",
      `an authorization lasts at most ${MAX_AUTHORIZATION_DAYS} days`,
    );
  if (on > today)
    add(
      "authorization-not-yet-valid",
      "authorization.authorizedOn",
      "the authorization starts in the future",
    );
  if (until <= today)
    add(
      "authorization-expired",
      "authorization.expiresOn",
      "the authorization has expired (UTC date)",
    );
}

interface Failure {
  code: RefusalCode;
  message: string;
}
type Resolver = (name: string) => Promise<Failure | undefined>;
interface Ctx {
  add: Add;
  resolver: Resolver;
  livePort: number;
  declared: ReadonlySet<number>;
}

function makeResolver(deps: DefenseDeps): Resolver {
  const cache = new Map<string, Promise<Failure | undefined>>();
  const timeout = deps.resolveTimeoutMs ?? 3000;
  const resolve = deps.resolve;
  return (name) => {
    if (!resolve)
      return Promise.resolve({
        code: "name-resolution-disabled",
        message: `${quote(redactSecretText(name))} is a name and resolution is off (--no-resolve); use a loopback address literal`,
      });
    let pending = cache.get(name);
    if (!pending) {
      pending = (async (): Promise<Failure | undefined> => {
        let addresses: unknown;
        try {
          addresses = await Promise.race([
            resolve(name),
            new Promise<never>((_, reject) => {
              const timer = setTimeout(
                () => reject(new Error("timeout")),
                timeout,
              );
              timer.unref();
            }),
          ]);
        } catch {
          return {
            code: "address-resolution-failed",
            message: `${quote(redactSecretText(name))} did not resolve`,
          };
        }
        if (!Array.isArray(addresses) || addresses.length === 0)
          return {
            code: "address-resolution-failed",
            message: `${quote(redactSecretText(name))} resolved to no address`,
          };
        const bad = addresses.filter(
          (address) =>
            typeof address !== "string" || !isLoopbackAddress(address),
        );
        return bad.length
          ? {
              code: "address-resolves-elsewhere",
              message: `${quote(redactSecretText(name))} resolves to ${bad.length} address(es) that are not canonical loopback`,
            }
          : undefined;
      })();
      cache.set(name, pending);
    }
    return pending;
  };
}

type PortRole = "target" | "declared";

async function checkEndpoint(
  field: string,
  parsed: ParsedEndpoint | { code: RefusalCode; detail: string },
  redirect: boolean,
  role: PortRole,
  ctx: Ctx,
): Promise<void> {
  const asRedirect = (code: RefusalCode) =>
    redirect && LEAVING.has(code) ? "redirect-leaves-loopback" : code;
  if ("code" in parsed) return ctx.add(parsed.code, field, parsed.detail);
  const { host, port } = parsed;
  if (host.kind !== "refused" && port === undefined)
    ctx.add("url-port-missing", field, "write the port explicitly");
  if (port !== undefined) {
    if (role === "target" ? port !== ctx.livePort : !ctx.declared.has(port))
      ctx.add(
        role === "target"
          ? "endpoint-port-not-target"
          : "endpoint-port-not-declared",
        field,
        role === "target"
          ? `the port is not the declared target's port ${ctx.livePort}`
          : "the port is not in the record's ports list",
      );
    if (REFUSED_PORTS.has(port))
      ctx.add("port-refused", field, "a management port is never allowed");
  }
  if (host.kind === "refused")
    return ctx.add(asRedirect(host.code), field, host.detail);
  if (host.kind === "name") {
    const failure = await ctx.resolver(host.name);
    if (failure) ctx.add(asRedirect(failure.code), field, failure.message);
  }
}

async function checkUrl(
  field: string,
  raw: string,
  redirect: boolean,
  role: PortRole,
  ctx: Ctx,
): Promise<void> {
  // A same-origin redirect stays on the host the request went to.
  if (redirect && raw.startsWith("/") && !/^\/[\\/]/.test(raw)) {
    if (/^\/[\x21-\x7e]*$/.test(raw) && !raw.includes("\\")) return;
    return ctx.add(
      "url-malformed",
      field,
      "a relative redirect is a plain path",
    );
  }
  if (redirect && !raw.includes("://"))
    return ctx.add(
      "redirect-not-absolute",
      field,
      "a redirect is an absolute loopback URL or a /path",
    );
  await checkEndpoint(field, parseUrl(raw, WEB), redirect, role, ctx);
}

interface Fixtures {
  root: string;
  rootReal: string;
  deps: DefenseDeps;
  /** Verdicts of mount trees already walked, by source. */
  walked: Map<string, Failure | undefined>;
}

/** Every entry below a mounted directory must be a plain file or directory. */
async function walkTree(
  dir: string,
  { deps }: Fixtures,
): Promise<Failure | undefined> {
  const p = pathFor(deps.platform);
  let seen = 0;
  const pending: [string, number][] = [[dir, 1]];
  while (pending.length) {
    const [current, depth] = pending.pop()!;
    if (depth > MAX_TREE_DEPTH)
      return {
        code: "mount-tree-too-large",
        message: `the mounted tree is deeper than ${MAX_TREE_DEPTH} levels`,
      };
    for (const entry of await deps.fs.list(current, MAX_TREE_ENTRIES)) {
      if (++seen > MAX_TREE_ENTRIES)
        return {
          code: "mount-tree-too-large",
          message: `the mounted tree has more than ${MAX_TREE_ENTRIES} entries`,
        };
      if (entry.kind === "symlink" || entry.kind === "other")
        return {
          code: "mount-descendant-refused",
          message: `a ${entry.kind === "symlink" ? "link" : "special file"} sits inside the mounted directory`,
        };
      if (entry.kind === "directory")
        pending.push([p.join(current, entry.name), depth + 1]);
    }
  }
  return undefined;
}

async function fixturePathProblem(
  source: string,
  fixtures: Fixtures,
): Promise<Failure | undefined> {
  const { root, rootReal, deps } = fixtures;
  const syntax = mountSourceProblem(source);
  if (syntax)
    return {
      code:
        syntax.kind === "outside"
          ? "mount-outside-fixtures"
          : "mount-source-invalid",
      message: syntax.detail,
    };
  const fixtureRoot = fixtureRootOf(source, deps.platform);
  if (!fixtureRoot)
    return {
      code: "mount-outside-fixtures",
      message: `not inside ${FIXTURE_ROOTS.join(", ")}`,
    };
  if (fixtures.walked.has(source)) return fixtures.walked.get(source);
  const p = pathFor(deps.platform);
  const segments = source.split("/");
  const full = p.join(root, ...segments);
  const info = await deps.fs.lstat(full);
  const verdict = await (async (): Promise<Failure | undefined> => {
    if (!info)
      return {
        code: "mount-source-missing",
        message: "the mount source does not exist",
      };
    if (info.kind === "other")
      return {
        code: "mount-source-special",
        message: "the mount source is a socket, pipe or device",
      };
    const real = normalizeReal(await deps.fs.realpath(full), deps.platform);
    const fixtureReal = p.join(rootReal, ...fixtureRoot.split("/"));
    if (!real || !isInside(fixtureReal, real, deps.platform))
      return {
        code: "mount-outside-fixtures",
        message: "the mount source resolves outside the fixture folders",
      };
    if (
      !samePath(real, p.join(rootReal, ...segments), deps.platform) ||
      info.kind === "symlink"
    )
      return {
        code: "mount-source-symlink",
        message: "a link on the mount source's path is refused",
      };
    return info.kind === "directory" ? walkTree(full, fixtures) : undefined;
  })();
  fixtures.walked.set(source, verdict);
  return verdict;
}

/** Loader, trust-store and search-path settings: never allowed, whatever the kind. */
const REFUSED_NAMES = new Set([
  "PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "BASH_ENV",
  "ENV",
  "CLASSPATH",
  "IFS",
  "SHELLOPTS",
]);
const REFUSED_NAME_PREFIX = /^(?:LD_|DYLD_)/;
/** Names that can carry a destination: the value must be a url or a host. */
const NETWORK_NAME = /HOST|ADDR|URL|URI|DSN|PROXY|ENDPOINT|SERVER|SOCK/i;
const NETWORK_NAMES = new Set([
  "PGHOST",
  "PGHOSTADDR",
  "PGSERVICE",
  "PGSERVICEFILE",
  "DATABASE_URL",
  "REDIS_URL",
  "MONGODB_URI",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

function splitPortName(name: string): string | undefined {
  if (name === "PGHOST" || name === "PGHOSTADDR") return "PGPORT";
  return /_(?:HOST|HOSTADDR|ADDR|SERVER)$/.test(name)
    ? name.replace(/_(?:HOST|HOSTADDR|ADDR|SERVER)$/, "_PORT")
    : undefined;
}

async function checkEnvironment(
  field: string,
  env: DefenseRecord["environment"][number],
  environment: DefenseRecord["environment"],
  fixtures: Fixtures,
  ctx: Ctx,
): Promise<void> {
  const where = `${field}.value`;
  const { add } = ctx;
  const upper = env.name.toUpperCase();
  if (hasSecretShape(env.value))
    return add(
      "environment-secret-shaped",
      where,
      "an environment value that looks like a key or token is refused",
    );
  if (REFUSED_NAMES.has(upper) || REFUSED_NAME_PREFIX.test(upper))
    return add(
      "environment-name-refused",
      `${field}.name`,
      "a loader, search-path or trust-store variable is never allowed",
    );
  const network = NETWORK_NAMES.has(upper) || NETWORK_NAME.test(upper);
  if (network && env.kind !== "url" && env.kind !== "host")
    return add(
      "environment-network-literal",
      `${field}.kind`,
      "a variable that can carry a destination must have kind url or host",
    );
  if (upper === "PGPORT" || /(?:^|_)PORT(?:_|$)/.test(upper)) {
    if (env.kind !== "literal" || !/^\d+$/.test(env.value))
      return add(
        "environment-outside-fixtures",
        where,
        "a port variable holds literal digits only",
      );
    if (!/^[1-9]\d{0,4}$/.test(env.value) || Number(env.value) > 65535)
      return add(
        "url-port-invalid",
        where,
        "a port is 1 to 65535 without leading zeros",
      );
    const port = Number(env.value);
    if (!ctx.declared.has(port))
      add(
        "endpoint-port-not-declared",
        where,
        "the port is not in the record's ports list",
      );
    if (REFUSED_PORTS.has(port))
      add("port-refused", where, "a management port is never allowed");
    const hosts = environment.filter(
      (entry) => splitPortName(entry.name) === upper,
    );
    // APP_PORT/PORT alone configure the declared application, not an implicit remote host.
    const application =
      (upper === "APP_PORT" || upper === "PORT") &&
      hosts.length === 0 &&
      port === ctx.livePort;
    if (
      !application &&
      (hosts.length === 0 ||
        hosts.some((entry) => entry.kind !== "host") ||
        new Set(hosts.map((entry) => entry.name)).size !== hosts.length)
    )
      add(
        "environment-outside-fixtures",
        where,
        "a split port needs an unambiguous matching loopback host setting",
      );
    return;
  }
  if (env.kind === "url")
    return checkUrl(where, env.value, false, "declared", ctx);
  if (env.kind === "host") {
    const bracketed = env.value.startsWith("[") && env.value.endsWith("]");
    const bare = bracketed ? env.value.slice(1, -1) : env.value;
    const host = classifyHost(bare, bracketed || bare.includes(":"));
    if (host.kind === "refused") return add(host.code, where, host.detail);
    if (host.kind === "name") {
      const failure = await ctx.resolver(host.name);
      if (failure) return add(failure.code, where, failure.message);
    }
    const portName = splitPortName(upper);
    const ports = environment.filter((entry) => entry.name === portName);
    if (ports.length !== 1 || ports[0]!.kind !== "literal")
      add(
        "environment-outside-fixtures",
        where,
        "a split host needs exactly one matching literal port setting",
      );
    return;
  }
  if (env.kind === "fixture-path") {
    const problem = await fixturePathProblem(env.value, fixtures);
    if (problem) add("environment-outside-fixtures", where, problem.message);
    return;
  }

  if (!/^[A-Za-z0-9_ -]{0,128}$/.test(env.value))
    return add(
      "environment-outside-fixtures",
      where,
      "a literal is plain words or digits; a path or address needs kind fixture-path, url or host",
    );
  if (/^\d{6,}$/.test(env.value) || /^0[xX][0-9a-fA-F]+$/.test(env.value))
    return add(
      "environment-outside-fixtures",
      where,
      "a long number can be an address in decimal or hex form",
    );
}
