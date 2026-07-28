import {
  indexSemanticDocuments,
  initializeSemanticModelPreference,
  semanticDocumentsForCode,
  setSemanticIndexRoots,
  type SemanticIndexProgress
} from "./semanticIndex";
import { parseFiles } from "./importer/parsers";
import { scanRepository } from "./importer/scanner";
import type {
  SemanticIndexWorkerCancel,
  SemanticIndexWorkerMessage,
  SemanticIndexWorkerResult,
  SemanticIndexWorkerTask
} from "./semanticIndexWorkerProtocol";

const cancelled = new Set<string>();

function send(message: SemanticIndexWorkerMessage): void {
  if (typeof process.send === "function") process.send(message);
}

process.on("message", (message: SemanticIndexWorkerTask | SemanticIndexWorkerCancel) => {
  if (!message || typeof message !== "object") return;
  if ("kind" in message) {
    if (message.kind === "cancel") cancelled.add(message.id);
    return;
  }
  void run(message).then(
    (result) => send({ kind: "result", result }),
    (error) => send({
      kind: "result",
      result: {
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    })
  );
});

async function run(task: SemanticIndexWorkerTask): Promise<SemanticIndexWorkerResult> {
  setSemanticIndexRoots(task.dataRoot, task.modelRoot);
  initializeSemanticModelPreference(task.modelPreference);
  const isCancelled = (): boolean => cancelled.has(task.id);
  const onProgress = (progress: SemanticIndexProgress): void =>
    send({ kind: "progress", id: task.id, progress });

  if (task.mode === "documents") {
    await indexSemanticDocuments(task.projectRoot, task.documents, {
      replaceKinds: task.replaceKinds,
      coverage: task.coverage,
      deadlineMs: task.deadlineMs,
      cancelled: isCancelled,
      onProgress
    });
    return { id: task.id, ok: true, mode: "documents" };
  }

  if (task.mode === "full" && !task.prepared) {
    send({ kind: "progress", id: task.id, progress: { phase: "scanning", completed: 0, total: 0, message: "Scanning project source" } });
  }
  const scan = task.mode === "full" && task.prepared
    ? task.prepared.scan
    : task.mode === "code"
      ? task.scan
      : await scanRepository(task.projectRoot);
  if (isCancelled()) throw new Error("Semantic indexing was cancelled.");
  const parsed = task.mode === "full" && task.prepared
    ? task.prepared.parsed
    : task.mode === "code"
      ? task.parsed
      : await parseFiles(task.projectRoot, scan.files, {
          shouldCancel: isCancelled,
          languageConcurrency: 1,
          onProgress: (completed, total) => send({
            kind: "progress",
            id: task.id,
            progress: { phase: "scanning", completed, total, message: `Parsing ${completed} of ${total} source files` }
          })
        });
  if (isCancelled()) throw new Error("Semantic indexing was cancelled.");
  const semanticCode = await semanticDocumentsForCode(task.projectRoot, scan, parsed);
  if (isCancelled()) throw new Error("Semantic indexing was cancelled.");

  if (task.mode === "code") {
    await indexSemanticDocuments(task.projectRoot, semanticCode.documents, {
      replaceKinds: ["code-file"],
      coverage: semanticCode.coverage,
      cancelled: isCancelled,
      onProgress
    });
    return {
      id: task.id,
      ok: true,
      mode: "code",
      documentKeys: semanticCode.documents.map((document) => document.key),
      coverage: semanticCode.coverage
    };
  }

  await indexSemanticDocuments(task.projectRoot, [...task.graphDocuments, ...semanticCode.documents], {
    replaceKinds: ["code-file", "graph-node", "graph-note", "graph-rule", "artifact"],
    coverage: semanticCode.coverage,
    cancelled: isCancelled,
    onProgress
  });
  return {
    id: task.id,
    ok: true,
    mode: "full",
    scan,
    parsed,
    documentKeys: semanticCode.documents.map((document) => document.key),
    coverage: semanticCode.coverage
  };
}
