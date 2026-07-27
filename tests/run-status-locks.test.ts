import { describe, expect, it } from "vitest";
import { isRunBlockingNewChange } from "../src/renderer/src/utils/runStatus";
import { isRunBlockingProjectChanges } from "../src/shared/runStatus";
import type { Run } from "../src/shared/schema";

function runWithStatus(status: Run["status"], queueRemovedAt?: string): Run {
  return { status, queueRemovedAt } as Run;
}

describe("project-change run locks", () => {
  it.each(["needs-retry", "needs-replan"] satisfies Run["status"][])(
    "treats %s as a paused recovery gate instead of an active editor lock",
    (status) => {
      const run = runWithStatus(status);
      expect(isRunBlockingProjectChanges(run)).toBe(false);
      expect(isRunBlockingNewChange(run)).toBe(false);
    }
  );

  it.each(["planning", "awaiting-plan-review", "coding", "awaiting-code-review", "verifying"] satisfies Run["status"][])(
    "keeps %s locked while execution or review can still resume automatically",
    (status) => {
      const run = runWithStatus(status);
      expect(isRunBlockingProjectChanges(run)).toBe(true);
      expect(isRunBlockingNewChange(run)).toBe(true);
    }
  );

  it("does not let a removed queue entry keep the project locked", () => {
    expect(isRunBlockingProjectChanges(runWithStatus("coding", new Date().toISOString()))).toBe(false);
  });
});
