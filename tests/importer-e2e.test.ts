import path from "node:path";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { runCodebaseImport } from "../src/main/importer";
import { CodebaseImportCancelledError } from "../src/main/importer/types";

describe("importer end-to-end (dogfood on this repository)", () => {
  it("aborts with a cancellation error when shouldCancel flips during the run", async () => {
    let progressEvents = 0;
    const promise = runCodebaseImport({
      projectRoot: path.resolve(process.cwd()),
      flowId: "flow-cancelled",
      levels: "1",
      detail: "light",
      granularity: "system",
      codebaseHints: [],
      // Cancel after the run is clearly underway: first progress event flips the flag.
      shouldCancel: () => progressEvents > 0,
      onProgress: () => {
        progressEvents += 1;
      }
    });
    await expect(promise).rejects.toBeInstanceOf(CodebaseImportCancelledError);
  });

  it("aborts an in-flight architecture provider call without transport retries", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "archicode-import-provider-cancel-"));
    await mkdir(path.join(projectRoot, "src"));
    await writeFile(path.join(projectRoot, "src", "main.ts"), "import { value } from './value';\nexport const main = () => value;\n", "utf8");
    await writeFile(path.join(projectRoot, "src", "value.ts"), "export const value = 'ready';\n", "utf8");
    const controller = new AbortController();
    let providerCalls = 0;
    let markProviderStarted: (() => void) | undefined;
    const providerStarted = new Promise<void>((resolve) => {
      markProviderStarted = resolve;
    });

    const promise = runCodebaseImport({
      projectRoot,
      flowId: "flow-provider-cancelled",
      levels: "1",
      detail: "light",
      granularity: "system",
      codebaseHints: ["TypeScript"],
      semanticEnabled: false,
      reviewEnabled: false,
      signal: controller.signal,
      callProvider: (_prompt, options) => new Promise((_resolve, reject) => {
        providerCalls += 1;
        markProviderStarted?.();
        if (options?.signal?.aborted) {
          reject(new Error("provider aborted"));
          return;
        }
        options?.signal?.addEventListener("abort", () => reject(new Error("provider aborted")), { once: true });
      })
    });

    await providerStarted;
    const cancelledAt = Date.now();
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(CodebaseImportCancelledError);
    expect(Date.now() - cancelledAt).toBeLessThan(1_000);
    expect(providerCalls).toBe(1);
  }, 3_000);

  it("honors an expired import deadline during repository scanning", async () => {
    await expect(runCodebaseImport({
      projectRoot: path.resolve(process.cwd()),
      flowId: "flow-expired-deadline",
      levels: "1",
      detail: "light",
      granularity: "system",
      codebaseHints: [],
      deadlineMs: Date.now() - 1
    })).rejects.toThrow("No partial graph was generated");
  });

  it("persists attributable per-run importer provenance without provider secrets", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "archicode-import-provenance-"));
    await mkdir(path.join(projectRoot, "src"));
    await writeFile(path.join(projectRoot, "src", "main.ts"), "export const main = () => 'ready';\n", "utf8");
    const outcome = await runCodebaseImport({
      projectRoot,
      flowId: "flow-provenance",
      levels: "1",
      detail: "light",
      granularity: "system",
      reviewEffort: "light",
      codebaseHints: ["TypeScript"],
      semanticEnabled: false,
      persistKnowledgeSnapshot: true,
      provider: {
        id: "openrouter-test",
        kind: "openai-compatible",
        model: "test/model",
        effectiveMaxOutputTokens: 24_000,
        contextWindowTokens: 131_072,
        contextWindowSource: "detected-model"
      }
    });

    const latestPath = path.join(projectRoot, ".archicode", "runtime", "import-run-latest.json");
    const latestText = await readFile(latestPath, "utf8");
    const latest = JSON.parse(latestText) as Record<string, any>;
    const history = await readdir(path.join(projectRoot, ".archicode", "runtime", "import-runs"));
    expect(latest).toMatchObject({
      version: 2,
      runId: outcome.stats.provenance?.runId,
      importerVersion: "architecture-atlas-v4",
      provider: {
        id: "openrouter-test",
        kind: "openai-compatible",
        model: "test/model",
        effectiveMaxOutputTokens: 24_000,
        contextWindowTokens: 131_072,
        contextWindowSource: "detected-model"
      },
      settings: { levels: "1", detail: "light", granularity: "system", reviewEffort: "light", reviewMaxUnits: 3, semanticEnabled: false }
    });
    expect(latest.durationMs).toBeGreaterThanOrEqual(0);
    expect(history).toContain(`${latest.runId}.json`);
    expect(latestText).not.toMatch(/apiKey|authorization|secret/i);
  });

  it("reports lower-fidelity structural parsing instead of silently hiding it", async () => {
    const progress: string[] = [];
    const outcome = await runCodebaseImport({
      projectRoot: path.resolve(process.cwd()),
      flowId: "flow-dogfood",
      levels: "3",
      detail: "balanced",
      granularity: "component",
      codebaseHints: ["TypeScript", "Electron", "React"],
      onProgress: (item) => progress.push(`${item.label}: ${item.detail ?? ""}`)
    });
    expect(progress.join("\n")).toContain("Using structural evidence for unsupported parser languages");
    expect(progress.join("\n")).toContain("symbol and call fidelity is lower");
    expect(outcome.perspectiveFlowIds).toContain("flow-dogfood--product-capabilities");
    expect(outcome.stats.quality?.flowQuality?.filter((item) => item.status === "fail") ?? []).toEqual([]);
  }, 60_000);
});
