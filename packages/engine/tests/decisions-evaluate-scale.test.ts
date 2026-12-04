import { expect, it } from "vitest";
import { evaluateDecisions, type EvaluationRow } from "../src/decisions.js";

it("groups many evaluation groups in linear time", () => {
  const rows: EvaluationRow[] = Array.from({ length: 40000 }, (_, i) => ({
    split: "calibration" as const,
    category: `category-${i}`,
    provider: "laya" as const,
    model: "pinned-test-model",
    selected: "a",
    expected: "a",
    confidence: 0.9,
    caseId: `case-${i}`,
    taskId: `task-${i}`,
    baselineSuccess: true,
    candidateSuccess: true,
    baselineCost: 1,
    candidateCost: 1,
    policyViolation: false,
  }));
  const started = Date.now();
  const { reports } = evaluateDecisions(rows);
  expect(reports).toHaveLength(40000);
  expect(Date.now() - started).toBeLessThan(5000);
}, 120000);
