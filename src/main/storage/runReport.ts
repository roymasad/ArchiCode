import path from "node:path";
import { artifactSchema, runSchema } from "../../shared/schema";
import type { Artifact, LlmUsage, ProjectBundle, Run, RunReport } from "../../shared/schema";
import { callProvider } from "../providers";
import { id, iso, readJson, writeJson } from "./persistence";
import { loadProject } from "./projectStore";
import { persistRunUsage, readRun, writeRun } from "./runLogs";

// End-of-job statement of work, written in two stages.
//
// Finalization writes a report straight from the run's own record: instant, no
// provider call, so a finished job never waits on the network and no background
// LLM traffic trails a run that nobody reads. Opening the report page upgrades
// that record into a model-authored narrative and persists it, so the cost is
// paid once and only for jobs someone actually asks about.
//
// Either way the result is one markdown document, persisted as a `run-report`
// artifact, that the report page, the artifact browser, and chat/build agents
// all read through the same path. The deterministic facts appendix is always
// present, so the report stays accurate even with no provider configured.

// Identifies a job-report request among a project's provider traffic, so
// callers reasoning about a run's own phases can tell the two apart.
export const RUN_REPORT_PROMPT_MARKER = "end-of-job statement of work (SOW) report";

const REPORT_LOG_TAIL = 60;
const REPORT_ERROR_TAIL = 24;
const REPORT_LIST_LIMIT = 40;
const REPORT_NARRATIVE_LIMIT = 24_000;

const inFlightReports = new Map<string, Promise<RunReport>>();

export type RunReportResult = RunReport;

export function runReportArtifactPath(runId: string): string {
  return `.archicode/artifacts/${runId}-report.json`;
}

// AI Implement and debug jobs get a report however they ended — succeeded,
// failed or cancelled. The only runs left out are the two toolbar discovery
// runs, which set up build/run configuration rather than implement anything.
// Note that `run.command` is NOT a disqualifier: an implement run carries its
// verification command there, e.g. `npm run build`.
export function isRunReportEligible(run: Run): boolean {
  if (!isTerminal(run)) return false;
  return run.purpose !== "build-discovery" && run.purpose !== "run-discovery";
}

function isTerminal(run: Run): boolean {
  return run.status === "succeeded" || run.status === "failed" || run.status === "cancelled";
}

function truncate(value: string, limit: number): string {
  const text = value.trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function durationLabel(run: Run): string {
  const start = run.startedAt ?? run.createdAt;
  const end = run.completedAt;
  if (!start || !end) return "unknown";
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function costLabel(usage: LlmUsage | undefined): string {
  if (!usage) return "not recorded";
  const tokens = usage.inputTokens + usage.outputTokens;
  const cost = typeof usage.costUsd === "number" ? `$${usage.costUsd.toFixed(4)}` : "cost unavailable";
  return `${cost} · ${tokens.toLocaleString("en-US")} tokens · ${usage.calls} call${usage.calls === 1 ? "" : "s"}`;
}

function runSubject(bundle: ProjectBundle | null, run: Run): string {
  const flow = bundle?.flows.find((candidate) => candidate.id === run.flowId);
  const node = flow?.nodes.find((candidate) => candidate.id === run.nodeId);
  if (node) return node.title;
  if (flow) return flow.name;
  return run.promptSummary || run.id;
}

function scopeLabel(bundle: ProjectBundle | null, run: Run): string {
  const flow = bundle?.flows.find((candidate) => candidate.id === run.flowId);
  const node = flow?.nodes.find((candidate) => candidate.id === run.nodeId);
  const parts = [flow ? `flow "${flow.name}"` : `flow ${run.flowId}`];
  if (node) parts.push(`node "${node.title}" (${node.type})`);
  const affected = run.affectedNodeIds.filter((nodeId) => nodeId !== run.nodeId);
  if (affected.length) {
    const titles = affected
      .map((nodeId) => flow?.nodes.find((candidate) => candidate.id === nodeId)?.title ?? nodeId)
      .slice(0, REPORT_LIST_LIMIT);
    parts.push(`also touching ${titles.join(", ")}`);
  }
  return parts.join(" · ");
}

async function changedFilesForRun(projectRoot: string, bundle: ProjectBundle | null, run: Run): Promise<string[]> {
  const artifacts = (bundle?.artifacts ?? []).filter((artifact) => run.sourceDiffArtifactIds.includes(artifact.id));
  const paths = new Set<string>();
  for (const artifact of artifacts) {
    const value = await readJson<Record<string, unknown> | null>(path.join(projectRoot, artifact.path), null).catch(() => null);
    const diff = typeof value?.diff === "string" ? value.diff : "";
    for (const match of diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
      if (match[2]) paths.add(match[2]);
    }
  }
  return [...paths].sort();
}

// Everything the narrative model is allowed to reason from. Facts only: the
// model summarizes this packet, it does not re-inspect the project.
function buildReportEvidence(bundle: ProjectBundle | null, run: Run, changedFiles: string[]): string {
  const implementation = run.implementation;
  const memory = run.runMemory;
  const errorLines = run.logs
    .filter((entry) => entry.stream === "stderr")
    .slice(-REPORT_ERROR_TAIL)
    .map((entry) => `- ${truncate(entry.text, 400)}`);
  const logTail = run.logs
    .slice(-REPORT_LOG_TAIL)
    .map((entry) => `[${entry.stream}] ${truncate(entry.text, 300)}`);

  const sections: string[] = [
    `Run id: ${run.id}`,
    `Requested work: ${run.promptSummary}`,
    `Final status: ${run.status}${run.stoppedAtPhase ? ` (stopped in phase ${run.stoppedAtPhase})` : ""}`,
    `Scope: ${scopeLabel(bundle, run)}`,
    `Effort: ${run.effort}`,
    `Started: ${run.startedAt ?? run.createdAt} · Completed: ${run.completedAt ?? "unknown"} · Duration: ${durationLabel(run)}`,
    `Final handoff text: ${run.runInstructions ?? "none"}`
  ];

  if (implementation) {
    sections.push([
      `Implementation batches used: ${implementation.currentBatch}/${implementation.maxBatches}`,
      implementation.summary ? `Implementation summary: ${implementation.summary}` : "",
      implementation.fallbackReason ? `Planning fallback reason: ${implementation.fallbackReason}` : "",
      implementation.needsMoreWork ? "The agent reported that work remains unfinished." : "",
      implementation.needsReplan ? `Replan requested: ${implementation.needsReplan.reason}` : "",
      implementation.tasks.length
        ? `Tasks:\n${implementation.tasks.slice(0, REPORT_LIST_LIMIT).map((task) => `- [${task.status}] ${task.title}${task.summary ? ` — ${task.summary}` : ""}`).join("\n")}`
        : "",
      implementation.checkpoints.length
        ? `Batch checkpoints:\n${implementation.checkpoints.slice(-REPORT_LIST_LIMIT).map((checkpoint) => {
            const verification = checkpoint.verification
              ? ` verification: ${checkpoint.verification.passed ? "passed" : "failed"} (${checkpoint.verification.command})`
              : "";
            return `- batch ${checkpoint.batchNumber} [${checkpoint.phase}/${checkpoint.status}] ${checkpoint.summary ?? "no summary"}${verification}`;
          }).join("\n")}`
        : ""
    ].filter(Boolean).join("\n"));
  }

  if (memory) {
    sections.push([
      memory.goal ? `Agent goal: ${memory.goal}` : "",
      memory.completedWork.length ? `Completed work:\n${memory.completedWork.slice(0, REPORT_LIST_LIMIT).map((item) => `- ${item}`).join("\n")}` : "",
      memory.decisions.length ? `Decisions:\n${memory.decisions.slice(0, REPORT_LIST_LIMIT).map((item) => `- ${item}`).join("\n")}` : "",
      memory.constraints.length ? `Constraints observed:\n${memory.constraints.slice(0, REPORT_LIST_LIMIT).map((item) => `- ${item}`).join("\n")}` : "",
      memory.failedAttempts.length ? `Failed attempts:\n${memory.failedAttempts.slice(0, REPORT_LIST_LIMIT).map((item) => `- ${item}`).join("\n")}` : "",
      memory.verification.length ? `Verification notes:\n${memory.verification.slice(0, REPORT_LIST_LIMIT).map((item) => `- ${item}`).join("\n")}` : "",
      memory.openQuestions.length ? `Open questions:\n${memory.openQuestions.slice(0, REPORT_LIST_LIMIT).map((item) => `- ${item}`).join("\n")}` : "",
      memory.nextStep ? `Suggested next step: ${memory.nextStep}` : ""
    ].filter(Boolean).join("\n"));
  }

  if (changedFiles.length) {
    sections.push(`Changed files (${changedFiles.length}):\n${changedFiles.slice(0, 200).map((file) => `- ${file}`).join("\n")}`);
  } else {
    sections.push("Changed files: none recorded for this run.");
  }

  if (run.lastVerification) {
    sections.push(`Last verification command: \`${run.lastVerification.command}\` exited with ${run.lastVerification.exitCode ?? "no exit code"} at ${run.lastVerification.at}`);
  }
  if (run.reviewDecisions.length) {
    sections.push(`Review decisions:\n${run.reviewDecisions.map((decision) => `- ${decision.kind}: ${decision.decision}${decision.reason ? ` — ${decision.reason}` : ""}`).join("\n")}`);
  }
  if (run.mcpToolCalls.length) {
    const calls = run.mcpToolCalls.slice(-REPORT_LIST_LIMIT)
      .map((call) => `- ${call.serverLabel ?? call.serverId}/${call.toolName} [${call.status}]${call.error ? ` error: ${truncate(call.error, 200)}` : ""}`);
    sections.push(`MCP tool calls (${run.mcpToolCalls.length} total):\n${calls.join("\n")}`);
  }
  if (errorLines.length) {
    sections.push(`Error output:\n${errorLines.join("\n")}`);
  }
  sections.push(`Log tail:\n${logTail.join("\n")}`);

  return sections.filter(Boolean).join("\n\n");
}

function narrativePrompt(run: Run, subject: string): string {
  return [
    `You are writing the ${RUN_REPORT_PROMPT_MARKER} for a finished ArchiCode implementation run.`,
    "The reader is the developer who queued the job and was not watching it. They need to know exactly what was done, what was verified, and what to watch out for.",
    "",
    `Job subject: ${subject}`,
    `Final status: ${run.status}`,
    "",
    "Write GitHub-flavored markdown with exactly these level-2 sections, in this order:",
    "## Summary",
    "## Objective and Scope",
    "## Work Performed",
    "## Files Changed",
    "## Verification",
    "## Decisions and Trade-offs",
    "## Notes, Risks and Follow-ups",
    "",
    "Rules:",
    "- Ground every statement in the evidence packet. Never invent files, commands, tests, or outcomes that are not in it.",
    "- If a section has no evidence, say so plainly in one sentence rather than padding it.",
    "- 'Summary' is 2-4 sentences a non-author can read standing up.",
    "- 'Work Performed' is a bulleted list of concrete changes, each tied to what it accomplishes.",
    "- 'Files Changed' groups the changed files by intent and explains why each group changed. Do not simply repeat the raw list; the report already prints it verbatim in an appendix.",
    "- 'Verification' states what was actually run and its result, and names what was NOT verified.",
    "- 'Notes, Risks and Follow-ups' is where unfinished work, blockers, assumptions, and anything the developer should double-check belongs. Be candid; a failed or partial job needs an honest account of where it stopped.",
    "- Do not add a title heading, a preamble, or a closing sign-off. Start directly with '## Summary'.",
    "- Do not wrap the whole response in a code fence.",
    "- Return prose, not data. Never emit JSON, never emit an archicodePatch envelope, and never propose file operations. This is a report about work already finished, not a request to do work."
  ].join("\n");
}

// A run's headline: what the job actually accomplished, in the agent's own
// words. `promptSummary` is the harness's boilerplate instruction template on
// queued runs, so it is the last resort rather than the first choice.
function reportSubtitle(run: Run): string {
  const candidate = run.implementation?.summary?.trim()
    || run.runMemory?.summary?.trim()
    || run.runMemory?.goal?.trim()
    || run.promptSummary.trim();
  return truncate(candidate.replace(/\s+/g, " ").replace(/\s*Diff:\s*\d+\s*changed files?\.?$/i, ""), 400);
}

// Guards against a provider answering with something that is not a report at
// all. Local CLI agents in a project full of patch contracts will happily
// return an archicodePatch envelope; that must never reach the reader.
function looksLikeReportNarrative(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 120) return false;
  if (/^[[{]/.test(trimmed)) return false;
  if (/"?archicodePatch"?\s*:/.test(trimmed)) return false;
  if (/"?(schemaVersion|sourceAttribution|implementationStatus|operations)"?\s*:/.test(trimmed)) return false;
  const headings = (trimmed.match(/^##\s+\S/gm) ?? []).length;
  return headings >= 3;
}

// The run's own memory card is harness bookkeeping as much as it is a record:
// `goal` holds the queued instruction template, `decisions` collects entries
// like "Implementation effort: fast", and `completedWork` repeats the batch
// checkpoints. A report parrots none of that.
const HARNESS_BOILERPLATE = [
  /abort coding and ask clarification questions/i,
  /let ArchiCode verify with:/i,
  /mark affected nodes as needing attention/i
];

const MEMORY_NOISE = [
  /^implementation effort:/i,
  /^planned \d+ implementation task/i,
  /^finish coding and move toward/i,
  /^source diff artifact /i,
  /^run context prepared/i,
  /^preparing context before/i
];

function isHarnessBoilerplate(text: string): boolean {
  return HARNESS_BOILERPLATE.some((pattern) => pattern.test(text));
}

function withoutMemoryNoise(items: string[]): string[] {
  return items.map((item) => item.trim()).filter((item) => item && !MEMORY_NOISE.some((pattern) => pattern.test(item)));
}

// Batch summaries, task summaries and completedWork routinely restate each
// other verbatim. Collapse them so a reader sees each fact once.
// A single implementation task often packs several distinct changes into one
// paragraph. Split those into their own bullets so the section is scannable.
function splitDenseWorkItem(item: string): string[] {
  if (item.length <= 240) return [item];
  const sentences = item
    .split(/(?<=\.)\s+(?=[A-Z])/)
    .map((part) => part.trim())
    // "Implements node-x and node-y." is graph attribution, not work done.
    .filter((part) => part && !/^implements node-/i.test(part));
  return sentences.length > 1 ? sentences : [item];
}

function dedupeLines(items: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const item of items) {
    const cleaned = item.replace(/\s*Diff:\s*\d+\s*changed files?\.?$/i, "").trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase().replace(/^batch \d+:\s*/i, "").replace(/\W+/g, " ").trim();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(cleaned);
  }
  return kept;
}

// What the job was actually for, taken from the graph it targeted rather than
// from the instruction template the queue wrote.
function objectiveNarrative(bundle: ProjectBundle | null, run: Run): string {
  const flow = bundle?.flows.find((candidate) => candidate.id === run.flowId);
  const targetIds = [run.nodeId, ...run.affectedNodeIds].filter((value): value is string => Boolean(value));
  const nodes = [...new Set(targetIds)]
    .map((nodeId) => flow?.nodes.find((candidate) => candidate.id === nodeId))
    .filter((node): node is NonNullable<typeof node> => Boolean(node));
  const described = nodes
    .filter((node) => node.description?.trim())
    .slice(0, REPORT_LIST_LIMIT)
    .map((node) => `- **${node.title}** — ${truncate(node.description.replace(/\s+/g, " "), 400)}`);
  if (described.length) return [`This job targeted ${scopeLabel(bundle, run)}.`, "", ...described].join("\n");

  const memoryGoal = run.runMemory?.goal?.trim();
  if (memoryGoal && !isHarnessBoilerplate(memoryGoal)) return memoryGoal;
  if (!isHarnessBoilerplate(run.promptSummary)) return run.promptSummary.trim();
  return `This job targeted ${scopeLabel(bundle, run)}.`;
}

function deterministicNarrative(bundle: ProjectBundle | null, run: Run, changedFiles: string[], reason: string): string {
  const implementation = run.implementation;
  const memory = run.runMemory;
  const list = (items: string[]): string => items.length ? items.map((item) => `- ${item}`).join("\n") : "- None recorded.";
  const tasks = implementation?.tasks ?? [];
  const unfinished = tasks.filter((task) => task.status !== "done");
  const outcome = run.status === "succeeded"
    ? "The job finished successfully."
    : run.status === "failed"
      ? "The job failed."
      : "The job was cancelled before it finished.";
  const batches = implementation?.currentBatch ?? 1;

  const workPerformed = dedupeLines([
    ...tasks.filter((task) => task.status === "done").flatMap((task) => splitDenseWorkItem(`${task.title}${task.summary ? ` — ${task.summary}` : ""}`)),
    ...(implementation?.checkpoints ?? []).flatMap((checkpoint) => checkpoint.summary ? [checkpoint.summary] : []),
    ...withoutMemoryNoise(memory?.completedWork ?? [])
  ]);

  return [
    "## Summary",
    "",
    [
      outcome,
      reportSubtitle(run),
      changedFiles.length
        ? `It changed ${changedFiles.length} file${changedFiles.length === 1 ? "" : "s"} across ${batches} batch${batches === 1 ? "" : "es"} in ${durationLabel(run)}.`
        : `No source files were changed. Elapsed time was ${durationLabel(run)}.`
    ].join(" "),
    "",
    "## Objective and Scope",
    "",
    objectiveNarrative(bundle, run),
    "",
    "## Work Performed",
    "",
    list(workPerformed),
    "",
    "## Files Changed",
    "",
    changedFiles.length
      ? `${changedFiles.length} file${changedFiles.length === 1 ? "" : "s"}; the full list is in the appendix below.`
      : "No source diff was recorded for this run.",
    "",
    "## Verification",
    "",
    verificationNarrative(run),
    "",
    "## Decisions and Trade-offs",
    "",
    list(dedupeLines(withoutMemoryNoise(memory?.decisions ?? []))),
    "",
    "## Notes, Risks and Follow-ups",
    "",
    list(dedupeLines([
      ...unfinished.map((task) => `Not finished (${task.status}): ${task.title}`),
      ...withoutMemoryNoise(memory?.failedAttempts ?? []).map((item) => `Failed attempt: ${item}`),
      ...withoutMemoryNoise(memory?.openQuestions ?? []).map((item) => `Open question: ${item}`),
      ...(implementation?.needsMoreWork ? ["The agent reported that work remains unfinished."] : []),
      ...(implementation?.needsReplan ? [`Replan requested: ${implementation.needsReplan.reason}`] : []),
      ...(implementation?.fallbackReason ? [`Planning fallback: ${implementation.fallbackReason}`] : []),
      // A mid-run "next step" hint is stale once the job has succeeded.
      ...(run.status !== "succeeded" ? withoutMemoryNoise([memory?.nextStep ?? ""]) : [])
    ])),
    "",
    `_${reason}_`
  ].join("\n");
}

function verificationNarrative(run: Run): string {
  const checkpointChecks = (run.implementation?.checkpoints ?? [])
    .map((checkpoint) => checkpoint.verification)
    .filter((verification): verification is NonNullable<typeof verification> => Boolean(verification));
  const lines = checkpointChecks.map((verification) => {
    // Checkpoint summaries are usually "Targeted verification passed: <cmd>",
    // which the line already says. Only keep a summary that adds something.
    const summary = verification.summary?.trim() ?? "";
    const redundant = !summary
      || summary.includes(verification.command)
      || /^targeted verification (passed|failed)/i.test(summary);
    return `- \`${verification.command}\` ${verification.passed ? "passed" : "failed"}${redundant ? "" : ` — ${summary}`}`;
  });
  if (run.lastVerification) {
    lines.push(`- \`${run.lastVerification.command}\` exited with ${run.lastVerification.exitCode ?? "no exit code"}.`);
  }
  return lines.length ? lines.join("\n") : "No verification command was recorded for this run.";
}

function reportAppendix(bundle: ProjectBundle | null, run: Run, changedFiles: string[]): string {
  const rows: Array<[string, string]> = [
    ["Run id", `\`${run.id}\``],
    ["Status", run.status],
    ["Purpose", run.purpose ?? "implement"],
    ["Effort", run.effort],
    ["Provider", run.providerId],
    ["Scope", scopeLabel(bundle, run)],
    ["Started", run.startedAt ?? run.createdAt],
    ["Completed", run.completedAt ?? "unknown"],
    ["Duration", durationLabel(run)],
    ["LLM usage", costLabel(run.usage)],
    ["Batches", run.implementation ? `${run.implementation.currentBatch}/${run.implementation.maxBatches}` : "n/a"],
    ["Changed files", String(changedFiles.length)],
    ["MCP tool calls", String(run.mcpToolCalls.length)],
    ["Source diff artifacts", run.sourceDiffArtifactIds.length ? run.sourceDiffArtifactIds.map((value) => `\`${value}\``).join(", ") : "none"],
    ["Plan artifacts", run.planArtifactIds.length ? run.planArtifactIds.map((value) => `\`${value}\``).join(", ") : "none"]
  ];
  const checkpoints = run.implementation?.checkpoints ?? [];
  return [
    "## Appendix: Run Facts",
    "",
    "| Field | Value |",
    "| --- | --- |",
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
    "",
    "### Changed files",
    "",
    changedFiles.length ? changedFiles.map((file) => `- \`${file}\``).join("\n") : "- None recorded.",
    "",
    "### Batch checkpoints",
    "",
    checkpoints.length
      ? checkpoints.map((checkpoint) => {
          const verification = checkpoint.verification
            ? ` — verification ${checkpoint.verification.passed ? "passed" : "failed"}: \`${checkpoint.verification.command}\``
            : "";
          return `- Batch ${checkpoint.batchNumber} (${checkpoint.phase}, ${checkpoint.status}): ${checkpoint.summary ?? "no summary"}${verification}`;
        }).join("\n")
      : "- None recorded.",
    "",
    "### Final handoff",
    "",
    run.runInstructions ? run.runInstructions : "No handoff text was recorded."
  ].join("\n");
}

function reportHeader(run: Run, subject: string): string {
  return [
    `# Job Report: ${subject}`,
    "",
    `**Status:** ${run.status} · **Completed:** ${run.completedAt ?? "unknown"} · **Duration:** ${durationLabel(run)} · **Run:** \`${run.id}\``,
    "",
    ""
  ].join("\n");
}

async function composeReport(
  projectRoot: string,
  bundle: ProjectBundle | null,
  run: Run,
  options: { narrate: boolean }
): Promise<{ text: string; narrated: boolean }> {
  const subject = runSubject(bundle, run);
  const changedFiles = await changedFilesForRun(projectRoot, bundle, run);
  const provider = bundle?.project.settings.providers.find((candidate) => candidate.id === run.providerId);

  let narrative: string;
  let narrated = false;
  if (!options.narrate) {
    narrative = deterministicNarrative(bundle, run, changedFiles, "This report was written from the run's own record the moment the job finished.");
  } else if (!provider || provider.kind === "offline-manual") {
    narrative = deterministicNarrative(bundle, run, changedFiles, "No online provider was available to narrate this job.");
  } else {
    // The evidence packet is only assembled when a model is going to read it.
    const evidence = buildReportEvidence(bundle, run, changedFiles);
    const usages: LlmUsage[] = [];
    let rejection = "";
    try {
      let accepted = "";
      // One corrective retry: a coding agent primed by this project's patch
      // contracts can answer with an archicodePatch envelope instead of a
      // report. Anything that is not a report is refused, never shown.
      for (const attempt of [0, 1]) {
        const instruction = attempt === 0
          ? narrativePrompt(run, subject)
          : [
              narrativePrompt(run, subject),
              "",
              "Your previous answer was rejected because it was not a report. Do not return JSON or an archicodePatch. Write the markdown sections listed above and nothing else."
            ].join("\n");
        const output = await callProvider(provider, evidence.slice(0, 120_000), instruction, {
          projectRoot,
          webSearchEnabled: false,
          phase: "summarizing",
          bareExtraction: true,
          cacheSessionId: run.id,
          onUsage: (usage) => usages.push(usage)
        });
        const cleaned = output.replace(/^```(?:markdown|md)?\s*\n?/i, "").replace(/\n?```\s*$/i, "").trim();
        if (looksLikeReportNarrative(cleaned)) {
          accepted = cleaned;
          break;
        }
        rejection = cleaned.length
          ? "The provider answered with something other than a report, so ArchiCode kept the record-based one."
          : "The provider returned an empty report narrative.";
      }
      narrated = Boolean(accepted);
      narrative = narrated
        ? truncate(accepted, REPORT_NARRATIVE_LIMIT)
        : deterministicNarrative(bundle, run, changedFiles, rejection);
    } catch (error) {
      narrative = deterministicNarrative(
        bundle,
        run,
        changedFiles,
        `The provider could not narrate this job (${error instanceof Error ? error.message : String(error)}).`
      );
    }
    if (usages.length) await persistRunUsage(projectRoot, run.id, "summarizing", usages).catch(() => undefined);
  }

  return {
    narrated,
    text: [
      reportHeader(run, subject),
      narrative.trim(),
      "",
      reportAppendix(bundle, run, changedFiles)
    ].join("\n")
  };
}

// Writes the report artifact and links it back onto the run document. The
// payload lives inside the artifact JSON under `content`, which is one of the
// keys readArtifactText unwraps, so agent tools and the artifact browser get
// the markdown itself rather than a JSON envelope. `narrated` records whether
// a model wrote the body, so opening the page can upgrade a record-only report
// exactly once instead of on every read.
async function writeRunReportArtifact(projectRoot: string, run: Run, text: string, narrated: boolean): Promise<Artifact> {
  const artifact: Artifact = artifactSchema.parse({
    id: id("report"),
    type: "run-report",
    title: `Job report ${run.id}`,
    path: runReportArtifactPath(run.id),
    nodeId: run.nodeId,
    runId: run.id,
    mediaType: "text/markdown",
    summary: `Statement of work for run ${run.id} (${run.status}).`,
    promptSummary: run.promptSummary,
    sizeBytes: Buffer.byteLength(text, "utf8"),
    createdAt: iso()
  });
  await writeJson(path.join(projectRoot, artifact.path), { ...artifact, narrated, content: text });
  return artifact;
}

async function readStoredReport(
  projectRoot: string,
  bundle: ProjectBundle | null,
  artifactId: string
): Promise<{ artifact: Artifact; text: string; narrated: boolean } | null> {
  const artifact = bundle?.artifacts.find((candidate) => candidate.id === artifactId);
  if (!artifact) return null;
  const value = await readJson<Record<string, unknown> | null>(path.join(projectRoot, artifact.path), null).catch(() => null);
  if (typeof value?.content !== "string") return null;
  return { artifact, text: value.content, narrated: value.narrated === true };
}

async function linkReportToRun(projectRoot: string, runId: string, artifactId: string): Promise<void> {
  const latest = await readRun(projectRoot, runId).catch(() => null);
  if (!latest || latest.reportArtifactId === artifactId) return;
  await writeRun(projectRoot, runSchema.parse({ ...latest, reportArtifactId: artifactId }));
}

// Called while a run is being finalized, before it is persisted. Deterministic
// and fast: no provider call, so a finished job never waits on the network and
// never adds background traffic. Returns the artifact id to stamp on the run.
export async function writeFinalizedRunReport(projectRoot: string, run: Run): Promise<string | null> {
  if (!isTerminal(run) || !isRunReportEligible(run)) return null;
  try {
    const bundle = await loadProject(projectRoot).catch(() => null);
    const composed = await composeReport(projectRoot, bundle, run, { narrate: false });
    const artifact = await writeRunReportArtifact(projectRoot, run, composed.text, composed.narrated);
    return artifact.id;
  } catch {
    // A missing report must never turn a finished run into a failed one.
    return null;
  }
}

// Returns the run's report, upgrading a record-only report to a model-authored
// statement of work the first time someone actually reads it. `force` rewrites
// the narrative even when one is already stored.
export async function generateRunReport(
  projectRoot: string,
  runId: string,
  options: { force?: boolean; run?: Run } = {}
): Promise<RunReportResult> {
  const key = `${projectRoot}::${runId}`;
  const existing = inFlightReports.get(key);
  if (existing) return existing;

  const task = (async (): Promise<RunReportResult> => {
    const bundle = await loadProject(projectRoot).catch(() => null);
    const run = options.run ?? await readRun(projectRoot, runId);
    if (!isTerminal(run)) throw new Error("A job report is only available once the run has finished.");

    if (!options.force && run.reportArtifactId) {
      const stored = await readStoredReport(projectRoot, bundle, run.reportArtifactId);
      if (stored?.narrated) return { artifact: stored.artifact, text: stored.text };
    }

    const composed = await composeReport(projectRoot, bundle, run, { narrate: true });
    const artifact = await writeRunReportArtifact(projectRoot, run, composed.text, composed.narrated);
    await linkReportToRun(projectRoot, runId, artifact.id);
    return { artifact, text: composed.text };
  })();

  inFlightReports.set(key, task);
  try {
    return await task;
  } finally {
    inFlightReports.delete(key);
  }
}

// The stored report as-is, without triggering a model call.
export async function readRunReport(projectRoot: string, runId: string): Promise<RunReportResult | null> {
  const run = await readRun(projectRoot, runId).catch(() => null);
  if (!run?.reportArtifactId) return null;
  const bundle = await loadProject(projectRoot).catch(() => null);
  const stored = await readStoredReport(projectRoot, bundle, run.reportArtifactId);
  return stored ? { artifact: stored.artifact, text: stored.text } : null;
}
