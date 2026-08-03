import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCodexRealtimeClientSecret } from "../src/main/codexRealtime";
import { buildResearchRealtimePrompt } from "../src/main/research/realtimePrompt";
import { deriveResearchChatContextPlanForModel } from "../src/shared/contextBudget";
import { createSeedProject } from "../src/shared/fixtures";
import {
  researchLiveCanvasDirective,
  resolveResearchLiveCanvasState
} from "../src/shared/researchLiveCanvas";
import type { ProjectBundle } from "../src/shared/schema";

const repoRoot = resolve(import.meta.dirname, "..");

function seedBundle(): ProjectBundle {
  const rootPath = "/tmp/realtime-context-parity";
  const seed = createSeedProject(rootPath);
  return {
    rootPath,
    project: seed.project,
    flows: [seed.flow],
    notes: [],
    incidents: [],
    runs: [],
    artifacts: [],
    summaries: [],
    graphChanges: [],
    policyEvaluation: null,
    validationErrors: []
  };
}

describe("OpenAI Realtime live canvas parity", () => {
  it("identifies the open flow and selected node by both id and human-readable name", () => {
    const bundle = seedBundle();
    const flow = bundle.flows[0]!;
    const node = flow.nodes[0]!;

    const state = resolveResearchLiveCanvasState(bundle, flow.id, null, [node.id]);

    expect(state.activeFlow).toEqual({ id: flow.id, name: flow.name });
    expect(state.selectedNodes).toEqual([{
      flowId: flow.id,
      nodeId: node.id,
      title: node.title,
      type: node.type
    }]);
    expect(researchLiveCanvasDirective(state)).toContain("AUTHORITATIVE CURRENT LIVE CANVAS STATE");
  });

  it("seeds the Realtime system prompt with authoritative current canvas state", () => {
    const bundle = seedBundle();
    const flow = bundle.flows[0]!;
    const node = flow.nodes[0]!;
    const currentCanvas = resolveResearchLiveCanvasState(bundle, flow.id, null, [node.id]);

    const prompt = buildResearchRealtimePrompt({
      compactContext: JSON.stringify({ selectedNodes: { entries: currentCanvas.selectedNodes } }),
      contextPlan: deriveResearchChatContextPlanForModel("gpt-realtime-2.1"),
      currentCanvas,
      session: {
        title: "Canvas-aware Live chat",
        scope: { type: "project", projectId: bundle.project.id },
        messages: []
      }
    });

    expect(prompt).toContain(flow.name);
    expect(prompt).toContain(node.title);
    expect(prompt).toContain(node.id);
    expect(prompt).toContain("Treat selected nodes as the user's current focus");
  });

  it("keeps live UI state on startup, refresh, expanded context, and delegated tasks", () => {
    const panel = readFileSync(resolve(repoRoot, "src/renderer/src/components/ResearchPanel.tsx"), "utf8");

    expect(panel).toContain("codexRealtimeCanvasStateRef.current");
    expect(panel).toContain("selectedNodeIds: liveSelectedNodeIds");
    expect(panel).toContain("selectedNodeIds: liveCanvas.selectedNodeIds");
    expect(panel).toContain('"archicode_read_research_context"');
    expect(panel).toContain('"archicode_project_query_code_graph"');
    expect(panel).toContain("appendDeveloperContext(codexRealtimeCanvasDirectiveRef.current, false)");
  });

  it("validates and applies direct canvas actions and forwards the live layer to layout reads", () => {
    const panel = readFileSync(resolve(repoRoot, "src/renderer/src/components/ResearchPanel.tsx"), "utf8");
    const main = readFileSync(resolve(repoRoot, "src/main/index.ts"), "utf8");

    expect(panel).toContain('call.name === "archicode_control_canvas"');
    expect(panel).toContain("validateCodexRealtimeCanvasAction");
    expect(panel).toContain("applyResearchCanvasAction(canvasAction)");
    expect(panel).toContain('"archicode_read_graph_layout"');
    expect(panel).toContain("activeFlowId: liveCanvas.activeFlowId");
    expect(panel).toContain("activeSubflowId: liveCanvas.activeSubflowId");
    expect(main).toContain("validateResearchCanvasAction(bundle, action");
    expect(main).toContain("buildResearchGraphLayoutToolResult(bundle, input.argumentsJson");
    expect(panel).toContain('"archicode_project_discover_run_targets"');
    expect(main).toContain("CODEX_REALTIME_DISCOVER_RUN_TARGETS_TOOL");
    expect(main).toContain("callResearchProjectFileTool(input.projectRoot");
  });

  it("actually exposes the expanded-context and code-graph tools to Research Live", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      value: "ephemeral-secret",
      expires_at: 1_800_000_000,
      session: { id: "session-context-parity", model: "gpt-realtime-2.1" }
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await createCodexRealtimeClientSecret({
        apiKey: "test-key",
        model: "gpt-realtime-2.1",
        prompt: "You are Archi.",
        projectRoot: "/tmp/realtime-context-parity",
        voice: "marin"
      });
      const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
      const body = JSON.parse(String(request.body)) as {
        session?: { tools?: Array<{ name?: string }> };
      };
      const toolNames = body.session?.tools?.map((tool) => tool.name) ?? [];

      expect(toolNames).toContain("archicode_read_research_context");
      expect(toolNames).toContain("archicode_project_query_code_graph");
      expect(toolNames).toContain("archicode_read_graph_layout");
      expect(toolNames).toContain("archicode_control_canvas");
      expect(toolNames).toContain("archicode_project_discover_run_targets");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
