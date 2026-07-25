import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSchema } from "../src/shared/schema";
import type { Run } from "../src/shared/schema";
import { ensureFixtureProject, loadProject } from "../src/main/storage/projectStore";
import { readArtifactText } from "../src/main/storage/patches";
import { readRun } from "../src/main/storage/runLogs";
import { generateRunReport, isRunReportEligible, readRunReport, writeFinalizedRunReport } from "../src/main/storage/runReport";

const callProvider = vi.hoisted(() => vi.fn());

vi.mock("../src/main/providers", async () => {
  const actual = await vi.importActual<typeof import("../src/main/providers")>("../src/main/providers");
  return { ...actual, callProvider };
});

// A narrative shaped like a real report, so tests exercise the same acceptance
// rules the provider output has to pass.
function narrativeFixture(summary: string): string {
  return [
    "## Summary",
    summary,
    "## Objective and Scope",
    "Queue worker retry behaviour.",
    "## Work Performed",
    "- Added an exponential backoff helper and wired it into the worker.",
    "## Files Changed",
    "The worker and its tests.",
    "## Verification",
    "`npm test` exited 0.",
    "## Decisions and Trade-offs",
    "- Full jitter over equal jitter.",
    "## Notes, Risks and Follow-ups",
    "- The retry cap is not configurable yet."
  ].join("\n\n");
}

async function setupFinishedRun(overrides: Partial<Run> = {}): Promise<{ projectRoot: string; run: Run }> {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-run-report-"));
  await ensureFixtureProject(projectRoot);
  const run = runSchema.parse({
    id: "run-report-subject",
    flowId: "flow-main",
    nodeId: "node-orchestrator",
    providerId: "openai-compatible",
    purpose: "implement",
    status: "succeeded",
    phase: "complete",
    effort: "high",
    promptSummary: "Add retry backoff to the queue worker",
    // Implementation runs carry their verification command here, as the real
    // queue writes them.
    command: "npm run build",
    permission: { decision: "allowed", reason: "No shell command requested." },
    runInstructions: "Run completed without detected verification failures.",
    lastVerification: { command: "npm test", exitCode: 0, at: new Date().toISOString() },
    implementation: {
      currentBatch: 2,
      maxBatches: 6,
      tasks: [
        { id: "task-1", title: "Add exponential backoff", status: "done", summary: "Backoff helper plus wiring" },
        { id: "task-2", title: "Cover the retry path with tests", status: "done" }
      ],
      summary: "Backoff added and covered by tests.",
      checkpoints: [
        {
          id: "checkpoint-1",
          phase: "coding",
          batchNumber: 1,
          status: "changed",
          summary: "Wrote the backoff helper",
          warnings: [],
          quarantinedOperationsCount: 0,
          startedAt: new Date().toISOString()
        }
      ]
    },
    runMemory: {
      decisions: ["Chose full jitter over equal jitter to avoid retry storms"],
      openQuestions: ["Should the cap be configurable per queue?"]
    },
    logs: [],
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    startedAt: new Date(Date.now() - 55_000).toISOString(),
    completedAt: new Date().toISOString(),
    ...overrides
  });
  await writeFile(path.join(projectRoot, ".archicode", "runs", `${run.id}.json`), JSON.stringify(run, null, 2), "utf8");
  return { projectRoot, run };
}

describe("end-of-job run reports", () => {
  afterEach(() => {
    callProvider.mockReset();
  });

  it("writes a readable report artifact and links it back onto the run", async () => {
    callProvider.mockResolvedValue([
      "## Summary",
      "The job added exponential backoff to the queue worker.",
      "## Objective and Scope",
      "Queue worker retries.",
      "## Work Performed",
      "- Added a backoff helper.",
      "## Files Changed",
      "No source diff was recorded.",
      "## Verification",
      "`npm test` exited 0.",
      "## Decisions and Trade-offs",
      "- Full jitter over equal jitter.",
      "## Notes, Risks and Follow-ups",
      "- The retry cap is not configurable yet."
    ].join("\n\n"));

    const { projectRoot, run } = await setupFinishedRun();
    const report = await generateRunReport(projectRoot, run.id);

    expect(report.artifact.type).toBe("run-report");
    expect(report.artifact.runId).toBe(run.id);
    expect(report.artifact.path).toBe(`.archicode/artifacts/${run.id}-report.json`);
    expect(report.text).toContain("# Job Report: Local Agent Orchestrator");
    expect(report.text).toContain("## Notes, Risks and Follow-ups");
    expect(report.text).toContain("## Appendix: Run Facts");
    // The model's narrative is the body; the harness instruction never is.
    expect(report.text).toContain("The job added exponential backoff to the queue worker.");
    expect(report.text).not.toContain("Plan from the whole project using node stages");

    // The run document points at the report, so the queue card and agents find
    // it without scanning the artifacts directory.
    const persisted = await readRun(projectRoot, run.id);
    expect(persisted.reportArtifactId).toBe(report.artifact.id);

    // The artifact is a first-class bundle artifact whose text reads back as
    // the markdown itself, not a JSON envelope.
    const bundle = await loadProject(projectRoot);
    const listed = bundle.artifacts.find((artifact) => artifact.id === report.artifact.id);
    expect(listed?.type).toBe("run-report");
    expect(await readArtifactText(projectRoot, report.artifact.path)).toBe(report.text);

    // A second open reuses the narrated report instead of paying for the model again.
    callProvider.mockClear();
    const reread = await generateRunReport(projectRoot, run.id);
    expect(reread.text).toBe(report.text);
    expect(callProvider).not.toHaveBeenCalled();
  });

  it("leaves a record-only report at finalization without calling a provider", async () => {
    const { projectRoot, run } = await setupFinishedRun();

    const artifactId = await writeFinalizedRunReport(projectRoot, run);
    expect(artifactId).toBeTruthy();
    expect(callProvider).not.toHaveBeenCalled();

    // Agents can read a grounded statement of work for a run nobody opened.
    const linked = runSchema.parse({ ...run, reportArtifactId: artifactId! });
    await writeFile(path.join(projectRoot, ".archicode", "runs", `${run.id}.json`), JSON.stringify(linked, null, 2), "utf8");
    const stored = await readRunReport(projectRoot, run.id);
    expect(stored?.artifact.type).toBe("run-report");
    expect(stored?.text).toContain("written from the run's own record");
    expect(stored?.text).toContain("Add exponential backoff");

    // Opening the report upgrades it to the model-authored narrative, once.
    callProvider.mockResolvedValue(narrativeFixture("The queue worker now backs off between retries."));
    const opened = await generateRunReport(projectRoot, run.id);
    expect(callProvider).toHaveBeenCalledTimes(1);
    expect(opened.text).toContain("The queue worker now backs off between retries.");

    callProvider.mockClear();
    await generateRunReport(projectRoot, run.id);
    expect(callProvider).not.toHaveBeenCalled();
  });

  it("refuses an archicodePatch envelope and keeps the record-based report", async () => {
    // A local coding agent primed by this project's patch contracts answering
    // the report request with a patch. This must never reach the reader.
    callProvider.mockResolvedValue(JSON.stringify({
      archicodePatch: {
        schemaVersion: 1,
        runId: "run-report-subject",
        summary: "Scaffolded the marketing website.",
        runSummary: { implementationStatus: "complete", sourceAttribution: [{ path: "src/App.vue", nodeIds: ["node-x"] }] },
        operations: []
      }
    }, null, 2));

    const { projectRoot, run } = await setupFinishedRun();
    const report = await generateRunReport(projectRoot, run.id);

    expect(report.text).not.toContain("archicodePatch");
    expect(report.text).not.toContain("sourceAttribution");
    expect(report.text).toContain("something other than a report");
    expect(report.text).toContain("## Work Performed");
    // Rejection is retried once before falling back.
    expect(callProvider).toHaveBeenCalledTimes(2);

    // A refused narrative is not cached as narrated, so a later open retries.
    callProvider.mockClear();
    callProvider.mockResolvedValue(narrativeFixture("The job scaffolded the marketing site and it builds cleanly."));
    const reopened = await generateRunReport(projectRoot, run.id);
    expect(callProvider).toHaveBeenCalledTimes(1);
    expect(reopened.text).toContain("builds cleanly");
  });

  it("headlines the work done rather than the harness instruction boilerplate", async () => {
    const boilerplate = "Plan from the whole project using node stages, flags, diffs, notes, artifacts, edges, and acceptance criteria. If required info is missing, abort coding and ask clarification questions as node notes.";
    const { projectRoot, run } = await setupFinishedRun({ promptSummary: boilerplate });

    const artifactId = await writeFinalizedRunReport(projectRoot, run);
    const linked = runSchema.parse({ ...run, reportArtifactId: artifactId! });
    await writeFile(path.join(projectRoot, ".archicode", "runs", `${run.id}.json`), JSON.stringify(linked, null, 2), "utf8");
    const stored = await readRunReport(projectRoot, run.id);

    expect(stored?.text).toContain("Backoff added and covered by tests.");
    expect(stored?.text).not.toContain("abort coding and ask clarification questions");
  });

  it("filters harness bookkeeping out of the record-based report", async () => {
    const boilerplate = "Plan from the whole project using node stages, flags, diffs, notes, artifacts, edges, and acceptance criteria. If required info is missing, abort coding and ask clarification questions as node notes. If sufficient, let ArchiCode verify with: npm run build.";
    const { projectRoot, run } = await setupFinishedRun({
      promptSummary: boilerplate,
      runMemory: {
        // Exactly the shape a real run leaves behind: an instruction template
        // for a goal, harness counters for decisions, and completedWork that
        // restates the batch checkpoint.
        goal: boilerplate,
        decisions: ["Implementation effort: fast", "Planned 4 implementation task(s)."],
        completedWork: ["Wrote the backoff helper. Diff: 14 changed files."],
        nextStep: "Finish coding and move toward review or verification."
      } as Run["runMemory"]
    });

    const artifactId = await writeFinalizedRunReport(projectRoot, run);
    const linked = runSchema.parse({ ...run, reportArtifactId: artifactId! });
    await writeFile(path.join(projectRoot, ".archicode", "runs", `${run.id}.json`), JSON.stringify(linked, null, 2), "utf8");
    const text = (await readRunReport(projectRoot, run.id))!.text;

    const decisions = text.split("## Decisions and Trade-offs")[1].split("##")[0];
    expect(decisions).toContain("None recorded.");
    expect(decisions).not.toContain("Implementation effort");

    // The instruction template never becomes the objective, and a succeeded run
    // does not carry a stale mid-run "next step".
    expect(text).not.toContain("abort coding and ask clarification questions");
    expect(text).not.toContain("Finish coding and move toward review");

    // completedWork that restates the checkpoint appears once, without the
    // diff-count tail the summary line already states.
    const work = text.split("## Work Performed")[1].split("## Files Changed")[0];
    expect(work.match(/Wrote the backoff helper/g)).toHaveLength(1);
    expect(work).not.toContain("Diff: 14 changed files");
  });

  it("still produces a grounded report when the provider call fails", async () => {
    callProvider.mockRejectedValue(new Error("provider offline"));
    const { projectRoot, run } = await setupFinishedRun();

    const report = await generateRunReport(projectRoot, run.id);
    expect(report.text).toContain("provider offline");
    expect(report.text).toContain("Add exponential backoff");
    expect(report.text).toContain("Chose full jitter over equal jitter to avoid retry storms");
    expect(report.text).toContain("## Appendix: Run Facts");
  });

  it("regenerates on request even when a narrated report is already stored", async () => {
    callProvider.mockResolvedValue(narrativeFixture("First narrative describing the finished job."));
    const { projectRoot, run } = await setupFinishedRun();
    await generateRunReport(projectRoot, run.id);

    callProvider.mockResolvedValue(narrativeFixture("Second narrative describing the finished job."));
    const regenerated = await generateRunReport(projectRoot, run.id, { force: true });
    expect(regenerated.text).toContain("Second narrative describing the finished job.");
  });

  it("falls back to the recorded run state when no provider is configured", async () => {
    const { projectRoot, run } = await setupFinishedRun({ providerId: "provider-that-is-not-configured" });

    const report = await generateRunReport(projectRoot, run.id);
    expect(callProvider).not.toHaveBeenCalled();
    expect(report.text).toContain("No online provider was available to narrate this job.");
    expect(report.text).toContain("Add exponential backoff");
  });

  it("refuses to report on a run that has not finished", async () => {
    const { projectRoot, run } = await setupFinishedRun({ status: "coding", phase: "coding", completedAt: undefined });
    await expect(generateRunReport(projectRoot, run.id)).rejects.toThrow(/has finished/);
  });

  it("reports every finished AI Implement or debug job, whatever its outcome", () => {
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      expect(isRunReportEligible({ status, purpose: "implement" } as Run)).toBe(true);
    }
    // The verification command an implement run carries must never gate it.
    expect(isRunReportEligible({ status: "failed", purpose: "implement", command: "npm run build" } as Run)).toBe(true);
    // A runtime debug run carries runProfileId (the service it debugged) and is
    // real work, so it reports too. Run App launches never reach the queue.
    expect(isRunReportEligible({ status: "failed", runProfileId: "profile-web" } as Run)).toBe(true);
    // Only the toolbar discovery runs are left out.
    expect(isRunReportEligible({ status: "succeeded", purpose: "build-discovery" } as Run)).toBe(false);
    expect(isRunReportEligible({ status: "succeeded", purpose: "run-discovery" } as Run)).toBe(false);
    expect(isRunReportEligible({ status: "coding", purpose: "implement" } as Run)).toBe(false);
  });
});
