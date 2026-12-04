import { describe, expect, it } from "vitest";
import type { ExecutionStep } from "@agile-graph/contracts";
import { writeScope } from "../src/execution/dag.js";

const step = (id: string): ExecutionStep => ({
  id,
  kind: "worker",
  objective: "x",
  dependsOn: [],
  providerId: "local",
});

describe("writeScope with inherited object keys as step IDs", () => {
  it.each(["constructor", "toString", "valueOf", "hasOwnProperty"])(
    "treats step %s with no supplied scope as unrestricted",
    (id) => {
      expect(writeScope(step(id), {})).toBeUndefined();
    },
  );
});
