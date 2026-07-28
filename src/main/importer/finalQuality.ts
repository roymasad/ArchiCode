import type { ArchicodeNode, Flow, ResearchGraphOperation } from "../../shared/schema";
import { isGenericEdgeLabel, meaningfulAcceptanceCriteria } from "./coherence";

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
    if (perspective === "system-context" && nodes.length >= 3 && !nodes.some(explainsObservedBoundary)) {
      add("blocking", "the system overview contains only internal implementation areas and no observed entrypoint, actor, process, or external boundary");
    }
    if (perspective === "runtime-integrations" && nodes.length >= 2 && edges.length === 0) {
      add("blocking", "the runtime view has subjects but no visible execution or integration path");
    }
    if (perspective === "runtime-integrations" && nodes.length >= 3 && !nodes.some(explainsObservedBoundary)) {
      add("warning", "the runtime view lacks a clearly identified entrypoint or integration boundary");
    }
  }
  return issues;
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
