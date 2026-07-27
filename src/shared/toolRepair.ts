import path from "node:path";

const PROJECT_TOOL_PATH_KEYS = new Set(["directory", "path", "cwd"]);
const PROJECT_SCOPED_NON_PROJECT_TOOLS = new Set(["archicode_console_run_command"]);
const PROJECT_RULES_TOOL = "archicode_project_manage_rules";
const PROJECT_SCAFFOLD_MERGE_TOOL = "archicode_project_merge_scaffold";

export type ProjectToolNormalizationOptions = {
  /**
   * Some OpenAI-compatible providers emit an empty object for compound tool
   * schemas even when planning names the mandatory read action. Default only
   * that exact empty call; calls with any declared intent remain validated.
   */
  defaultEmptyRulesAction?: "list_violations";
};

function isProjectScopedTool(providerToolName: string): boolean {
  return providerToolName.startsWith("archicode_project_") || PROJECT_SCOPED_NON_PROJECT_TOOLS.has(providerToolName);
}

function asObject(argumentsJson: string): Record<string, unknown> | null {
  if (!argumentsJson.trim()) return {};
  try {
    const parsed = JSON.parse(argumentsJson) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function normalizeProjectRelativePath(projectRoot: string, value: string): string | null {
  const raw = value.trim();
  if (!raw || !path.isAbsolute(raw)) return null;
  const root = path.resolve(projectRoot);
  const absolutePath = path.resolve(raw);
  const relativePath = path.relative(root, absolutePath).split(path.sep).join("/");
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) return null;
  return relativePath === "" ? "." : relativePath;
}

export function normalizeProjectToolArguments(
  projectRoot: string,
  providerToolName: string,
  argumentsJson: string,
  options: ProjectToolNormalizationOptions = {}
): { argumentsJson: string; changed: boolean; repairs?: Array<"project-paths" | "default-rules-action"> } {
  if (!isProjectScopedTool(providerToolName)) {
    return { argumentsJson, changed: false };
  }
  const args = asObject(argumentsJson);
  if (!args) return { argumentsJson, changed: false };
  let changed = false;
  const repairs: Array<"project-paths" | "default-rules-action"> = [];
  const normalizedArgs: Record<string, unknown> = { ...args };
  if (
    providerToolName === PROJECT_RULES_TOOL &&
    options.defaultEmptyRulesAction &&
    Object.keys(normalizedArgs).length === 0
  ) {
    normalizedArgs.action = options.defaultEmptyRulesAction;
    changed = true;
    repairs.push("default-rules-action");
  }
  for (const key of PROJECT_TOOL_PATH_KEYS) {
    const value = normalizedArgs[key];
    if (typeof value !== "string") continue;
    const normalized = normalizeProjectRelativePath(projectRoot, value);
    if (!normalized) continue;
    normalizedArgs[key] = normalized;
    changed = true;
    if (!repairs.includes("project-paths")) repairs.push("project-paths");
  }
  return changed
    ? { argumentsJson: JSON.stringify(normalizedArgs), changed: true, repairs }
    : { argumentsJson, changed: false };
}

export function isRepairableProjectToolError(providerToolName: string, error: unknown): boolean {
  if (!isProjectScopedTool(providerToolName)) return false;
  // The inspection CLI is deliberately restrictive. A rejected verb, flag,
  // path, or unavailable local executable is an expected tool-level outcome,
  // not a provider failure. Return it to the model so it can correct the
  // inspection or delegate executable testing to Delphi.
  if (providerToolName.endsWith("_inspect_cli")) return true;
  const message = error instanceof Error ? error.message : String(error);
  if (providerToolName === PROJECT_RULES_TOOL && /A valid rules action is required\./i.test(message)) {
    return true;
  }
  if (
    providerToolName === PROJECT_SCAFFOLD_MERGE_TOOL &&
    [
      /sourceDirectory must be one concrete top-level staging directory inside the project\./i,
      /sourceDirectory must identify a generated project inside a fresh staging directory\./i,
      /sourceDirectory must be inside the harness-allocated staging directory/i,
      /sourceDirectory must be clearly named as a temporary scaffold\/staging directory\./i,
      /is protected and cannot be used as a scaffold staging directory\./i,
      /is not a real scaffold staging directory\./i,
      /crosses a protected directory and cannot be used as a scaffold source\./i,
      /must be reached only through real directories;/i,
      /Scaffold merge refuses symlink:/i,
      /Scaffold merge requires a run-start directory baseline; provenance is unavailable\./i,
      /existed before this run and cannot be merged or removed as run-owned staging\./i
    ].some((pattern) => pattern.test(message))
  ) {
    return true;
  }
  return [
    /Use a project-relative path, not an absolute path\./i,
    /Use project-relative paths, not absolute paths\./i,
    /Path escapes the project root\./i,
    /Path is inside an ignored directory/i,
    /is not a readable file\./i,
    /cwd must be a project-relative directory\./i,
    /Console tool cwd must be project-relative\./i,
    /A known artifactId or artifact path is required\./i,
    /Command must be an allowlisted executable name, not a path\./i,
    /args must be an array of strings\./i,
    /Too many arguments\./i,
    /command is required\./i
  ].some((pattern) => pattern.test(message));
}

function projectToolRepairHints(providerToolName: string): string[] {
  if (providerToolName === "archicode_console_run_command") {
    return [
      "Use '.' for the project root or a project-relative cwd such as 'src'.",
      "Retry the same finite command; do not end the implementation run for this argument error."
    ];
  }
  if (providerToolName.endsWith("_list_files") || providerToolName.endsWith("_search_files")) {
    return [
      "Use '.' for the project root or a relative directory like 'src'.",
      "Do not use absolute filesystem paths."
    ];
  }
  if (providerToolName.endsWith("_read_file")) {
    return [
      "Use a file path relative to the project root, for example 'src/main.ts'.",
      "Do not use absolute filesystem paths."
    ];
  }
  if (providerToolName.endsWith("_read_artifact")) {
    return [
      "Prefer an artifactId from run/project context, or a relative artifact path like '.archicode/artifacts/...'.",
      "Do not use absolute filesystem paths."
    ];
  }
  if (providerToolName === PROJECT_RULES_TOOL) {
    return [
      "During implementation planning, retry with {\"action\":\"list_violations\"}.",
      "This run tool is read-only; do not request create or update."
    ];
  }
  if (providerToolName === PROJECT_SCAFFOLD_MERGE_TOOL) {
    return [
      "Use the exact harness-allocated staging directory stated in the run prompt. Providers must never choose or rename the staging envelope; nested generated roots inside it are supported.",
      "Eligibility comes from the top-level ancestor's run-start provenance, not a special directory name. Never reuse a pre-existing ancestor.",
      "Never use the project root, a symlinked path, .archicode, .git, dependency folders, or build output.",
      "Do not shell-copy, move, or delete staging paths. Retry this same todo with the corrected sourceDirectory; the harness will merge and clean up while preserving the durable plan and completed work."
    ];
  }
  if (providerToolName.endsWith("_inspect_cli")) {
    return [
      "Use a project-relative cwd like '.' or 'src'.",
      "Keep command args structured and project-relative.",
      "This tool is inspection-only. For test commands, builds, live browser/app control, or emulator audits, call archicode_spawn_delphi instead of retrying them here."
    ];
  }
  return [
    "Retry the same tool with corrected project-relative arguments.",
    "Use '.' for the project root when you mean the whole project."
  ];
}

export function repairableProjectToolResult(providerToolName: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return [
    "REPAIRABLE_TOOL_ERROR",
    `tool: ${providerToolName}`,
    `error: ${message}`,
    "fix: Retry this same tool with corrected arguments instead of ending the run.",
    "hints:",
    ...projectToolRepairHints(providerToolName).map((hint) => `- ${hint}`)
  ].join("\n");
}
