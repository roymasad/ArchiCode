import { describe, expect, it } from "vitest";
import type { ResearchGraphOperation } from "../src/shared/schema";
import {
  assertHumanFlowQuality,
  describeOperationPresentationDifferences,
  enforceFinalImportQuality,
  evaluateHumanFlowQuality,
  evaluateHumanFlowQualityAssessments
} from "../src/main/importer/finalQuality";

describe("final importer quality boundary", () => {
  it("reconciles storage wording and removes generic graph filler", () => {
    const operations = [{
      kind: "create-flow",
      flow: {
        id: "flow-main--data-persistence",
        nodes: [{
          id: "settings",
          description: "Writes configuration through an atomic replacement. Repository evidence does not prove durable persistence or completion outside the observed process.",
          acceptanceCriteria: [
            "Settings responsibilities are represented by current source files",
            "Settings_write atomically replaces the configured file"
          ],
          customProperties: { "Storage durability": "Concrete durable sink observed" }
        }],
        edges: [{ id: "edge-1", source: "settings", target: "runtime", label: "dependency (143)" }]
      }
    }] as unknown as ResearchGraphOperation[];

    const result = enforceFinalImportQuality(operations);
    const operation = result.operations[0];
    expect(operation.kind).toBe("create-flow");
    if (operation.kind !== "create-flow") return;
    expect(operation.flow.nodes[0].description).not.toContain("does not prove durable persistence");
    expect(operation.flow.nodes[0].acceptanceCriteria).toEqual(["Settings_write atomically replaces the configured file"]);
    expect(operation.flow.edges[0].label).toBeUndefined();
    expect(result.safeguards.join(" ")).toContain("Reconciled 1 contradictory storage claim");
    expect(result.safeguards.join(" ")).toContain("Removed 1 generic acceptance criterion");
    expect(result.safeguards.join(" ")).toContain("Removed 1 generic relationship label");
  });

  it("blocks disconnected narrative views while keeping capability inventories advisory", () => {
    const flow = (id: string, kind: "runtime-integrations" | "product-capabilities") => ({
      kind: "create-flow" as const,
      flow: {
        id,
        name: kind === "runtime-integrations" ? "Runtime" : "Capabilities",
        description: "Generated view",
        nodes: [
          { id: "node-project", title: "Project", type: "perspective", description: "", acceptanceCriteria: [], customProperties: {} },
          ...["a", "b", "c", "d", "e", "f", "g", "h"].map((nodeId) => ({
            id: nodeId,
            title: nodeId,
            type: kind === "runtime-integrations" ? "runtime-step" : "capability",
            description: "",
            acceptanceCriteria: [],
            customProperties: {}
          }))
        ],
        edges: [{ id: "ab", source: "a", target: "b" }],
        perspective: {
          kind,
          source: "codebase-importer" as const,
          generated: true,
          question: "What happens?",
          confidence: "medium" as const,
          evidenceBasis: [],
          limitations: []
        }
      }
    });
    const operations = [flow("runtime", "runtime-integrations"), flow("capabilities", "product-capabilities")] as unknown as ResearchGraphOperation[];
    const issues = evaluateHumanFlowQuality(operations);
    expect(issues).toContainEqual(expect.objectContaining({ flowId: "runtime", severity: "blocking" }));
    expect(issues).toContainEqual(expect.objectContaining({ flowId: "capabilities", severity: "warning" }));
    expect(() => assertHumanFlowQuality(operations)).toThrow("Human architecture quality gate failed");
  });

  it("reports each perspective against its own human question and journey contract", () => {
    const journey = {
      kind: "create-flow",
      flow: {
        id: "journey",
        name: "User Journey",
        nodes: [
          { id: "node-project", type: "perspective", title: "Project", description: "", customProperties: {} },
          { id: "actor", type: "actor", title: "Operator", description: "Starts the task.", customProperties: {} },
          { id: "step", type: "journey-step", title: "Chooses a process", description: "Selects a process.", customProperties: {} },
          { id: "outcome", type: "outcome", title: "Process updated", description: "The selected process is updated.", customProperties: {} }
        ],
        edges: [
          { id: "actor-step", source: "actor", target: "step" },
          { id: "step-outcome", source: "step", target: "outcome" }
        ],
        subflows: [],
        groups: [],
        perspective: { kind: "user-journeys" }
      }
    } as unknown as ResearchGraphOperation;
    expect(evaluateHumanFlowQualityAssessments([journey])).toEqual([
      expect.objectContaining({
        flowId: "journey",
        perspective: "user-journeys",
        status: "pass",
        question: expect.stringContaining("journey")
      })
    ]);

    const broken = structuredClone(journey);
    if (broken.kind !== "create-flow") throw new Error("Expected flow.");
    broken.flow.nodes = broken.flow.nodes.map((node) =>
      node.id === "outcome" ? { ...node, type: "journey-step", title: "Confirmation", description: "Shows a confirmation." } : node
    );
    expect(evaluateHumanFlowQualityAssessments([broken])).toEqual([
      expect.objectContaining({
        flowId: "journey",
        status: "fail",
        issues: expect.arrayContaining([expect.stringContaining("no visible user outcome")])
      })
    ]);
  });

  it("blocks a Modules flow that simply republishes the exhaustive evidence graph", () => {
    const nodes = ["a", "b", "c", "d"].map((id) => ({
      id,
      type: "component",
      title: id.toUpperCase(),
      description: `${id} responsibility`,
      customProperties: {},
      subjectRef: { id: `code:${id}`, kind: "code" }
    }));
    const edges = ["a-b", "b-c", "c-d"].map((id) => {
      const [source, target] = id.split("-");
      return { id, source, target };
    });
    const operations = [
      { kind: "update-flow", flowId: "evidence", patch: { name: "Codebase Structure (Evidence)" } },
      ...nodes.map((node) => ({ kind: "create-node", flowId: "evidence", node })),
      ...edges.map((edge) => ({ kind: "create-edge", flowId: "evidence", edge })),
      {
        kind: "create-flow",
        flow: {
          id: "modules",
          name: "Modules & Components",
          nodes,
          edges,
          subflows: [],
          groups: [],
          perspective: { kind: "modules-components" }
        }
      }
    ] as unknown as ResearchGraphOperation[];
    expect(evaluateHumanFlowQuality(operations)).toContainEqual(expect.objectContaining({
      flowId: "modules",
      severity: "blocking",
      message: expect.stringContaining("repeats 100%")
    }));
  });

  it("reports exact visible conflicts while ignoring derived metadata changes", () => {
    const before = [{
      kind: "create-node",
      flowId: "flow-main",
      node: {
        id: "runtime",
        title: "Runtime Loop",
        type: "runtime-step",
        description: "Reads process state.",
        techStack: ["C"],
        acceptanceCriteria: ["Refreshes the process list"],
        customProperties: { "Evidence basis": "runtime.c" },
        visual: { shape: "rectangle" }
      }
    }] as unknown as ResearchGraphOperation[];
    const metadataOnly = structuredClone(before);
    if (metadataOnly[0].kind === "create-node") {
      metadataOnly[0].node.customProperties = { "Evidence basis": "runtime.c:10" };
      metadataOnly[0].node.visual = { shape: "hexagon" };
    }
    expect(describeOperationPresentationDifferences(before, metadataOnly)).toEqual([]);

    const visibleChange = structuredClone(metadataOnly);
    if (visibleChange[0].kind === "create-node") {
      visibleChange[0].node.type = "service";
      visibleChange[0].node.description = "Writes configuration.";
    }
    expect(describeOperationPresentationDifferences(before, visibleChange)).toEqual([
      'node flow-main/runtime field "description" would change from "Reads process state." to "Writes configuration."',
      'node flow-main/runtime field "type" would change from "runtime-step" to "service"'
    ]);
  });
});
