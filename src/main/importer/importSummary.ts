import type { ImportQualityReport } from "./quality";
import type { ArchitectureSynthesisStatus } from "./mapper";

export type ImportSummarySections = {
  correctionsAndSafeguards: string[];
  limitations: string[];
  rejectedReviewSuggestions: string[];
  informationalNotes: string[];
};

export type ImportAccuracyEstimate = {
  score: number;
  label: "High" | "Good" | "Moderate" | "Limited";
  explanation: string;
  recommendation: string;
  factors: Array<{ label: string; value: string }>;
};

export type ImportProviderCallSummary = {
  /** Every architecture and review invocation, including retries. */
  total: number;
  /** Architecture generation, organization, lens repair, and finalization calls. */
  architecture: number;
  /** Every review invocation, including retry attempts. */
  review: number;
  /** Post-import runtime-profile reconciliation invocations. */
  runtimeSetup: number;
  /** Review invocations after the first attempt for a partition. */
  retries: number;
  /** Provider invocations that threw, timed out, or were aborted before a response. */
  failed: number;
  /** Responses or edit batches rejected by deterministic review validation. */
  rejected: number;
};

type ArchitectureProviderCall = { status: "succeeded" | "failed" };

function normalizedMessage(message: string): string {
  return message.trim().replace(/\s+/g, " ");
}

function semanticKey(message: string): string {
  const normalized = normalizedMessage(message).toLowerCase();
  const parserFallback = normalized.match(/^(\d+) source files? .*(?:native parser|structural fallback)/);
  if (parserFallback) return `parser-fallback:${parserFallback[1]}`;
  if (/review questions? remains? unresolved/.test(normalized)) return "review-unresolved-summary";
  return normalized.replace(/[.;]+$/g, "");
}

function dedupeMessages(messages: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of messages) {
    const message = normalizedMessage(candidate);
    if (!message) continue;
    const key = semanticKey(message);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(message);
  }
  return result;
}

function isNoIssueReviewNote(message: string): boolean {
  return [
    /no source(?:-supplied)? evidence suggests? (?:a )?missing/i,
    /no (?:conceptual step|code subject|structural change|graph change).*(?:missing|required|needed)/i,
    /existing (?:inferred )?(?:edges|relationships|nodes).*(?:suffice|are sufficient)/i,
    /(?:flow|lens|graph).*(?:is|was) (?:already )?(?:truthful|coherent|complete).*(?:no|without) (?:missing|changes?)/i
  ].some((pattern) => pattern.test(message));
}

function isSafeguard(message: string): boolean {
  return [
    /(?:provider|model).*(?:was|were )?rejected.*(?:deterministic|canonical|retained|regress)/i,
    /(?:proposal|response|hierarchy|organization|merge).*(?:was|were )?rejected.*(?:retained|regress|contract)/i,
    /regressed? (?:deterministic )?architecture contracts?.*(?:retained|without regenerating)/i,
    /provider hierarchy could not be projected safely.*(?:retained|deterministic hierarchy)/i
  ].some((pattern) => pattern.test(message));
}

function userFacingSafeguard(message: string): string {
  const reframedClaims = message.match(/semantic truth safeguards reframed (\d+) (?:unsupported )?provider-authored (?:lens )?claims?/i);
  if (reframedClaims) {
    const count = Number(reframedClaims[1]);
    return `Removed or softened ${count} graph claim${count === 1 ? "" : "s"} that the source code did not prove.`;
  }
  if (/data lens was scoped to runtime state because no concrete durable persistence sink was observed/i.test(message)) {
    return "Kept the data flow focused on in-memory state because no database or durable storage was found in the repository.";
  }
  if (/provider hierarchy (?:was rejected|could not be projected safely)/i.test(message)) {
    return "Replaced an unsafe model-generated structure with ArchiCode's validated structure while retaining the content that passed verification.";
  }
  return message;
}

function isReviewSelectionNote(message: string): boolean {
  return /(?:anomaly-driven )?review selected \d+\/\d+ (?:possible )?partitions/i.test(message);
}

function isAggregateUnresolvedSummary(message: string): boolean {
  return /\d+ review questions? remains? unresolved and (?:was|were) not converted into graph truth/i.test(message);
}

function isInformationalReviewNote(message: string): boolean {
  return isReviewSelectionNote(message)
    || /built-in dev(?:elopment)? server|dev server middleware/i.test(message)
    || /left as a documented anomaly/i.test(message);
}

function isRejectedReviewSuggestion(message: string): boolean {
  return [
    /provider review could not produce a valid safe patch/i,
    /citation path was not included in raw source supplied/i,
    /cannot be corrected with (?:the )?available edit operations/i,
    /cannot add .* because .* edit envelope/i,
    /not directly visible in the supplied source excerpt/i,
    /cannot be verified from the provided evidence alone/i,
    /listed as canonical subjects.*(?:review unit|partition)/i
  ].some((pattern) => pattern.test(message));
}

/**
 * Turns importer diagnostics into user-facing categories. Review observations
 * that explicitly report "nothing is missing" are omitted: they are successful
 * checks, not limitations the user needs to investigate.
 */
export function buildImportSummarySections(input: {
  safeguards?: string[];
  degraded: string[];
  qualityWarnings?: string[];
  review?: {
    limitations: string[];
    unresolved: string[];
    rejectedBatchReasons?: Array<{ unitId: string; attempt: number; reasons: string[] }>;
  };
}): ImportSummarySections {
  const rawSafeguards = dedupeMessages(input.safeguards ?? []);
  const sections: ImportSummarySections = {
    correctionsAndSafeguards: rawSafeguards.map(userFacingSafeguard),
    limitations: [],
    rejectedReviewSuggestions: dedupeMessages((input.review?.rejectedBatchReasons ?? []).map((rejection) =>
      `${rejection.unitId}, attempt ${rejection.attempt}: ${rejection.reasons.join(" ")}`)),
    informationalNotes: []
  };
  const safeguardKeys = new Set(rawSafeguards.map(semanticKey));
  const messages = dedupeMessages([
    ...input.degraded,
    ...(input.qualityWarnings ?? []),
    ...(input.review?.limitations ?? []),
    ...(input.review?.unresolved ?? [])
  ]);

  for (const message of messages) {
    if (safeguardKeys.has(semanticKey(message))) continue;
    if (isNoIssueReviewNote(message) || isAggregateUnresolvedSummary(message)) continue;
    if (isSafeguard(message)) sections.correctionsAndSafeguards.push(userFacingSafeguard(message));
    else if (isRejectedReviewSuggestion(message)) sections.rejectedReviewSuggestions.push(message);
    else if (isInformationalReviewNote(message)) sections.informationalNotes.push(message);
    else sections.limitations.push(message);
  }

  return sections;
}

/** Counts only unresolved review concerns that still merit user attention. */
export function countActionableReviewConcerns(unresolved: string[]): number {
  return dedupeMessages(unresolved).filter((message) =>
    !isNoIssueReviewNote(message)
    && !isInformationalReviewNote(message)
    && !isAggregateUnresolvedSummary(message)
  ).length;
}

/**
 * A budget-limited review and retained analysis notes are expected and do not
 * make a usable generated map a partial import. Only unrecovered errors, failed
 * graph writes, or a failed reviewer require an attention state.
 */
export function importSummaryStatus(input: {
  errors: string[];
  operationsFailed: number;
  reviewStatus?: "running" | "complete" | "partial" | "failed";
  architectureSynthesisStatus?: ArchitectureSynthesisStatus | "not-requested";
  limitations: string[];
}): "complete" | "partial" {
  return input.errors.length > 0
    || input.operationsFailed > 0
    || input.reviewStatus === "failed"
    || input.architectureSynthesisStatus === "recovered"
    || input.architectureSynthesisStatus === "topology-fallback"
    ? "partial"
    : "complete";
}

function unitInterval(value: number | undefined, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value as number));
}

/**
 * Produces one user-facing map-quality score. Flow-local advisories are averaged
 * instead of accumulated globally, while the existing global review contributes
 * a bounded cross-flow consistency signal. Evidence and completed review work
 * support the score without imposing arbitrary review-effort ceilings.
 */
export function estimateImportAccuracy(input: {
  quality?: ImportQualityReport;
  resolutionRate: number;
  reviewEffort: "light" | "balanced" | "deep" | "ultra";
  architectureSynthesisStatus?: ArchitectureSynthesisStatus | "not-requested";
  review?: {
    reviewedUnits: number;
    selectedUnits: number;
    possibleUnits: number;
    status: "running" | "complete" | "partial" | "failed";
    /** Material consistency findings from the existing audit-only global review. */
    globalConsistencyFindings?: string[];
  };
  operationsApplied: number;
  operationsFailed: number;
}): ImportAccuracyEstimate {
  const quality = input.quality;
  const flowAssessments = quality?.flowQuality ?? [];
  const flowCoherence = unitInterval(
    flowAssessments.length
      ? flowAssessments.reduce((sum, flow) => sum + flow.score, 0) / (flowAssessments.length * 100)
      : (quality?.humanUsefulnessScore ?? 50) / 100
  );
  const globalFindings = input.review?.globalConsistencyFindings;
  const materialGlobalFindings = globalFindings === undefined
    ? undefined
    : dedupeMessages(globalFindings).length;
  const crossFlowConsistency = materialGlobalFindings === undefined
    ? flowCoherence
    : Math.max(0.6, 1 - (materialGlobalFindings * 0.1));
  const evidenceSignals = [
    unitInterval(quality?.sourceCoverage, 0.5),
    unitInterval(quality?.parserCoverage, 0.5),
    unitInterval(input.resolutionRate),
    unitInterval(quality?.typedEdgeRate, 0.5),
    unitInterval(quality?.entrypointCoverage, 0.5),
    unitInterval((quality?.architectureFitnessScore ?? 50) / 100)
  ];
  const evidenceConfidence = evidenceSignals.reduce((sum, value) => sum + value, 0) / evidenceSignals.length;
  const reviewCompletion = input.review
    ? unitInterval(input.review.reviewedUnits / Math.max(1, input.review.selectedUnits))
    : 0;
  const reviewDepth = { light: 0.85, balanced: 0.9, deep: 0.95, ultra: 1 }[input.reviewEffort];
  const reviewSignal = reviewCompletion * reviewDepth;
  const rawScore = 100 * (
    (0.6 * flowCoherence)
    + (0.2 * crossFlowConsistency)
    + (0.15 * evidenceConfidence)
    + (0.05 * reviewSignal)
  );
  const synthesisStatus = input.architectureSynthesisStatus ?? "complete";
  const synthesisCeiling = synthesisStatus === "topology-fallback"
    ? 55
    : synthesisStatus === "recovered"
      ? 55
      : 100;
  const hasBlockingQualityFailure = input.operationsFailed > 0
    || (quality?.architectureCriticalIssues ?? 0) > 0
    || flowAssessments.some((flow) => flow.status === "fail")
    || input.review?.status === "failed";
  const qualityCeiling = hasBlockingQualityFailure ? 59 : 100;
  const score = Math.max(0, Math.min(synthesisCeiling, qualityCeiling, Math.round(rawScore)));
  const label: ImportAccuracyEstimate["label"] = score >= 90
    ? "High"
    : score >= 75
      ? "Good"
      : score >= 60
        ? "Moderate"
        : "Limited";
  return {
    score,
    label,
    explanation: synthesisStatus === "topology-fallback"
      ? "Architecture synthesis did not complete. This score describes deterministic repository topology, not a completed system-design map."
      : synthesisStatus === "recovered"
        ? "This map came from a legacy degraded recovery path that is no longer used. Its quality score is intentionally limited."
        : "One map-quality score combining flow coherence, cross-flow consistency, repository evidence, and the completed review. It is not a guarantee.",
    recommendation: synthesisStatus === "topology-fallback"
      ? "Rerun architecture synthesis before relying on this map as a system-design explanation."
      : synthesisStatus === "recovered"
        ? "Rerun the import with the current fail-loud pipeline before relying on this map."
        : label === "High"
      ? "Suitable for architecture exploration and planning; still verify production-critical decisions against source."
      : label === "Good"
        ? "Suitable for architecture exploration; verify critical implementation details against source."
        : label === "Moderate"
          ? "Review the specifically flagged flows before relying on the map for implementation decisions."
          : "Resolve the reported graph-quality problems before relying on this map.",
    factors: [
      { label: "Flow coherence", value: `${Math.round(flowCoherence * 100)}%` },
      {
        label: "Cross-flow consistency",
        value: materialGlobalFindings === undefined
          ? `${Math.round(crossFlowConsistency * 100)}% · not separately audited`
          : `${Math.round(crossFlowConsistency * 100)}% · ${materialGlobalFindings} material finding${materialGlobalFindings === 1 ? "" : "s"}`
      },
      { label: "Evidence confidence", value: `${Math.round(evidenceConfidence * 100)}%` },
      { label: "Review completion", value: input.review ? `${input.review.reviewedUnits}/${input.review.selectedUnits} · ${input.reviewEffort}` : "Not run" },
      {
        label: "Architecture synthesis",
        value: synthesisStatus === "topology-fallback"
          ? "Code-topology fallback"
          : synthesisStatus === "recovered"
            ? "Recovered"
            : synthesisStatus === "not-requested"
              ? "Not requested"
              : "Complete"
      }
    ]
  };
}

export function summarizeImportProviderCalls(input: {
  architectureCalls?: ArchitectureProviderCall[];
  review?: {
    unitResults: Array<{ providerAttempts: number }>;
    rejectedBatches: number;
    failedProviderAttempts: number;
  };
  runtimeSetup?: { total: number; retries: number; failed: number; rejected: number };
}): ImportProviderCallSummary {
  const architectureCalls = input.architectureCalls ?? [];
  const reviewAttempts = input.review?.unitResults.reduce((sum, unit) => sum + unit.providerAttempts, 0) ?? 0;
  const retries = input.review?.unitResults.reduce((sum, unit) => sum + Math.max(0, unit.providerAttempts - 1), 0) ?? 0;
  const failedArchitectureCalls = architectureCalls.filter((call) => call.status === "failed").length;
  const failedReviewCalls = input.review?.failedProviderAttempts ?? 0;
  const runtimeSetup = input.runtimeSetup ?? { total: 0, retries: 0, failed: 0, rejected: 0 };
  return {
    total: architectureCalls.length + reviewAttempts + runtimeSetup.total,
    architecture: architectureCalls.length,
    review: reviewAttempts,
    runtimeSetup: runtimeSetup.total,
    retries: retries + runtimeSetup.retries,
    failed: failedArchitectureCalls + failedReviewCalls + runtimeSetup.failed,
    rejected: (input.review?.rejectedBatches ?? 0) + runtimeSetup.rejected
  };
}
