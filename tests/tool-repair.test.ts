import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isRepairableProjectToolError,
  normalizeProjectToolArguments,
  repairableProjectToolResult
} from "../src/shared/toolRepair";

describe("project-scoped tool argument repair", () => {
  it("normalizes absolute console cwd values inside the project", () => {
    const projectRoot = path.resolve("/tmp/archicode-console-project");
    const rootResult = normalizeProjectToolArguments(
      projectRoot,
      "archicode_console_run_command",
      JSON.stringify({ command: "npm exec vue-tsc -- --noEmit", cwd: projectRoot, timeoutMs: 30_000 })
    );
    const nestedResult = normalizeProjectToolArguments(
      projectRoot,
      "archicode_console_run_command",
      JSON.stringify({ command: "npm test", cwd: path.join(projectRoot, "packages/web") })
    );

    expect(rootResult.changed).toBe(true);
    expect(JSON.parse(rootResult.argumentsJson)).toMatchObject({ cwd: "." });
    expect(JSON.parse(nestedResult.argumentsJson)).toMatchObject({ cwd: "packages/web" });
  });

  it("returns retry guidance instead of making an invalid console cwd fatal", () => {
    const error = new Error("Console tool cwd must be project-relative.");

    expect(isRepairableProjectToolError("archicode_console_run_command", error)).toBe(true);
    expect(repairableProjectToolResult("archicode_console_run_command", error)).toContain("Retry the same finite command");
  });

  it("redirects rejected read-only CLI execution attempts to Delphi without failing chat", () => {
    const error = new Error("npm run is not allowed in the read-only CLI tool.");

    expect(isRepairableProjectToolError("archicode_project_inspect_cli", error)).toBe(true);
    expect(repairableProjectToolResult("archicode_project_inspect_cli", error)).toContain("archicode_spawn_delphi");
  });

  it("defaults only an empty planning rules call to the mandatory read-only inspection", () => {
    const defaulted = normalizeProjectToolArguments(
      "/tmp/archicode-rules-project",
      "archicode_project_manage_rules",
      "{}",
      { defaultEmptyRulesAction: "list_violations" }
    );
    const declaredIntent = normalizeProjectToolArguments(
      "/tmp/archicode-rules-project",
      "archicode_project_manage_rules",
      JSON.stringify({ flowId: "flow-main" }),
      { defaultEmptyRulesAction: "list_violations" }
    );

    expect(defaulted.changed).toBe(true);
    expect(defaulted.repairs).toContain("default-rules-action");
    expect(JSON.parse(defaulted.argumentsJson)).toEqual({ action: "list_violations" });
    expect(declaredIntent).toEqual({
      argumentsJson: JSON.stringify({ flowId: "flow-main" }),
      changed: false
    });
  });

  it("returns targeted retry guidance for a missing rules action", () => {
    const error = new Error("A valid rules action is required.");

    expect(isRepairableProjectToolError("archicode_project_manage_rules", error)).toBe(true);
    expect(repairableProjectToolResult("archicode_project_manage_rules", error)).toContain('{"action":"list_violations"}');
  });

  it("keeps scaffold path validation failures inside the same coding trajectory", () => {
    const error = new Error("tmp-scaffold/generated-app must be reached only through real directories; generated-app is missing, not a directory, or a symlink.");
    const provenanceError = new Error(".scaffold-vue existed before this run and cannot be merged or removed as run-owned staging.");

    expect(isRepairableProjectToolError("archicode_project_merge_scaffold", error)).toBe(true);
    expect(isRepairableProjectToolError("archicode_project_merge_scaffold", provenanceError)).toBe(true);
    expect(repairableProjectToolResult("archicode_project_merge_scaffold", error)).toContain("nested generated roots inside it are supported");
    expect(repairableProjectToolResult("archicode_project_merge_scaffold", provenanceError)).toContain("Never reuse a pre-existing ancestor");
    expect(repairableProjectToolResult("archicode_project_merge_scaffold", error)).toContain("preserving the durable plan");
  });
});
