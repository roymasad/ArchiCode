import type { ProjectBundle } from "./schema";

export type ResearchLiveCanvasState = {
  activeFlow: { id: string; name: string | null } | null;
  activeSubflow: { id: string; name: string | null } | null;
  selectedNodes: Array<{
    flowId: string | null;
    nodeId: string;
    title: string | null;
    type: string | null;
  }>;
};

export function resolveResearchLiveCanvasState(
  bundle: ProjectBundle,
  activeFlowId?: string | null,
  activeSubflowId?: string | null,
  selectedNodeIds: string[] = []
): ResearchLiveCanvasState {
  const resolvedFlowId = activeFlowId ?? bundle.project.activeFlowId ?? null;
  const flow = resolvedFlowId ? bundle.flows.find((candidate) => candidate.id === resolvedFlowId) ?? null : null;
  const subflow = activeSubflowId && flow
    ? flow.subflows.find((candidate) => candidate.id === activeSubflowId) ?? null
    : null;
  const uniqueSelectedNodeIds = [...new Set(selectedNodeIds.filter(Boolean))];
  return {
    activeFlow: resolvedFlowId ? { id: resolvedFlowId, name: flow?.name ?? null } : null,
    activeSubflow: activeSubflowId ? { id: activeSubflowId, name: subflow?.name ?? null } : null,
    selectedNodes: uniqueSelectedNodeIds.map((nodeId) => {
      for (const candidateFlow of bundle.flows) {
        const node = candidateFlow.nodes.find((candidate) => candidate.id === nodeId);
        if (node) {
          return {
            flowId: candidateFlow.id,
            nodeId: node.id,
            title: node.title,
            type: node.type
          };
        }
      }
      return { flowId: null, nodeId, title: null, type: null };
    })
  };
}

export function researchLiveCanvasDirective(state: ResearchLiveCanvasState): string {
  return [
    "AUTHORITATIVE CURRENT LIVE CANVAS STATE — this supersedes earlier visible-flow, detail-flow, and canvas-selection references.",
    JSON.stringify(state, null, 2),
    "This is transient UI orientation, not the chat's durable scope or permission. Treat selected nodes as the user's current focus. Do not speak merely because this silent context update arrived."
  ].join("\n\n");
}
