import { createHash } from "node:crypto";
import type { ResearchGraphOperation } from "../../shared/schema";
import { projectStatePath, readJson, writeJson } from "../storage/persistence";
import type { ReturnTypeOfArchitectureAtlas } from "./atlas";
import type { ArchitectureSynthesisStatus, ImportArchitectureValidationDiagnostics } from "./mapper";
import type { ImportSourceReader } from "./sourceCache";
import type { ArchitectureLensPlan, CodebaseImportInput, ImportAnnotations, ModuleGraph, RepoScan } from "./types";
import type { LensCompilationDiagnostics } from "./lensFlows";

const IMPORT_CHECKPOINT_FILE = "import-checkpoint.json";
const CHECKPOINT_VERSION = 1;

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
  degraded: string[];
  atlas?: ReturnTypeOfArchitectureAtlas;
  operations?: ResearchGraphOperation[];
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

export async function writeImportCheckpoint(
  projectRoot: string,
  checkpoint: ImportPipelineCheckpoint,
  persist: boolean
): Promise<void> {
  if (!persist) return;
  await writeJson(projectStatePath(projectRoot, "runtime", IMPORT_CHECKPOINT_FILE), checkpoint);
}
