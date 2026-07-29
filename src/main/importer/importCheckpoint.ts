import { createHash } from "node:crypto";
import type { ResearchGraphOperation } from "../../shared/schema";
import { projectStatePath, readJson, writeJson } from "../storage/persistence";
import type { ReturnTypeOfArchitectureAtlas } from "./atlas";
import type { ContentInventory } from "./inventory";
import type { ArchitectureSynthesisStatus, ImportArchitectureValidationDiagnostics } from "./mapper";
import type { ImportSourceReader } from "./sourceCache";
import type {
  ArchitectureLensPlan,
  CodebaseImportInput,
  FileDependencyGraph,
  ImportAnnotations,
  ModuleGraph,
  ParsedFile,
  RepoScan
} from "./types";
import type { LensCompilationDiagnostics } from "./lensFlows";

const IMPORT_CHECKPOINT_FILE = "import-checkpoint.json";
const REVIEW_CHECKPOINT_FILE = "import-review-checkpoint.json";
const CHECKPOINT_VERSION = 1;
export const IMPORTER_VERSION = "architecture-atlas-v3";

export type ImportCheckpointStage =
  | "analysis-ready"
  | "architecture-designed"
  | "hierarchy-refined"
  | "architecture-refined"
  | "review-ready"
  | "complete";

export type ArchitectureProviderCallRecord = {
  sequence: number;
  purpose: "architecture-generation" | "lens-repair" | "deep-node-refinement" | "final-edge-labeling";
  startedAt: string;
  completedAt: string;
  durationMs: number;
  status: "succeeded" | "failed";
  responseChars?: number;
  /** Bounded local diagnostic excerpt retained so malformed provider output can be inspected. */
  responsePreview?: string;
  responsePreviewTruncated?: boolean;
  responsePreviewRedacted?: boolean;
  promptChars?: number;
  stableContextChars?: number;
  error?: string;
};

export type ImportPipelineCheckpoint = {
  version: 1;
  importerVersion: string;
  stage: ImportCheckpointStage;
  updatedAt: string;
  repositoryFingerprint: string;
  settingsFingerprint: string;
  annotations: ImportAnnotations | null;
  lensPlans: ArchitectureLensPlan[];
  analysis: string;
  finalGraph: ModuleGraph;
  allowHierarchicalRefinement: boolean;
  titlesBeforeHierarchicalRefinement: Record<string, string>;
  architectureSynthesisStatus: ArchitectureSynthesisStatus | "not-requested";
  architectureValidation?: ImportArchitectureValidationDiagnostics;
  lensCompilation: LensCompilationDiagnostics[];
  compiledLensRepair?: {
    requestedLensIds: ArchitectureLensPlan["id"][];
    replacementLensIds: ArchitectureLensPlan["id"][];
    validation: ImportArchitectureValidationDiagnostics;
  };
  architectureProviderCalls: ArchitectureProviderCallRecord[];
  /** The last terminal import failure retained for post-mortem inspection and resume UI. */
  lastFailure?: {
    phase: "architecture-synthesis";
    failedAt: string;
    message: string;
  };
  degraded: string[];
  /** Cached deterministic analysis required to continue at the saved stage. */
  analysisArtifacts?: {
    parsed: ParsedFile[];
    fileGraph: Omit<FileDependencyGraph, "externalsByFile"> & {
      externalsByFile: Array<[string, string[]]>;
    };
    inventory: ContentInventory;
    moduleGraph: ModuleGraph;
  };
  /** Human-readable settings restored into the reopened import dialog. */
  resumeSettings?: {
    levels: CodebaseImportInput["levels"];
    detail: CodebaseImportInput["detail"];
    granularity: CodebaseImportInput["granularity"];
    reviewEffort: NonNullable<CodebaseImportInput["reviewEffort"]>;
  };
  atlas?: ReturnTypeOfArchitectureAtlas;
  operations?: ResearchGraphOperation[];
};

export type ImportResumeCandidate = {
  stage: ImportCheckpointStage;
  updatedAt: string;
  completedReviewUnits?: number;
  totalReviewUnits?: number;
  hasDirectAnalysisResume: boolean;
  settings?: ImportPipelineCheckpoint["resumeSettings"];
};

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function importSettingsFingerprint(input: CodebaseImportInput, importerVersion: string): string {
  return fingerprint({
    importerVersion,
    flowId: input.flowId,
    levels: input.levels,
    detail: input.detail,
    granularity: input.granularity,
    codebaseHints: input.codebaseHints,
    semanticEnabled: input.semanticEnabled ?? false,
    reviewEnabled: input.reviewEnabled !== false,
    reviewEffort: input.reviewEffort ?? "balanced",
    reviewMaxUnits: input.reviewMaxUnits,
    provider: input.provider ?? null
  });
}

export async function repositoryContentFingerprint(
  scan: RepoScan,
  sourceReader: ImportSourceReader
): Promise<string> {
  const files = [...scan.files].sort((left, right) => left.relPath.localeCompare(right.relPath));
  const hashes: Array<{ path: string; size: number; sha256: string }> = [];
  const concurrency = 32;
  for (let index = 0; index < files.length; index += concurrency) {
    const batch = files.slice(index, index + concurrency);
    hashes.push(...await Promise.all(batch.map(async (file) => {
      const content = await sourceReader.read(file.relPath);
      return {
        path: file.relPath,
        size: file.sizeBytes,
        sha256: content ? createHash("sha256").update(content).digest("hex") : "unreadable"
      };
    })));
  }
  return fingerprint(hashes);
}

export function checkpointReached(
  stage: ImportCheckpointStage,
  target: ImportCheckpointStage
): boolean {
  const order: ImportCheckpointStage[] = [
    "analysis-ready",
    "architecture-designed",
    "hierarchy-refined",
    "architecture-refined",
    "review-ready",
    "complete"
  ];
  return order.indexOf(stage) >= order.indexOf(target);
}

export async function readCompatibleImportCheckpoint(input: {
  projectRoot: string;
  importerVersion: string;
  repositoryFingerprint: string;
  settingsFingerprint: string;
}): Promise<ImportPipelineCheckpoint | null> {
  try {
    const checkpoint = await readJson<ImportPipelineCheckpoint | null>(
      projectStatePath(input.projectRoot, "runtime", IMPORT_CHECKPOINT_FILE),
      null
    );
    return checkpoint?.version === CHECKPOINT_VERSION
      && checkpoint.importerVersion === input.importerVersion
      && checkpoint.repositoryFingerprint === input.repositoryFingerprint
      && checkpoint.settingsFingerprint === input.settingsFingerprint
      ? checkpoint
      : null;
  } catch {
    return null;
  }
}

/**
 * Read only enough state to present a paused import after app restart.
 * Compatibility is still verified against repository contents and current
 * settings when the user resumes; this never publishes checkpoint data.
 */
export async function readImportResumeCandidate(projectRoot: string): Promise<ImportResumeCandidate | null> {
  try {
    const checkpoint = await readJson<ImportPipelineCheckpoint | null>(
      projectStatePath(projectRoot, "runtime", IMPORT_CHECKPOINT_FILE),
      null
    );
    if (!checkpoint
      || checkpoint.version !== CHECKPOINT_VERSION
      || checkpoint.importerVersion !== IMPORTER_VERSION
      || checkpoint.stage === "complete"
      || typeof checkpoint.updatedAt !== "string") return null;
    const review = await readJson<{
      completedUnitIds?: unknown;
      ledger?: { totalUnits?: unknown };
    } | null>(
      projectStatePath(projectRoot, "runtime", REVIEW_CHECKPOINT_FILE),
      null
    );
    const completedReviewUnits = Array.isArray(review?.completedUnitIds)
      ? review.completedUnitIds.filter((value) => typeof value === "string").length
      : undefined;
    const totalReviewUnits = typeof review?.ledger?.totalUnits === "number"
      ? review.ledger.totalUnits
      : undefined;
    return {
      stage: checkpoint.stage,
      updatedAt: checkpoint.updatedAt,
      completedReviewUnits,
      totalReviewUnits,
      hasDirectAnalysisResume: Boolean(checkpoint.analysisArtifacts),
      settings: checkpoint.resumeSettings
    };
  } catch {
    return null;
  }
}

export async function writeImportCheckpoint(
  projectRoot: string,
  checkpoint: ImportPipelineCheckpoint,
  persist: boolean
): Promise<void> {
  if (!persist) return;
  await writeJson(projectStatePath(projectRoot, "runtime", IMPORT_CHECKPOINT_FILE), checkpoint);
}
