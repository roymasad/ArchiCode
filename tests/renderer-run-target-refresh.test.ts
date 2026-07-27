import { afterEach, describe, expect, it, vi } from "vitest";
import { createSeedProject } from "../src/shared/fixtures";
import { runSchema, runTargetProfileSchema, type ProjectBundle } from "../src/shared/schema";
import { createRunsSlice } from "../src/renderer/src/store/runsSlice";
import type { ArchicodeState, StoreGet, StoreSet } from "../src/renderer/src/store/types";

afterEach(() => vi.unstubAllGlobals());

describe("renderer run-target refresh", () => {
  it("keeps Run unavailable until terminal runtime-profile reconciliation is loaded", async () => {
    const rootPath = "/tmp/run-target-refresh";
    const seed = createSeedProject(rootPath);
    const running = runSchema.parse({
      id: "run-refresh",
      flowId: seed.flow.id,
      providerId: "provider",
      status: "verifying",
      phase: "verifying",
      effort: "high",
      promptSummary: "Build the app",
      permission: { decision: "allowed" },
      createdAt: "2026-07-27T00:00:00.000Z"
    });
    const completed = runSchema.parse({
      ...running,
      status: "succeeded",
      phase: "complete",
      completedAt: "2026-07-27T00:01:00.000Z"
    });
    const bundle = {
      rootPath,
      project: seed.project,
      flows: [seed.flow],
      notes: [],
      incidents: [],
      runs: [running],
      artifacts: [],
      summaries: [],
      graphChanges: [],
      validationErrors: []
    } satisfies ProjectBundle;
    const refreshedBundle: ProjectBundle = {
      ...bundle,
      project: {
        ...bundle.project,
        settings: {
          ...bundle.project.settings,
          runTargetProfiles: [runTargetProfileSchema.parse({
            id: "app",
            label: "App",
            runCommand: "npm run dev",
            cwd: "."
          })]
        }
      },
      runs: [completed]
    };
    let resolveProject!: (value: ProjectBundle) => void;
    const loadProject = vi.fn(() => new Promise<ProjectBundle>((resolve) => {
      resolveProject = resolve;
    }));
    vi.stubGlobal("window", {
      archicode: {
        loadProject,
        listPatchProposals: vi.fn(async () => [])
      }
    });

    let state = {
      rootPath,
      bundle,
      selectedRunId: running.id,
      runTargetRefreshPendingRunIds: []
    } as unknown as ArchicodeState;
    const set: StoreSet = (partial) => {
      const patch = typeof partial === "function" ? partial(state) : partial;
      state = { ...state, ...patch };
    };
    const get: StoreGet = () => state;
    Object.assign(state, createRunsSlice(set, get));

    state.handleRunUpdated({ projectRoot: rootPath, run: completed });

    expect(loadProject).toHaveBeenCalledWith(rootPath);
    expect(state.bundle?.runs[0]?.status).toBe("succeeded");
    expect(state.runTargetRefreshPendingRunIds).toEqual([running.id]);

    resolveProject(refreshedBundle);
    await vi.waitFor(() => expect(state.runTargetRefreshPendingRunIds).toEqual([]));

    expect(state.bundle?.project.settings.runTargetProfiles[0]?.id).toBe("app");
  });
});
