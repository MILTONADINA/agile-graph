import type { DecisionRecord } from "@agile-graph/contracts";
import { z } from "zod";
import {
  evaluationDatasetSchema,
  evaluationProvenanceSchema,
  evaluateDecisions,
  labelSchema,
  type EvaluationDataset,
} from "./decisions.js";
import { MAX_ARRAY_ITEMS } from "./schema-bounds.js";

// The rule the imported evaluation rows use, so a draft or label that would
// fail the import (a provider-reported model name with a control character,
// say) is refused when it is exported or collected, not after labelling.
const label = labelSchema;
const evaluationProviders: readonly string[] = ["laya", "jev"];
const observationSchema = z
  .object({
    recordId: label,
    caseId: label,
    taskId: label,
    category: label,
    provider: z.enum(["laya", "jev"]),
    model: label,
    selected: label.nullable(),
    confidence: z.number().min(0).max(1).nullable(),
    candidates: z.array(label).max(MAX_ARRAY_ITEMS).min(1),
    observedAt: z.string().datetime(),
    stateHash: label,
  })
  .strict();
export const evaluationDraftSchema = z
  .object({
    version: z.literal("1.0.0"),
    datasetId: label,
    observations: z.array(observationSchema).max(MAX_ARRAY_ITEMS).min(1),
  })
  .strict();
export type EvaluationDraft = z.infer<typeof evaluationDraftSchema>;

/** Export observations only. There are intentionally no generated expected labels/outcomes. */
export function exportEvaluationDraft(
  records: DecisionRecord[],
  options: { datasetId: string; taskIds: Record<string, string> },
): EvaluationDraft {
  return evaluationDraftSchema.parse({
    version: "1.0.0",
    datasetId: options.datasetId,
    observations: records.map((record) => {
      const taskId = Object.hasOwn(options.taskIds, record.id)
        ? options.taskIds[record.id]
        : undefined;
      if (!taskId)
        throw new Error(
          `Assign an originating task to decision ${record.id} before evaluation export`,
        );
      // Promotion evidence and route identity accept only these two ids, so
      // an evaluation of another provider could never promote it.
      if (!evaluationProviders.includes(record.provider))
        throw new Error(
          `Decision ${record.id} comes from provider ${record.provider}; custom providers, hosted or local, are not yet supported in evaluation exports (only ${evaluationProviders.join(" and ")})`,
        );
      return {
        recordId: record.id,
        caseId: record.id,
        taskId,
        category: record.category,
        provider: record.provider,
        model: record.modelVersion,
        selected: record.selected,
        confidence: record.confidence,
        candidates: record.candidates,
        observedAt: record.createdAt,
        stateHash: record.evidence.stateHash,
      };
    }),
  });
}

export const evaluationLabelSchema = z
  .object({
    recordId: label,
    split: z.enum(["calibration", "held-out"]),
    expected: label,
    repositoryId: label,
    risk: label,
    labeler: label,
    labelEvidence: z.array(label).max(MAX_ARRAY_ITEMS).min(1),
    outcomeEvidence: z.array(label).max(MAX_ARRAY_ITEMS).min(1),
    baselineSuccess: z.boolean(),
    candidateSuccess: z.boolean(),
    policyViolation: z.boolean(),
    baselineCost: z.number().finite().nonnegative(),
    candidateCost: z.number().finite().nonnegative(),
  })
  .strict();
export type EvaluationLabel = z.infer<typeof evaluationLabelSchema>;

/** Join externally reviewed labels to immutable exported observations; incomplete data fails closed. */
export function importEvaluationLabels(input: {
  draft: EvaluationDraft;
  provenance: z.infer<typeof evaluationProvenanceSchema>;
  labels: EvaluationLabel[];
}): EvaluationDataset {
  const draft = evaluationDraftSchema.parse(input.draft),
    provenance = evaluationProvenanceSchema.parse(input.provenance);
  if (draft.datasetId !== provenance.datasetId)
    throw new Error("Evaluation dataset identities do not match");
  const labels = z
    .array(evaluationLabelSchema)
    .max(MAX_ARRAY_ITEMS)
    .min(1)
    .parse(input.labels);
  if (new Set(labels.map((item) => item.recordId)).size !== labels.length)
    throw new Error("A decision observation has duplicate labels");
  const observedIds = new Set(
    draft.observations.map((observation) => observation.recordId),
  );
  if (
    labels.length !== draft.observations.length ||
    labels.some((item) => !observedIds.has(item.recordId))
  )
    throw new Error(
      "Every observation needs exactly one explicit reviewed label",
    );
  const labelsById = new Map(labels.map((item) => [item.recordId, item]));
  const rows = draft.observations.map((observation) => {
    if (observation.confidence === null)
      throw new Error(
        "Missing confidence cannot be fabricated for evaluation; export a separate scorable subset",
      );
    const annotation = labelsById.get(observation.recordId)!;
    const { stateHash: _stateHash, ...observed } = observation;
    return { ...observed, confidence: observation.confidence, ...annotation };
  });
  const dataset = evaluationDatasetSchema.parse({
    version: "1.0.0",
    provenance,
    rows,
  });
  evaluateDecisions(dataset); // Check split leakage, duplicates, candidate validity, and repeated task cost consistency.
  return dataset;
}
