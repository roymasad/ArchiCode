import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectBundle } from "../src/shared/schema";
import {
  readCodebaseOnboardingSelections,
  restoreCodebaseOnboarding,
  saveCodebaseOnboardingSelections,
  skipCodebaseOnboardingForSession
} from "../src/renderer/src/store/codebaseOnboardingState";

function emptyImportWorkspace(): ProjectBundle {
  return {
    rootPath: "/projects/demo",
    flows: [{
      id: "flow-main",
      name: "Codebase Map",
      description: "Empty map for an existing codebase.",
      nodes: [],
      edges: [],
      subflows: [],
      groups: []
    }]
  } as unknown as ProjectBundle;
}

function installSessionStorage(): void {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    clear: () => values.clear(),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    }
  } satisfies Storage);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("initial codebase onboarding restoration", () => {
  it("restores an undecided empty import after a renderer refresh", () => {
    installSessionStorage();
    expect(restoreCodebaseOnboarding(emptyImportWorkspace(), ["TypeScript"])).toEqual({
      rootPath: "/projects/demo",
      codebaseHints: ["TypeScript"],
      mapping: null
    });
  });

  it("respects an explicit Skip for now decision for the current app session", () => {
    installSessionStorage();
    skipCodebaseOnboardingForSession("/projects/demo");
    expect(restoreCodebaseOnboarding(emptyImportWorkspace(), ["TypeScript"])).toBeNull();
  });

  it("does not restore onboarding once the workspace contains graph content", () => {
    installSessionStorage();
    const bundle = emptyImportWorkspace();
    bundle.flows[0]!.nodes.push({ id: "node-1" } as never);
    expect(restoreCodebaseOnboarding(bundle)).toBeNull();
  });

  it("restores the user's selected import settings for the current renderer session", () => {
    installSessionStorage();
    saveCodebaseOnboardingSelections("/projects/demo", {
      levels: "4",
      detail: "deep",
      reviewEffort: "ultra",
      granularity: "file"
    });
    expect(readCodebaseOnboardingSelections("/projects/demo")).toEqual({
      levels: "4",
      detail: "deep",
      reviewEffort: "ultra",
      granularity: "file"
    });
  });

  it("shows a durable paused import as resumable after the app reopens", () => {
    installSessionStorage();
    const restored = restoreCodebaseOnboarding(emptyImportWorkspace(), ["C"], {
      stage: "review-ready",
      updatedAt: "2026-07-28T10:00:00.000Z",
      completedReviewUnits: 9,
      totalReviewUnits: 10,
      hasDirectAnalysisResume: true,
      settings: {
        levels: "2",
        detail: "balanced",
        reviewEffort: "balanced",
        granularity: "module"
      }
    });

    expect(restored?.mapping).toMatchObject({
      status: "Import paused — ready to resume",
      step: 7,
      totalSteps: 10,
      itemsDone: 9,
      itemsTotal: 10,
      resumable: true,
      paused: true,
      error: null
    });
    expect(restored?.mapping?.detail).toContain("9/10 review sections completed");
    expect(restored?.mapping?.detail).toContain("only unfinished AI work will run");
  });

  it("does not let generic dialog lifecycle events dismiss the controlled wizard", () => {
    const wizard = readFileSync(
      resolve(__dirname, "../src/renderer/src/components/CodebaseOnboardingWizard.tsx"),
      "utf8"
    );
    const projectStore = readFileSync(
      resolve(__dirname, "../src/renderer/src/store/projectSlice.ts"),
      "utf8"
    );
    expect(wizard).toContain("<DialogRoot open={Boolean(codebaseOnboarding)}>");
    expect(wizard).not.toContain("onOpenChange={(open)");
    expect(projectStore).toContain("const restoredProject = await window.archicode.openRecentProject(rootPath)");
    expect(projectStore).toContain("restoredProject.codebaseImportResume");
    expect(projectStore).toContain("skipCodebaseOnboardingForSession(rootPath)");
  });

  it("reopens the importer for an existing graph only through the confirmed re-import path", () => {
    const wizard = readFileSync(
      resolve(__dirname, "../src/renderer/src/components/CodebaseOnboardingWizard.tsx"),
      "utf8"
    );
    const projectStore = readFileSync(
      resolve(__dirname, "../src/renderer/src/store/projectSlice.ts"),
      "utf8"
    );
    const toolbar = readFileSync(
      resolve(__dirname, "../src/renderer/src/components/ProjectToolbar.tsx"),
      "utf8"
    );

    expect(toolbar).toContain("setReimportGraphConfirmOpen(true)");
    expect(toolbar).toContain('title={t("Re-import this graph?")}');
    expect(toolbar).toContain('variant="danger"');
    expect(toolbar).toContain("openCodebaseReimport()");
    expect(projectStore).toContain("replaceExistingGraph: true");
    expect(projectStore).toContain("replaceExistingGraph: onboarding.replaceExistingGraph");
    expect(wizard).toContain('t("Re-import graph")');
  });
});
