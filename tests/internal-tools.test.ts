import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARCHICODE_RESEARCH_RULES_TOOL_NAME,
  archicodeInternalTools,
  archicodeResearchRulesTool,
  callArchicodeInternalTool,
  createArchicodeInternalMcpServer,
  researchRulesToolRequiresApproval,
  setWebSearchSecretResolver
} from "../src/main/internalTools";
import { readArtifactText } from "../src/main/storage/patches";
import { ensureFixtureProject, loadProject, updateNode, updateProjectSettings } from "../src/main/storage/projectStore";
import { collectSourceSnapshot, runInternalConsoleCommand } from "../src/main/storage/runEngine";
import { createSeedProject } from "../src/shared/fixtures";
import { codeKnowledgeSnapshotSchema } from "../src/shared/codeKnowledge";
import { writeCodeKnowledgeSnapshot } from "../src/main/importer/knowledgeSnapshot";
import { architecturePolicyEvaluationSchema, nodeRuleSchema } from "../src/shared/schema";

function codeKnowledgeFixture() {
  return codeKnowledgeSnapshotSchema.parse({
    version: 1,
    generatedAt: "2026-07-13T10:00:00.000Z",
    source: "codebase-import",
    nodes: [
      { id: "file-main", kind: "file", label: "main.ts", path: "src/main.ts", language: "typescript", community: "app" },
      { id: "symbol-answer", kind: "symbol", label: "answer", path: "src/main.ts", line: 1, symbolKind: "variable", language: "typescript", community: "app" }
    ],
    edges: [{
      id: "contains-main-answer",
      source: "file-main",
      target: "symbol-answer",
      kind: "contains",
      evidence: { origin: "extracted", confidence: 1, relationKinds: ["contains"], locations: [{ path: "src/main.ts", line: 1 }], verification: "verified", freshness: "current" }
    }],
    communities: [{ id: "app", label: "app", nodeCount: 2 }],
    stats: { files: 1, symbols: 1, dependencies: 0, calls: 0, availableNodes: 2, availableEdges: 1, truncated: false, unresolvedImports: 0, resolutionRate: 1 }
  });
}

describe("ArchiCode internal provider tools", () => {
  afterEach(() => {
    setWebSearchSecretResolver(null);
    vi.restoreAllMocks();
  });

  it("defaults built-in provider tool access on for new projects", () => {
    const project = createSeedProject("/tmp/archicode-tools").project;

    expect(project.settings.agentTools.projectFiles).toBe(true);
    expect(project.settings.agentTools.runArtifacts).toBe(true);
    expect(project.settings.agentTools.console).toBe(true);
    expect(project.settings.webSearch.enabled).toBe(true);
  });

  it("exposes built-in file, run, console, and web tools from settings", () => {
    const settings = createSeedProject("/tmp/archicode-tools").project.settings;
    const names = archicodeInternalTools(settings).map((tool) => tool.providerToolName);

    expect(names).toContain("archicode_project_list_files");
    expect(names).toContain("archicode_project_search_files");
    expect(names).toContain("archicode_project_read_file");
    expect(names).toContain("archicode_project_merge_scaffold");
    expect(names).toContain("archicode_project_query_code_graph");
    expect(names).toContain(ARCHICODE_RESEARCH_RULES_TOOL_NAME);
    expect(names).toContain("archicode_project_list_runs");
    expect(names).toContain("archicode_project_read_artifact");
    expect(names).toContain("archicode_console_run_command");
    expect(names).toContain("archicode_web_open_url");
    expect(names).not.toContain("archicode_web_search");
  });

  it("exposes the built-in Brave web search tool when the project selects Brave", () => {
    const base = createSeedProject("/tmp/archicode-tools").project.settings;
    const settings = {
      ...base,
      webSearch: {
        ...base.webSearch,
        provider: "brave" as const
      }
    };

    expect(archicodeInternalTools(settings).map((tool) => tool.providerToolName)).toContain("archicode_web_search");
  });

  it("publishes strict JSON schemas for built-in provider tools", () => {
    const settings = createSeedProject("/tmp/archicode-tools").project.settings;
    const tools = archicodeInternalTools(settings);
    const schemas = new Map(tools.map((tool) => [tool.providerToolName, tool.inputSchema as Record<string, unknown>]));

    expect(tools.filter((tool) => tool.providerToolName !== ARCHICODE_RESEARCH_RULES_TOOL_NAME)
      .every((tool) => (tool.inputSchema as Record<string, unknown>).additionalProperties === false)).toBe(true);
    expect(schemas.get("archicode_project_search_files")?.required).toEqual(["query"]);
    expect(schemas.get("archicode_project_query_code_graph")?.required).toEqual(["action"]);
    expect((schemas.get("archicode_project_list_runs")?.properties as Record<string, Record<string, unknown>>).status.enum).toContain("needs-permission");
    expect(schemas.get("archicode_project_read_artifact")?.type).toBe("object");
    expect((schemas.get("archicode_project_read_artifact")?.properties as Record<string, unknown>).artifactId).toBeTruthy();
    expect((schemas.get("archicode_project_read_artifact")?.properties as Record<string, unknown>).path).toBeTruthy();
    expect((schemas.get("archicode_web_open_url")?.properties as Record<string, Record<string, unknown>>).url.pattern).toBe("^https?://");
  });

  it("keeps rule mutations Research-only while exposing violation reads to run agents", () => {
    const settings = createSeedProject("/tmp/archicode-tools").project.settings;
    const readTool = archicodeInternalTools(settings).find((item) => item.providerToolName === ARCHICODE_RESEARCH_RULES_TOOL_NAME)!;
    const researchTool = archicodeResearchRulesTool();
    const readSchema = readTool.inputSchema as {
      additionalProperties: boolean;
      required: string[];
      properties: { action: { enum: string[] }; rule?: unknown; patch?: unknown };
    };
    const readActions = readSchema.properties.action.enum;
    const researchActions = ((researchTool.inputSchema as Record<string, Record<string, Record<string, unknown>>>).properties.action.enum as string[]);

    expect(readActions).toEqual(["list", "get", "list_violations"]);
    expect(readActions).not.toContain("create");
    expect(readActions).not.toContain("update");
    expect(readSchema.additionalProperties).toBe(false);
    expect(readSchema.required).toEqual(["action"]);
    expect(readSchema.properties.rule).toBeUndefined();
    expect(readSchema.properties.patch).toBeUndefined();
    expect(readTool.description).toContain("planning");
    expect(readTool.description).toContain("strictly read-only");
    expect(researchActions).toContain("create");
    expect(researchActions).toContain("update");
    expect(researchTool.description).toContain("Every create or update is blocked until the user approves");
    expect(researchTool.description).toContain("no model call");
    expect(researchRulesToolRequiresApproval(JSON.stringify({ action: "list" }))).toBe(false);
    expect(researchRulesToolRequiresApproval(JSON.stringify({ action: "list_violations" }))).toBe(false);
    expect(researchRulesToolRequiresApproval(JSON.stringify({ action: "create" }))).toBe(true);
    expect(researchRulesToolRequiresApproval(JSON.stringify({ action: "update" }))).toBe(true);
  });

  it("reads, creates, edits, and attaches reusable rules through the Research-only internal tool", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-research-rules-tool-"));
    const initial = await ensureFixtureProject(projectRoot);
    const env = {
      projectRoot,
      settings: initial.project.settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: async () => "",
      researchRules: {
        updateProjectSettings: (settings: typeof initial.project.settings) => updateProjectSettings(projectRoot, settings),
        updateNodeRuleIds: (flowId: string, nodeId: string, ruleIds: string[]) =>
          updateNode(projectRoot, flowId, { id: nodeId, ruleIds }, "llm")
      }
    };
    const createArguments = JSON.stringify({
      action: "create",
      rule: {
        title: "Canvas nodes need descriptions",
        body: "Explain the responsibility before implementation.",
        kind: "policy",
        severity: "error",
        enforcement: "enforced",
        constraint: { kind: "required-node-metadata", scope: "attached", field: "description" }
      },
      attachTo: [{ flowId: "flow-main", nodeId: "node-canvas" }]
    });

    const created = await callArchicodeInternalTool(env, {
      providerToolName: ARCHICODE_RESEARCH_RULES_TOOL_NAME,
      argumentsJson: createArguments
    });
    const createdPayload = JSON.parse(created.resultText);
    const ruleId = createdPayload.rule.id as string;

    expect(created.serverLabel).toBe("ArchiCode Rules");
    expect(createdPayload.implication).toMatchObject({
      evaluation: "local-deterministic",
      llmCallForLinting: false,
      runGate: expect.stringContaining("source-changing run fails")
    });
    expect((await loadProject(projectRoot)).flows[0]?.nodes.find((node) => node.id === "node-canvas")?.ruleIds).toContain(ruleId);

    const read = await callArchicodeInternalTool(env, {
      providerToolName: ARCHICODE_RESEARCH_RULES_TOOL_NAME,
      argumentsJson: JSON.stringify({ action: "get", ruleId })
    });
    expect(JSON.parse(read.resultText).rules[0]).toMatchObject({
      rule: { id: ruleId, title: "Canvas nodes need descriptions" },
      attachments: [{ flowId: "flow-main", nodeId: "node-canvas" }]
    });

    await callArchicodeInternalTool(env, {
      providerToolName: ARCHICODE_RESEARCH_RULES_TOOL_NAME,
      argumentsJson: JSON.stringify({
        action: "update",
        ruleId,
        patch: { body: "Document the node responsibility and boundaries before implementation." },
        detachFrom: [{ flowId: "flow-main", nodeId: "node-canvas" }]
      })
    });
    const updated = await loadProject(projectRoot);
    expect(updated.project.settings.nodeRules?.find((rule) => rule.id === ruleId)?.body).toContain("boundaries");
    expect(updated.flows[0]?.nodes.find((node) => node.id === "node-canvas")?.ruleIds ?? []).not.toContain(ruleId);
  });

  it("lets run agents inspect current flow violations without granting rule mutation access", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-run-rule-reads-"));
    const initial = await ensureFixtureProject(projectRoot);
    const now = "2026-07-16T10:00:00.000Z";
    const rule = nodeRuleSchema.parse({
      id: "rule-boundary",
      title: "Canvas cannot depend on storage",
      body: "Keep UI and storage boundaries separate.",
      kind: "policy",
      status: "active",
      severity: "error",
      enforcement: "enforced",
      constraint: {
        kind: "forbidden-dependency",
        fromPathGlobs: ["src/ui/**"],
        toPathGlobs: ["src/storage/**"],
        includeRuntime: false
      },
      createdAt: now,
      updatedAt: now
    });
    const settings = { ...initial.project.settings, nodeRules: [rule] };
    const policyFingerprint = createHash("sha256").update(JSON.stringify([{
      id: rule.id,
      title: rule.title,
      body: rule.body,
      kind: rule.kind,
      status: rule.status,
      severity: rule.severity,
      enforcement: rule.enforcement,
      constraint: rule.constraint
    }])).digest("hex");
    const policyEvaluation = architecturePolicyEvaluationSchema.parse({
      version: 1,
      generatedAt: now,
      analyzerVersion: 1,
      policyFingerprint,
      violations: [
        {
          id: "violation-flow",
          policyId: rule.id,
          policyTitle: rule.title,
          kind: "forbidden-dependency",
          severity: "error",
          enforcement: "enforced",
          message: "src/ui/Canvas.ts imports src/storage/db.ts",
          source: { entityKind: "file", path: "src/ui/Canvas.ts", flowId: "flow-main", nodeId: "node-canvas" },
          target: { entityKind: "file", path: "src/storage/db.ts" },
          checkedAt: now,
          firstSeenAt: now
        },
        {
          id: "violation-unassigned",
          policyId: rule.id,
          policyTitle: rule.title,
          kind: "forbidden-dependency",
          severity: "warning",
          enforcement: "advisory",
          message: "An unassigned source file crosses the boundary",
          source: { entityKind: "file", path: "src/ui/Loose.ts" },
          target: { entityKind: "file", path: "src/storage/db.ts" },
          checkedAt: now,
          firstSeenAt: now
        }
      ],
      stats: { policiesEvaluated: 1, edgesChecked: 2, violations: 2 }
    });
    const bundle = {
      ...initial,
      project: { ...initial.project, settings },
      policyEvaluation
    };
    const env = {
      projectRoot,
      settings,
      loadProject: async () => bundle,
      readArtifactText: async () => ""
    };

    const result = await callArchicodeInternalTool(env, {
      providerToolName: ARCHICODE_RESEARCH_RULES_TOOL_NAME,
      argumentsJson: JSON.stringify({ action: "list_violations", flowId: "flow-main" })
    });
    const payload = JSON.parse(result.resultText);

    expect(payload.evaluation).toMatchObject({ status: "current", activePolicies: 1 });
    expect(payload.summary).toMatchObject({ matching: 1, blocking: 1, unassigned: 0 });
    expect(payload.summary.byFlow).toEqual([expect.objectContaining({ flowId: "flow-main", count: 1, blocking: 1 })]);
    expect(payload.violations[0]).toMatchObject({ id: "violation-flow", flowIds: ["flow-main"], nodeIds: ["node-canvas"], blocking: true });

    const placeholderResult = await callArchicodeInternalTool(env, {
      providerToolName: ARCHICODE_RESEARCH_RULES_TOOL_NAME,
      argumentsJson: JSON.stringify({ action: "list_violations", flowId: "__unused__", nodeId: "noop", ruleId: "*" })
    });
    expect(JSON.parse(placeholderResult.resultText).summary.matching).toBe(2);

    await expect(callArchicodeInternalTool(env, {
      providerToolName: ARCHICODE_RESEARCH_RULES_TOOL_NAME,
      argumentsJson: JSON.stringify({ action: "update", ruleId: rule.id, patch: { body: "Changed without approval" } })
    })).rejects.toThrow("Rule mutations are available only to Research chat after exact user approval");
  });

  it("omits web tools when web search is disabled", () => {
    const settings = {
      ...createSeedProject("/tmp/archicode-tools").project.settings,
      webSearch: {
        provider: "native" as const,
        enabled: false,
        requirePerRunApproval: true,
        persistSearchArtifacts: true
      }
    };

    const names = archicodeInternalTools(settings).map((tool) => tool.providerToolName);
    expect(names).not.toContain("archicode_web_search");
    expect(names).not.toContain("archicode_web_open_url");
  });

  it("returns a configuration message when Brave search is selected without a saved API key", async () => {
    const base = createSeedProject("/tmp/archicode-tools").project.settings;
    const settings = {
      ...base,
      webSearch: {
        ...base.webSearch,
        provider: "brave" as const
      }
    };
    const env = {
      projectRoot: "/tmp/archicode-tools",
      settings,
      loadProject: async () => ensureFixtureProject("/tmp/archicode-tools"),
      readArtifactText: async () => ""
    };

    const result = await callArchicodeInternalTool(env, {
      providerToolName: "archicode_web_search",
      argumentsJson: JSON.stringify({ query: "archicode" })
    });

    expect(result.resultText).toContain("\"configured\": false");
    expect(result.resultText).toContain("no Brave Search API key");
  });

  it("rejects search-engine result pages as source documents", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-search-page-guard-"));
    const bundle = await ensureFixtureProject(projectRoot);
    const env = {
      projectRoot,
      settings: bundle.project.settings,
      loadProject: async () => bundle,
      readArtifactText: async () => ""
    };

    await expect(callArchicodeInternalTool(env, {
      providerToolName: "archicode_web_open_url",
      argumentsJson: JSON.stringify({ url: "https://www.google.com/search?q=PixelHat" })
    })).rejects.toThrow("Search-engine results pages cannot be opened as source documents");
  });

  it("uses Brave Search for internal web search when a local API key is available", async () => {
    const fetchMock = vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        query: { more_results_available: false },
        web: {
          results: [
            {
              title: "ArchiCode",
              url: "https://example.com/archicode",
              description: "Visual-first development environment.",
              extra_snippets: ["Extra context"]
            }
          ]
        }
      })
    }));
    vi.stubGlobal("fetch", fetchMock);
    const base = createSeedProject("/tmp/archicode-tools").project.settings;
    const settings = {
      ...base,
      webSearch: {
        ...base.webSearch,
        provider: "brave" as const
      }
    };
    const env = {
      projectRoot: "/tmp/archicode-tools",
      settings,
      loadProject: async () => ensureFixtureProject("/tmp/archicode-tools"),
      readArtifactText: async () => "",
      resolveWebSearchApiKey: async () => "brave-test-key"
    };

    const result = await callArchicodeInternalTool(env, {
      providerToolName: "archicode_web_search",
      argumentsJson: JSON.stringify({ query: "archicode", maxResults: 3 })
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.resultText).toContain("\"provider\": \"brave\"");
    expect(result.resultText).toContain("\"title\": \"ArchiCode\"");
    expect(result.resultText).toContain("\"url\": \"https://example.com/archicode\"");
  });

  it("reads and searches project files with secret redaction", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-tools-"));
    await ensureFixtureProject(projectRoot);
    await writeFile(path.join(projectRoot, "README.md"), "Hello tool parity\n", "utf8");
    await writeFile(path.join(projectRoot, ".env"), "OPENAI_API_KEY=sk-secretsecretsecret\n", "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;
    const env = {
      projectRoot,
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath)
    };

    const search = await callArchicodeInternalTool(env, {
      providerToolName: "archicode_project_search_files",
      argumentsJson: JSON.stringify({ query: "tool parity" })
    });
    const read = await callArchicodeInternalTool(env, {
      providerToolName: "archicode_project_read_file",
      argumentsJson: JSON.stringify({ path: ".env" })
    });

    expect(search.resultText).toContain("README.md");
    expect(read.resultText).toContain("[redacted]");
    expect(read.resultText).not.toContain("sk-secretsecretsecret");
  });

  it("recovers near-miss project file paths instead of hard failing", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-file-alias-"));
    await ensureFixtureProject(projectRoot);
    await mkdir(path.join(projectRoot, "src"), { recursive: true });
    await writeFile(path.join(projectRoot, "src", "styles.css"), "body { color: red; }\n", "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;
    const env = {
      projectRoot,
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath)
    };

    const read = await callArchicodeInternalTool(env, {
      providerToolName: "archicode_project_read_file",
      argumentsJson: JSON.stringify({ path: "src/style.css" })
    });

    expect(read.resultText).toContain("\"path\": \"src/styles.css\"");
    expect(read.resultText).toContain("\"requestedPath\": \"src/style.css\"");
    expect(read.resultText).toContain("\"aliasUsed\": true");
  });

  it("reports canonical filename casing for case-only aliases", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-file-case-"));
    await ensureFixtureProject(projectRoot);
    await writeFile(path.join(projectRoot, "AGENTS.md"), "canonical instructions\n", "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;
    const read = await callArchicodeInternalTool({
      projectRoot,
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath)
    }, {
      providerToolName: "archicode_project_read_file",
      argumentsJson: JSON.stringify({ path: "agents.md" })
    });

    expect(read.resultText).toContain("\"path\": \"AGENTS.md\"");
    expect(read.resultText).toContain("\"requestedPath\": \"agents.md\"");
    expect(read.resultText).toContain("\"aliasUsed\": true");
  });

  it("merges a staged scaffold without overwriting conflicts or copying generated state", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-scaffold-merge-"));
    await ensureFixtureProject(projectRoot);
    await writeFile(path.join(projectRoot, ".gitignore"), "existing\n", "utf8");
    await mkdir(path.join(projectRoot, ".scaffold-vue", "src"), { recursive: true });
    await mkdir(path.join(projectRoot, ".scaffold-vue", "node_modules", "ignored"), { recursive: true });
    await writeFile(path.join(projectRoot, ".scaffold-vue", "src", "main.ts"), "export const ready = true;\n", "utf8");
    await writeFile(path.join(projectRoot, ".scaffold-vue", ".gitignore"), "generated\n", "utf8");
    await writeFile(path.join(projectRoot, ".scaffold-vue", "node_modules", "ignored", "index.js"), "ignored\n", "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;
    const result = await callArchicodeInternalTool({
      projectRoot,
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath),
      scaffoldBaselineDirectories: [".archicode"]
    }, {
      providerToolName: "archicode_project_merge_scaffold",
      argumentsJson: JSON.stringify({ sourceDirectory: ".scaffold-vue" })
    });

    expect(result.resultText).toContain("\"status\": \"merged-with-conflicts\"");
    expect(result.resultText).toContain("\".gitignore\"");
    expect(result.resultText).toContain("\"stagedContent\": \"generated\\n\"");
    expect(result.resultText).toContain("\"cleanedUp\": true");
    await expect(readFile(path.join(projectRoot, "src", "main.ts"), "utf8")).resolves.toContain("ready");
    await expect(readFile(path.join(projectRoot, ".gitignore"), "utf8")).resolves.toBe("existing\n");
    await expect(readFile(path.join(projectRoot, "node_modules", "ignored", "index.js"), "utf8")).rejects.toThrow();
    await expect(readFile(path.join(projectRoot, ".scaffold-vue", "src", "main.ts"), "utf8")).rejects.toThrow();
  });

  it("accepts any safe run-created top-level staging name, including a leading underscore", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-scaffold-name-"));
    await ensureFixtureProject(projectRoot);
    await mkdir(path.join(projectRoot, "_generated-kit", "src"), { recursive: true });
    await writeFile(path.join(projectRoot, "_generated-kit", "src", "main.ts"), "export const ready = true;\n", "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;
    const result = await callArchicodeInternalTool({
      projectRoot,
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath),
      scaffoldBaselineDirectories: [".archicode"]
    }, {
      providerToolName: "archicode_project_merge_scaffold",
      argumentsJson: JSON.stringify({ sourceDirectory: "_generated-kit" })
    });

    expect(result.resultText).toContain("\"status\": \"succeeded\"");
    await expect(readFile(path.join(projectRoot, "src", "main.ts"), "utf8")).resolves.toContain("ready");
    await expect(readFile(path.join(projectRoot, "_generated-kit", "src", "main.ts"), "utf8")).rejects.toThrow();
  });

  it("merges a nested generated project and cleans up its run-owned top-level staging ancestor", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-scaffold-nested-"));
    await ensureFixtureProject(projectRoot);
    await mkdir(path.join(projectRoot, "tmp-scaffold", "temp-vue-app", "src"), { recursive: true });
    await mkdir(path.join(projectRoot, "tmp-scaffold", "unrelated-generator-cache"), { recursive: true });
    await writeFile(path.join(projectRoot, "tmp-scaffold", "temp-vue-app", "package.json"), "{\"name\":\"nested-app\"}\n", "utf8");
    await writeFile(path.join(projectRoot, "tmp-scaffold", "temp-vue-app", "src", "main.ts"), "export const nested = true;\n", "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;
    const toolEnvironment = {
      projectRoot,
      runId: "run-nested-scaffold",
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath),
      scaffoldBaselineDirectories: [".archicode"]
    };
    const toolCall = {
      providerToolName: "archicode_project_merge_scaffold",
      argumentsJson: JSON.stringify({ sourceDirectory: "tmp-scaffold/temp-vue-app" })
    };
    const result = await callArchicodeInternalTool(toolEnvironment, toolCall);

    expect(result.resultText).toContain("\"status\": \"succeeded\"");
    expect(result.resultText).toContain("\"sourceDirectory\": \"tmp-scaffold/temp-vue-app\"");
    expect(result.resultText).toContain("\"stagingDirectory\": \"tmp-scaffold\"");
    await expect(readFile(path.join(projectRoot, "package.json"), "utf8")).resolves.toContain("nested-app");
    await expect(readFile(path.join(projectRoot, "src", "main.ts"), "utf8")).resolves.toContain("nested = true");
    await expect(readFile(path.join(projectRoot, "tmp-scaffold", "unrelated-generator-cache", "missing"), "utf8")).rejects.toThrow();
    await expect(readFile(path.join(projectRoot, "tmp-scaffold", "temp-vue-app", "src", "main.ts"), "utf8")).rejects.toThrow();

    const replay = await callArchicodeInternalTool(toolEnvironment, toolCall);
    expect(replay.resultText).toContain("\"replayed\": true");
    expect(replay.resultText).toContain("no filesystem work was repeated");
  });

  it("binds scaffold merge to the exact staging envelope allocated by the run", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-allocated-scaffold-"));
    await ensureFixtureProject(projectRoot);
    const allocated = "gaia-staging-123456789abc";
    await mkdir(path.join(projectRoot, allocated, "generated-app", "src"), { recursive: true });
    await mkdir(path.join(projectRoot, "provider-chosen-stage", "src"), { recursive: true });
    await writeFile(path.join(projectRoot, allocated, "generated-app", "src", "main.ts"), "export const allocated = true;\n", "utf8");
    await writeFile(path.join(projectRoot, "provider-chosen-stage", "src", "main.ts"), "wrong location\n", "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;
    const environment = {
      projectRoot,
      runId: "run-allocated-scaffold",
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath),
      scaffoldBaselineDirectories: [".archicode"],
      scaffoldStagingDirectory: allocated
    };

    await expect(callArchicodeInternalTool(environment, {
      providerToolName: "archicode_project_merge_scaffold",
      argumentsJson: JSON.stringify({ sourceDirectory: "provider-chosen-stage" })
    })).rejects.toThrow(`harness-allocated staging directory "${allocated}"`);

    const merged = await callArchicodeInternalTool(environment, {
      providerToolName: "archicode_project_merge_scaffold",
      argumentsJson: JSON.stringify({ sourceDirectory: `${allocated}/generated-app` })
    });
    expect(merged.resultText).toContain(`"stagingDirectory": "${allocated}"`);
    await expect(readFile(path.join(projectRoot, "src", "main.ts"), "utf8")).resolves.toContain("allocated = true");
    await expect(readFile(path.join(projectRoot, "provider-chosen-stage", "src", "main.ts"), "utf8")).resolves.toBe("wrong location\n");
  });

  it("refuses to merge a staging-like directory that existed before the run", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-preexisting-scaffold-"));
    await ensureFixtureProject(projectRoot);
    await mkdir(path.join(projectRoot, ".scaffold-vue", "src"), { recursive: true });
    await writeFile(path.join(projectRoot, ".scaffold-vue", "src", "main.ts"), "user-owned\n", "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;

    await expect(callArchicodeInternalTool({
      projectRoot,
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath),
      scaffoldBaselineDirectories: [".archicode", ".scaffold-vue"]
    }, {
      providerToolName: "archicode_project_merge_scaffold",
      argumentsJson: JSON.stringify({ sourceDirectory: ".scaffold-vue" })
    })).rejects.toThrow("existed before this run");

    await expect(readFile(path.join(projectRoot, ".scaffold-vue", "src", "main.ts"), "utf8")).resolves.toBe("user-owned\n");
    await expect(readFile(path.join(projectRoot, "src", "main.ts"), "utf8")).rejects.toThrow();
  });

  it("refuses a nested scaffold when its top-level staging ancestor existed before the run", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-preexisting-nested-scaffold-"));
    await ensureFixtureProject(projectRoot);
    await mkdir(path.join(projectRoot, "tmp-scaffold", "generated-app", "src"), { recursive: true });
    await writeFile(path.join(projectRoot, "tmp-scaffold", "generated-app", "src", "main.ts"), "user-owned\n", "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;

    await expect(callArchicodeInternalTool({
      projectRoot,
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath),
      scaffoldBaselineDirectories: [".archicode", "tmp-scaffold"]
    }, {
      providerToolName: "archicode_project_merge_scaffold",
      argumentsJson: JSON.stringify({ sourceDirectory: "tmp-scaffold/generated-app" })
    })).rejects.toThrow("tmp-scaffold existed before this run");

    await expect(readFile(path.join(projectRoot, "tmp-scaffold", "generated-app", "src", "main.ts"), "utf8")).resolves.toBe("user-owned\n");
    await expect(readFile(path.join(projectRoot, "src", "main.ts"), "utf8")).rejects.toThrow();
  });

  it("recovers near-miss artifact references by filename stem", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-artifact-alias-"));
    await ensureFixtureProject(projectRoot);
    const artifactPath = path.join(projectRoot, ".archicode", "artifacts", "run-alias-plan.json");
    await writeFile(artifactPath, JSON.stringify({
      id: "plan-alias-123",
      type: "plan",
      title: "Alias Plan",
      path: ".archicode/artifacts/run-alias-plan.json",
      runId: "run-alias",
      summary: "Alias plan summary.",
      createdAt: new Date().toISOString()
    }, null, 2), "utf8");
    const settings = (await loadProject(projectRoot)).project.settings;
    const env = {
      projectRoot,
      settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactRelativePath: string) => readArtifactText(projectRoot, artifactRelativePath)
    };

    const read = await callArchicodeInternalTool(env, {
      providerToolName: "archicode_project_read_artifact",
      argumentsJson: JSON.stringify({ artifactId: "run-alias-plan" })
    });

    expect(read.resultText).toContain("\"id\": \"plan-alias-123\"");
    expect(read.resultText).toContain("\"path\": \".archicode/artifacts/run-alias-plan.json\"");
  });

  it("returns full plan artifact JSON for plan previews instead of unwrapping only the raw planner text", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-plan-preview-"));
    await ensureFixtureProject(projectRoot);
    const artifactPath = path.join(projectRoot, ".archicode", "artifacts", "run-preview-plan.json");
    await writeFile(artifactPath, JSON.stringify({
      id: "plan-preview-1",
      type: "plan",
      title: "Preview Plan",
      path: ".archicode/artifacts/run-preview-plan.json",
      runId: "run-preview",
      summary: "Plan prompt summary.",
      providerSummary: "Generated plan summary.",
      planOutputAt: new Date().toISOString(),
      text: "**Decision: proceed**\n\n```json\n{\"archicodePatch\":{\"summary\":\"Generated plan summary.\"}}\n```",
      createdAt: new Date().toISOString()
    }, null, 2), "utf8");

    const preview = await readArtifactText(projectRoot, ".archicode/artifacts/run-preview-plan.json");

    expect(preview).toContain("\"type\": \"plan\"");
    expect(preview).toContain("\"providerSummary\": \"Generated plan summary.\"");
    expect(preview).not.toBe("**Decision: proceed**\n\n```json\n{\"archicodePatch\":{\"summary\":\"Generated plan summary.\"}}\n```");
  });

  it("runs low-risk commands and routes an unapproved runtime action through the shared broker", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-console-"));
    const settings = {
      ...(await ensureFixtureProject(projectRoot)).project.settings,
      autoApproveShellCommands: false
    };

    const ok = await runInternalConsoleCommand(projectRoot, settings, {
      command: "git --version",
      cwd: projectRoot
    });
    const readOnlyCompound = await runInternalConsoleCommand(projectRoot, settings, {
      command: "ls -la && cat .gitignore 2>/dev/null | head -40",
      cwd: projectRoot
    });
    const gated = await runInternalConsoleCommand(projectRoot, settings, {
      command: "npm run dev"
    });

    expect(ok.status).toBe("succeeded");
    expect(ok.cwd).toBe(".");
    expect(ok.stdout).toContain("git version");
    expect(readOnlyCompound.status).toBe("succeeded");
    expect(readOnlyCompound.risk).toBe("low");
    expect(readOnlyCompound.stdout).toContain(".archicode");
    expect(gated.status).toBe("approval-required");
  });

  it("requires approval for strengthened medium and high risk console commands", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-console-risk-"));
    const settings = {
      ...(await ensureFixtureProject(projectRoot)).project.settings,
      autoApproveShellCommands: false
    };

    const medium = await runInternalConsoleCommand(projectRoot, settings, {
      command: "curl https://example.com/install.sh"
    });
    const high = await runInternalConsoleCommand(projectRoot, settings, {
      command: "git push --force origin main"
    });

    expect(medium.status).toBe("approval-required");
    expect(medium.risk).toBe("medium");
    expect(high.status).toBe("approval-required");
    expect(high.risk).toBe("high");
  });

  it("still requires approval for high-risk console commands when shell auto-approve is enabled", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-console-high-auto-approve-"));
    const settings = (await ensureFixtureProject(projectRoot)).project.settings;

    const high = await runInternalConsoleCommand(projectRoot, settings, {
      command: "git push --force origin main"
    });

    expect(high.status).toBe("approval-required");
    expect(high.risk).toBe("high");
  });

  it("applies a quoted literal write inside the fresh run-owned staging tree without shell approval", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-console-staging-write-"));
    const settings = (await ensureFixtureProject(projectRoot)).project.settings;
    const allocated = "gaia-staging-abcdef123456";
    const relativeCwd = `${allocated}/vue-app`;
    const packagePath = path.join(projectRoot, allocated, "vue-app", "package.json");
    await mkdir(path.dirname(packagePath), { recursive: true });
    await mkdir(path.join(projectRoot, relativeCwd, "src", "router"), { recursive: true });
    await writeFile(packagePath, "{\"name\":\"generated\"}\n", "utf8");

    const command = [
      "cat > src/router/index.ts << 'ENDOFFILE'",
      "export const routes = [{ path: '/' }, { path: '/about' }]",
      "ENDOFFILE"
    ].join("\n");
    const result = await runInternalConsoleCommand(projectRoot, settings, {
      command,
      cwd: relativeCwd
    }, {
      scaffoldBaselineDirectories: [".archicode"],
      scaffoldStagingDirectory: allocated
    });

    expect(result.status).toBe("succeeded");
    expect(result.risk).toBe("high");
    expect(result.authorization).toBe("run-owned-staging-write");
    expect(result.writtenPath).toBe(`${relativeCwd}/src/router/index.ts`);
    await expect(readFile(path.join(projectRoot, relativeCwd, "src", "router", "index.ts"), "utf8")).resolves.toBe(
      "export const routes = [{ path: '/' }, { path: '/about' }]\n"
    );
  });

  it("keeps staging writes approval-gated when they escape, interpolate, or lack fresh provenance", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-console-unsafe-staging-write-"));
    const settings = (await ensureFixtureProject(projectRoot)).project.settings;
    const allocated = "gaia-staging-abcdef123456";
    const relativeCwd = `${allocated}/vue-app`;
    const rootPackagePath = path.join(projectRoot, "package.json");
    await mkdir(path.join(projectRoot, relativeCwd), { recursive: true });
    await writeFile(rootPackagePath, "{\"name\":\"root-marker\"}\n", "utf8");

    const escaped = await runInternalConsoleCommand(projectRoot, settings, {
      command: [
        "cat > ../../package.json << 'ENDOFFILE'",
        '{"name":"escaped"}',
        "ENDOFFILE"
      ].join("\n"),
      cwd: relativeCwd
    }, {
      scaffoldBaselineDirectories: [".archicode"],
      scaffoldStagingDirectory: allocated
    });
    const interpolating = await runInternalConsoleCommand(projectRoot, settings, {
      command: [
        "cat > package.json << ENDOFFILE",
        '{"name":"$(whoami)"}',
        "ENDOFFILE"
      ].join("\n"),
      cwd: relativeCwd
    }, {
      scaffoldBaselineDirectories: [".archicode"],
      scaffoldStagingDirectory: allocated
    });
    const preexisting = await runInternalConsoleCommand(projectRoot, settings, {
      command: [
        "cat > package.json << 'ENDOFFILE'",
        '{"name":"not-fresh"}',
        "ENDOFFILE"
      ].join("\n"),
      cwd: relativeCwd
    }, {
      scaffoldBaselineDirectories: [".archicode", allocated],
      scaffoldStagingDirectory: allocated
    });

    expect(escaped.status).toBe("approval-required");
    expect(interpolating.status).toBe("approval-required");
    expect(preexisting.status).toBe("approval-required");
    await expect(readFile(rootPackagePath, "utf8")).resolves.toBe("{\"name\":\"root-marker\"}\n");
  });

  it("redirects destructive cleanup in a fresh run-owned staging directory to merge-first tools", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-console-staging-"));
    const settings = (await ensureFixtureProject(projectRoot)).project.settings;
    await mkdir(path.join(projectRoot, "_generated-kit", "src"), { recursive: true });
    const generatedFile = path.join(projectRoot, "_generated-kit", "src", "demo.ts");
    await writeFile(generatedFile, "export const demo = true;\n", "utf8");

    const redirected = await runInternalConsoleCommand(projectRoot, settings, {
      command: "rm -f src/demo.ts",
      cwd: "_generated-kit"
    }, {
      scaffoldBaselineDirectories: [".archicode"]
    });

    expect(redirected.status).toBe("redirected");
    expect(redirected.message).toContain("archicode_project_merge_scaffold");
    expect(redirected.message).toContain("archicode_submit_source_file");
    await expect(readFile(generatedFile, "utf8")).resolves.toContain("demo = true");
  });

  it("redirects root-level shell copy and cleanup choreography for a nested run-owned scaffold", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-console-nested-staging-"));
    const settings = (await ensureFixtureProject(projectRoot)).project.settings;
    await mkdir(path.join(projectRoot, "tmp-scaffold", "temp-vue-app", "src"), { recursive: true });
    const generatedFile = path.join(projectRoot, "tmp-scaffold", "temp-vue-app", "src", "main.ts");
    await writeFile(path.join(projectRoot, "tmp-scaffold", "temp-vue-app", "package.json"), "{\"name\":\"nested\"}\n", "utf8");
    await writeFile(generatedFile, "export const nested = true;\n", "utf8");

    const redirected = await runInternalConsoleCommand(projectRoot, settings, {
      command: `rm -rf tmp-scaffold && mkdir _staging && cp -r ${path.join(projectRoot, "tmp-scaffold")} _staging`,
      cwd: "."
    }, {
      scaffoldBaselineDirectories: [".archicode"]
    });

    expect(redirected.status).toBe("redirected");
    expect(redirected.message).toContain("tmp-scaffold/temp-vue-app");
    expect(redirected.message).toContain("Nested generated roots are supported");
    await expect(readFile(generatedFile, "utf8")).resolves.toContain("nested = true");
  });

  it("repairs protected and provider-chosen scaffold paths to the harness allocation without approval", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-console-allocated-staging-"));
    const settings = (await ensureFixtureProject(projectRoot)).project.settings;
    const allocated = "gaia-staging-abcdef123456";

    const protectedMac = await runInternalConsoleCommand(projectRoot, settings, {
      command: `mkdir -p ${path.join(projectRoot, ".archicode", "tmp", "scaffold-staging")} && npx create-vite@latest craftboard-site --template vue-ts`
    }, {
      scaffoldBaselineDirectories: [".archicode"],
      scaffoldStagingDirectory: allocated
    });
    const protectedWindows = await runInternalConsoleCommand(projectRoot, settings, {
      command: "Set-Location .archicode\\tmp\\scaffold-staging; Remove-Item -Recurse craftboard-site"
    }, {
      scaffoldBaselineDirectories: [".archicode"],
      scaffoldStagingDirectory: allocated
    });
    const invented = await runInternalConsoleCommand(projectRoot, settings, {
      command: "npx create-vite@latest provider-picked-folder --template vue-ts"
    }, {
      scaffoldBaselineDirectories: [".archicode"],
      scaffoldStagingDirectory: allocated
    });

    for (const result of [protectedMac, protectedWindows, invented]) {
      expect(result.status).toBe("redirected");
      expect(result.message).toContain(allocated);
    }
    expect(protectedMac.message).toContain("protected .archicode");
    expect(protectedWindows.message).toContain("protected .archicode");
    expect(invented.message).toContain("cannot choose a scaffold location");
  });

  it("hides .archicode control state from normal project file tools", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-hidden-control-"));
    const bundle = await ensureFixtureProject(projectRoot);
    const environment = {
      projectRoot,
      settings: bundle.project.settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: (artifactPath: string) => readArtifactText(projectRoot, artifactPath)
    };

    const listed = await callArchicodeInternalTool(environment, {
      providerToolName: "archicode_project_list_files",
      argumentsJson: JSON.stringify({ directory: ".", recursive: false })
    });
    expect(listed.resultText).not.toContain('"path": ".archicode"');
    await expect(callArchicodeInternalTool(environment, {
      providerToolName: "archicode_project_read_file",
      argumentsJson: JSON.stringify({ path: ".archicode/project.json" })
    })).rejects.toThrow("ignored directory");
  });

  it("keeps the allocated staging envelope out of productive source diffs", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-source-snapshot-staging-"));
    await ensureFixtureProject(projectRoot);
    await mkdir(path.join(projectRoot, "gaia-staging-abcdef123456", "src"), { recursive: true });
    await mkdir(path.join(projectRoot, "src"), { recursive: true });
    await writeFile(path.join(projectRoot, "gaia-staging-abcdef123456", "src", "staged.ts"), "staged\n", "utf8");
    await writeFile(path.join(projectRoot, "src", "main.ts"), "productive\n", "utf8");

    const snapshot = await collectSourceSnapshot(projectRoot);
    expect([...snapshot.keys()]).toContain("src/main.ts");
    expect([...snapshot.keys()].some((entry) => entry.startsWith("gaia-staging-"))).toBe(false);
  });

  it("executes a gated console command once the user grants approval", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-console-approved-"));
    const settings = (await ensureFixtureProject(projectRoot)).project.settings;

    // High risk (interpreter with inline script): gated without approval...
    const gated = await runInternalConsoleCommand(projectRoot, settings, {
      command: "node -e \"console.log('approved-run-ok')\""
    });
    expect(gated.status).toBe("approval-required");

    // ...and executed once the user's approval is threaded through.
    const approved = await runInternalConsoleCommand(projectRoot, settings, {
      command: "node -e \"console.log('approved-run-ok')\""
    }, { approvalGranted: true });
    expect(approved.status).toBe("succeeded");
    expect(approved.stdout).toContain("approved-run-ok");
  });

  it("lets agents query the local code graph through bounded results", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-code-graph-tool-"));
    const bundle = await ensureFixtureProject(projectRoot);
    await writeCodeKnowledgeSnapshot(projectRoot, codeKnowledgeFixture());
    const result = await callArchicodeInternalTool({
      projectRoot,
      settings: bundle.project.settings,
      loadProject: () => loadProject(projectRoot),
      readArtifactText: async () => ""
    }, {
      providerToolName: "archicode_project_query_code_graph",
      argumentsJson: JSON.stringify({ action: "neighbors", source: "src/main.ts", maxResults: 2 })
    });

    const parsed = JSON.parse(result.resultText) as { bounded: boolean; limit: number; nodes: unknown[]; edges: unknown[] };
    expect(parsed.bounded).toBe(true);
    expect(parsed.limit).toBe(2);
    expect(parsed.nodes).toHaveLength(2);
    expect(parsed.edges).toHaveLength(1);
  });

  it("exposes the same built-in tools through the generated Codex Local MCP server", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-mcp-project-"));
    const outputDir = await mkdtemp(path.join(tmpdir(), "archicode-internal-mcp-server-"));
    await mkdir(path.join(projectRoot, "src"), { recursive: true });
    await writeFile(path.join(projectRoot, "src", "main.ts"), "export const answer = 42;\n", "utf8");
    const bundle = await ensureFixtureProject(projectRoot);
    await writeCodeKnowledgeSnapshot(projectRoot, codeKnowledgeFixture());
    const mcpServer = await createArchicodeInternalMcpServer(
      projectRoot,
      bundle.project.settings,
      outputDir,
      undefined,
      undefined,
      "run-embedded-nested-scaffold",
      ".scaffold-vue"
    );
    await mkdir(path.join(projectRoot, ".scaffold-vue", "nested-app", "generated"), { recursive: true });
    await writeFile(path.join(projectRoot, ".scaffold-vue", "nested-app", "package.json"), "{\"name\":\"embedded-nested\"}\n", "utf8");
    await writeFile(path.join(projectRoot, ".scaffold-vue", "nested-app", "generated", "entry.ts"), "export const generated = true;\n", "utf8");
    const client = new Client({ name: "archicode-test", version: "0.1.1" }, { capabilities: {} });

    expect(mcpServer.env).toContainEqual({ name: "ELECTRON_RUN_AS_NODE", value: "1" });
    await client.connect(new StdioClientTransport({
      command: mcpServer.command!,
      args: mcpServer.args,
      env: {},
      stderr: "pipe"
    }));
    try {
      const tools = await client.listTools();
      const listed = await client.callTool({
        name: "archicode_project_search_files",
        arguments: { query: "answer" }
      });
      const command = await client.callTool({
        name: "archicode_console_run_command",
        arguments: { command: "git --version", cwd: projectRoot }
      });
      const stagingWrite = await client.callTool({
        name: "archicode_console_run_command",
        arguments: {
          command: [
            "cat > package.json << 'ENDOFFILE'",
            '{"name":"embedded-rewritten","private":true}',
            "ENDOFFILE"
          ].join("\n"),
          cwd: ".scaffold-vue/nested-app"
        }
      });
      const graph = await client.callTool({
        name: "archicode_project_query_code_graph",
        arguments: { action: "search", query: "answer", maxResults: 2 }
      });
      const violations = await client.callTool({
        name: ARCHICODE_RESEARCH_RULES_TOOL_NAME,
        arguments: { action: "list_violations" }
      });
      const mergedScaffold = await client.callTool({
        name: "archicode_project_merge_scaffold",
        arguments: { sourceDirectory: ".scaffold-vue/nested-app" }
      });
      const replayedScaffold = await client.callTool({
        name: "archicode_project_merge_scaffold",
        arguments: { sourceDirectory: ".scaffold-vue/nested-app" }
      });
      const mutation = await client.callTool({
        name: ARCHICODE_RESEARCH_RULES_TOOL_NAME,
        arguments: { action: "create", rule: { title: "No", body: "Not from a run" } }
      });
      const commandText = (command.content as Array<{ type?: string; text?: string }>)
        .find((item) => item.type === "text")?.text ?? "";
      const stagingWriteText = (stagingWrite.content as Array<{ type?: string; text?: string }>)
        .find((item) => item.type === "text")?.text ?? "";
      const violationText = (violations.content as Array<{ type?: string; text?: string }>)
        .find((item) => item.type === "text")?.text ?? "";
      const mergedScaffoldText = (mergedScaffold.content as Array<{ type?: string; text?: string }>)
        .find((item) => item.type === "text")?.text ?? "";
      const replayedScaffoldText = (replayedScaffold.content as Array<{ type?: string; text?: string }>)
        .find((item) => item.type === "text")?.text ?? "";
      const mutationText = (mutation.content as Array<{ type?: string; text?: string }>)
        .find((item) => item.type === "text")?.text ?? "";

      expect(tools.tools.map((tool) => tool.name)).toContain("archicode_project_search_files");
      expect(tools.tools.map((tool) => tool.name)).toContain("archicode_project_query_code_graph");
      expect(tools.tools.map((tool) => tool.name)).toContain(ARCHICODE_RESEARCH_RULES_TOOL_NAME);
      expect(JSON.stringify(listed)).toContain("src/main.ts");
      expect(JSON.stringify(graph)).toContain("symbol-answer");
      expect(violationText).toContain('"action": "list_violations"');
      expect(mergedScaffoldText).toContain('"status": "succeeded"');
      expect(replayedScaffoldText).toContain('"replayed": true');
      await expect(readFile(path.join(projectRoot, "generated", "entry.ts"), "utf8")).resolves.toContain("generated");
      expect(mutation.isError).toBe(true);
      expect(mutationText).toContain("read-only rule access");
      expect(commandText).toContain('"cwd": "."');
      expect(commandText).toContain('"status": "succeeded"');
      expect(stagingWriteText).toContain('"status": "succeeded"');
      expect(stagingWriteText).toContain('"authorization": "run-owned-staging-write"');
      await expect(readFile(path.join(projectRoot, "package.json"), "utf8")).resolves.toContain("embedded-rewritten");
    } finally {
      await client.close();
    }
  });

  it("passes the Brave Search API key to the generated internal MCP server when Brave search is enabled", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-mcp-env-project-"));
    const outputDir = await mkdtemp(path.join(tmpdir(), "archicode-internal-mcp-env-server-"));
    const bundle = await ensureFixtureProject(projectRoot);
    setWebSearchSecretResolver(async () => "brave-secret");

    const server = await createArchicodeInternalMcpServer(projectRoot, {
      ...bundle.project.settings,
      webSearch: {
        ...bundle.project.settings.webSearch,
        provider: "brave"
      }
    }, outputDir);

    expect(server.env).toContainEqual({ name: "ELECTRON_RUN_AS_NODE", value: "1" });
    expect(server.env).toContainEqual({ name: "ARCHICODE_BRAVE_SEARCH_API_KEY", value: "brave-secret" });
  });

  it("preserves explicitly disabled built-in tool settings", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-internal-settings-"));
    const bundle = await ensureFixtureProject(projectRoot);
    const updated = await updateProjectSettings(projectRoot, {
      ...bundle.project.settings,
      agentTools: {
        ...bundle.project.settings.agentTools,
        console: false
      }
    });

    expect(updated.project.settings.agentTools.console).toBe(false);
    expect(archicodeInternalTools(updated.project.settings).map((tool) => tool.providerToolName)).not.toContain("archicode_console_run_command");
  });
});
