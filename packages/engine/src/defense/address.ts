/**
 * Host and address rules for the defense check. Everything here is pure text
 * analysis: nothing resolves a name or opens a connection. A spelling that
 * another parser could read as a different address is refused, not
 * normalised, because the check must agree with every parser that will see
 * the same text.
 */
export type HostRefusalCode =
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
  | "host-not-localhost";

export type HostVerdict =
  | { kind: "loopback-ip"; address: string }
  | { kind: "name"; name: string }
  | { kind: "refused"; code: HostRefusalCode; detail: string };

const refuse = (code: HostRefusalCode, detail: string): HostVerdict => ({
  kind: "refused",
  code,
  detail,
});

/** Dotted-quad with no leading zeros and each part 0 to 255, or undefined. */
export function parseIpv4(text: string): number[] | undefined {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(text))
    return undefined;
  const parts = text.split(".").map(Number);
  return parts.every((part) => part <= 255) ? parts : undefined;
}

/** The 16 bytes of an IPv6 address in any valid spelling, or undefined. */
export function parseIpv6(text: string): number[] | undefined {
  if (!/^[0-9a-fA-F:.]+$/.test(text) || text.length > 45) return undefined;
  let groupsText = text;
  let embedded: number[] | undefined;
  const lastColon = text.lastIndexOf(":");
  const last = text.slice(lastColon + 1);
  if (last.includes(".")) {
    embedded = parseIpv4(last);
    if (!embedded) return undefined;
    groupsText = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = groupsText.split("::");
  if (halves.length > 2) return undefined;
  const side = (half: string | undefined) => (half ? half.split(":") : []);
  const left = side(halves[0]);
  const right = side(halves[1]);
  const written = left.length + right.length;
  if (halves.length === 1 ? written !== 8 : written > 7) return undefined;
  const groups = [
    ...left,
    ...(halves.length === 2 ? Array(8 - written).fill("0") : []),
    ...right,
  ];
  if (!groups.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group)))
    return undefined;
  const words = groups.map((group) => parseInt(group, 16));
  const bytes = words.flatMap((word) => [word >> 8, word & 255]);
  if (embedded) bytes.splice(12, 4, ...embedded);
  return bytes;
}

function classifyIpv4(bytes: number[], text: string): HostVerdict {
  const [a, b] = bytes as [number, number];
  if (a === 127) return { kind: "loopback-ip", address: text };
  if (a === 0) return refuse("host-unspecified", "0.0.0.0/8 is not loopback");
  if (a === 169 && b === 254)
    return refuse("host-link-local", "169.254.0.0/16 is link-local");
  if (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  )
    return refuse("host-private", "a private address range is not loopback");
  return refuse("host-not-loopback", "the address is not in 127.0.0.0/8");
}

function classifyIpv6(inner: string): HostVerdict {
  if (inner.includes("%"))
    return refuse("host-zone-id", "an IPv6 zone id names a local interface");
  const bytes = parseIpv6(inner);
  if (!bytes)
    return refuse("host-ipv6-noncanonical", "not a valid IPv6 address");
  if (
    bytes.slice(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 255 &&
    bytes[11] === 255
  )
    return refuse(
      "host-ipv4-mapped",
      "an IPv4-mapped IPv6 address is read differently by other parsers",
    );
  if (bytes.every((byte) => byte === 0))
    return refuse("host-unspecified", "the unspecified address :: is refused");
  const isLoopback =
    bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  if (isLoopback)
    return inner === "::1"
      ? { kind: "loopback-ip", address: "::1" }
      : refuse("host-ipv6-noncanonical", "write the loopback address as ::1");
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80)
    return refuse("host-link-local", "fe80::/10 is link-local");
  if ((bytes[0]! & 0xfe) === 0xfc)
    return refuse("host-private", "fc00::/7 is a private range");
  return refuse("host-not-loopback", "the address is not ::1");
}

const NUMERIC_LOOKING =
  /^(?:0[xX][0-9a-fA-F]*|[0-9]+)(?:\.(?:0[xX][0-9a-fA-F]*|[0-9]+))*$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Classifies the host part of an authority. `bracketed` says the text sat
 * inside `[...]`. Only a canonical loopback literal, `localhost` or a
 * `.localhost` name passes; a name still has to be resolved by the caller.
 */
export function classifyHost(host: string, bracketed: boolean): HostVerdict {
  if (host === "") return refuse("host-empty", "the host is empty");
  if (bracketed) return classifyIpv6(host);
  if (host.includes(":"))
    return refuse("host-ipv6-unbracketed", "an IPv6 host needs brackets");
  if (host.includes("%"))
    return refuse("host-zone-id", "percent-encoding or a zone id in a host");
  if (host.endsWith("."))
    return refuse(
      "host-trailing-dot",
      "a trailing dot makes the name absolute and is read differently",
    );
  if (!/^[A-Za-z0-9.-]+$/.test(host))
    return refuse("host-invalid-name", "the host has unsupported characters");
  if (NUMERIC_LOOKING.test(host)) {
    const bytes = parseIpv4(host);
    return bytes
      ? classifyIpv4(bytes, host)
      : refuse(
          "host-ipv4-noncanonical",
          "decimal, octal, hex or short IPv4 forms are read differently by other parsers",
        );
  }
  if (host !== host.toLowerCase() || host.length > 253)
    return refuse("host-invalid-name", "a host name must be lowercase");
  const labels = host.split(".");
  if (!labels.every((label) => LABEL.test(label) && !label.startsWith("xn--")))
    return refuse("host-invalid-name", "the host is not a plain ASCII name");
  return host === "localhost" || host.endsWith(".localhost")
    ? { kind: "name", name: host }
    : refuse(
        "host-not-localhost",
        "only localhost and .localhost names are allowed",
      );
}

/** Whether a resolver answer is a canonical loopback address. */
export function isLoopbackAddress(address: string): boolean {
  const verdict = address.includes(":")
    ? classifyIpv6(address)
    : (() => {
        const bytes = parseIpv4(address);
        return bytes ? classifyIpv4(bytes, address) : undefined;
      })();
  return verdict?.kind === "loopback-ip";
}
