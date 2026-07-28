import type { ParsedFile, RepoScan } from "./importer/types";
import type {
  SemanticDocument,
  SemanticIndexCoverage,
  SemanticIndexProgress,
  SemanticModelPreferenceId
} from "./semanticIndex";

export type SemanticIndexWorkerTask =
  | {
      id: string;
      mode: "documents";
      dataRoot: string;
      modelRoot: string;
      modelPreference: SemanticModelPreferenceId;
      projectRoot: string;
      documents: SemanticDocument[];
      replaceKinds?: SemanticDocument["kind"][];
      coverage?: SemanticIndexCoverage;
      deadlineMs?: number;
    }
  | {
      id: string;
      mode: "code";
      dataRoot: string;
      modelRoot: string;
      modelPreference: SemanticModelPreferenceId;
      projectRoot: string;
      scan: RepoScan;
      parsed: ParsedFile[];
    }
  | {
      id: string;
      mode: "full";
      dataRoot: string;
      modelRoot: string;
      modelPreference: SemanticModelPreferenceId;
      projectRoot: string;
      graphDocuments: SemanticDocument[];
      prepared?: { scan: RepoScan; parsed: ParsedFile[] };
    };

export type SemanticIndexWorkerResult =
  | { id: string; ok: true; mode: "documents" }
  | {
      id: string;
      ok: true;
      mode: "code";
      documentKeys: string[];
      coverage: SemanticIndexCoverage;
    }
  | {
      id: string;
      ok: true;
      mode: "full";
      scan: RepoScan;
      parsed: ParsedFile[];
      documentKeys: string[];
      coverage: SemanticIndexCoverage;
    }
  | { id: string; ok: false; error: string };

export type SemanticIndexWorkerMessage =
  | { kind: "progress"; id: string; progress: SemanticIndexProgress }
  | { kind: "result"; result: SemanticIndexWorkerResult };

export type SemanticIndexWorkerCancel = { kind: "cancel"; id: string };
