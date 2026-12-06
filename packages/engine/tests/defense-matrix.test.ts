import { afterEach, describe, expect, it } from "vitest";
import { mkdir, realpath, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { checkMatrix, MINIMUM_ROWS } from "../src/defense/matrix.js";
import { formatGate } from "../src/defense/cli.js";
import {
  cleanup,
  clone,
  deps,
  rcpt,
  receiptFiles,
  sha,
  toyRoot,
  validMatrix,
  writeFiles,
  type Json,
} from "./defense-gate-fixtures.js";

afterEach(cleanup);
const FILE = ".graph/defense/matrix.json";
const run = async (m: unknown, file?: string) =>
  checkMatrix(
    {
      root: await toyRoot({
        ...receiptFiles((m ?? {}) as Json),
        [file ?? FILE]: m,
      }),
      file,
    },
    deps(),
  );
const codes = (r: { reasons: { code: string }[] }) =>
  r.reasons.map((x) => x.code);

type Case = [string, (m: Json) => void, string?];
const row = (m: Json, id: string): Json =>
  m.rows.find((r: Json) => r.id === id);

const CASES: Case[] = [
  ["row-missing", (m) => void m.rows.pop(), "rows"],
  ["row-duplicate", (m) => void m.rows.push(clone(m.rows[0])), "rows[27].id"],
  [
    "row-no-control-or-open-item",
    (m) => {
      const r = row(m, "money-flows");
      r.control = "";
      r.missing = "";
      r.status = "open";
    },
    "rows[13]",
  ],
  [
    "covered-with-open-item",
    (m) => {
      row(m, "people").missing = "training";
    },
  ],
  [
    "evidence-missing",
    (m) => {
      row(m, "people").evidence = [];
    },
    "rows[23].evidence",
  ],
  [
    "evidence-unrelated",
    (m) => {
      row(m, "people").evidence[0].rows = ["money-flows"];
    },
  ],
  [
    "evidence-unrelated",
    (m) => {
      row(m, "people").evidence[0].rows = ["people", "no-such-row"];
    },
  ],
  [
    "evidence-not-successful",
    (m) => {
      row(m, "people").evidence[0].result = "fail";
    },
    "rows[23].evidence[0].result",
  ],
  [
    "evidence-not-successful",
    (m) => {
      row(m, "people").evidence[0].result = "unexecuted";
    },
  ],
  [
    "evidence-not-successful",
    (m) => {
      const e = row(m, "browser-app").evidence[0];
      e.exitCode = 1;
    },
  ],
  ...(["prove-receipt", "round-receipt"] as const).map((kind): Case => [
    "evidence-receipt-invalid",
    (m) => {
      const e = row(m, "people").evidence[0];
      e.kind = kind;
      e.ref = "not-a-receipt";
      delete e.test;
      delete e.exitCode;
    },
  ]),
  ...[
    "bad\u001b[31m name",
    "caf\u00e9",
    "line\nbreak",
    "x".repeat(200_000),
  ].map((name): Case => [
    name.length > 1000 ? "evidence-test-missing" : "non-ascii-value",
    (m) => {
      row(m, "browser-app").evidence[0].test = name;
    },
  ]),
  [
    "evidence-test-missing",
    (m) => {
      delete row(m, "browser-app").evidence[0].test;
    },
  ],
  [
    "evidence-hash-missing",
    (m) => {
      row(m, "people").evidence = [
        {
          kind: "config-export",
          ref: "export-1",
          rows: ["people"],
          result: "pass",
        },
      ];
    },
  ],
  [
    "evidence-rehearsal-unknown",
    (m) => {
      row(m, "people").evidence = [
        {
          kind: "rehearsal",
          ref: "wire-nothing",
          rows: ["people"],
          result: "pass",
        },
      ];
    },
  ],
  [
    "last-test-missing",
    (m) => {
      delete row(m, "people").lastTested;
    },
    "rows[23].lastTested",
  ],
  [
    "date-invalid",
    (m) => {
      row(m, "people").lastTested = "2026-02-30";
    },
  ],
  [
    "date-in-future",
    (m) => {
      row(m, "people").lastTested = "2027-01-01";
    },
  ],
  [
    "threat-surface-unknown",
    (m) => {
      m.threatModel.push({
        surface: "moon-base",
        stride: ["S"],
        analysis: "x",
      });
    },
    "threatModel[1].surface",
  ],
  [
    "advisory-missing",
    (m) => {
      m.advisory = [];
    },
  ],
  [
    "advisory-unmapped",
    (m) => {
      m.advisory[0].mapping = "maybe";
    },
    "advisory[0].mapping",
  ],
  [
    "advisory-unmapped",
    (m) => {
      delete m.advisory[0].ref;
    },
  ],
  [
    "tripwire-duplicate",
    (m) => {
      m.tripwires.push(clone(m.tripwires[0]));
    },
  ],
  [
    "tripwire-signal-missing",
    (m) => {
      m.tripwires = m.tripwires.filter(
        (t: Json) => t.signal !== "large-transfer",
      );
    },
    "tripwires",
  ],
  [
    "tripwire-incomplete",
    (m) => {
      delete m.tripwires[0].threshold;
    },
  ],
  [
    "tripwire-incomplete",
    (m) => {
      m.tripwires[0].alertDestination = "";
    },
  ],
  [
    "decoy-has-authority",
    (m) => {
      m.tripwires.at(-1).authority = "admin";
    },
  ],
  [
    "decoy-has-authority",
    (m) => {
      m.tripwires.at(-1).hostileOnTouch = false;
    },
  ],
  [
    "rehearsal-missing",
    (m) => {
      delete m.tripwires[0].rehearsal;
    },
    "tripwires[0].rehearsal",
  ],
  [
    "rehearsal-missing",
    (m) => {
      delete m.tripwires[1].rehearsal.alert;
    },
  ],
  [
    "incident-rehearsal-missing",
    (m) => {
      delete m.incidentRehearsal;
    },
  ],
  [
    "unknown-field",
    (m) => {
      m.rows[0].extra = 1;
    },
    "rows[0].?10",
  ],
  [
    "unknown-field",
    (m) => {
      m.surprise = 1;
    },
    "?7",
  ],
  [
    "version-unsupported",
    (m) => {
      m.schemaVersion = 2;
    },
  ],
  [
    "non-ascii-value",
    (m) => {
      m.rows[0].control = "contrôle";
    },
  ],
  [
    "too-many-entries",
    (m) => {
      m.advisory = Array.from({ length: 201 }, () => clone(m.advisory[0]));
    },
  ],
  [
    "too-many-entries",
    (m) => {
      m.rows = Array.from({ length: 101 }, (_, i) => ({
        ...clone(m.rows[0]),
        id: `r${i}`,
      }));
    },
  ],
  [
    "shape-invalid",
    (m) => {
      m.rows[0].stage = "someday";
    },
  ],
  [
    "shape-invalid",
    (m) => {
      m.rows[0].id = "Bad Id";
    },
  ],
  [
    "shape-invalid",
    (m) => {
      m.threatModel[0].stride = ["X"];
    },
  ],
];

describe("matrix authoritative receipts", () => {
  it.each([
    ["missing", "receipt-missing"],
    ["unreadable", "receipt-invalid"],
    ["json", "receipt-invalid"],
    ["unknown", "receipt-invalid"],
    ["duplicate", "receipt-invalid"],
    ["id", "receipt-invalid"],
    ["row", "receipt-wrong-row"],
    ["exit", "receipt-command-failed"],
    ["time", "receipt-invalid"],
    ["future", "receipt-invalid"],
    ["line", "receipt-invalid"],
    ["command", "receipt-invalid"],
    ["symlink", "receipt-invalid"],
    ["directory", "receipt-invalid"],
    ["oversize", "receipt-invalid"],
    ["reused", "receipt-reused"],
  ])("refuses %s recorded evidence", async (kind, code) => {
    const matrix = validMatrix();
    const files = receiptFiles(matrix);
    const name = `.graph/defense/receipts/${matrix.rows[0].evidence[0].ref}.json`;
    const record = files[name];
    const root = await toyRoot({ [FILE]: matrix, ...files });
    if (kind === "missing") await rm(path.join(root, name));
    else if (kind === "symlink" || kind === "directory") {
      await rm(path.join(root, name));
      if (kind === "directory") await mkdir(path.join(root, name));
      else await symlink(path.join(root, FILE), path.join(root, name));
    } else if (kind === "reused") {
      matrix.rows[2].evidence[0].ref = matrix.rows[0].evidence[0].ref;
      await writeFiles(root, { [FILE]: matrix });
    } else if (kind !== "unreadable") {
      if (kind === "id") record.id = rcpt(99);
      if (kind === "row") record.row = "other-row";
      if (kind === "exit") record.exitCode = 1;
      if (kind === "time") record.at = "2026-02-30T11:00:00Z";
      if (kind === "future") record.at = "2026-12-04T12:00:01Z";
      if (kind === "line") record.resultLine = " ";
      if (kind === "command") record.command = [];
      if (kind === "unknown") record[`ghp_${"a".repeat(24)}`] = 1;
      await writeFiles(root, {
        [name]:
          kind === "json"
            ? "{"
            : kind === "duplicate"
              ? JSON.stringify(record).replace(
                  '"id":',
                  '"id":"duplicate","id":',
                )
              : kind === "oversize"
                ? "x".repeat(65_537)
                : record,
      });
    }
    const d = deps();
    if (kind === "unreadable")
      d.fs = {
        ...d.fs,
        readText: async (file, ...args) => {
          if (file.endsWith(`${record.id}.json`)) throw new Error("unreadable");
          return deps().fs.readText(file, ...args);
        },
      };
    const result = await checkMatrix({ root }, d);
    expect(result.accepted).toBe(false);
    expect(codes(result)).toContain(code);
    for (const out of [JSON.stringify(result), formatGate(result)])
      expect(out).not.toContain(`ghp_${"a".repeat(24)}`);
  });

  it("refuses invented receipt IDs without recorded state", async () => {
    const result = await checkMatrix(
      { root: await toyRoot({ [FILE]: validMatrix() }) },
      deps(),
    );
    expect(result.accepted).toBe(false);
    expect(codes(result)).toContain("receipt-missing");
  });

  it.each([
    "absolute",
    "relative",
    "linked-store",
    "linked-parent",
    "outside-link",
  ])("handles a %s receipt directory safely", async (kind) => {
    const matrix = validMatrix();
    const root = await toyRoot({
      [FILE]: matrix,
      ...receiptFiles(matrix, "state/receipts"),
    });
    let receipts =
      kind === "absolute"
        ? await realpath(path.join(root, "state/receipts"))
        : "state/receipts";
    if (kind === "linked-store") {
      await symlink(
        path.join(root, "state/receipts"),
        path.join(root, "alias"),
        "junction",
      );
      receipts = "alias";
    }
    if (kind === "linked-parent") {
      await symlink(
        path.join(root, "state"),
        path.join(root, "alias"),
        "junction",
      );
      receipts = "alias/receipts";
    }
    if (kind === "outside-link") {
      const outside = await toyRoot(receiptFiles(matrix, "records"));
      const id = matrix.rows[0].evidence[0].ref;
      await rm(path.join(root, "state/receipts", `${id}.json`));
      await symlink(
        path.join(outside, "records", `${id}.json`),
        path.join(root, "state/receipts", `${id}.json`),
      );
    }
    const result = await checkMatrix({ root, receipts }, deps());
    expect(result.accepted).toBe(kind === "absolute" || kind === "relative");
    if (!result.accepted) expect(codes(result)).toContain("receipt-invalid");
  });

  it("checks receipts on open rows too", async () => {
    const matrix = validMatrix();
    matrix.rows[0].status = "open";
    const result = await checkMatrix(
      { root: await toyRoot({ [FILE]: matrix }) },
      deps(),
    );
    expect(codes(result)).toContain("receipt-missing");
  });
});

describe("defense check-matrix", () => {
  it("accepts a complete synthetic matrix, and says evidence is unverified", async () => {
    const result = await run(validMatrix());
    expect(result.reasons).toEqual([]);
    expect(result).toMatchObject({
      schemaVersion: 1,
      command: "defense check-matrix",
      accepted: true,
      decision: "accepted",
      evidence: "unverified",
    });
    expect(result.summary).toMatchObject({ rows: MINIMUM_ROWS.length });
  });

  it.each(CASES)("refuses with %s", async (code, mutate, field) => {
    const matrix = validMatrix();
    mutate(matrix);
    const result = await run(matrix);
    expect(result.accepted).toBe(false);
    expect(codes(result)).toContain(code);
    if (field)
      expect(result.reasons.find((r) => r.code === code)?.field).toBe(field);
  });

  it("names every missing minimum row", async () => {
    const matrix = validMatrix();
    matrix.rows = [];
    const result = await run(matrix);
    expect(result.reasons.filter((r) => r.code === "row-missing")).toHaveLength(
      MINIMUM_ROWS.length,
    );
    expect(result.truncated).toBe(false);
  });

  it("refuses a non-object, bad JSON, a duplicate key and a BOM", async () => {
    expect(codes(await run([]))).toContain("shape-invalid");
    expect(codes(await run(null))).toContain("shape-invalid");
    const root = await toyRoot({ [FILE]: "{not json" });
    expect(codes(await checkMatrix({ root }, deps()))).toEqual([
      "file-not-json",
    ]);
    const dup = await toyRoot({
      [FILE]: '{"schemaVersion":1,"schemaVersion":1}',
    });
    expect(codes(await checkMatrix({ root: dup }, deps()))).toEqual([
      "file-duplicate-key",
    ]);
    const bom = await toyRoot({
      [FILE]: `${String.fromCharCode(0xfeff)}${JSON.stringify(validMatrix())}`,
    });
    expect(codes(await checkMatrix({ root: bom }, deps()))).toEqual([
      "file-bom",
    ]);
  });

  it("bounds the file size and the reasons it lists", async () => {
    const big = await toyRoot({ [FILE]: `{"pad":"${"x".repeat(300_000)}"}` });
    expect(codes(await checkMatrix({ root: big }, deps()))).toEqual([
      "file-too-large",
    ]);
    const matrix = validMatrix();
    for (const r of matrix.rows) {
      r.extra = 1;
      r.extra2 = 1;
    }
    const result = await run(matrix);
    expect(result.reasons).toHaveLength(50);
    expect(result.truncated).toBe(true);
  });

  it("refuses a missing file, a bad path, a link and a directory", async () => {
    const root = await toyRoot();
    expect(codes(await checkMatrix({ root }, deps()))).toEqual([
      "file-missing",
    ]);
    for (const bad of ["../x.json", "/etc/passwd", "a//b.json", "a b.json", ""])
      expect(codes(await checkMatrix({ root, file: bad }, deps()))).toEqual([
        "file-path-invalid",
      ]);
    await writeFiles(root, { "real.json": validMatrix() });
    await symlink(path.join(root, "real.json"), path.join(root, "link.json"));
    expect(
      codes(await checkMatrix({ root, file: "link.json" }, deps())),
    ).toEqual(["file-symlink"]);
    await writeFiles(root, { "dir/x": "{}" });
    expect(codes(await checkMatrix({ root, file: "dir" }, deps()))).toEqual([
      "file-not-regular",
    ]);
  });

  it("accepts a rehearsal reference to a rehearsed tripwire", async () => {
    const matrix = validMatrix();
    row(matrix, "people").evidence = [
      {
        kind: "rehearsal",
        ref: "wire-request-burst",
        rows: ["people"],
        result: "pass",
      },
    ];
    row(matrix, "money-flows").evidence = [
      {
        kind: "config-export",
        ref: "export-1",
        rows: ["money-flows"],
        result: "pass",
        sha256: sha(7),
      },
    ];
    row(matrix, "money-flows").evidence.push({
      kind: "round-receipt",
      ref: rcpt(5),
      rows: ["money-flows", "people"],
      result: "pass",
    });
    expect((await run(matrix)).reasons).toEqual([]);
  });

  it("accepts a partial or open row that has an open item and no evidence", async () => {
    const matrix = validMatrix();
    const r = row(matrix, "native-apps");
    Object.assign(r, {
      status: "open",
      control: "",
      missing: "no pinning yet",
      evidence: [],
    });
    delete r.lastTested;
    expect((await run(matrix)).reasons).toEqual([]);
  });

  it("never echoes file contents in a reason", async () => {
    const matrix = validMatrix();
    matrix.rows[0].surprise = "SECRET-LOOKING-VALUE";
    matrix.SECRET_KEY_NAME = 1;
    const text = JSON.stringify(await run(matrix));
    expect(text).not.toContain("SECRET-LOOKING-VALUE");
  });

  it.each(["surface", "evidence-row", "encoded-surface", "missing-file"])(
    "redacts secret-shaped diagnostics in JSON and human output: %s",
    async (location) => {
      const token = ["ghp_", "a".repeat(24)].join("");
      const matrix = validMatrix();
      if (location === "surface") matrix.threatModel[0].surface = token;
      if (location === "encoded-surface")
        matrix.threatModel[0].surface = `%67${token.slice(1)}`;
      if (location === "evidence-row")
        matrix.rows[0].evidence[0].rows.push(token);
      const result =
        location === "missing-file"
          ? await checkMatrix(
              { root: await toyRoot(), file: `${token}.json` },
              deps(),
            )
          : await run(matrix);
      expect(result.accepted).toBe(false);
      for (const output of [JSON.stringify(result), formatGate(result)]) {
        expect(output).not.toContain(token);
        expect(output).not.toContain(token.slice(0, 20));
        expect(output).not.toContain(`%67${token.slice(1)}`);
      }
    },
  );
});
