import type { ArchicodeNode, Flow, ResearchGraphOperation } from "../../shared/schema";
import { isGenericEdgeLabel, meaningfulAcceptanceCriteria } from "./coherence";
import { PERSPECTIVE_CONTRACTS } from "./perspectiveContracts";

const NEGATIVE_DURABILITY_BOUNDARY = /\s*(?:Repository evidence does not (?:prove durable persistence[^.]*|show this concept as a durable dataset or completed external write)|No durable persistence sink was observed[^.]*)\.?/gi;
const STRONG_DURABLE_PROSE = /\b(?:persist(?:s|ed|ing)?|sav(?:e|es|ed|ing)|stor(?:e|es|ed|ing)|writ(?:e|es|ten|ing))\b.{0,100}\b(?:durably|to (?:a |the )?(?:file|database|disk)|in (?:a |the )?(?:database|persistent store))\b/i;

type QualityCounters = {
  genericCriteria: number;
  genericLabels: number;
  repairedDurabilityContradictions: number;
  unresolvedDurabilityContradictions: number;
};

type QualityPerspective = NonNullable<Flow["perspective"]>["kind"] | "codebase-structure";

export type HumanFlowQualityIssue = {
  flowId: string;
  flowName: string;
  perspective: QualityPerspective;
  severity: "blocking" | "warning";
  message: string;
};

export type HumanFlowQualityAssessment = {
  flowId: string;
  flowName: string;
  perspective: QualityPerspective;
  question: string;
  status: "pass" | "warning" | "fail";
  score: number;
  issues: string[];
};

export type HumanFlowBlockingComparison = {
  baseline: HumanFlowQualityIssue[];
  candidate: HumanFlowQualityIssue[];
  introduced: HumanFlowQualityIssue[];
  resolved: HumanFlowQualityIssue[];
};

function connectedComponentSizes(nodeIds: string[], edges: Array<{ source: string; target: string }>): number[] {
  const allowed = new Set(nodeIds);
  const adjacency = new Map(nodeIds.map((id) => [id, new Set<string>()]));
  for (const edge of edges) {
    if (!allowed.has(edge.source) || !allowed.has(edge.target)) continue;
    adjacency.get(edge.source)?.add(edge.target);
    adjacency.get(edge.target)?.add(edge.source);
  }
  const seen = new Set<string>();
  const sizes: number[] = [];
  for (const nodeId of nodeIds) {
    if (seen.has(nodeId)) continue;
    const pending = [nodeId];
    let size = 0;
    seen.add(nodeId);
    while (pending.length) {
      const current = pending.pop() as string;
      size += 1;
      for (const neighbor of adjacency.get(current) ?? []) {
        if (seen.has(neighbor)) continue;
        seen.add(neighbor);
        pending.push(neighbor);
      }
    }
    sizes.push(size);
  }
  return sizes.sort((left, right) => right - left);
}

function explainsObservedBoundary(node: ArchicodeNode): boolean {
  return /(?:actor|boundary|external|runtime-step|public-interface|entrypoint|process|deployable|hosting)/i.test([
    node.type,
    node.subjectRef?.kind ?? "",
    node.customProperties["Included because"] ?? "",
    node.customProperties["Evidence basis"] ?? ""
  ].join(" "));
}

function nodeMatches(node: ArchicodeNode, pattern: RegExp): boolean {
  // Lens roles are an internal, language-neutral protocol. User-facing titles
  // and descriptions may follow any application language, so quality gates must
  // never depend on English words appearing in that prose.
  return pattern.test(node.type);
}

function hasDirectedStory(edges: Flow["edges"]): boolean {
  return edges.some((edge) => !edge.bidirectional && edge.source !== edge.target);
}

function addPerspectiveContractIssues(
  flow: Flow,
  nodes: ArchicodeNode[],
  edges: Flow["edges"],
  add: (severity: HumanFlowQualityIssue["severity"], message: string) => void
): void {
  const kind = flow.perspective?.kind;
  if (!kind) return;
  if (kind === "system-context" && nodes.length >= 3 && !nodes.some(explainsObservedBoundary)) {
    add("blocking", "the system overview contains only internal implementation areas and no observed actor, system, entrypoint, or external boundary");
  }
  if (["runtime-integrations", "execution-traces"].includes(kind) && nodes.length >= 2 && !hasDirectedStory(edges)) {
    add("blocking", "the execution view has subjects but no visible entry-to-effect or integration path");
  }
  if (["runtime-integrations", "execution-traces"].includes(kind) && nodes.length >= 3 && !nodes.some(explainsObservedBoundary)) {
    add("warning", "the execution view lacks a clearly identified entrypoint, process, effect, or integration boundary");
  }
  if (kind === "user-journeys" && nodes.length >= 3) {
    if (!nodes.some((node) => nodeMatches(node, /\b(?:actor|persona|user|operator|trigger)\b/i))) {
      add("blocking", "the journey has no observed actor or initiating context");
    }
    if (!nodes.some((node) => nodeMatches(node, /\b(?:outcome|result|effect|goal)\b/i))) {
      add("blocking", "the journey has no visible user outcome");
    }
    if (!hasDirectedStory(edges)) add("blocking", "the journey has no ordered path from an actor or trigger to an outcome");
  }
  if (kind === "data-persistence" && nodes.length >= 3) {
    const roles = [
      nodes.some((node) => nodeMatches(node, /\b(?:data-owner|owner|source|producer)\b/i)),
      nodes.some((node) => nodeMatches(node, /\b(?:data-transform|transform|convert|derive|parse|serialize)\b/i)),
      nodes.some((node) => nodeMatches(node, /\b(?:data-store|store|database|file|cache|sink|destination|persistent)\b/i)),
      nodes.some((node) => nodeMatches(node, /\b(?:data-entity|data-state|entity|state|record|dataset)\b/i))
    ].filter(Boolean).length;
    if (roles < 2) add("blocking", "the data view does not distinguish owners or sources, transformations, state, and destinations");
    if (!hasDirectedStory(edges)) add("blocking", "the data view has no visible movement or transformation path");
  }
  if (kind === "cloud-infrastructure" && nodes.length >= 3) {
    const hasSourceOrBuild = nodes.some((node) => nodeMatches(node, /\b(?:source|build|compile|package|artifact|image|delivery-automation)\b/i));
    // `deployable` is the canonical internal type used after provider roles such
    // as runtime-target and delivery are normalized. Keep this contract on
    // structured roles so display-language titles cannot decide publication.
    const hasRuntimeTarget = nodes.some((node) => nodeMatches(node, /\b(?:deployable|deploy|runtime|host|platform|environment|external-boundary|target)\b/i));
    if (!hasSourceOrBuild || !hasRuntimeTarget) {
      add("blocking", "the infrastructure view does not connect a source/build or artifact stage to a delivery/runtime target");
    }
    if (!hasDirectedStory(edges)) add("blocking", "the infrastructure view has no visible build, delivery, or deployment chain");
  }
  if (kind === "product-capabilities" && nodes.length >= 3) {
    const capabilityNodes = nodes.filter((node) => nodeMatches(node, /\b(?:capability|outcome|feature|ability)\b/i));
    if (!capabilityNodes.length) add("warning", "the capability view contains implementation responsibilities but no explicit user-meaningful capability or outcome");
    const connectedIds = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
    if (capabilityNodes.length && capabilityNodes.every((node) => !connectedIds.has(node.id))) {
      add("warning", "the capabilities are not connected to adjacent capabilities or the implementation that enables them");
    }
  }
  if (kind === "modules-components" && nodes.length >= 4 && !edges.length) {
    add("warning", "the module view names responsibilities but shows no observed collaboration between them");
  }
  if (kind === "dependency-health" && nodes.length >= 3) {
    const findings = nodes.filter((node) => nodeMatches(node, /\b(?:architecture-finding|finding|cycle|coupling|dependency-risk|risk)\b/i));
    const connectedIds = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
    if (findings.length && findings.every((node) => !connectedIds.has(node.id))) {
      add("blocking", "dependency findings are not connected to the implementation subjects they affect");
    }
  }
}

function subjectRefId(node: Pick<ArchicodeNode, "subjectRef"> | undefined): string | undefined {
  return node?.subjectRef?.id;
}

function codebaseStructureIssues(operations: ResearchGraphOperation[]): HumanFlowQualityIssue[] {
  const evidenceFlow = operations.find((operation) =>
    operation.kind === "update-flow"
    && operation.patch.name === "Codebase Structure (Evidence)"
  );
  if (!evidenceFlow || evidenceFlow.kind !== "update-flow") return [];
  const flowId = evidenceFlow.flowId;
  const flowName = evidenceFlow.patch.name ?? "Codebase Structure (Evidence)";
  const nodes = operations.flatMap((operation) =>
    operation.kind === "create-node" && operation.flowId === flowId && operation.node.id !== "node-project"
      ? [operation.node]
      : []
  );
  const subflows = operations.flatMap((operation) =>
    operation.kind === "create-subflow" && operation.flowId === flowId
      ? [operation.subflow]
      : []
  );
  const subflowIds = new Set(subflows.map((subflow) => subflow.id));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const issues: HumanFlowQualityIssue[] = [];
  const add = (severity: HumanFlowQualityIssue["severity"], message: string): void => {
    issues.push({ flowId, flowName, perspective: "codebase-structure", severity, message });
  };

  if (!nodes.length) add("blocking", "the canonical code structure contains no implementation subjects");
  const orphanedNodes = nodes.filter((node) => node.subflowId && !subflowIds.has(node.subflowId));
  if (orphanedNodes.length) {
    add("blocking", `${orphanedNodes.length} implementation subjects point to missing drill-down scopes`);
  }
  const orphanedSubflows = subflows.filter((subflow) => subflow.parentNodeId && !nodeIds.has(subflow.parentNodeId));
  if (orphanedSubflows.length) {
    add("blocking", `${orphanedSubflows.length} drill-down scopes are not anchored to a visible parent subject`);
  }
  const emptySubflows = subflows.filter((subflow) => !nodes.some((node) => node.subflowId === subflow.id));
  if (emptySubflows.length) {
    add("blocking", `${emptySubflows.length} advertised drill-down scopes contain no implementation subjects`);
  }
  for (const subflow of subflows) {
    const scopedNodes = nodes.filter((node) => node.subflowId === subflow.id);
    const scopedIds = new Set(scopedNodes.map((node) => node.id));
    const scopedEdges = operations.flatMap((operation) =>
      operation.kind === "create-edge"
        && operation.flowId === flowId
        && scopedIds.has(operation.edge.source)
        && scopedIds.has(operation.edge.target)
        ? [operation.edge]
        : []
    );
    const contentCatalog = scopedNodes.length >= 3 && scopedNodes.every((node) => Boolean(node.customProperties?.["Catalog item key"]));
    if (!contentCatalog && (scopedNodes.length < 2 || !scopedEdges.length)) {
      add("warning", `${subflow.name} opens a thin drill-down with no meaningful internal relationship`);
    }
  }

  const topLevelNodes = nodes.filter((node) => !node.subflowId);
  const rootEdges = operations.flatMap((operation) =>
    operation.kind === "create-edge"
      && operation.flowId === flowId
      && topLevelNodes.some((node) => node.id === operation.edge.source)
      && topLevelNodes.some((node) => node.id === operation.edge.target)
      ? [operation.edge]
      : []
  );
  if (topLevelNodes.length >= 4 && !rootEdges.length) {
    add("warning", "the top-level code areas have no visible observed relationships");
  }
  return issues;
}

function duplicateModulesIssues(operations: ResearchGraphOperation[]): HumanFlowQualityIssue[] {
  const evidenceFlowId = operations.find((operation) =>
    operation.kind === "update-flow"
    && operation.patch.name === "Codebase Structure (Evidence)"
  );
  if (!evidenceFlowId || evidenceFlowId.kind !== "update-flow") return [];
  const evidenceNodes = new Map(operations.flatMap((operation) =>
    operation.kind === "create-node" && operation.flowId === evidenceFlowId.flowId
      ? [[operation.node.id, operation.node] as const]
      : []
  ));
  const evidenceSubjects = new Set([...evidenceNodes.values()].flatMap((node) =>
    node.id !== "node-project" && !node.subflowId && !node.groupId && subjectRefId(node) ? [subjectRefId(node) as string] : []
  ));
  if (evidenceSubjects.size < 4) return [];
  return operations.flatMap((operation): HumanFlowQualityIssue[] => {
    if (operation.kind !== "create-flow" || operation.flow.perspective?.kind !== "modules-components") return [];
    const subjects = new Set(operation.flow.nodes.flatMap((node) =>
      node.id !== "node-project" && subjectRefId(node) ? [subjectRefId(node) as string] : []
    ));
    if (subjects.size < 4) return [];
    const intersection = [...subjects].filter((id) => evidenceSubjects.has(id)).length;
    const selectionOverlap = intersection / Math.min(subjects.size, evidenceSubjects.size);
    const sizeRatio = subjects.size / evidenceSubjects.size;
    return selectionOverlap >= 0.85 && sizeRatio >= 0.75 && sizeRatio <= 1.25
      ? [{
        flowId: operation.flow.id,
        flowName: operation.flow.name,
        perspective: "modules-components",
        severity: "blocking",
        message: `the collaboration view repeats ${Math.round(selectionOverlap * 100)}% of the Codebase Structure top-level selection instead of presenting a distinct implementation perspective`
      }]
      : [];
  });
}

function duplicateSystemContextIssues(operations: ResearchGraphOperation[]): HumanFlowQualityIssue[] {
  const evidenceFlow = operations.find((operation) =>
    operation.kind === "update-flow"
    && operation.patch.name === "Codebase Structure (Evidence)"
  );
  if (!evidenceFlow || evidenceFlow.kind !== "update-flow") return [];
  const evidenceTopLevelSubjects = new Set(operations.flatMap((operation) =>
    operation.kind === "create-node"
      && operation.flowId === evidenceFlow.flowId
      && operation.node.id !== "node-project"
      && !operation.node.subflowId
      && !operation.node.groupId
      && subjectRefId(operation.node)
      ? [subjectRefId(operation.node) as string]
      : []
  ));
  return operations.flatMap((operation): HumanFlowQualityIssue[] => {
    if (operation.kind !== "create-flow" || operation.flow.perspective?.kind !== "system-context") return [];
    const nodes = operation.flow.nodes.filter((node) => node.id !== "node-project");
    if (nodes.length < 2) return [];
    const contextualBoundaryNodes = nodes.filter((node) => node.subjectRef?.kind !== "code");
    if (contextualBoundaryNodes.length) return [];
    const subjects = nodes.flatMap((node) => subjectRefId(node) ? [subjectRefId(node) as string] : []);
    const repeated = subjects.filter((id) => evidenceTopLevelSubjects.has(id)).length;
    const overlap = subjects.length ? repeated / subjects.length : 0;
    return overlap >= 0.8
      ? [{
        flowId: operation.flow.id,
        flowName: operation.flow.name,
        perspective: "system-context",
        severity: "blocking",
        message: `the system overview repeats ${Math.round(overlap * 100)}% of Codebase Structure's top-level implementation subjects without an observed actor, entrypoint, public interface, or external boundary`
      }]
      : [];
  });
}

function runtimeBoundaryCoverageIssues(operations: ResearchGraphOperation[]): HumanFlowQualityIssue[] {
  const systemFlow = operations.find((operation): operation is Extract<ResearchGraphOperation, { kind: "create-flow" }> =>
    operation.kind === "create-flow" && operation.flow.perspective?.kind === "system-context"
  );
  const runtimeFlow = operations.find((operation): operation is Extract<ResearchGraphOperation, { kind: "create-flow" }> =>
    operation.kind === "create-flow" && operation.flow.perspective?.kind === "runtime-integrations"
  );
  if (!systemFlow || !runtimeFlow) return [];
  const importantSystemNodes = systemFlow.flow.nodes.filter((node) =>
    node.id !== "node-project" && node.subjectRef && explainsObservedBoundary(node)
  );
  if (!importantSystemNodes.length) return [];
  const runtimeSubjects = new Set(runtimeFlow.flow.nodes.flatMap((node) => subjectRefId(node) ? [subjectRefId(node) as string] : []));
  const evidencePaths = (node: ArchicodeNode): string[] => [
    ...(node.implementationScope?.claims ?? []).map((claim) => claim.path),
    ...(node.customProperties["Evidence paths"] ?? "").split(",").map((value) => value.trim()).filter(Boolean)
  ];
  const claimsOverlap = (left: ArchicodeNode, right: ArchicodeNode): boolean =>
    evidencePaths(left).some((leftPath) =>
      evidencePaths(right).some((rightPath) =>
        leftPath === rightPath
        || leftPath.startsWith(`${rightPath.replace(/\/$/, "")}/`)
        || rightPath.startsWith(`${leftPath.replace(/\/$/, "")}/`)
      )
    );
  const runtimeCovers = (node: ArchicodeNode): boolean =>
    runtimeSubjects.has(subjectRefId(node) as string)
    || runtimeFlow.flow.nodes.some((runtimeNode) => runtimeNode.id !== "node-project" && claimsOverlap(node, runtimeNode));
  const covered = importantSystemNodes.filter(runtimeCovers);
  const required = Math.min(3, Math.max(1, Math.ceil(importantSystemNodes.length / 2)));
  const missingEntrypoints = importantSystemNodes.filter((node) =>
    /\bentrypoint\b/i.test(node.customProperties["Included because"] ?? "")
    && !runtimeCovers(node)
  );
  if (covered.length >= required && !missingEntrypoints.length) return [];
  const details = [
    covered.length < required ? `covers ${covered.length}/${importantSystemNodes.length} detected major boundaries` : "",
    missingEntrypoints.length ? `omits detected entrypoint ${missingEntrypoints.map((node) => node.title).join(", ")}` : ""
  ].filter(Boolean).join(" and ");
  return [{
    flowId: runtimeFlow.flow.id,
    flowName: runtimeFlow.flow.name,
    perspective: "runtime-integrations",
    severity: "blocking",
    message: `the runtime story ${details}`
  }];
}

/** Human-legibility contracts applied to the actual flows users will explore. */
export function evaluateHumanFlowQuality(operations: ResearchGraphOperation[]): HumanFlowQualityIssue[] {
  const issues: HumanFlowQualityIssue[] = [];
  for (const operation of operations) {
    if (operation.kind !== "create-flow" || !operation.flow.perspective) continue;
    const flow = operation.flow;
    const flowPerspective = operation.flow.perspective;
    const nodes = flow.nodes.filter((node) => node.id !== "node-project");
    const nodeIds = nodes.map((node) => node.id);
    const nodeSet = new Set(nodeIds);
    const edges = flow.edges.filter((edge) => nodeSet.has(edge.source) && nodeSet.has(edge.target));
    const perspective = flowPerspective.kind;
    const add = (severity: HumanFlowQualityIssue["severity"], message: string): void => {
      issues.push({ flowId: flow.id, flowName: flow.name, perspective, severity, message });
    };
    const providerAuthoredPerspective = nodes.filter((node) => Boolean(node.customProperties["Canonical code anchors"])).length >= 2;

    // A genuinely tiny project may only expose one subject in an optional
    // deterministic view. Provider-authored semantic lenses already require
    // at least two compiled subjects; keep the small-project case visible as
    // a usefulness warning instead of making every one-module import fail.
    if (nodes.length < 2) add("warning", "fewer than two meaningful architecture subjects remain");
    if (!providerAuthoredPerspective) {
      const narrativeLens = !["product-capabilities", "modules-components", "dependency-health"].includes(perspective);
      const connected = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
      const isolated = nodeIds.filter((id) => !connected.has(id)).length;
      const largest = connectedComponentSizes(nodeIds, edges)[0] ?? 0;
      if (narrativeLens && nodes.length >= 4 && largest / nodes.length < 0.7) {
        add("warning", `the largest connected story covers only ${largest}/${nodes.length} subjects`);
      }
      if (narrativeLens && nodes.length >= 4 && isolated > Math.max(1, Math.floor(nodes.length / 3))) {
        add("warning", `${isolated}/${nodes.length} subjects are isolated`);
      }
      if (perspective === "product-capabilities" && nodes.length >= 5 && isolated / nodes.length > 0.7) {
        add("warning", `${isolated}/${nodes.length} capabilities are disconnected; this may read as an inventory instead of a product map`);
      }
    }
    if (providerAuthoredPerspective) {
      const scopeIds = new Set<string | undefined>([undefined, ...(flow.subflows ?? []).map((subflow) => subflow.id)]);
      for (const scopeId of scopeIds) {
        const scopedNodes = nodes.filter((node) => node.subflowId === scopeId);
        if (!scopedNodes.length) continue;
        const scopedIds = scopedNodes.map((node) => node.id);
        const scopedSet = new Set(scopedIds);
        const scopedEdges = edges.filter((edge) => scopedSet.has(edge.source) && scopedSet.has(edge.target));
        const largest = connectedComponentSizes(scopedIds, scopedEdges)[0] ?? 0;
        const isolated = scopedIds.filter((id) => !scopedEdges.some((edge) => edge.source === id || edge.target === id)).length;
        const label = scopeId ? `drill-down ${(flow.subflows ?? []).find((subflow) => subflow.id === scopeId)?.name ?? scopeId}` : "top-level canvas";
        if (scopeId && scopedNodes.length < 2) add("warning", `${label} contains fewer than two useful subjects`);
        if (scopedNodes.length >= 2 && (scopedEdges.length < scopedNodes.length - 1 || largest < scopedNodes.length)) {
          add("warning", `${label} is not one coherent connected explanation`);
        }
        if (!scopeId && perspective === "product-capabilities" && scopedNodes.length >= 5 && isolated / scopedNodes.length > 0.7) {
          add("warning", `${isolated}/${scopedNodes.length} top-level capabilities are disconnected; this may read as an inventory instead of a product map`);
        }
      }
    }
    const semanticDepthPerspectives = new Set([
      "product-capabilities",
      "user-journeys",
      "runtime-integrations",
      "data-persistence",
      "cloud-infrastructure",
      "modules-components"
    ]);
    if (providerAuthoredPerspective && semanticDepthPerspectives.has(perspective) && nodes.length > 7 && !(flow.subflows ?? []).length) {
      add("warning", "the perspective exceeds the recommended seven-node top canvas without a drill-down");
    }
    addPerspectiveContractIssues(flow, nodes, edges, add);
  }
  return [
    ...issues,
    ...codebaseStructureIssues(operations),
    ...duplicateModulesIssues(operations),
    ...duplicateSystemContextIssues(operations),
    ...runtimeBoundaryCoverageIssues(operations)
  ];
}

export function evaluateHumanFlowQualityAssessments(operations: ResearchGraphOperation[]): HumanFlowQualityAssessment[] {
  const issues = evaluateHumanFlowQuality(operations);
  const evidenceFlow = operations.find((operation) =>
    operation.kind === "update-flow"
    && operation.patch.name === "Codebase Structure (Evidence)"
  );
  const structureAssessment: HumanFlowQualityAssessment[] = evidenceFlow?.kind === "update-flow"
    ? (() => {
        const flowIssues = issues.filter((issue) => issue.flowId === evidenceFlow.flowId && issue.perspective === "codebase-structure");
        const blocking = flowIssues.filter((issue) => issue.severity === "blocking").length;
        const warnings = flowIssues.length - blocking;
        return [{
          flowId: evidenceFlow.flowId,
          flowName: evidenceFlow.patch.name ?? "Codebase Structure (Evidence)",
          perspective: "codebase-structure",
          question: "How is the codebase organized, and where can a person drill down?",
          status: blocking ? "fail" : warnings ? "warning" : "pass",
          score: Math.max(0, 100 - blocking * 35 - warnings * 10),
          issues: flowIssues.map((issue) => `${issue.severity === "blocking" ? "Failed" : "Review"}: ${issue.message}`)
        }];
      })()
    : [];
  const perspectiveAssessments = operations.flatMap((operation): HumanFlowQualityAssessment[] => {
    if (operation.kind !== "create-flow" || !operation.flow.perspective) return [];
    const flowIssues = issues.filter((issue) => issue.flowId === operation.flow.id);
    const blocking = flowIssues.filter((issue) => issue.severity === "blocking").length;
    const warnings = flowIssues.length - blocking;
    return [{
      flowId: operation.flow.id,
      flowName: operation.flow.name,
      perspective: operation.flow.perspective.kind,
      question: PERSPECTIVE_CONTRACTS[operation.flow.perspective.kind].question,
      status: blocking ? "fail" : warnings ? "warning" : "pass",
      score: Math.max(0, 100 - blocking * 35 - warnings * 10),
      issues: flowIssues.map((issue) => `${issue.severity === "blocking" ? "Failed" : "Review"}: ${issue.message}`)
    }];
  });
  return [...structureAssessment, ...perspectiveAssessments];
}

export function compareHumanFlowBlockingQuality(
  baselineOperations: ResearchGraphOperation[],
  candidateOperations: ResearchGraphOperation[],
  flowId: string
): HumanFlowBlockingComparison {
  const blockingFor = (operations: ResearchGraphOperation[]): HumanFlowQualityIssue[] =>
    evaluateHumanFlowQuality(operations)
      .filter((issue) => issue.flowId === flowId && issue.severity === "blocking");
  const baseline = blockingFor(baselineOperations);
  const candidate = blockingFor(candidateOperations);
  const baselineMessages = new Set(baseline.map((issue) => issue.message));
  const candidateMessages = new Set(candidate.map((issue) => issue.message));
  return {
    baseline,
    candidate,
    introduced: candidate.filter((issue) => !baselineMessages.has(issue.message)),
    resolved: baseline.filter((issue) => !candidateMessages.has(issue.message))
  };
}

export function assertHumanFlowQuality(operations: ResearchGraphOperation[]): void {
  const blocking = evaluateHumanFlowQuality(operations).filter((issue) => issue.severity === "blocking");
  if (!blocking.length) return;
  throw new Error(`Human architecture quality gate failed. ${blocking.map((issue) => `${issue.flowName}: ${issue.message}`).join(" ")}`);
}

function boundedValue(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) return "undefined";
  return text.length > 180 ? `${text.slice(0, 177)}…` : text;
}

type PresentationEntity = {
  kind: "flow" | "node" | "edge";
  key: string;
  value: Record<string, unknown>;
};

function presentationEntities(operations: ResearchGraphOperation[]): PresentationEntity[] {
  return operations.flatMap((operation): PresentationEntity[] => {
    if (operation.kind === "create-flow") {
      return [
        {
          kind: "flow",
          key: operation.flow.id,
          value: {
            name: operation.flow.name,
            description: operation.flow.description,
            perspectiveKind: operation.flow.perspective?.kind,
            perspectiveQuestion: operation.flow.perspective?.question
          }
        },
        ...operation.flow.nodes.map((node) => ({
          kind: "node" as const,
          key: `${operation.flow.id}/${node.id}`,
          value: {
            title: node.title,
            description: node.description,
            type: node.type,
            techStack: node.techStack,
            acceptanceCriteria: node.acceptanceCriteria
          }
        })),
        ...operation.flow.edges.map((edge) => ({
          kind: "edge" as const,
          key: `${operation.flow.id}/${edge.id}`,
          value: { label: edge.label }
        }))
      ];
    }
    if (operation.kind === "create-node") {
      return [{
        kind: "node",
        key: `${operation.flowId}/${operation.node.id}`,
        value: {
          title: operation.node.title,
          description: operation.node.description,
          type: operation.node.type,
          techStack: operation.node.techStack,
          acceptanceCriteria: operation.node.acceptanceCriteria
        }
      }];
    }
    if (operation.kind === "create-edge") {
      return [{ kind: "edge", key: `${operation.flowId}/${operation.edge.id}`, value: { label: operation.edge.label } }];
    }
    if (operation.kind === "update-flow") {
      return [{
        kind: "flow",
        key: operation.flowId,
        value: { name: operation.patch.name, description: operation.patch.description }
      }];
    }
    return [];
  });
}

/**
 * Report only user-visible semantic/presentation changes. Derived metadata,
 * coverage counters, timestamps, and layout are deliberately ignored.
 */
export function describeOperationPresentationDifferences(
  before: ResearchGraphOperation[],
  after: ResearchGraphOperation[]
): string[] {
  const afterByKey = new Map(presentationEntities(after).map((entity) => [`${entity.kind}:${entity.key}`, entity]));
  const differences: string[] = [];
  for (const entity of presentationEntities(before)) {
    const counterpart = afterByKey.get(`${entity.kind}:${entity.key}`);
    if (!counterpart) {
      differences.push(`${entity.kind} ${entity.key} would be removed`);
      continue;
    }
    for (const field of new Set([...Object.keys(entity.value), ...Object.keys(counterpart.value)])) {
      if (JSON.stringify(entity.value[field]) === JSON.stringify(counterpart.value[field])) continue;
      differences.push(
        `${entity.kind} ${entity.key} field "${field}" would change from "${boundedValue(entity.value[field])}" to "${boundedValue(counterpart.value[field])}"`
      );
    }
  }
  return differences;
}

function cleanNode<T extends Pick<ArchicodeNode, "description" | "acceptanceCriteria" | "customProperties">>(node: T, counters: QualityCounters): T {
  const acceptanceCriteria = meaningfulAcceptanceCriteria(node.acceptanceCriteria);
  counters.genericCriteria += node.acceptanceCriteria.length - acceptanceCriteria.length;
  const durability = node.customProperties["Storage durability"] ?? "";
  let description = node.description;
  if (/^Concrete durable sink observed/i.test(durability) && NEGATIVE_DURABILITY_BOUNDARY.test(description)) {
    NEGATIVE_DURABILITY_BOUNDARY.lastIndex = 0;
    description = description.replace(NEGATIVE_DURABILITY_BOUNDARY, " ").replace(/\s+/g, " ").trim();
    counters.repairedDurabilityContradictions += 1;
  }
  NEGATIVE_DURABILITY_BOUNDARY.lastIndex = 0;
  if (/^No durable sink observed/i.test(durability) && STRONG_DURABLE_PROSE.test(description)) {
    counters.unresolvedDurabilityContradictions += 1;
  }
  return { ...node, description, acceptanceCriteria };
}

function cleanEdge<T extends { label?: string }>(edge: T, counters: QualityCounters): T {
  if (!isGenericEdgeLabel(edge.label)) return edge;
  counters.genericLabels += 1;
  return { ...edge, label: undefined };
}

/**
 * Last, provider-independent quality boundary. It never invents architecture:
 * vague content is removed and contradictory durability wording is reconciled
 * with the evidence-derived property already attached to the node.
 */
export function enforceFinalImportQuality(
  operations: ResearchGraphOperation[],
  flowIds?: ReadonlySet<string>
): {
  operations: ResearchGraphOperation[];
  safeguards: string[];
} {
  const counters: QualityCounters = {
    genericCriteria: 0,
    genericLabels: 0,
    repairedDurabilityContradictions: 0,
    unresolvedDurabilityContradictions: 0
  };
  const cleaned = operations.map((operation): ResearchGraphOperation => {
    const flowId = operation.kind === "create-flow"
      ? operation.flow.id
      : "flowId" in operation
        ? operation.flowId
        : undefined;
    if (flowIds && (!flowId || !flowIds.has(flowId))) return operation;
    if (operation.kind === "create-flow") {
      return {
        ...operation,
        flow: {
          ...operation.flow,
          nodes: operation.flow.nodes.map((node) => cleanNode(node, counters)),
          edges: operation.flow.edges.map((edge) => cleanEdge(edge, counters))
        }
      };
    }
    if (operation.kind === "create-node") {
      return { ...operation, node: cleanNode(operation.node, counters) };
    }
    if (operation.kind === "create-edge") {
      return { ...operation, edge: cleanEdge(operation.edge, counters) };
    }
    return operation;
  });
  const safeguards = [
    ...(counters.genericCriteria
      ? [`Removed ${counters.genericCriteria} generic acceptance ${counters.genericCriteria === 1 ? "criterion" : "criteria"} that did not describe a source-specific regression.`]
      : []),
    ...(counters.genericLabels
      ? [`Removed ${counters.genericLabels} generic relationship ${counters.genericLabels === 1 ? "label" : "labels"} that did not explain direction or contract.`]
      : []),
    ...(counters.repairedDurabilityContradictions
      ? [`Reconciled ${counters.repairedDurabilityContradictions} contradictory storage ${counters.repairedDurabilityContradictions === 1 ? "claim" : "claims"} with code-derived durable-write evidence.`]
      : []),
    ...(counters.unresolvedDurabilityContradictions
      ? [`Flagged ${counters.unresolvedDurabilityContradictions} storage ${counters.unresolvedDurabilityContradictions === 1 ? "claim" : "claims"} whose prose asserts a durable write without matching code-derived evidence.`]
      : [])
  ];
  return { operations: cleaned, safeguards };
}
