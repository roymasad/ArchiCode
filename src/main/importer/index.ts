import path from "node:path";
import { codebaseReviewPartitionBudget } from "../../shared/schema";
import { redactSensitiveText } from "../../shared/redaction";
import { buildModuleGraph } from "./aggregate";
import { buildContentInventory, type ContentInventory } from "./inventory";
import { prepareModuleGraphForEmission } from "./emit";
import { emitArchitectureAtlasOperations, type ReturnTypeOfArchitectureAtlas } from "./atlas";
import { buildFileDependencyGraph } from "./fileGraph";
import { parseFiles } from "./parsers";
import { scanRepository } from "./scanner";
import { CodebaseImportCancelledError, type ArchitectureLensPlan, type CodebaseImportInput, type CodebaseImportOutcome, type CodebaseImportPhaseTiming, type FileDependencyGraph, type ImportAnnotations, type ModuleGraph, type ParsedFile } from "./types";
import { hierarchyTitleCollisions, requestCompiledLensRepairs, requestDerivedEdgeLabels, requestHierarchicalAnnotations, requestImportAnnotations, type ArchitectureSynthesisStatus, type ImportArchitectureValidationDiagnostics } from "./mapper";
import { enforceSemanticTruthOnAtlasOperations, semanticTruthSafeguardsForOperations, type LensCompilationDiagnostics } from "./lensFlows";
import { evaluateImportQuality } from "./quality";
import { indexSemanticCode, semanticLinksForDocuments } from "../semanticIndex";
import { addHighConfidenceRuntimeEdges } from "./runtimeEdges";
import { buildCodeKnowledgeSnapshot, writeCodeKnowledgeSnapshot } from "./knowledgeSnapshot";
import { rememberGraphEvidenceForFlows } from "../storage/graphEvidenceLocalState";
import { reviewArchitectureAtlasOperations, validateReviewedOperations, type ImportReviewLedger } from "./reviewer";
import { projectStatePath, writeJson } from "../storage/persistence";
import { createImportSourceReader } from "./sourceCache";
import { assertHumanFlowQuality, compareHumanFlowBlockingQuality, enforceFinalImportQuality, evaluateHumanFlowQuality } from "./finalQuality";
import { semanticLensIdForPerspective } from "./semanticRoles";
import {
  checkpointReached,
  IMPORTER_VERSION,
  importSettingsFingerprint,
  readCompatibleImportCheckpoint,
  repositoryContentFingerprint,
  writeImportCheckpoint,
  type ArchitectureProviderCallRecord,
  type ImportCheckpointStage
} from "./importCheckpoint";

const PROVIDER_RESPONSE_PREVIEW_CHARS = 8_000;

function providerResponsePreview(response: string): { text: string; truncated: boolean; redacted: boolean } {
  const safe = redactSensitiveText(response);
  if (safe.text.length <= PROVIDER_RESPONSE_PREVIEW_CHARS) {
    return { text: safe.text, truncated: false, redacted: safe.redacted };
  }
  const half = Math.floor(PROVIDER_RESPONSE_PREVIEW_CHARS / 2);
  return {
    text: `${safe.text.slice(0, half)}\n\n… ${safe.text.length - (half * 2)} characters omitted …\n\n${safe.text.slice(-half)}`,
    truncated: true,
    redacted: safe.redacted
  };
}

export async function runCodebaseImport(input: CodebaseImportInput): Promise<CodebaseImportOutcome> {
  const importStartedAtMs = Date.now();
  const importStartedAt = new Date(importStartedAtMs).toISOString();
  const importRunId = `import-${importStartedAt.replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
  const deadlineMs = input.deadlineMs;
  const shouldCancel = (): boolean => Boolean(input.signal?.aborted || input.shouldCancel?.());
  const assertNotCancelled = (): void => {
    if (shouldCancel()) throw new CodebaseImportCancelledError();
  };
  const degraded: string[] = [];
  const progressSink = input.onProgress ?? (() => undefined);
  const phaseTimings: CodebaseImportPhaseTiming[] = [];
  const architectureProviderCalls: ArchitectureProviderCallRecord[] = [];
  let architectureProviderSequence = 0;
  let activePhase: { phase: CodebaseImportPhaseTiming["phase"]; label: string; startedAt: string; startedAtMs: number } | undefined;
  const emitProgress = (progress: Parameters<NonNullable<CodebaseImportInput["onProgress"]>>[0]): void => {
    const now = Date.now();
    if (!activePhase || activePhase.phase !== progress.phase) {
      if (activePhase) phaseTimings.push({
        phase: activePhase.phase,
        label: activePhase.label,
        startedAt: activePhase.startedAt,
        completedAt: new Date(now).toISOString(),
        durationMs: now - activePhase.startedAtMs
      });
      activePhase = { phase: progress.phase, label: progress.label, startedAt: new Date(now).toISOString(), startedAtMs: now };
    } else {
      activePhase.label = progress.label;
    }
    progressSink(progress);
  };

  emitProgress({ phase: "scan", label: "Scanning repository files" });
  const scan = input.analysisSeed?.scan ?? await scanRepository(input.projectRoot, {
    onProgress: (scanned) => emitProgress({ phase: "scan", label: "Scanning repository files", itemsDone: scanned }),
    deadlineMs,
    shouldCancel
  });
  if (scan.truncated) throw new Error("Repository scanning hit its size or time limit. No partial graph was generated.");
  const structuralFallbackFiles = scan.stats.structuralFallbackFiles ?? 0;
  const structuralFallbackLimitation = structuralFallbackFiles
    ? `${structuralFallbackFiles} source files use languages without a native parser; hierarchy and generic literals are covered structurally, while symbol and call fidelity is lower.`
    : null;
  if (structuralFallbackLimitation) {
    degraded.push(structuralFallbackLimitation);
    emitProgress({
      phase: "scan",
      label: "Using structural evidence for unsupported parser languages",
      detail: structuralFallbackLimitation
    });
  }
  assertNotCancelled();

  const sourceReader = createImportSourceReader(input.projectRoot);
  emitProgress({ phase: "scan", label: "Verifying saved import state" });
  const repositoryFingerprint = await repositoryContentFingerprint(scan, sourceReader);
  const settingsFingerprint = importSettingsFingerprint(input, IMPORTER_VERSION);
  const savedCheckpoint = input.persistKnowledgeSnapshot
    ? await readCompatibleImportCheckpoint({
      projectRoot: input.projectRoot,
      importerVersion: IMPORTER_VERSION,
      repositoryFingerprint,
      settingsFingerprint
    })
    : null;
  const restoredAnalysis = savedCheckpoint?.analysisArtifacts;
  let parsed: ParsedFile[];
  let fileGraph: FileDependencyGraph;
  let inventory: ContentInventory;
  let moduleGraph: ModuleGraph;

  if (restoredAnalysis) {
    parsed = restoredAnalysis.parsed;
    fileGraph = {
      ...restoredAnalysis.fileGraph,
      externalsByFile: new Map(
        Array.isArray(restoredAnalysis.fileGraph.externalsByFile)
          ? restoredAnalysis.fileGraph.externalsByFile
          : []
      )
    };
    inventory = restoredAnalysis.inventory;
    moduleGraph = restoredAnalysis.moduleGraph;
    emitProgress({
      phase: checkpointReached(savedCheckpoint.stage, "review-ready") ? "review" : "annotate",
      label: `Resuming codebase import after ${savedCheckpoint.stage}`,
      detail: "Repository contents and import settings match the saved checkpoint. Restored deterministic analysis; parsing, semantic indexing, import resolution, and clustering will not be repeated.",
      resumable: true
    });
  } else {
    emitProgress({ phase: "parse", label: "Parsing source files", itemsTotal: scan.files.filter((file) => file.language).length });
    parsed = input.analysisSeed?.parsed ?? await parseFiles(input.projectRoot, scan.files, {
      onProgress: (done, total) => emitProgress({ phase: "parse", label: "Parsing source files", itemsDone: done, itemsTotal: total }),
      deadlineMs,
      shouldCancel,
      sourceReader
    });
    assertNotCancelled();
    const parseSkipped = parsed.filter((file) => file.parseError?.startsWith("Skipped: import time budget")).length;
    if (parseSkipped) {
      const parsedCount = parsed.length - parseSkipped;
      throw new Error(`Source parsing completed for only ${Math.round((parsedCount / Math.max(1, parsed.length)) * 100)}% of source files within the time budget. No partial graph was generated.`);
    }

    let semanticLinks: Array<{ source: string; target: string; score: number }> = [];
    if (input.semanticEnabled) {
      emitProgress({ phase: "semantic", label: "Building the local semantic map" });
      try {
        const semanticSet = await indexSemanticCode(input.projectRoot, scan, parsed, {
          sourceReader,
          cancelled: shouldCancel,
          onProgress: (progress) => emitProgress({
            phase: "semantic",
            label: progress.message,
            detail: progress.reused !== undefined && progress.documentTotal !== undefined
              ? `${(progress.phase === "embedding" || progress.phase === "loading-model" ? progress.completed : progress.documentTotal - progress.reused).toLocaleString()} / ${(progress.documentTotal - progress.reused).toLocaleString()} changed chunks · ${progress.reused.toLocaleString()} reused`
              : undefined,
            itemsDone: progress.completed,
            itemsTotal: progress.total
          })
        });
        assertNotCancelled();
        semanticLinks = await semanticLinksForDocuments(input.projectRoot, semanticSet.documentKeys);
        if (!semanticSet.coverage.complete) throw new Error(`Semantic coverage is incomplete: ${semanticSet.coverage.indexedFiles}/${semanticSet.coverage.eligibleFiles} eligible files indexed.`);
      } catch (error) {
        if (shouldCancel()) throw new CodebaseImportCancelledError();
        throw new Error(`Semantic indexing failed. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    assertNotCancelled();

    emitProgress({ phase: "resolve", label: "Resolving import statements" });
    fileGraph = await buildFileDependencyGraph(input.projectRoot, scan, parsed, {
      onProgress: (done, total) => emitProgress({ phase: "resolve", label: "Resolving import statements", itemsDone: done, itemsTotal: total }),
      shouldCancel
    });
    assertNotCancelled();
    if (fileGraph.resolutionRate < 0.85 && fileGraph.unresolved.length > 5) {
      throw new Error(`Internal import resolution was insufficient: ${Math.round(fileGraph.resolutionRate * 100)}% resolved with ${fileGraph.unresolved.length} unresolved imports.`);
    }

    emitProgress({ phase: "cluster", label: "Clustering files into modules" });
    // Rank the bounded behavioral inventory with the resolved dependency graph.
    // Parsed source bytes are already in the per-import cache, so this adds no
    // second disk pass while avoiding alphabetical large-repository blind spots.
    inventory = await buildContentInventory(input.projectRoot, scan, { sourceReader, fileGraph, parsed });
    addHighConfidenceRuntimeEdges(fileGraph, inventory);
    moduleGraph = buildModuleGraph({
      scan,
      parsed,
      fileGraph,
      levels: input.levels,
      detail: input.detail,
      granularity: input.granularity,
      inventory,
      semanticLinks
    });
  }

  let checkpointStage: ImportCheckpointStage | undefined = savedCheckpoint?.stage;
  let annotations: ImportAnnotations | null = savedCheckpoint?.annotations ?? null;
  let lensPlans: ArchitectureLensPlan[] = savedCheckpoint?.lensPlans ?? [];
  let analysis = savedCheckpoint?.analysis ?? "";
  let finalGraph = savedCheckpoint?.finalGraph ?? moduleGraph;
  let allowHierarchicalRefinement = savedCheckpoint?.allowHierarchicalRefinement ?? true;
  let architectureSynthesisStatus: ArchitectureSynthesisStatus | "not-requested" =
    savedCheckpoint?.architectureSynthesisStatus ?? (input.callProvider ? "complete" : "not-requested");
  let architectureValidation: ImportArchitectureValidationDiagnostics | undefined = savedCheckpoint?.architectureValidation;
  let lastFailure = savedCheckpoint?.lastFailure;
  let lensCompilation: LensCompilationDiagnostics[] = savedCheckpoint?.lensCompilation ?? [];
  let compiledLensRepair: {
    requestedLensIds: ArchitectureLensPlan["id"][];
    replacementLensIds: ArchitectureLensPlan["id"][];
    validation: ImportArchitectureValidationDiagnostics;
  } | undefined = savedCheckpoint?.compiledLensRepair;
  let titlesBeforeHierarchicalRefinement = new Map<string, string>(
    Object.entries(savedCheckpoint?.titlesBeforeHierarchicalRefinement ?? {})
  );
  if (savedCheckpoint) {
    architectureProviderCalls.push(...(savedCheckpoint.architectureProviderCalls ?? []));
    architectureProviderSequence = architectureProviderCalls.reduce((max, call) => Math.max(max, call.sequence), 0);
    degraded.push(...(savedCheckpoint.degraded ?? []));
    if (!restoredAnalysis) {
      emitProgress({
        phase: checkpointReached(savedCheckpoint.stage, "review-ready") ? "review" : "annotate",
        label: `Resuming codebase import after ${savedCheckpoint.stage}`,
        detail: "Repository contents and import settings match the saved checkpoint. This older checkpoint is being upgraded once so future resumes can restore deterministic analysis directly.",
        resumable: true
      });
    }
  }
  const hasReached = (stage: ImportCheckpointStage): boolean =>
    checkpointStage ? checkpointReached(checkpointStage, stage) : false;
  const persistCheckpoint = async (
    stage: ImportCheckpointStage,
    atlas?: ReturnTypeOfArchitectureAtlas,
    operations?: CodebaseImportOutcome["operations"]
  ): Promise<boolean> => {
    checkpointStage = stage;
    await writeImportCheckpoint(input.projectRoot, {
      version: 1,
      importerVersion: IMPORTER_VERSION,
      stage,
      updatedAt: new Date().toISOString(),
      repositoryFingerprint,
      settingsFingerprint,
      annotations,
      lensPlans,
      analysis,
      finalGraph,
      allowHierarchicalRefinement,
      titlesBeforeHierarchicalRefinement: Object.fromEntries(titlesBeforeHierarchicalRefinement),
      architectureSynthesisStatus,
      architectureValidation,
      lensCompilation,
      compiledLensRepair,
      architectureProviderCalls,
      lastFailure,
      degraded,
      analysisArtifacts: {
        parsed,
        fileGraph: {
          ...fileGraph,
          externalsByFile: [...fileGraph.externalsByFile.entries()]
        },
        inventory,
        moduleGraph
      },
      resumeSettings: {
        levels: input.levels,
        detail: input.detail,
        granularity: input.granularity,
        reviewEffort: input.reviewEffort ?? "balanced"
      },
      atlas,
      operations
    }, input.persistKnowledgeSnapshot ?? false);
    return input.persistKnowledgeSnapshot === true;
  };
  if (savedCheckpoint && !restoredAnalysis) {
    // Upgrade older checkpoints after their one required compatibility rebuild.
    // The stage is unchanged; no model work is repeated or silently accepted.
    await persistCheckpoint(savedCheckpoint.stage, savedCheckpoint.atlas, savedCheckpoint.operations);
  }
  if (input.callProvider && !hasReached("analysis-ready")) {
    const resumable = await persistCheckpoint("analysis-ready");
    if (resumable) {
      emitProgress({
        phase: "annotate",
        label: "Prepared resumable architecture synthesis",
        detail: "Repository analysis and import settings were saved before the first model call.",
        resumable: true
      });
    }
  }
  let callArchitectureProvider: CodebaseImportInput["callProvider"];
  if (input.callProvider) {
    callArchitectureProvider = async (prompt, options) => {
      assertNotCancelled();
      const sequence = ++architectureProviderSequence;
      const purpose = prompt.includes("archicodeCompiledLensRepair")
        ? "lens-repair" as const
        : prompt.includes("archicodeLensRepair")
          ? "lens-repair" as const
        : prompt.includes("archicodeEdgeLabels")
        ? "final-edge-labeling" as const
        : prompt.includes("archicodeHierarchy")
          ? "deep-node-refinement" as const
          : "architecture-generation" as const;
      const startedAtMs = Date.now();
      const startedAt = new Date(startedAtMs).toISOString();
      const controller = new AbortController();
      const sourceSignals = [input.signal, options?.signal].filter((signal): signal is AbortSignal => Boolean(signal));
      const abort = (): void => controller.abort();
      for (const signal of sourceSignals) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", abort, { once: true });
      }
      try {
        const response = await input.callProvider!(prompt, { ...options, signal: controller.signal });
        if (!response.trim()) throw new Error("Provider returned an empty response.");
        const completedAtMs = Date.now();
        const preview = providerResponsePreview(response);
        architectureProviderCalls.push({
          sequence,
          purpose,
          startedAt,
          completedAt: new Date(completedAtMs).toISOString(),
          durationMs: completedAtMs - startedAtMs,
          status: "succeeded",
          responseChars: response.length,
          responsePreview: preview.text,
          responsePreviewTruncated: preview.truncated,
          responsePreviewRedacted: preview.redacted || undefined,
          promptChars: prompt.length,
          stableContextChars: options?.stableContext?.length ?? 0
        });
        return response;
      } catch (error) {
        const completedAtMs = Date.now();
        architectureProviderCalls.push({
          sequence,
          purpose,
          startedAt,
          completedAt: new Date(completedAtMs).toISOString(),
          durationMs: completedAtMs - startedAtMs,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
          promptChars: prompt.length,
          stableContextChars: options?.stableContext?.length ?? 0
        });
        if (shouldCancel()) throw new CodebaseImportCancelledError();
        throw error;
      } finally {
        for (const signal of sourceSignals) signal.removeEventListener("abort", abort);
      }
    };
  }
  if (input.callProvider && !hasReached("architecture-designed")) {
    emitProgress({ phase: "annotate", label: "Designing the functional architecture with the provider" });
    try {
      lastFailure = undefined;
      const result = await requestImportAnnotations({
        projectRoot: input.projectRoot,
        moduleGraph,
        scan,
        parsed,
        fileGraph,
        inventory,
        levels: input.levels,
        detail: input.detail,
        granularity: input.granularity,
        codebaseHints: input.codebaseHints,
        provider: input.provider,
        callProvider: callArchitectureProvider!,
        onProgress: (label, detail) => emitProgress({ phase: "annotate", label, detail })
      });
      annotations = result.annotations;
      lensPlans = result.lensPlans ?? [];
      analysis = result.analysis;
      allowHierarchicalRefinement = result.allowHierarchicalRefinement !== false;
      architectureSynthesisStatus = result.synthesisStatus;
      architectureValidation = result.diagnostics;
      if (architectureValidation?.evidenceBudget?.constrained) {
        const evidence = architectureValidation.evidenceBudget;
        degraded.push(
          `The selected ${evidence.transportEvidenceCharacterBudget ? "provider transport" : "model context"} limited architecture generation to `
          + `${evidence.selectedEvidenceCharacters.toLocaleString()} of ${evidence.fullEvidenceCharacters.toLocaleString()} repository-evidence characters `
          + `(retained evidence items: architectural core ${Math.round(evidence.priorityCoverage.core * 100)}%, grounding detail ${Math.round(evidence.priorityCoverage.grounding * 100)}%, supplemental material ${Math.round(evidence.priorityCoverage.supplemental * 100)}%).`
        );
      }
      if (result.organizedGraph) {
        finalGraph = result.organizedGraph;
      }
    } catch (error) {
      if (error instanceof CodebaseImportCancelledError || shouldCancel()) throw new CodebaseImportCancelledError();
      const message = error instanceof Error ? error.message : String(error);
      lastFailure = {
        phase: "architecture-synthesis",
        failedAt: new Date().toISOString(),
        message
      };
      try {
        // Keep the deterministic analysis stage resumable while retaining all
        // provider attempts and the exact terminal validation failure.
        await persistCheckpoint("analysis-ready");
      } catch (checkpointError) {
        throw new Error(
          `Architecture synthesis failed. ${message} `
          + `Failure diagnostics could not be saved: ${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)}`
        );
      }
      throw new Error(`Architecture synthesis failed. ${message}`);
    }
    await persistCheckpoint("architecture-designed");
  }
  assertNotCancelled();

  // Freeze the exact visible edge set before the provider labels it. This prevents the
  // new labels from changing density selection and guarantees it only sees emitted edges.
  let preparedModuleGraph = prepareModuleGraphForEmission(finalGraph, annotations);
  if (!hasReached("hierarchy-refined")) {
    titlesBeforeHierarchicalRefinement = new Map(preparedModuleGraph.clusters.map((cluster) => [cluster.id, cluster.title]));
    if (callArchitectureProvider && annotations && allowHierarchicalRefinement) {
      try {
        const hierarchical = await requestHierarchicalAnnotations({
          moduleGraph: preparedModuleGraph,
          annotations,
          callProvider: callArchitectureProvider,
          assertNotCancelled,
          beforeArea: (title, index, total) => emitProgress({
            phase: "annotate",
            label: `Refining deep graph details (${index + 1}/${total})`,
            detail: title,
            itemsDone: index,
            itemsTotal: total
          })
        });
        if (hierarchical.clusters.length) {
          const clusters = new Map(annotations.clusters.map((cluster) => [cluster.id, cluster]));
          for (const cluster of hierarchical.clusters) clusters.set(cluster.id, cluster);
          annotations = { ...annotations, clusters: [...clusters.values()] };
        }
        const initialTitleCollisions = hierarchyTitleCollisions(preparedModuleGraph, annotations);
        if (initialTitleCollisions.length) {
          emitProgress({
            phase: "annotate",
            label: "Repairing indistinguishable architecture titles",
            detail: initialTitleCollisions.map((collision) => collision.message).join("; ")
          });
          const repaired = await requestHierarchicalAnnotations({
            moduleGraph: preparedModuleGraph,
            annotations,
            callProvider: callArchitectureProvider,
            assertNotCancelled,
            targetClusterIds: new Set(initialTitleCollisions.flatMap((collision) => collision.nodeIds))
          });
          if (repaired.clusters.length) {
            const clusters = new Map(annotations.clusters.map((cluster) => [cluster.id, cluster]));
            for (const cluster of repaired.clusters) clusters.set(cluster.id, cluster);
            annotations = { ...annotations, clusters: [...clusters.values()] };
          }
          const remainingTitleCollisions = hierarchyTitleCollisions(preparedModuleGraph, annotations);
          if (remainingTitleCollisions.length) {
            throw new Error(`Final architecture titles remain indistinguishable: ${remainingTitleCollisions.map((collision) => collision.message).join("; ")}.`);
          }
        }
      } catch (error) {
        if (error instanceof CodebaseImportCancelledError || shouldCancel()) throw new CodebaseImportCancelledError();
        throw new Error(`Hierarchical synthesis failed. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await persistCheckpoint("hierarchy-refined");
  }
  assertNotCancelled();
  if (!hasReached("architecture-refined")) {
    if (callArchitectureProvider && annotations && allowHierarchicalRefinement && preparedModuleGraph.edges.length) {
      emitProgress({ phase: "annotate", label: "Labeling finalized graph relationships" });
      try {
        const annotationById = new Map(annotations.clusters.map((cluster) => [cluster.id, cluster]));
        const graphWithFinalTitles: typeof preparedModuleGraph = {
          ...preparedModuleGraph,
          clusters: preparedModuleGraph.clusters.map((cluster) => ({ ...cluster, title: annotationById.get(cluster.id)?.title || cluster.title }))
        };
        const changedClusterIds = graphWithFinalTitles.clusters
          .filter((cluster) => titlesBeforeHierarchicalRefinement.get(cluster.id) !== cluster.title)
          .map((cluster) => cluster.id);
        const finalized = await requestDerivedEdgeLabels({ moduleGraph: graphWithFinalTitles, existingLabels: annotations.edgeLabels, changedClusterIds, callProvider: callArchitectureProvider });
        if (finalized.edgeLabels.length) {
          const labels = new Map(annotations.edgeLabels.map((edge) => [`${edge.source} ${edge.target}`, edge]));
          for (const edge of finalized.edgeLabels) labels.set(`${edge.source} ${edge.target}`, edge);
          annotations = { ...annotations, edgeLabels: [...labels.values()] };
        }
      } catch (error) {
        if (error instanceof CodebaseImportCancelledError || shouldCancel()) throw new CodebaseImportCancelledError();
        throw new Error(`Finalized-edge labeling failed. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await persistCheckpoint("architecture-refined");
  }
  assertNotCancelled();

  // Deep refinement changes presentation titles, including names embedded in
  // derived topology findings. Rebuild the final emission projection once so
  // every flow and the quality report consume the same refined graph.
  preparedModuleGraph = prepareModuleGraphForEmission(finalGraph, annotations);
  emitProgress({ phase: "emit", label: "Compiling graph flows against repository evidence" });
  let atlas = hasReached("review-ready") && savedCheckpoint?.atlas
    ? savedCheckpoint.atlas
    : emitArchitectureAtlasOperations({
    baseFlowId: input.flowId,
    moduleGraph: finalGraph,
    annotations,
    projectName: path.basename(input.projectRoot),
    codebaseHints: input.codebaseHints,
    checkedAt: new Date().toISOString(),
    globalLimitations: structuralFallbackLimitation ? [structuralFallbackLimitation] : [],
    preparedModuleGraph,
    lensPlans,
    expectLensPlans: Boolean(input.callProvider)
    });
  let failedCompiledLenses = atlas.lensDiagnostics.filter((diagnostic) => diagnostic.publicationBlocked);
  if (!hasReached("review-ready") && callArchitectureProvider && failedCompiledLenses.length) {
    const failures: string[] = [];
    const attemptedLensIds = failedCompiledLenses.map((diagnostic) => diagnostic.lensId);
    try {
      const repaired = await requestCompiledLensRepairs({
        projectRoot: input.projectRoot,
        moduleGraph: finalGraph,
        scan,
        parsed,
        fileGraph,
        inventory,
        levels: input.levels,
        detail: input.detail,
        granularity: input.granularity,
        codebaseHints: input.codebaseHints,
        provider: input.provider,
        callProvider: callArchitectureProvider,
        onProgress: (label, detail) => emitProgress({ phase: "emit", label, detail }),
        lensPlans,
        failures: failedCompiledLenses
      });
      lensPlans = repaired.lensPlans;
      compiledLensRepair = {
        requestedLensIds: repaired.requestedLensIds,
        replacementLensIds: repaired.replacementLensIds,
        validation: repaired.diagnostics
      };
      const repairEvidence = repaired.diagnostics.evidenceBudget;
      if (repairEvidence?.constrained && !architectureValidation?.evidenceBudget?.constrained) {
        degraded.push(
          `The selected ${repairEvidence.transportEvidenceCharacterBudget ? "provider transport" : "model context"} limited the compiled-lens correction to `
          + `${repairEvidence.selectedEvidenceCharacters.toLocaleString()} of ${repairEvidence.fullEvidenceCharacters.toLocaleString()} repository-evidence characters `
          + `(retained evidence items: architectural core ${Math.round(repairEvidence.priorityCoverage.core * 100)}%, grounding detail ${Math.round(repairEvidence.priorityCoverage.grounding * 100)}%, supplemental material ${Math.round(repairEvidence.priorityCoverage.supplemental * 100)}%).`
        );
      }
    } catch (error) {
      if (error instanceof CodebaseImportCancelledError || shouldCancel()) throw new CodebaseImportCancelledError();
      failures.push(error instanceof Error ? error.message : String(error));
    }
    atlas = emitArchitectureAtlasOperations({
      baseFlowId: input.flowId,
      moduleGraph: finalGraph,
      annotations,
      projectName: path.basename(input.projectRoot),
      codebaseHints: input.codebaseHints,
      checkedAt: new Date().toISOString(),
      globalLimitations: [],
      preparedModuleGraph,
      lensPlans,
      expectLensPlans: true,
      repairAttemptedLensIds: attemptedLensIds
    });
    failedCompiledLenses = atlas.lensDiagnostics.filter((diagnostic) => diagnostic.publicationBlocked);
    if (failedCompiledLenses.length) {
      throw new Error(`Applicable architecture lens compilation failed after one focused content correction. ${[
        ...failures,
        ...failedCompiledLenses.map((diagnostic) => `${diagnostic.lensId}: ${diagnostic.issues.join("; ")}`)
      ].join(" ")} The repository still marks these lenses applicable, so they were not silently omitted.`);
    }
  }
  lensCompilation = atlas.lensDiagnostics;
  if (lensCompilation.some((item) => item.publicationBlocked)) throw new Error("Architecture lens compilation remained blocked after retries.");
  let operations = enforceSemanticTruthOnAtlasOperations(atlas.operations, finalGraph);
  const preReviewQuality = enforceFinalImportQuality(operations);
  operations = preReviewQuality.operations;
  const preReviewOperations = operations;
  const blockingHumanIssues = evaluateHumanFlowQuality(operations).filter((issue) => issue.severity === "blocking");
  const requiredFlowIssues = [...new Set(blockingHumanIssues.map((issue) => issue.flowId))]
    .map((flowId) => ({
      flowId,
      issues: blockingHumanIssues
        .filter((issue) => issue.flowId === flowId)
        .map((issue) => issue.message)
    }));
  const requiredRepairFlowIds = new Set(requiredFlowIssues.map((item) => item.flowId));
  const applicableSemanticLensIds = new Set(
    (finalGraph.projections ?? [])
      .filter((projection) => projection.applicability?.status === "applicable")
      .map((projection) => projection.id)
  );
  const applicableSemanticFlowIds = new Set(
    operations.flatMap((operation) => {
      if (operation.kind !== "create-flow") return [];
      const lensId = semanticLensIdForPerspective(operation.flow.perspective?.kind);
      return lensId && applicableSemanticLensIds.has(lensId) ? [operation.flow.id] : [];
    })
  );
  // Structural identity must already be sound. Perspective quality blockers are
  // routed as required reviewer repairs and must be resolved before acceptance.
  validateReviewedOperations(operations, operations, input.flowId, new Set(scan.files.map((file) => file.relPath)));
  if (!hasReached("review-ready")) await persistCheckpoint("review-ready", atlas);
  let review: ImportReviewLedger | undefined;
  if (input.callProvider && input.reviewEnabled !== false) {
    try {
      const reviewed = await reviewArchitectureAtlasOperations({
        projectRoot: input.projectRoot,
        baseFlowId: input.flowId,
        operations,
        scan,
        inventory,
        effort: input.reviewEffort ?? "balanced",
        callProvider: input.callProvider,
        onProgress: emitProgress,
        shouldCancel,
        persistLedger: input.persistKnowledgeSnapshot,
        maxUnits: input.reviewMaxUnits,
        requiredFlowIssues,
        validateCandidateOperations: async (candidate, context) => {
          const touchedFlows = context.kind === "global" ? undefined : new Set([context.flowId]);
          const semanticallyHardened = enforceSemanticTruthOnAtlasOperations(candidate, finalGraph, touchedFlows);
          const candidateQuality = enforceFinalImportQuality(semanticallyHardened, touchedFlows);
          if (context.kind !== "global") {
            const comparison = compareHumanFlowBlockingQuality(
              preReviewOperations,
              candidateQuality.operations,
              context.flowId
            );
            if (comparison.introduced.length) {
              const reasons = comparison.introduced.map((issue) => issue.message).join("; ");
              const baselineWasPublishable = comparison.baseline.length === 0;
              return {
                operations: semanticallyHardened,
                acceptPatch: false,
                reason: baselineWasPublishable
                  ? `The optional review patch would regress this publishable flow: ${reasons}. The pre-review flow was preserved.`
                  : `The required review patch introduced a new blocking issue: ${reasons}. The existing failing flow was preserved without misrepresenting it as publishable.`
              };
            }
            if (requiredRepairFlowIds.has(context.flowId) && comparison.candidate.length) {
              return {
                operations: semanticallyHardened,
                acceptPatch: false,
                reason: `The required repair did not resolve this flow's publication blockers: ${comparison.candidate.map((issue) => issue.message).join("; ")}`
              };
            }
          }
          return { operations: candidateQuality.operations };
        }
      });
      operations = reviewed.operations;
      review = reviewed.ledger;
      if (reviewed.ledger.status !== "complete") {
        const failedUnits = reviewed.ledger.unitResults
          .filter((unit) => unit.unresolved.some((item) => /could not produce a valid safe patch/i.test(item)));
        const requiredApplicableRepairFailed = failedUnits.some((unit) =>
          requiredRepairFlowIds.has(unit.flowId)
          && (unit.flowId === input.flowId || applicableSemanticFlowIds.has(unit.flowId))
        );
        if (requiredApplicableRepairFailed) {
          const failures = failedUnits
            .filter((unit) => requiredRepairFlowIds.has(unit.flowId))
            .slice(-3)
            .map((unit) => `${unit.flowId}: ${unit.unresolved.at(-1)}`)
            .filter((item): item is string => Boolean(item));
          throw new Error(
            `An applicable architecture flow still failed its required review (${reviewed.ledger.reviewedUnits}/${reviewed.ledger.totalUnits} partitions).`
            + (failures.length ? ` ${failures.join(" ")}` : "")
            + " The flow was retained as applicable; resume can retry it instead of publishing an incomplete atlas."
          );
        }
        degraded.push(
          `Architecture review completed partially (${reviewed.ledger.reviewedUnits}/${reviewed.ledger.totalUnits} selected partitions). `
          + "Safe accepted edits were retained; unresolved optional perspective repairs are omitted at publication."
        );
      }
    } catch (error) {
      if (error instanceof CodebaseImportCancelledError || shouldCancel()) throw new CodebaseImportCancelledError();
      throw new Error(`Agentic architecture review failed. ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  validateReviewedOperations(operations, operations, input.flowId, new Set(scan.files.map((file) => file.relPath)));
  const publicationOmissions: string[] = [];
  const remainingBlockingIssues = evaluateHumanFlowQuality(operations).filter((issue) => issue.severity === "blocking");
  const optionalBlockingFlowIds = new Set(
    remainingBlockingIssues
      .map((issue) => issue.flowId)
      .filter((flowId) => flowId !== input.flowId && !applicableSemanticFlowIds.has(flowId))
  );
  if (optionalBlockingFlowIds.size) {
    for (const flowId of optionalBlockingFlowIds) {
      const reasons = remainingBlockingIssues
        .filter((issue) => issue.flowId === flowId)
        .map((issue) => issue.message);
      publicationOmissions.push(
        `Optional perspective ${flowId} was omitted after bounded generation and review because it remained unpublishable: ${reasons.join("; ")}`
      );
    }
    operations = operations.filter((operation) =>
      operation.kind !== "create-flow" || !optionalBlockingFlowIds.has(operation.flow.id)
    );
    atlas = {
      ...atlas,
      flowIds: atlas.flowIds.filter((flowId) => !optionalBlockingFlowIds.has(flowId)),
      perspectiveFlowIds: atlas.perspectiveFlowIds.filter((flowId) => !optionalBlockingFlowIds.has(flowId))
    };
    degraded.push(...publicationOmissions);
  }
  const applicableBlockingIssues = remainingBlockingIssues.filter((issue) =>
    applicableSemanticFlowIds.has(issue.flowId)
  );
  if (applicableBlockingIssues.length) {
    throw new Error(
      `Applicable architecture perspectives remain unpublishable after bounded repair. ${
        applicableBlockingIssues.map((issue) => `${issue.flowName}: ${issue.message}`).join(" ")
      } The perspectives were not omitted; resume can retry their repair.`
    );
  }
  assertHumanFlowQuality(operations);
  const safeguards = [
    ...semanticTruthSafeguardsForOperations(operations),
    ...preReviewQuality.safeguards,
    ...(atlas.omittedPerspectives ?? []).map((perspective) => perspective.reason),
    ...publicationOmissions
  ];
  if (input.persistKnowledgeSnapshot) {
    const evidenceWrite = rememberGraphEvidenceForFlows(
      input.projectRoot,
      atlas.flowIds.map((flowId) => ({
        flowId,
        edges: operations.flatMap((operation) => {
          if (operation.kind === "create-edge" && operation.flowId === flowId && operation.edge.id && operation.edge.evidence) {
            return [{ id: operation.edge.id, evidence: operation.edge.evidence }];
          }
          if (operation.kind === "create-flow" && operation.flow.id === flowId) {
            return operation.flow.edges.flatMap((edge) => edge.evidence ? [{ id: edge.id, evidence: edge.evidence }] : []);
          }
          return [];
        })
      }))
    );
    const knowledgeWrite = writeCodeKnowledgeSnapshot(input.projectRoot, buildCodeKnowledgeSnapshot({
      scan,
      parsed,
      fileGraph,
      source: "codebase-import",
      moduleGraph: finalGraph
    }));
    await Promise.all([evidenceWrite, knowledgeWrite]);
  }
  architectureProviderCalls.sort((left, right) => left.sequence - right.sequence);

  if (activePhase) {
    const now = Date.now();
    phaseTimings.push({ phase: activePhase.phase, label: activePhase.label, startedAt: activePhase.startedAt, completedAt: new Date(now).toISOString(), durationMs: now - activePhase.startedAtMs });
    activePhase = undefined;
  }
  // Report the graph people can actually explore after visibility and edge-density
  // projection, not a richer internal graph that was never emitted to the canvas.
  const quality = evaluateImportQuality(preparedModuleGraph, scan, operations);
  if (input.persistKnowledgeSnapshot) {
    const completedAtMs = Date.now();
    const completedAt = new Date(completedAtMs).toISOString();
    const importRunRecord = {
      version: 2,
      runId: importRunId,
      importerVersion: IMPORTER_VERSION,
      startedAt: importStartedAt,
      completedAt,
      durationMs: completedAtMs - importStartedAtMs,
      provider: input.provider,
      settings: {
        levels: input.levels,
        detail: input.detail,
        granularity: input.granularity,
        reviewEffort: input.reviewEffort ?? "balanced",
        reviewMaxUnits: input.reviewMaxUnits ?? codebaseReviewPartitionBudget[input.reviewEffort ?? "balanced"],
        semanticEnabled: input.semanticEnabled ?? false
      },
      phases: phaseTimings,
      architectureProvider: {
        synthesisStatus: architectureSynthesisStatus,
        calls: architectureProviderCalls,
        validation: architectureValidation,
        lensCompilation,
        compiledLensRepair
      },
      review: review ? {
        status: review.status,
        selectedUnits: review.totalUnits,
        possibleUnits: review.totalPlannedUnits,
        providerAttempts: review.unitResults.reduce((sum, unit) => sum + unit.providerAttempts, 0),
        failedProviderAttempts: review.failedProviderAttempts,
        retryAttempts: review.unitResults.reduce((sum, unit) => sum + Math.max(0, unit.providerAttempts - 1), 0),
        proposedEdits: review.proposedEdits,
        appliedEdits: review.appliedEdits,
        rejectedBatches: review.rejectedBatches,
        rejectedBatchReasons: review.rejectedBatchReasons,
        reviewedSubjects: review.reviewedSubjectIds.length,
        totalSubjects: review.totalSubjects,
        reviewedSourceFiles: review.reviewedSourceFiles.length,
        totalSourceFiles: review.totalSourceFiles,
        reviewedSourceSlices: review.reviewedSourceSlices.length,
        totalSourceSlices: review.totalSourceSlices,
        citedSourceFiles: review.citedSourceFiles,
        resumeCount: review.resumeCount,
        invocations: review.invocations,
        units: review.unitResults.map((unit) => ({
          unitId: unit.unitId,
          flowId: unit.flowId,
          kind: unit.kind,
          purpose: unit.purpose,
          priority: unit.priority,
          anomalySignals: unit.anomalySignals,
          startedAt: unit.startedAt,
          completedAt: unit.completedAt,
          durationMs: unit.durationMs,
          providerAttempts: unit.providerAttempts,
          failedProviderAttempts: unit.failedProviderAttempts,
          proposedEdits: unit.proposedEdits,
          appliedEdits: unit.appliedEdits,
          appliedChanges: unit.appliedChanges,
          rejectedBatches: unit.rejectedBatches,
          findings: unit.findings,
          unresolved: unit.unresolved
        }))
      } : undefined,
      safeguards,
      degraded,
      quality
    };
    await Promise.all([
      writeJson(projectStatePath(input.projectRoot, "runtime", "import-run-latest.json"), importRunRecord),
      writeJson(projectStatePath(input.projectRoot, "runtime", "import-runs", `${importRunId}.json`), importRunRecord)
    ]);
  }

  const importCompletedAtMs = Date.now();
  const importCompletedAt = new Date(importCompletedAtMs).toISOString();
  const provenance = {
    runId: importRunId,
    importerVersion: IMPORTER_VERSION,
    startedAt: importStartedAt,
    completedAt: importCompletedAt,
    durationMs: importCompletedAtMs - importStartedAtMs,
    provider: input.provider,
    settings: {
      levels: input.levels,
      detail: input.detail,
      granularity: input.granularity,
      reviewEffort: input.reviewEffort ?? "balanced" as const,
      reviewMaxUnits: input.reviewMaxUnits ?? codebaseReviewPartitionBudget[input.reviewEffort ?? "balanced"],
      semanticEnabled: input.semanticEnabled ?? false
    }
  };
  await persistCheckpoint("complete", atlas, operations);

  return {
    operations,
    flowIds: atlas.flowIds,
    perspectiveFlowIds: atlas.perspectiveFlowIds,
    analysis,
    moduleGraph: finalGraph,
    analysisSnapshot: { scan, parsed, fileGraph },
    stats: {
      filesScanned: scan.stats.totalFiles,
      filesParsed: parsed.filter((file) => !file.parseError).length,
      fileEdges: fileGraph.edges.length,
      resolutionRate: fileGraph.resolutionRate,
      degraded,
      safeguards,
      quality,
      review,
      phaseTimings,
      provenance,
      architectureProvider: {
        synthesisStatus: architectureSynthesisStatus,
        calls: architectureProviderCalls,
        validation: architectureValidation,
        lensCompilation,
        compiledLensRepair
      }
    }
  };
}
