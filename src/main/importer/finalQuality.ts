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

export type HumanFlowQualityIssue = {
  flowId: string;
  flowName: string;
  perspective: NonNullable<Flow["perspective"]>["kind"];
  severity: "blocking" | "warning";
  message: string;
};

export type HumanFlowQualityAssessment = {
  flowId: string;
  flowName: string;
  perspective: NonNullable<Flow["perspective"]>["kind"];
  question: string;
  status: "pass" | "warning" | "fail";
  score: number;
  issues: string[];
};

function connectedComponentSizes(nodeIds: string[], edges: Flow["edges"]): number[] {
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
    node.title,
    node.customProperties["Included because"] ?? "",
    node.customProperties["Evidence basis"] ?? ""
  ].join(" "));
}

function nodeMatches(node: ArchicodeNode, pattern: RegExp): boolean {
  return pattern.test([
    node.type,
    node.title,
    node.description,
    ...Object.entries(node.customProperties).flat()
  ].join(" "));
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
    const hasRuntimeTarget = nodes.some((node) => nodeMatches(node, /\b(?:deploy|runtime|host|platform|environment|external-boundary|target)\b/i));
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
  if (kind === "modules-components" && nodes.length >= 12 && !flow.subflows.length && !flow.groups.length) {
    add("blocking", "the module view is a flat inventory instead of a curated, navigable decomposition");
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
    node.id !== "node-project" && subjectRefId(node) ? [subjectRefId(node) as string] : []
  ));
  const evidenceRelations = new Set(operations.flatMap((operation) => {
    if (operation.kind !== "create-edge" || operation.flowId !== evidenceFlowId.flowId) return [];
    const source = subjectRefId(evidenceNodes.get(operation.edge.source));
    const target = subjectRefId(evidenceNodes.get(operation.edge.target));
    return source && target ? [`${source}->${target}`] : [];
  }));
  if (evidenceSubjects.size < 4) return [];
  return operations.flatMap((operation): HumanFlowQualityIssue[] => {
    if (operation.kind !== "create-flow" || operation.flow.perspective?.kind !== "modules-components") return [];
    if (operation.flow.subflows.length || operation.flow.groups.length) return [];
    const nodesById = new Map(operation.flow.nodes.map((node) => [node.id, node]));
    const subjects = new Set(operation.flow.nodes.flatMap((node) =>
      node.id !== "node-project" && subjectRefId(node) ? [subjectRefId(node) as string] : []
    ));
    if (subjects.size < 4) return [];
    const relations = new Set(operation.flow.edges.flatMap((edge) => {
      const source = subjectRefId(nodesById.get(edge.source));
      const target = subjectRefId(nodesById.get(edge.target));
      return source && target ? [`${source}->${target}`] : [];
    }));
    const subjectOverlap = [...subjects].filter((id) => evidenceSubjects.has(id)).length / evidenceSubjects.size;
    const relationOverlap = evidenceRelations.size
      ? [...relations].filter((id) => evidenceRelations.has(id)).length / evidenceRelations.size
      : 0;
    return subjectOverlap >= 0.9 && relationOverlap >= 0.9
      ? [{
        flowId: operation.flow.id,
        flowName: operation.flow.name,
        perspective: "modules-components",
        severity: "blocking",
        message: `the curated module view repeats ${Math.round(subjectOverlap * 100)}% of the evidence subjects and ${Math.round(relationOverlap * 100)}% of its relationships`
      }]
      : [];
  });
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
    const connected = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
    const isolated = nodeIds.filter((id) => !connected.has(id)).length;
    const largest = connectedComponentSizes(nodeIds, edges)[0] ?? 0;
    const perspective = flowPerspective.kind;
    const add = (severity: HumanFlowQualityIssue["severity"], message: string): void => {
      issues.push({ flowId: flow.id, flowName: flow.name, perspective, severity, message });
    };

    // A genuinely tiny project may only expose one subject in an optional
    // deterministic view. Provider-authored semantic lenses already require
    // at least two compiled subjects; keep the small-project case visible as
    // a usefulness warning instead of making every one-module import fail.
    if (nodes.length < 2) add("warning", "fewer than two meaningful architecture subjects remain");
    const narrativeLens = !["product-capabilities", "modules-components", "dependency-health"].includes(perspective);
    if (narrativeLens && nodes.length >= 4 && largest / nodes.length < 0.7) {
      add("blocking", `the largest connected story covers only ${largest}/${nodes.length} subjects`);
    }
    if (narrativeLens && nodes.length >= 4 && isolated > Math.max(1, Math.floor(nodes.length / 3))) {
      add("blocking", `${isolated}/${nodes.length} subjects are isolated`);
    }
    if (perspective === "product-capabilities" && nodes.length >= 5 && isolated / nodes.length > 0.7) {
      add("warning", `${isolated}/${nodes.length} capabilities are disconnected; this may read as an inventory instead of a product map`);
    }
    addPerspectiveContractIssues(flow, nodes, edges, add);
  }
  return [...issues, ...duplicateModulesIssues(operations)];
}

export function evaluateHumanFlowQualityAssessments(operations: ResearchGraphOperation[]): HumanFlowQualityAssessment[] {
  const issues = evaluateHumanFlowQuality(operations);
  return operations.flatMap((operation): HumanFlowQualityAssessment[] => {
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
export function enforceFinalImportQuality(operations: ResearchGraphOperation[]): {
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
