import { describe, expect, it } from "vitest";
import {
  classifyHost,
  isLoopbackAddress,
  parseIpv6,
} from "../src/defense/address.js";
import { parseHostPort, parseUrl } from "../src/defense/url.js";
import { productionWord } from "../src/defense/production.js";
import { parseStrictJson } from "../src/defense/json-strict.js";

const code = (host: string, bracketed = false) => {
  const verdict = classifyHost(host, bracketed);
  return verdict.kind === "refused" ? verdict.code : verdict.kind;
};

describe("host classification", () => {
  it("accepts canonical loopback literals and localhost names", () => {
    expect(code("127.0.0.1")).toBe("loopback-ip");
    expect(code("127.255.255.254")).toBe("loopback-ip");
    expect(code("::1", true)).toBe("loopback-ip");
    expect(code("localhost")).toBe("name");
    expect(code("api.shop.localhost")).toBe("name");
  });

  it.each([
    ["2130706433", "host-ipv4-noncanonical"],
    ["0x7f000001", "host-ipv4-noncanonical"],
    ["0x7f.0.0.1", "host-ipv4-noncanonical"],
    ["0177.0.0.1", "host-ipv4-noncanonical"],
    ["127.1", "host-ipv4-noncanonical"],
    ["127.0.1", "host-ipv4-noncanonical"],
    ["127.000.000.001", "host-ipv4-noncanonical"],
    ["127.0.0.256", "host-ipv4-noncanonical"],
    ["0.0.0.0", "host-unspecified"],
    ["169.254.169.254", "host-link-local"],
    ["10.0.0.1", "host-private"],
    ["172.16.0.1", "host-private"],
    ["172.31.255.255", "host-private"],
    ["192.168.1.1", "host-private"],
    ["100.64.0.1", "host-private"],
    ["8.8.8.8", "host-not-loopback"],
    ["172.32.0.1", "host-not-loopback"],
    ["localhost.", "host-trailing-dot"],
    ["127.0.0.1.", "host-trailing-dot"],
    ["", "host-empty"],
    ["Localhost", "host-invalid-name"],
    ["local%68ost", "host-zone-id"],
    ["xn--localhost", "host-invalid-name"],
    ["a.xn--b.localhost", "host-invalid-name"],
    ["localhost.example", "host-not-localhost"],
    ["notlocalhost", "host-not-localhost"],
    ["evil-localhost.com", "host-not-localhost"],
    ["a..localhost", "host-invalid-name"],
    ["-a.localhost", "host-invalid-name"],
    ["loсalhost", "host-invalid-name"],
    ["::1", "host-ipv6-unbracketed"],
  ])("refuses the host %j as %s", (host, expected) => {
    expect(code(host)).toBe(expected);
  });

  it.each([
    ["0:0:0:0:0:0:0:1", "host-ipv6-noncanonical"],
    ["::0001", "host-ipv6-noncanonical"],
    ["::ffff:127.0.0.1", "host-ipv4-mapped"],
    ["::ffff:7f00:1", "host-ipv4-mapped"],
    ["::ffff:8.8.8.8", "host-ipv4-mapped"],
    ["0:0:0:0:0:ffff:808:808", "host-ipv4-mapped"],
    ["::1%lo0", "host-zone-id"],
    ["fe80::1%eth0", "host-zone-id"],
    ["fe80::1", "host-link-local"],
    ["fd00::1", "host-private"],
    ["::", "host-unspecified"],
    ["2001:db8::1", "host-not-loopback"],
    ["::127.0.0.1", "host-not-loopback"],
    ["1::2::3", "host-ipv6-noncanonical"],
    ["gggg::1", "host-ipv6-noncanonical"],
  ])("refuses the bracketed host [%s] as %s", (host, expected) => {
    expect(code(host, true)).toBe(expected);
  });

  it("reads every spelling of an IPv6 address the same way", () => {
    expect(parseIpv6("::1")).toEqual(parseIpv6("0:0:0:0:0:0:0:1"));
    expect(parseIpv6("::ffff:1.2.3.4")?.slice(10)).toEqual([
      255, 255, 1, 2, 3, 4,
    ]);
    expect(parseIpv6("1:2:3:4:5:6:7:8:9")).toBeUndefined();
  });

  it("accepts only canonical loopback addresses from a resolver", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    for (const bad of [
      "8.8.8.8",
      "0.0.0.0",
      "::ffff:127.0.0.1",
      "0:0:0:0:0:0:0:1",
      "localhost",
      "127.1",
      "",
    ])
      expect(isLoopbackAddress(bad)).toBe(false);
  });
});

describe("URL and database address reading", () => {
  const verdict = (raw: string) => {
    const parsed = parseUrl(raw, ["http", "https"]);
    if ("code" in parsed) return parsed.code;
    return parsed.host.kind === "refused" ? parsed.host.code : parsed.host.kind;
  };

  it("reads the authority from the raw text without normalising it", () => {
    expect(verdict("http://127.0.0.1:3000/x?y#z")).toBe("loopback-ip");
    expect(verdict("https://[::1]:8443/")).toBe("loopback-ip");
    expect(verdict("http://app.localhost/")).toBe("name");
    expect(verdict("http://0x7f.1/")).toBe("host-ipv4-noncanonical");
    expect(verdict("http://2130706433/")).toBe("host-ipv4-noncanonical");
    expect(verdict("http://127.0.0.1.:3000/")).toBe("host-trailing-dot");
  });

  it.each([
    ["http://user@localhost/", "url-userinfo"],
    ["http://localhost:3000@evil.example/", "url-userinfo"],
    ["http://:pw@localhost/", "url-userinfo"],
    ["http://localhost\\@evil.example/", "url-malformed"],
    ["http://localhost /", "url-malformed"],
    ["http://localhost\n/", "url-malformed"],
    ["//localhost/", "url-malformed"],
    ["localhost:3000", "url-malformed"],
    ["file:///etc/passwd", "url-scheme-not-allowed"],
    ["ftp://localhost/", "url-scheme-not-allowed"],
    ["http://localhost:0/", "url-port-invalid"],
    ["http://localhost:65536/", "url-port-invalid"],
    ["http://localhost:03000/", "url-port-invalid"],
    ["http://localhost:/", "url-port-invalid"],
    ["http://[::1/", "url-malformed"],
    ["http://[::1]x/", "url-malformed"],
    ["http://[fe80::1%25eth0]/", "host-zone-id"],
    ["", "url-malformed"],
  ])("refuses the URL %j as %s", (raw, expected) => {
    expect(verdict(raw)).toBe(expected);
  });

  it("reads database addresses as host:port", () => {
    const ok = parseHostPort("localhost:5432");
    expect("code" in ok).toBe(false);
    expect(parseHostPort("localhost")).toMatchObject({
      code: "url-port-invalid",
    });
    expect(parseHostPort("a@localhost:1")).toMatchObject({
      code: "url-userinfo",
    });
    expect(parseHostPort("localhost:1/db")).toMatchObject({
      code: "url-malformed",
    });
    expect(parseHostPort("::1")).toMatchObject({ code: "url-port-invalid" });
    expect(parseHostPort("[::1]:5432")).toMatchObject({
      port: 5432,
      host: { kind: "loopback-ip" },
    });
  });
});

describe("production words", () => {
  it.each([
    "prod",
    "my-prod-db",
    "production",
    "Production_DB",
    "db.live.local",
    "live",
    "appLive",
    "APILive",
    "prod2",
    "x/prod/y",
    "PROD",
  ])("finds a production word in %j", (text) =>
    expect(productionWord(text)).toBeDefined(),
  );
  it.each([
    "olive",
    "product",
    "products",
    "alive",
    "deliver",
    "prodigy",
    "lively",
    "toy-shop",
    "fixtures/data",
    "reproduction",
  ])("does not flag %j", (text) =>
    expect(productionWord(text)).toBeUndefined(),
  );
});

describe("strict JSON", () => {
  it("accepts valid JSON and refuses repeated keys at any depth", () => {
    expect(
      parseStrictJson('{"a":1,"b":{"a":2},"c":[{"a":1},{"a":2}]}'),
    ).toMatchObject({ ok: true });
    expect(parseStrictJson('{"a":1,"a":2}')).toMatchObject({
      ok: false,
      code: "duplicate-key",
      key: "a",
    });
    expect(parseStrictJson('{"a":{"b":1,"b":2}}')).toMatchObject({
      code: "duplicate-key",
      key: "b",
    });
    expect(parseStrictJson('{"a":1,"\\u0061":2}')).toMatchObject({
      code: "duplicate-key",
    });
    expect(parseStrictJson('{"s":"a\\"b","a":1,"a":2}')).toMatchObject({
      code: "duplicate-key",
    });
    expect(parseStrictJson("{")).toMatchObject({ ok: false, code: "not-json" });
    expect(parseStrictJson("﻿{}")).toMatchObject({
      ok: false,
      code: "not-json",
    });
  });
});
