import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getSemanticModelPreference,
  setSemanticIndexExternalActivity,
  type SemanticDocument,
  type SemanticIndexCoverage,
  type SemanticIndexProgress
} from "./semanticIndex";
import type { ParsedFile, RepoScan } from "./importer/types";
import type {
  SemanticIndexWorkerCancel,
  SemanticIndexWorkerMessage,
  SemanticIndexWorkerResult,
  SemanticIndexWorkerTask
} from "./semanticIndexWorkerProtocol";

let workerDataRoot: string | null = null;
let workerModelRoot: string | null = null;
let nextTaskId = 0;
let workerQueue: Promise<void> = Promise.resolve();
let workerEpoch = 0;
const activeWorkerProcesses = new Set<ChildProcess>();
type SemanticIndexWorkerTaskPayload = SemanticIndexWorkerTask extends infer Task
  ? Task extends SemanticIndexWorkerTask
    ? Omit<Task, "id" | "dataRoot" | "modelRoot" | "modelPreference">
    : never
  : never;

export function setSemanticIndexWorkerRoots(dataRoot: string, modelRoot: string): void {
  workerDataRoot = dataRoot;
  workerModelRoot = modelRoot;
}

export async function shutdownSemanticIndexWorkers(): Promise<void> {
  workerEpoch += 1;
  const workers = [...activeWorkerProcesses];
  await Promise.all(workers.map((child) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
    child.kill();
  })));
}

function requireWorkerRoots(): { dataRoot: string; modelRoot: string } {
  if (!workerDataRoot || !workerModelRoot) throw new Error("Semantic indexing worker has not been initialized.");
  return { dataRoot: workerDataRoot, modelRoot: workerModelRoot };
}

function workerEntryPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "semanticIndexWorker.js");
}

function runQueued<T>(task: () => Promise<T>): Promise<T> {
  const run = workerQueue.then(task, task);
  workerQueue = run.then(() => undefined, () => undefined);
  return run;
}

function spawnWorkerTask<T extends SemanticIndexWorkerResult>(
  task: SemanticIndexWorkerTaskPayload,
  options: {
    onProgress?: (progress: SemanticIndexProgress) => void;
    cancelled?: () => boolean;
  } = {}
): Promise<T> {
  const requestedEpoch = workerEpoch;
  return runQueued(() => new Promise<T>((resolve, reject) => {
    if (requestedEpoch !== workerEpoch) {
      reject(new Error("Semantic indexing worker was cancelled before it started."));
      return;
    }
    const roots = requireWorkerRoots();
    const id = `semantic-worker-${++nextTaskId}`;
    const input = {
      ...task,
      ...roots,
      id,
      modelPreference: getSemanticModelPreference()
    } as SemanticIndexWorkerTask;
    const child = fork(workerEntryPath(), [], {
      execPath: process.execPath,
      execArgv: [],
      env: {
        ...process.env,
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        OMP_NUM_THREADS: "1",
        OPENBLAS_NUM_THREADS: "1",
        MKL_NUM_THREADS: "1"
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"]
    });
    activeWorkerProcesses.add(child);
    setSemanticIndexExternalActivity(input.projectRoot, true);
    let settled = false;
    let stderr = "";
    const finish = (error?: Error, result?: T): void => {
      if (settled) return;
      settled = true;
      clearInterval(cancelPoll);
      activeWorkerProcesses.delete(child);
      child.removeAllListeners();
      if (!child.killed) child.kill();
      setSemanticIndexExternalActivity(input.projectRoot, false, error?.message);
      if (error) reject(error);
      else resolve(result as T);
    };
    const cancelPoll = setInterval(() => {
      const modelChanged = getSemanticModelPreference() !== input.modelPreference;
      if ((!options.cancelled?.() && !modelChanged) || !child.connected) return;
      child.send({ kind: "cancel", id } satisfies SemanticIndexWorkerCancel);
    }, 100);
    cancelPoll.unref();
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8_000);
    });
    child.on("message", (message: SemanticIndexWorkerMessage) => {
      if (!message || typeof message !== "object") return;
      if (message.kind === "progress" && message.id === id) {
        options.onProgress?.(message.progress);
        return;
      }
      if (message.kind !== "result" || message.result.id !== id) return;
      if (!message.result.ok) {
        finish(new Error(message.result.error));
        return;
      }
      finish(undefined, message.result as T);
    });
    child.on("error", (error) => finish(error));
    child.on("exit", (code, signal) => {
      if (settled) return;
      const detail = stderr.trim() ? ` ${stderr.trim()}` : "";
      finish(new Error(`Semantic indexing worker exited unexpectedly (${signal ?? code}).${detail}`));
    });
    child.send(input, (error) => {
      if (error) finish(error);
    });
  }));
}

export async function indexSemanticDocumentsInWorker(
  projectRoot: string,
  documents: SemanticDocument[],
  options: {
    replaceKinds?: SemanticDocument["kind"][];
    onProgress?: (progress: SemanticIndexProgress) => void;
    deadlineMs?: number;
    coverage?: SemanticIndexCoverage;
    cancelled?: () => boolean;
  } = {}
): Promise<void> {
  await spawnWorkerTask({
    mode: "documents",
    projectRoot,
    documents,
    replaceKinds: options.replaceKinds,
    coverage: options.coverage,
    deadlineMs: options.deadlineMs
  }, options);
}

export async function indexSemanticCodeInWorker(
  projectRoot: string,
  scan: RepoScan,
  parsed: ParsedFile[],
  options: { onProgress?: (progress: SemanticIndexProgress) => void; cancelled?: () => boolean } = {}
): Promise<{ documentKeys: string[]; coverage: SemanticIndexCoverage }> {
  const result = await spawnWorkerTask<Extract<SemanticIndexWorkerResult, { ok: true; mode: "code" }>>({
    mode: "code",
    projectRoot,
    scan,
    parsed
  }, options);
  return { documentKeys: result.documentKeys, coverage: result.coverage };
}

export async function rebuildSemanticIndexInWorker(
  projectRoot: string,
  graphDocuments: SemanticDocument[],
  options: {
    onProgress?: (progress: SemanticIndexProgress) => void;
    cancelled?: () => boolean;
    prepared?: { scan: RepoScan; parsed: ParsedFile[] };
  } = {}
): Promise<{ scan: RepoScan; parsed: ParsedFile[]; documentKeys: string[]; coverage: SemanticIndexCoverage }> {
  const result = await spawnWorkerTask<Extract<SemanticIndexWorkerResult, { ok: true; mode: "full" }>>({
    mode: "full",
    projectRoot,
    graphDocuments,
    prepared: options.prepared
  }, options);
  return {
    scan: result.scan,
    parsed: result.parsed,
    documentKeys: result.documentKeys,
    coverage: result.coverage
  };
}
