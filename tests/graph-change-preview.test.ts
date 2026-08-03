import { describe, expect, it } from "vitest";
import { flowSchema, researchGraphOperationSchema, type ResearchGraphOperation } from "../src/shared/schema";
import {
  buildFlowGraphPreview,
  proposedFlowForGraphPreview,
  proposedFlowsForGraphPreview,
  resolveGraphPreviewNodeSelection
} from "../src/renderer/src/utils/graphChangePreview";
import flowFixture from "../fixtures/sample-project/.archicode/flows/flow-main.json";

function operation(input: unknown): ResearchGraphOperation {
  return researchGraphOperationSchema.parse(input);
}

describe("graph change preview placement", () => {
  it("exposes proposed flows and marks their complete topology as added", () => {
    const proposedFlow = flowSchema.parse({
      ...flowFixture,
      id: "flow-proposed",
      name: "Proposed flow"
    });
    const createFlow = operation({
      kind: "create-flow",
      flow: proposedFlow
    });

    expect(proposedFlowsForGraphPreview([createFlow])).toEqual([proposedFlow]);

    const preview = buildFlowGraphPreview(proposedFlow, [createFlow]);
    expect([...preview.nodeStates.values()]).toEqual(proposedFlow.nodes.map(() => "added"));
    expect([...preview.edgeStates.values()]).toEqual(proposedFlow.edges.map(() => "added"));
    expect(preview.phantomNodes).toEqual([]);
    expect(preview.phantomEdges).toEqual([]);
    expect(preview.stats.added).toBe(proposedFlow.nodes.length + proposedFlow.edges.length);
  });

  it("resolves selected nodes from a pending proposed flow", () => {
    const proposedFlow = flowSchema.parse({
      ...flowFixture,
      id: "flow-proposed",
      name: "Proposed flow"
    });
    const createFlow = operation({
      kind: "create-flow",
      flow: proposedFlow
    });
    const activePreviewFlow = proposedFlowForGraphPreview([createFlow], proposedFlow.id);
    const preview = buildFlowGraphPreview(activePreviewFlow!, [createFlow]);
    const selectedNode = proposedFlow.nodes[0];

    expect(resolveGraphPreviewNodeSelection(activePreviewFlow, preview, selectedNode.id)).toEqual({
      node: selectedNode,
      isPhantom: false
    });
  });

  it("resolves separately proposed nodes inside a pending empty flow", () => {
    const proposedFlow = flowSchema.parse({
      ...flowFixture,
      id: "flow-proposed-empty",
      name: "Proposed empty flow",
      nodes: [],
      edges: []
    });
    const createFlow = operation({ kind: "create-flow", flow: proposedFlow });
    const createNode = operation({
      kind: "create-node",
      flowId: proposedFlow.id,
      node: {
        id: "node-proposed",
        type: "feature",
        title: "Proposed node",
        description: "Not persisted yet.",
        visual: { shape: "rounded" }
      }
    });
    const activePreviewFlow = proposedFlowForGraphPreview([createFlow, createNode], proposedFlow.id);
    const preview = buildFlowGraphPreview(activePreviewFlow!, [createFlow, createNode]);

    const selection = resolveGraphPreviewNodeSelection(activePreviewFlow, preview, "node-proposed");
    expect(selection.node?.title).toBe("Proposed node");
    expect(selection.isPhantom).toBe(true);
  });

  it("recalculates a surviving node with the same topology-aware layout used by apply", () => {
    const flow = flowSchema.parse(flowFixture);
    const anchor = flow.nodes.find((node) => node.id === "node-json-model")!;
    const createHeader = operation({
      kind: "create-node",
      flowId: flow.id,
      node: {
        id: "node-header",
        type: "component",
        title: "Header",
        description: "Shared site header.",
        visual: { shape: "rounded" }
      }
    });
    const createFooter = operation({
      kind: "create-node",
      flowId: flow.id,
      node: {
        id: "node-footer",
        type: "component",
        title: "Footer",
        description: "Shared site footer.",
        visual: { shape: "rounded" }
      }
    });
    const connectHeader = operation({
      kind: "create-edge",
      flowId: flow.id,
      edge: { source: anchor.id, target: "node-header", label: "uses shared layout" }
    });
    const connectFooter = operation({
      kind: "create-edge",
      flowId: flow.id,
      edge: { source: anchor.id, target: "node-footer", label: "uses shared layout" }
    });

    const fullPreview = buildFlowGraphPreview(flow, [createHeader, createFooter, connectHeader, connectFooter]);
    const partialPreview = buildFlowGraphPreview(flow, [createHeader, connectHeader]);
    const fullHeader = fullPreview.phantomNodes.find((node) => node.id === "node-header")!;
    const partialHeader = partialPreview.phantomNodes.find((node) => node.id === "node-header")!;

    expect(fullHeader.position.y).toBe(anchor.position.y + 110);
    expect(partialHeader.position).toEqual({
      x: Math.max(...flow.nodes.map((node) => node.position.x)) + 330,
      y: anchor.position.y
    });
    expect(partialPreview.phantomNodes.map((node) => node.id)).toEqual(["node-header"]);
    expect(partialPreview.phantomEdges).toHaveLength(1);
  });
});
