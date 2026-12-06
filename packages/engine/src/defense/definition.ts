import { decodeStable, productionWord } from "./production.js";

/** Why a target is refused. The set is stable: scripts may match on it. */
export type RefusalCode =
  | "internal-error"
  | "project-config-unreadable"
  | "target-id-invalid"
  | "target-not-declared"
  | "definition-missing"
  | "definition-symlink"
  | "definition-not-regular-file"
  | "definition-outside-project"
  | "definition-too-large"
  | "definition-unreadable"
  | "definition-not-json"
  | "definition-duplicate-key"
  | "definition-invalid"
  | "definition-version-unsupported"
  | "unknown-field"
  | "non-ascii-value"
  | "target-id-mismatch"
  | "authorization-missing"
  | "authorization-mismatch"
  | "authorization-invalid"
  | "authorization-not-yet-valid"
  | "authorization-expired"
  | "authorization-window-too-long"
  | "namespace-not-loopback-only"
  | "synthetic-data-not-declared"
  | "production-looking"
  | "url-malformed"
  | "url-userinfo"
  | "url-scheme-not-allowed"
  | "url-port-invalid"
  | "host-empty"
  | "host-trailing-dot"
  | "host-zone-id"
  | "host-ipv4-noncanonical"
  | "host-ipv4-mapped"
  | "host-ipv6-noncanonical"
  | "host-ipv6-unbracketed"
  | "host-unspecified"
  | "host-link-local"
  | "host-private"
  | "host-not-loopback"
  | "host-invalid-name"
  | "host-not-localhost"
  | "address-resolves-elsewhere"
  | "address-resolution-failed"
  | "redirect-leaves-loopback"
  | "redirect-not-absolute"
  | "mount-outside-fixtures"
  | "mount-source-invalid"
  | "mount-source-missing"
  | "mount-source-symlink"
  | "mount-target-invalid"
  | "environment-outside-fixtures"
  | "environment-secret-shaped"
  | "environment-duplicate"
  | "environment-name-refused"
  | "environment-network-literal"
  | "definition-changed"
  | "definition-bom"
  | "port-not-declared"
  | "port-refused"
  | "endpoint-port-not-target"
  | "endpoint-port-not-declared"
  | "url-port-missing"
  | "url-encoding-ambiguous"
  | "database-url-invalid"
  | "mount-source-special"
  | "mount-descendant-refused"
  | "mount-tree-too-large"
  | "name-resolution-disabled";

export interface Reason {
  code: RefusalCode;
  /** Where in the record, such as `urls[0]` or `mounts[1].source`. */
  field: string;
  message: string;
}

export type EnvironmentKind = "literal" | "url" | "fixture-path" | "host";
export interface DefenseRecord {
  schemaVersion: 1;
  targetId: string;
  namespace: "loopback-only";
  authorization: {
    authorizedBy: string;
    authorizedOn: string;
    expiresOn: string;
  };
  data: { synthetic: true };
  ports: number[];
  urls: string[];
  redirects: string[];
  databases: string[];
  credentialIssuers: string[];
  mounts: { source: string; target: string; readOnly?: boolean }[];
  environment: { name: string; kind: EnvironmentKind; value: string }[];
}

export const MAX_REASONS = 50;
const MAX_LIST = 20;
const MAX_ENV = 50;
const MAX_TEXT = 256;
const MAX_URL = 2048;

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A value as a short, safe quotation for a message. */
export function quote(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return JSON.stringify((text ?? "").slice(0, 80));
}

/** Validates the record's shape. Returns the record only when no reason was added. */
export function readRecord(
  value: unknown,
  add: (code: RefusalCode, field: string, message: string) => void,
): DefenseRecord | undefined {
  const before = { count: 0 };
  const fail: typeof add = (code, field, message) => {
    before.count++;
    add(code, field, message);
  };
  if (!isObject(value)) {
    fail("definition-invalid", "", "the record must be a JSON object");
    return undefined;
  }
  const known = (obj: Obj, keys: readonly string[], field: string) => {
    let index = 0;
    for (const key of Object.keys(obj)) {
      index++;
      if (!keys.includes(key))
        fail(
          "unknown-field",
          field ? `${field}.?${index}` : `?${index}`,
          `unknown field at position ${index}; its name is not shown`,
        );
    }
  };
  const text = (
    obj: Obj,
    key: string,
    field: string,
    max = MAX_TEXT,
    code: RefusalCode = "definition-invalid",
  ): string | undefined => {
    const item = obj[key];
    const where = field ? `${field}.${key}` : key;
    if (typeof item !== "string" || item === "" || item.length > max) {
      fail(
        code,
        where,
        `${where} must be a non-empty string of at most ${max} characters`,
      );
      return undefined;
    }
    if (!/^[\x20-\x7e]+$/.test(item)) {
      fail("non-ascii-value", where, `${where} must be printable ASCII`);
      return undefined;
    }
    return item;
  };
  const list = (
    key: string,
    max: number,
    each: (item: unknown, field: string) => void,
  ) => {
    const item = value[key];
    if (!Array.isArray(item) || item.length > max) {
      fail(
        "definition-invalid",
        key,
        `${key} must be a list of at most ${max} entries`,
      );
      return;
    }
    item.forEach((entry, index) => each(entry, `${key}[${index}]`));
  };
  const strings = (key: string, max: number) =>
    list(key, max, (entry, field) => {
      if (typeof entry !== "string" || entry === "" || entry.length > MAX_URL)
        fail(
          "definition-invalid",
          field,
          `${field} must be a non-empty string`,
        );
      else if (!/^[\x20-\x7e]+$/.test(entry))
        fail("non-ascii-value", field, `${field} must be printable ASCII`);
    });

  known(
    value,
    [
      "schemaVersion",
      "targetId",
      "namespace",
      "authorization",
      "data",
      "ports",
      "urls",
      "redirects",
      "databases",
      "credentialIssuers",
      "mounts",
      "environment",
    ],
    "",
  );
  if (value.schemaVersion !== 1)
    fail(
      "definition-version-unsupported",
      "schemaVersion",
      "schemaVersion must be 1",
    );
  text(value, "targetId", "");
  if (value.namespace !== "loopback-only")
    fail(
      "namespace-not-loopback-only",
      "namespace",
      'namespace must be "loopback-only"',
    );

  const auth = value.authorization;
  if (!isObject(auth))
    fail(
      "authorization-missing",
      "authorization",
      "the record carries no written authorization",
    );
  else {
    known(auth, ["authorizedBy", "authorizedOn", "expiresOn"], "authorization");
    for (const key of ["authorizedBy", "authorizedOn", "expiresOn"])
      text(auth, key, "authorization", MAX_TEXT, "authorization-missing");
  }

  const data = value.data;
  if (!isObject(data) || data.synthetic !== true)
    fail(
      "synthetic-data-not-declared",
      "data.synthetic",
      "data.synthetic must be true",
    );
  else known(data, ["synthetic"], "data");

  list("ports", 10, (entry, field) => {
    if (
      !Number.isInteger(entry) ||
      (entry as number) < 1024 ||
      (entry as number) > 65535
    )
      fail(
        "definition-invalid",
        field,
        `${field} must be a port from 1024 to 65535`,
      );
  });
  if (Array.isArray(value.ports) && value.ports.length === 0)
    fail(
      "definition-invalid",
      "ports",
      "ports must list at least the target's port",
    );
  strings("urls", MAX_LIST);
  if (Array.isArray(value.urls) && value.urls.length === 0)
    fail("definition-invalid", "urls", "urls must name at least one URL");
  strings("redirects", MAX_LIST);
  strings("databases", MAX_LIST);
  strings("credentialIssuers", MAX_LIST);
  list("mounts", MAX_LIST, (entry, field) => {
    if (!isObject(entry))
      return fail("definition-invalid", field, `${field} must be an object`);
    known(entry, ["source", "target", "readOnly"], field);
    text(entry, "source", field, MAX_TEXT);
    text(entry, "target", field, MAX_TEXT);
    if ("readOnly" in entry && typeof entry.readOnly !== "boolean")
      fail(
        "definition-invalid",
        `${field}.readOnly`,
        "readOnly must be true or false",
      );
  });
  list("environment", MAX_ENV, (entry, field) => {
    if (!isObject(entry))
      return fail("definition-invalid", field, `${field} must be an object`);
    known(entry, ["name", "kind", "value"], field);
    text(entry, "name", field, 64);
    if (
      !["literal", "url", "fixture-path", "host"].includes(String(entry.kind))
    )
      fail(
        "definition-invalid",
        `${field}.kind`,
        "kind must be literal, url, host or fixture-path",
      );
    if (typeof entry.value !== "string" || entry.value.length > MAX_URL)
      fail("definition-invalid", `${field}.value`, "value must be a string");
    else if (!/^[\x20-\x7e]*$/.test(entry.value))
      fail(
        "non-ascii-value",
        `${field}.value`,
        "value must be printable ASCII",
      );
  });
  return before.count === 0 ? (value as unknown as DefenseRecord) : undefined;
}

/** Every string a record carries, with its field, for the production check. */
export function recordStrings(
  record: DefenseRecord,
): [string, string, boolean?][] {
  const out: [string, string, boolean?][] = [["targetId", record.targetId]];
  out.push(["authorization.authorizedBy", record.authorization.authorizedBy]);
  for (const key of [
    "urls",
    "redirects",
    "databases",
    "credentialIssuers",
  ] as const)
    record[key].forEach((item, i) => out.push([`${key}[${i}]`, item, true]));
  record.mounts.forEach((mount, i) => {
    out.push([`mounts[${i}].source`, mount.source]);
    out.push([`mounts[${i}].target`, mount.target]);
  });
  record.environment.forEach((env, i) => {
    out.push([`environment[${i}].name`, env.name]);
    out.push([`environment[${i}].value`, env.value, env.kind === "url"]);
  });
  return out;
}

export function productionReasons(
  strings: readonly [string, string, boolean?][],
): Reason[] {
  return strings.flatMap(([field, text, isUrl]): Reason[] => {
    // Only URL text is percent-decoded; elsewhere a % is just a refused character.
    const decoded = isUrl ? decodeStable(text) : text;
    if (decoded === undefined)
      return [
        {
          code: "url-encoding-ambiguous" as const,
          field,
          message: `${field} has percent-escapes that do not decode cleanly in three rounds`,
        },
      ];
    if (
      !/^[\x20-\x7e]*$/.test(decoded.normalize("NFKC")) ||
      !/^[\x20-\x7e]*$/.test(decoded)
    )
      return [
        {
          code: "non-ascii-value" as const,
          field,
          message: `${field} decodes to characters outside printable ASCII`,
        },
      ];
    const word = productionWord(text) ?? productionWord(decoded);
    return word
      ? [
          {
            code: "production-looking" as const,
            field,
            message: `${field} contains the word ${quote(word)}, which marks production`,
          },
        ]
      : [];
  });
}
