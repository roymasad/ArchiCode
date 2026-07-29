import { describe, expect, it } from "vitest";
import type { ResearchGraphOperation } from "../src/shared/schema";
import {
  assertHumanFlowQuality,
  compareHumanFlowBlockingQuality,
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

  it("reports connectivity heuristics as advisory instead of rejecting truthful sparse views", () => {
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
    expect(issues).toContainEqual(expect.objectContaining({ flowId: "runtime", severity: "warning" }));
    expect(issues).toContainEqual(expect.objectContaining({ flowId: "capabilities", severity: "warning" }));
    expect(() => assertHumanFlowQuality(operations)).not.toThrow();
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

  it("recognizes system boundaries from structured roles regardless of display language", () => {
    const operations = [{
      kind: "create-flow",
      flow: {
        id: "system-ar",
        name: "سياق النظام",
        nodes: [
          { id: "node-project", type: "perspective", title: "المشروع", description: "", customProperties: {} },
          { id: "person", type: "actor", title: "المستخدم", description: "", customProperties: {} },
          {
            id: "outside",
            type: "system",
            title: "النظام الخارجي",
            description: "",
            subjectRef: { id: "external:service", kind: "external-system", evidenceStatus: "observed" },
            customProperties: {}
          }
        ],
        edges: [{ id: "person-outside", source: "person", target: "outside" }],
        subflows: [],
        groups: [],
        perspective: { kind: "system-context" }
      }
    }] as unknown as ResearchGraphOperation[];

    expect(evaluateHumanFlowQuality(operations).filter((issue) => issue.severity === "blocking")).toEqual([]);
  });

  it("recognizes a canonical build-to-deployable chain regardless of display language", () => {
    const operations = [{
      kind: "create-flow",
      flow: {
        id: "infrastructure-ar",
        name: "البناء والتسليم",
        nodes: [
          { id: "node-project", type: "perspective", title: "المشروع", description: "", customProperties: {} },
          { id: "artifact", type: "build-artifact", title: "ناتج البناء", description: "", customProperties: {} },
          { id: "automation", type: "delivery-automation", title: "التحقق الآلي", description: "", customProperties: {} },
          { id: "release", type: "deployable", title: "إصدار قابل للتوزيع", description: "", customProperties: {} }
        ],
        edges: [
          { id: "artifact-automation", source: "artifact", target: "automation" },
          { id: "automation-release", source: "automation", target: "release" }
        ],
        subflows: [],
        groups: [],
        perspective: { kind: "cloud-infrastructure" }
      }
    }] as unknown as ResearchGraphOperation[];

    expect(evaluateHumanFlowQuality(operations).filter((issue) => issue.severity === "blocking")).toEqual([]);
  });

  it("recognizes canonical hosting and managed-resource targets without keyword patching", () => {
    const infrastructureFlow = (targetType: "hosting" | "managed-resource") => [{
      kind: "create-flow",
      flow: {
        id: `infrastructure-${targetType}`,
        name: "Declared delivery",
        nodes: [
          { id: "node-project", type: "perspective", title: "Project", description: "", customProperties: {} },
          { id: "artifact", type: "build-artifact", title: "Build output", description: "", customProperties: {} },
          { id: "target", type: targetType, title: "Declared target", description: "", customProperties: {} }
        ],
        edges: [{ id: "artifact-target", source: "artifact", target: "target" }],
        subflows: [],
        groups: [],
        perspective: { kind: "cloud-infrastructure" }
      }
    }] as unknown as ResearchGraphOperation[];

    expect(evaluateHumanFlowQuality(infrastructureFlow("hosting")).filter((issue) => issue.severity === "blocking")).toEqual([]);
    expect(evaluateHumanFlowQuality(infrastructureFlow("managed-resource")).filter((issue) => issue.severity === "blocking")).toEqual([]);
  });

  it("distinguishes an existing flow defect from a newly introduced review regression", () => {
    const baseline = [{
      kind: "create-flow",
      flow: {
        id: "infrastructure",
        name: "Infrastructure",
        nodes: [
          { id: "node-project", type: "perspective", title: "Project", description: "", customProperties: {} },
          { id: "artifact", type: "build-artifact", title: "Artifact", description: "", customProperties: {} },
          { id: "automation", type: "delivery-automation", title: "Automation", description: "", customProperties: {} },
          { id: "quality", type: "component", title: "Quality checks", description: "", customProperties: {} }
        ],
        edges: [{ id: "artifact-automation", source: "artifact", target: "automation" }],
        subflows: [],
        groups: [],
        perspective: { kind: "cloud-infrastructure" }
      }
    }] as unknown as ResearchGraphOperation[];
    const unchangedDefect = structuredClone(baseline);

    expect(compareHumanFlowBlockingQuality(baseline, unchangedDefect, "infrastructure")).toMatchObject({
      baseline: [expect.objectContaining({ message: expect.stringContaining("delivery/runtime target") })],
      introduced: []
    });
    const publishable = structuredClone(baseline);
    if (publishable[0]?.kind !== "create-flow") throw new Error("Expected flow.");
    publishable[0].flow.nodes.push({
      id: "release",
      type: "deployable",
      title: "Release",
      description: "",
      customProperties: {}
    } as never);
    publishable[0].flow.edges.push({ id: "automation-release", source: "automation", target: "release" } as never);
    const regressed = structuredClone(publishable);
    if (regressed[0]?.kind !== "create-flow") throw new Error("Expected flow.");
    regressed[0].flow.edges = [];
    expect(compareHumanFlowBlockingQuality(publishable, regressed, "infrastructure")).toMatchObject({
      introduced: [expect.objectContaining({ message: expect.stringContaining("delivery/runtime target") })]
    });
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

  it("blocks System Context when it is only a renamed copy of top-level code structure", () => {
    const nodes = ["runtime", "display", "platform", "settings"].map((id) => ({
      id,
      type: "system-boundary",
      title: id,
      description: `${id} responsibility`,
      customProperties: {},
      subjectRef: { id: `code:${id}`, kind: "code" }
    }));
    const operations = [
      { kind: "update-flow", flowId: "evidence", patch: { name: "Codebase Structure (Evidence)" } },
      ...nodes.map((node) => ({ kind: "create-node", flowId: "evidence", node })),
      {
        kind: "create-flow",
        flow: {
          id: "system",
          name: "System Context",
          nodes: [{ id: "node-project", type: "perspective", title: "Project", description: "", customProperties: {} }, ...nodes],
          edges: [],
          subflows: [],
          groups: [],
          perspective: { kind: "system-context" }
        }
      }
    ] as unknown as ResearchGraphOperation[];

    expect(evaluateHumanFlowQuality(operations)).toContainEqual(expect.objectContaining({
      flowId: "system",
      severity: "blocking",
      message: expect.stringContaining("repeats 100%")
    }));

    const system = operations.at(-1);
    if (system?.kind !== "create-flow") throw new Error("Expected system flow.");
    system.flow.nodes.push({
      id: "entrypoint",
      type: "system-boundary",
      title: "Executable entrypoint",
      description: "Starts the observed process.",
      customProperties: {},
      subjectRef: { id: "entrypoint:src/application-runtime.c", kind: "concept" }
    } as never);
    expect(evaluateHumanFlowQuality(operations).filter((issue) =>
      issue.flowId === "system" && issue.message.includes("repeats")
    )).toHaveLength(0);
  });

  it("blocks a runtime story that drops major boundaries already detected by System Context", () => {
    const boundary = (id: string, entrypoint = false) => ({
      id,
      type: "system-boundary",
      title: id,
      description: `${id} boundary`,
      customProperties: { "Included because": entrypoint ? "entrypoint boundary" : "top-level code boundary" },
      subjectRef: { id: `code:${id}`, kind: "code" }
    });
    const systemNodes = [
      boundary("loop", true),
      boundary("terminal"),
      boundary("platform"),
      boundary("pcp")
    ];
    const operations = [
      {
        kind: "create-flow",
        flow: {
          id: "system",
          name: "System Context",
          nodes: [{ id: "node-project", type: "perspective", title: "Project", description: "", customProperties: {} }, ...systemNodes],
          edges: [],
          subflows: [],
          groups: [],
          perspective: { kind: "system-context" }
        }
      },
      {
        kind: "create-flow",
        flow: {
          id: "runtime",
          name: "Runtime & Integration",
          nodes: [
            { id: "node-project", type: "perspective", title: "Project", description: "", customProperties: {} },
            { ...systemNodes[0], type: "runtime-step" },
            { id: "refresh", type: "runtime-step", title: "Refresh", description: "Refreshes state.", customProperties: {}, subjectRef: { id: "concept:refresh", kind: "concept" } }
          ],
          edges: [{ id: "loop-refresh", source: "loop", target: "refresh" }],
          subflows: [],
          groups: [],
          perspective: { kind: "runtime-integrations" }
        }
      }
    ] as unknown as ResearchGraphOperation[];

    expect(evaluateHumanFlowQuality(operations)).toContainEqual(expect.objectContaining({
      flowId: "runtime",
      severity: "blocking",
      message: expect.stringContaining("detected major boundaries")
    }));
    const runtime = operations[1];
    if (runtime.kind !== "create-flow") throw new Error("Expected runtime flow.");
    runtime.flow.nodes.push({ ...systemNodes[1], type: "external-boundary" } as never);
    runtime.flow.edges.push({ id: "refresh-terminal", source: "refresh", target: "terminal" } as never);
    expect(evaluateHumanFlowQuality(operations).filter((issue) =>
      issue.flowId === "runtime" && issue.message.includes("detected major boundaries")
    )).toHaveLength(0);
  });

  it("assesses Codebase Structure itself and blocks broken drill-down navigation", () => {
    const operations = [
      { kind: "update-flow", flowId: "flow-main", patch: { name: "Codebase Structure (Evidence)" } },
      {
        kind: "create-node",
        flowId: "flow-main",
        node: {
          id: "node-runtime",
          type: "system",
          title: "Runtime",
          description: "Runtime responsibility.",
          subflowId: "subflow-missing",
          customProperties: {},
          subjectRef: { id: "code:runtime", kind: "code" }
        }
      }
    ] as unknown as ResearchGraphOperation[];

    expect(evaluateHumanFlowQuality(operations)).toContainEqual(expect.objectContaining({
      flowId: "flow-main",
      perspective: "codebase-structure",
      severity: "blocking",
      message: expect.stringContaining("missing drill-down scopes")
    }));
    expect(evaluateHumanFlowQualityAssessments(operations)).toContainEqual(expect.objectContaining({
      flowId: "flow-main",
      perspective: "codebase-structure",
      status: "fail",
      question: "How is the codebase organized, and where can a person drill down?"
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
