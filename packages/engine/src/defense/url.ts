import { classifyHost, type HostVerdict } from "./address.js";
import { redactSecretText } from "./redaction.js";

/** The parts of an authority-bearing URL or host:port the check needs. */
export interface ParsedEndpoint {
  scheme: string | undefined;
  host: HostVerdict;
  port: number | undefined;
}
export type EndpointRefusal = {
  code:
    | "url-malformed"
    | "url-userinfo"
    | "url-scheme-not-allowed"
    | "url-port-invalid"
    | "url-port-missing"
    | "database-url-invalid";
  detail: string;
};

const MAX_URL = 2048;

function splitAuthority(
  authority: string,
): { host: string; bracketed: boolean; port: string | undefined } | undefined {
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) return undefined;
    const rest = authority.slice(close + 1);
    if (rest !== "" && !rest.startsWith(":")) return undefined;
    return {
      host: authority.slice(1, close),
      bracketed: true,
      port: rest === "" ? undefined : rest.slice(1),
    };
  }
  const colon = authority.indexOf(":");
  // A second colon would be an unbracketed IPv6 host; classifyHost refuses it.
  if (colon < 0 || authority.indexOf(":", colon + 1) >= 0)
    return { host: authority, bracketed: false, port: undefined };
  return {
    host: authority.slice(0, colon),
    bracketed: false,
    port: authority.slice(colon + 1),
  };
}

function endpointFrom(
  authority: string,
  scheme: string | undefined,
): ParsedEndpoint | EndpointRefusal {
  if (authority.includes("@"))
    return {
      code: "url-userinfo",
      detail: "userinfo before the host is read differently by other parsers",
    };
  const parts = splitAuthority(authority);
  if (!parts)
    return { code: "url-malformed", detail: "the authority is malformed" };
  let port: number | undefined;
  if (parts.port !== undefined) {
    if (!/^[1-9]\d{0,4}$/.test(parts.port) || Number(parts.port) > 65535)
      return {
        code: "url-port-invalid",
        detail: "a port is 1 to 65535 without leading zeros",
      };
    port = Number(parts.port);
  }
  return { scheme, host: classifyHost(parts.host, parts.bracketed), port };
}

function plainText(text: string): boolean {
  return (
    text.length > 0 && text.length <= MAX_URL && /^[\x21-\x7e]+$/.test(text)
  );
}

/**
 * Reads `scheme://authority/...` without the WHATWG normalisation, which
 * would turn `0x7f.1` into 127.0.0.1 and hide the spelling.
 */
export function parseUrl(
  raw: string,
  schemes: readonly string[],
): ParsedEndpoint | EndpointRefusal {
  if (!plainText(raw) || raw.includes("\\"))
    return {
      code: "url-malformed",
      detail:
        "empty, too long, or has spaces, control characters or backslashes",
    };
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(?:[/?#].*)?$/.exec(
    raw,
  );
  if (!match)
    return { code: "url-malformed", detail: "not a scheme://host URL" };
  const scheme = match[1]!.toLowerCase();
  if (!schemes.includes(scheme))
    return {
      code: "url-scheme-not-allowed",
      detail: `the scheme ${redactSecretText(match[1]!)} is not allowed here`,
    };
  return endpointFrom(match[2]!, scheme);
}

/**
 * A database URL is only `scheme://host:port` or `scheme://host:port/name`.
 * A query string, fragment, extra path, comma list, unix-socket path or
 * percent-escape could redirect the driver, so each is refused.
 */
export function parseDatabaseUrl(
  raw: string,
  schemes: readonly string[],
): ParsedEndpoint | EndpointRefusal {
  const invalid = (detail: string): EndpointRefusal => ({
    code: "database-url-invalid",
    detail,
  });
  if (!plainText(raw) || raw.includes("%"))
    return invalid("no percent-escapes, spaces or control characters");
  const match =
    /^([a-z][a-z0-9+.-]*):\/\/([^/?#,]*)(?:\/([A-Za-z0-9_-]{1,63}))?$/.exec(
      raw,
    );
  if (!match)
    return invalid(
      "only scheme://host:port or scheme://host:port/name: no query, fragment, extra path or host list",
    );
  if (!schemes.includes(match[1]!))
    return {
      code: "url-scheme-not-allowed",
      detail: `the scheme ${redactSecretText(match[1]!)} is not allowed here`,
    };
  const parsed = endpointFrom(match[2]!, match[1]);
  return "code" in parsed || parsed.port !== undefined
    ? parsed
    : { code: "url-port-missing", detail: "write the port explicitly" };
}

/** Reads a bare `host:port` database address. */
export function parseHostPort(raw: string): ParsedEndpoint | EndpointRefusal {
  if (!plainText(raw) || /[\\/?#%,]/.test(raw))
    return { code: "url-malformed", detail: "not a plain host:port address" };
  const parsed = endpointFrom(raw, undefined);
  if ("code" in parsed) return parsed;
  return parsed.port === undefined
    ? { code: "url-port-invalid", detail: "a database address needs a port" }
    : parsed;
}
