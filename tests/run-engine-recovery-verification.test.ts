import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runSchema, type RunImplementationTask } from "../src/shared/schema";
import {
  AUTO_VERIFICATION_DEBUG_MAX_ATTEMPTS,
  countAutomaticVerificationDebugAttempts,
  targetedVerificationCommand
} from "../src/main/storage/runEngine";
import { ensureFixtureProject, loadProject } from "../src/main/storage/projectStore";

const temporaryRoots: string[] = [];

async function fixtureProject() {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-recovery-verification-test-"));
  temporaryRoots.push(projectRoot);
  await ensureFixtureProject(projectRoot);
  return projectRoot;
}

function fixtureRun(overrides: Record<string, unknown> = {}) {
  return runSchema.parse({
    id: "run-recovery-verification",
    flowId: "flow-main",
    providerId: "provider-test",
    status: "coding",
    phase: "coding",
    effort: "high",
    promptSummary: "Build and verify the project",
    permission: { decision: "allowed" },
    createdAt: "2026-07-26T12:00:00.000Z",
    ...overrides
  });
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("implementation recovery verification", () => {
  it("counts the persisted automatic-debug attempt exactly once and exposes a real ten-pass budget", async () => {
    const run = fixtureRun({
      origin: "auto-verification-debug",
      automaticVerificationDebugAttempts: 4,
      guidance: {
        text: "Automatic verification debug pass 4/10.",
        evidence: ["last-error"]
      }
    });

    await expect(countAutomaticVerificationDebugAttempts("/unused", run)).resolves.toBe(4);
    expect(AUTO_VERIFICATION_DEBUG_MAX_ATTEMPTS).toBe(10);
  });

  it("runs the test suite for a test-authoring todo even when its light command only typechecks", async () => {
    const projectRoot = await fixtureProject();
    await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({
      name: "verification-fixture",
      scripts: {
        test: "vitest run",
        typecheck: "tsc --noEmit",
        build: "vite build"
      }
    }), "utf8");
    const bundle = await loadProject(projectRoot);
    const task: RunImplementationTask = {
      id: "task-tests",
      title: "Add component tests",
      relevantFiles: ["src/App.test.ts"],
      acceptanceCriteria: ["The component test suite passes."],
      lightVerificationCommand: "npm run typecheck",
      verificationCommand: "npm run build",
      status: "doing"
    };

    await expect(targetedVerificationCommand(projectRoot, bundle, fixtureRun(), task))
      .resolves.toMatch(/(?:^|&& )npm run test$/);
  });

  it("uses the declared full acceptance command once a normal todo claims completion", async () => {
    const projectRoot = await fixtureProject();
    await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({
      name: "verification-fixture",
      scripts: {
        typecheck: "tsc --noEmit",
        build: "vite build"
      }
    }), "utf8");
    const bundle = await loadProject(projectRoot);
    const task: RunImplementationTask = {
      id: "task-contact",
      title: "Add the contact page",
      acceptanceCriteria: ["The production build includes the contact route."],
      lightVerificationCommand: "npm run typecheck",
      verificationCommand: "npm run build",
      status: "doing"
    };

    await expect(targetedVerificationCommand(projectRoot, bundle, fixtureRun(), task))
      .resolves.toMatch(/(?:^|&& )npm run typecheck$/);
    await expect(targetedVerificationCommand(projectRoot, bundle, fixtureRun(), task, {
      taskCompletionClaimed: true
    })).resolves.toMatch(/(?:^|&& )npm run build$/);
  });

  it("replays the exact failed finite command during automatic debug checkpoints", async () => {
    const projectRoot = await fixtureProject();
    await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({
      name: "verification-fixture",
      scripts: {
        test: "vitest run",
        typecheck: "tsc --noEmit",
        build: "vite build"
      }
    }), "utf8");
    const bundle = await loadProject(projectRoot);
    const run = fixtureRun({
      origin: "auto-verification-debug",
      status: "debugging",
      phase: "debugging",
      automaticVerificationDebugAttempts: 2,
      lastVerification: {
        command: "npm run test && npm run build",
        exitCode: 1,
        at: "2026-07-26T12:05:00.000Z"
      }
    });

    await expect(targetedVerificationCommand(projectRoot, bundle, run, null))
      .resolves.toMatch(/(?:^|&& )npm run test && npm run build$/);
  });
});
