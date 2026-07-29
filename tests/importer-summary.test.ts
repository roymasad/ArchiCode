import { describe, expect, it } from "vitest";
import { buildImportSummarySections, countActionableReviewConcerns, estimateImportAccuracy, importSummaryStatus, summarizeImportProviderCalls } from "../src/main/importer/importSummary";
import type { ImportQualityReport } from "../src/main/importer/quality";

describe("import completion summary", () => {
  it("deduplicates and separates safeguards, genuine limitations, rejected suggestions, and notes", () => {
    const sections = buildImportSummarySections({
      safeguards: ["Semantic truth safeguards reframed 2 unsupported provider-authored claims."],
      degraded: [
        "3 source files use languages without a native parser; hierarchy and generic literals are covered structurally, while symbol and call fidelity is lower.",
        "The provider hierarchy could not be projected safely, so ArchiCode retained its valid project content and deterministic hierarchy without another full response.",
        "Anomaly-driven review selected 5/21 possible partitions; deterministic architecture contracts protect unselected areas.",
        "6 review questions remain unresolved and were not converted into graph truth."
      ],
      qualityWarnings: [
        "3 source files use structural fallback because no native parser is available."
      ],
      review: {
        limitations: [
          "Anomaly-driven review selected 5/21 possible partitions; deterministic architecture contracts protect unselected areas.",
          "6 review questions remain unresolved and were not converted into graph truth."
        ],
        unresolved: [
          "evidence-1: The evidence flow does not contain nodes for Components and Src, which are listed as canonical subjects, but cannot be corrected with the available edit operations for this review unit.",
          "product-part-1: Feedback parsing is not directly visible in the supplied source excerpt; it cannot be verified from the provided evidence alone.",
          "runtime-part-1: The /__open-in-editor request targets Vite's built-in dev server middleware and was left as a documented anomaly.",
          "runtime-part-1: Edge verification remains unresolved despite clear source evidence. This is likely a false negative in the static resolver.",
          "journey-part-1: No source-supplied evidence suggests a missing conceptual step or code subject. The existing inferred edges suffice.",
          "global-consistency: provider review could not produce a valid safe patch (Citation path was not included in raw source supplied to this review partition.)"
        ],
        rejectedBatchReasons: [{
          unitId: "data-part-1",
          attempt: 2,
          reasons: ["The proposed patch left the data lineage disconnected."]
        }]
      }
    });

    expect(sections.correctionsAndSafeguards).toHaveLength(2);
    expect(sections.correctionsAndSafeguards.join(" ")).toContain("source code did not prove");
    expect(sections.correctionsAndSafeguards.join(" ")).toContain("validated structure");
    expect(sections.limitations).toEqual([
      "3 source files use languages without a native parser; hierarchy and generic literals are covered structurally, while symbol and call fidelity is lower.",
      "runtime-part-1: Edge verification remains unresolved despite clear source evidence. This is likely a false negative in the static resolver."
    ]);
    expect(sections.rejectedReviewSuggestions).toHaveLength(4);
    expect(sections.rejectedReviewSuggestions.join(" ")).toContain("data-part-1, attempt 2");
    expect(sections.informationalNotes).toHaveLength(2);
    expect(Object.values(sections).flat().join(" ")).not.toContain("No source-supplied evidence suggests");
    expect(countActionableReviewConcerns([
      "evidence-1: cannot be corrected with the available edit operations for this review unit.",
      "runtime-part-1: The request targets Vite's built-in dev server middleware and was left as a documented anomaly.",
      "journey-part-1: No source-supplied evidence suggests a missing conceptual step. Existing edges suffice.",
      "global: provider review could not produce a valid safe patch."
    ])).toBe(2);
  });

  it("counts architecture, review, retry, failed, rejected, and runtime-setup calls separately", () => {
    const summary = summarizeImportProviderCalls({
      architectureCalls: [
        { status: "succeeded" },
        { status: "failed" },
        { status: "succeeded" }
      ],
      review: {
        unitResults: [{ providerAttempts: 1 }, { providerAttempts: 2 }, { providerAttempts: 2 }],
        failedProviderAttempts: 1,
        rejectedBatches: 3
      },
      runtimeSetup: { total: 2, retries: 1, failed: 0, rejected: 1 }
    });

    expect(summary).toEqual({
      total: 10,
      architecture: 3,
      review: 5,
      runtimeSetup: 2,
      retries: 3,
      failed: 2,
      rejected: 4
    });
  });

  it("scores map quality from flow coherence, cross-flow consistency, evidence, and completed review", () => {
    const flowScores = [90, 100, 90, 90, 90, 100, 90, 90, 100];
    const quality: ImportQualityReport = {
      sourceCoverage: 0.91,
      uniqueClusterIds: true,
      typedEdgeRate: 0.95,
      entrypointCoverage: 1,
      parserCoverage: 1,
      structuralFallbackFiles: 3,
      projectionCount: 9,
      perspectiveCoverage: [
        { id: "system", subjects: 3, relations: 2, confidence: "high" as const },
        { id: "functional", subjects: 5, relations: 4, confidence: "medium" as const },
        { id: "code", subjects: 6, relations: 5, confidence: "high" as const }
      ],
      cycleCount: 0,
      architectureFitnessScore: 91,
      architectureCriticalIssues: 0,
      // This legacy aggregate used to turn six harmless canvas-size advisories into
      // a misleading 59% ceiling. Per-flow coherence now supplies that signal.
      humanUsefulnessScore: 52,
      humanUsefulnessIssues: ["Several individually coherent flows are larger than seven nodes."],
      flowQuality: flowScores.map((score, index) => ({
        flowId: `flow-${index}`,
        flowName: `Flow ${index}`,
        perspective: "codebase-structure",
        question: "Does this flow form a coherent explanation?",
        status: score === 100 ? "pass" : "warning",
        score,
        issues: score === 100 ? [] : ["Canvas is larger than the compact presentation guideline."]
      })),
      warnings: []
    };
    const common = {
      quality,
      resolutionRate: 0.9,
      review: {
        reviewedUnits: 6,
        selectedUnits: 6,
        possibleUnits: 18,
        status: "complete" as const,
        globalConsistencyFindings: [
          "A runtime subject changes identity across two flows.",
          "Two perspectives duplicate the same explanation.",
          "One finding points at an unrelated subject.",
          "A cross-flow narrative ends without its runtime target."
        ]
      },
      operationsApplied: 120,
      operationsFailed: 0
    };
    const balanced = estimateImportAccuracy({ ...common, reviewEffort: "balanced" });
    const cleanAudit = estimateImportAccuracy({
      ...common,
      reviewEffort: "balanced",
      review: { ...common.review, globalConsistencyFindings: [] }
    });
    const recovered = estimateImportAccuracy({ ...common, reviewEffort: "deep", architectureSynthesisStatus: "recovered" });
    const topologyFallback = estimateImportAccuracy({ ...common, reviewEffort: "deep", architectureSynthesisStatus: "topology-fallback" });

    expect(balanced).toMatchObject({ score: 87, label: "Good" });
    expect(cleanAudit).toMatchObject({ score: 95, label: "High" });
    expect(balanced.score).toBeGreaterThan(59);
    expect(recovered).toMatchObject({ score: 55, label: "Limited" });
    expect(recovered.explanation).toContain("legacy degraded recovery");
    expect(topologyFallback).toMatchObject({ score: 55, label: "Limited" });
    expect(topologyFallback.explanation).toContain("not a completed system-design map");
    expect(topologyFallback.recommendation).toContain("Rerun architecture synthesis");
    expect(topologyFallback.factors).toContainEqual({ label: "Architecture synthesis", value: "Code-topology fallback" });
    expect(balanced.explanation).toContain("One map-quality score");
    expect(balanced.recommendation).toContain("verify critical implementation details");
    expect(balanced.factors).toContainEqual({ label: "Flow coherence", value: "93%" });
    expect(balanced.factors).toContainEqual({ label: "Cross-flow consistency", value: "60% · 4 material findings" });
    expect(balanced.factors).not.toContainEqual(expect.objectContaining({ label: "Review depth ceiling" }));
  });

  it("hard-caps a map only when a genuine blocking quality failure remains", () => {
    const quality: ImportQualityReport = {
      sourceCoverage: 1,
      uniqueClusterIds: true,
      typedEdgeRate: 1,
      entrypointCoverage: 1,
      parserCoverage: 1,
      structuralFallbackFiles: 0,
      projectionCount: 1,
      perspectiveCoverage: [],
      cycleCount: 0,
      architectureFitnessScore: 100,
      architectureCriticalIssues: 0,
      humanUsefulnessScore: 100,
      humanUsefulnessIssues: [],
      flowQuality: [{
        flowId: "runtime",
        flowName: "Runtime",
        perspective: "runtime-integrations",
        question: "Does runtime form a coherent execution path?",
        status: "fail",
        score: 70,
        issues: ["The execution path is disconnected."]
      }],
      warnings: []
    };

    const estimate = estimateImportAccuracy({
      quality,
      resolutionRate: 1,
      reviewEffort: "balanced",
      review: {
        reviewedUnits: 1,
        selectedUnits: 1,
        possibleUnits: 1,
        status: "complete",
        globalConsistencyFindings: []
      },
      operationsApplied: 20,
      operationsFailed: 0
    });

    expect(estimate).toMatchObject({ score: 59, label: "Limited" });
  });

  it("reserves the attention state for unrecovered failures", () => {
    expect(importSummaryStatus({
      errors: [],
      operationsFailed: 0,
      reviewStatus: "partial",
      limitations: []
    })).toBe("complete");
    expect(importSummaryStatus({
      errors: [],
      operationsFailed: 0,
      reviewStatus: "partial",
      limitations: ["One concrete source limitation remains."]
    })).toBe("complete");
    expect(importSummaryStatus({
      errors: ["Runtime target reconciliation failed."],
      operationsFailed: 0,
      reviewStatus: "complete",
      limitations: []
    })).toBe("partial");
    expect(importSummaryStatus({
      errors: [],
      operationsFailed: 1,
      reviewStatus: "complete",
      limitations: []
    })).toBe("partial");
    expect(importSummaryStatus({
      errors: [],
      operationsFailed: 0,
      reviewStatus: "failed",
      limitations: []
    })).toBe("partial");
  });
});
