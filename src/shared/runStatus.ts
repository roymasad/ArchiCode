import type { Run } from "./schema";

/**
 * States whose work can still mutate source or graph state without a new
 * explicit resume action. Recovery gates are deliberately excluded: they are
 * paused snapshots, so the editor and toolbar must remain available.
 */
export const PROJECT_CHANGE_BLOCKING_RUN_STATUSES: ReadonlySet<Run["status"]> = new Set([
  "preparing",
  "queued",
  "needs-permission",
  "running",
  "planning",
  "awaiting-plan-review",
  "coding",
  "awaiting-code-review",
  "debugging",
  "verifying"
]);

export function isRunBlockingProjectChanges(
  run: Pick<Run, "status" | "queueRemovedAt">
): boolean {
  return PROJECT_CHANGE_BLOCKING_RUN_STATUSES.has(run.status) && !run.queueRemovedAt;
}

export function isAutomaticVerificationRepairRun(
  run: Pick<Run, "origin" | "automaticVerificationDebugAttempts" | "guidance" | "logs">
): boolean {
  return run.origin === "auto-verification-debug" ||
    (run.automaticVerificationDebugAttempts ?? 0) > 0 ||
    Boolean(run.guidance?.text.match(/Automatic verification (?:debug|repair)/i)) ||
    run.logs.some((line) => /Automatic (?:debug|repair) pass \d+\/\d+/i.test(line.text));
}

export function isAutomaticVerificationRepairActive(
  run: Pick<Run, "status" | "phase" | "origin" | "automaticVerificationDebugAttempts" | "guidance" | "logs">
): boolean {
  return isAutomaticVerificationRepairRun(run) &&
    (
      run.status === "debugging" ||
      run.status === "verifying" ||
      (run.status === "needs-permission" && run.phase === "debugging")
    );
}
