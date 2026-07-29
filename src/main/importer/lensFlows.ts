import { createHash } from "node:crypto";
import {
  archicodeNodeSchema,
  flowEdgeSchema,
  flowGroupSchema,
  flowSubflowSchema,
  flowSchema,
  type ArchicodeNode,
  type Flow,
  type ResearchGraphOperation
} from "../../shared/schema";
import { subjectRefForCluster } from "./emit";
import {
  clusterHasDurablePersistenceEvidence,
  graphHasDurablePersistenceEvidence,
  normalizeProjectionSemanticScope,
  normalizeSemanticLensClaim
} from "./semanticTruth";
import type { ArchitectureLensPlan, GraphProjection, ModuleCluster, ModuleGraph } from "./types";

const TYPE_FALLBACK: Record<ArchitectureLensPlan["id"], string> = {
  functional: "capability",
  "user-journey": "journey-step",
  runtime: "runtime-step",
  data: "data-owner",
  infrastructure: "deployable",
  code: "component"
};

const EDGE_KIND: Record<ArchitectureLensPlan["id"], string> = {
  functional: "capability-flow",
  "user-journey": "user-flow",
  runtime: "runtime-flow",
  data: "data-flow",
  infrastructure: "delivery-flow",
  code: "collaboration"
};

const COLOR: Record<ArchitectureLensPlan["id"], string> = {
  functional: "#4f83cc",
  "user-journey": "#9a7fc4",
  runtime: "#5f88a8",
  data: "#5fa88a",
  infrastructure: "#b8875f",
  code: "#6f7891"
};

export type LensCompilationDiagnostics = {
  lensId: ArchitectureLensPlan["id"];
  status: "compiled" | "missing-plan" | "rejected";
  planProvided: boolean;
  proposedNodes: number;
  resolvedNodes: number;
  emittedNodes: number;
  proposedEdges: number;
  emittedEdges: number;
  droppedNodes: Array<{ id: string; reason: string }>;
  droppedEdges: Array<{ source: string; target: string; reason: string }>;
  normalizedTypes: Array<{ nodeId: string; supplied: string; canonical: string }>;
  issues: string[];
  repairAttempted?: boolean;
  publicationBlocked: boolean;
};

export type LensCompilationResult = {
  flow: Flow | null;
  diagnostics: LensCompilationDiagnostics;
};

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "lens-node";
}

function cleanMember(value: string): string | null {
  const clean = value.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (!clean || clean === "." || clean === ".." || clean.startsWith("../") || clean.startsWith("/")) return null;
  return clean;
}

function evidenceForMember(member: string, graph: ModuleGraph, knownFiles: Set<string>): { paths: string[]; clusters: ModuleCluster[] } {
  const clean = cleanMember(member);
  if (!clean) return { paths: [], clusters: [] };
  const exact = knownFiles.has(clean);
  const paths = exact ? [clean] : [...knownFiles].filter((file) => file.startsWith(`${clean}/`)).slice(0, 12);
  if (!paths.length) return { paths: [], clusters: [] };
  const candidates = graph.clusters
    .filter((cluster) => paths.some((file) => (cluster.ownedFiles ?? cluster.files).includes(file)))
    .sort((left, right) => right.tier - left.tier || left.files.length - right.files.length);
  // Exact files resolve to one narrow canonical anchor. A directory may span a
  // few independent responsibilities, so retain a bounded representative set
  // without copying that whole code subtree into the lens.
  return { paths, clusters: candidates.slice(0, exact ? 1 : 4) };
}

export function semanticType(plan: ArchitectureLensPlan, type: string, contextOnly: boolean): string {
  const normalized = slug(type);
  if (contextOnly && plan.id === "user-journey") return /actor|persona|customer|operator|visitor|user/.test(normalized) ? "actor" : "context-note";
  if (plan.id === "functional") return "capability";
  if (plan.id === "user-journey") {
    if (/actor|persona|customer|operator|visitor|user/.test(normalized)) return "actor";
    if (/trigger|initiat|start|entry/.test(normalized)) return "trigger";
    if (/decision|choice|branch|gate/.test(normalized)) return "decision";
    if (/outcome|result|success|failure|completion|end-state/.test(normalized)) return "outcome";
    return "journey-step";
  }
  if (plan.id === "runtime") {
    if (/^(runtime-step|external-boundary|data-contract|event)$/.test(normalized)) return normalized;
    if (/external|boundary|platform|provider|terminal|operating-system|device/.test(normalized)) return "external-boundary";
    if (/contract|payload|protocol|interface/.test(normalized)) return "data-contract";
    if (/event|signal|message|channel|notification/.test(normalized)) return "event";
    return "runtime-step";
  }
  if (plan.id === "data") {
    if (/^(data-owner|data-state|data-store|data-entity|data-transform|data-sync|migration)$/.test(normalized)) return normalized;
    if (/migration|schema-change/.test(normalized)) return "migration";
    if (/sync|backup|replicat|transfer|movement|import|export/.test(normalized)) return "data-sync";
    if (/transform|project|derive|normaliz|validat|aggregate|mapping|mapper|projection/.test(normalized)) return "data-transform";
    if (/state|session|memory|in-memory|transient/.test(normalized)) return "data-state";
    if (/store|storage|database|repository|ledger|cache|persist|file/.test(normalized)) return "data-store";
    if (/entity|record|model|schema|document|payload/.test(normalized)) return "data-entity";
    return "data-owner";
  }
  if (plan.id === "infrastructure") {
    if (/^(delivery-automation|build-artifact|deployable|hosting|managed-resource|external-boundary)$/.test(normalized)) return normalized;
    if (/artifact|package|image|bundle|build-output|release/.test(normalized)) return "build-artifact";
    if (/pipeline|workflow|ci-cd|automation|deploy-job|build-job/.test(normalized) || normalized === "build" || normalized === "deploy") return "delivery-automation";
    if (/external|boundary|third-party|provider|managed-service/.test(normalized)) return "external-boundary";
    if (/hosting|host|platform/.test(normalized)) return "hosting";
    if (/resource|database|bucket|queue|topic|secret|storage|network/.test(normalized)) return "managed-resource";
    return "deployable";
  }
  if (plan.id === "code") {
    if (/module|subsystem|area|layer|package|service/.test(normalized)) return "module";
    return "component";
  }
  return TYPE_FALLBACK[plan.id];
}

/**
 * Normalize provider vocabulary before semantic quality validation. This is
 * intentionally narrower than compilation's semanticType(): clear aliases are
 * accepted, but implementation-shaped roles in a capability lens remain visible
 * to the quality gate instead of being disguised as capabilities.
 */
export function normalizedProviderLensNodeType(input: {
  lensId: ArchitectureLensPlan["id"];
  type: string;
  title: string;
  description: string;
  contextOnly?: boolean;
}): string {
  const normalized = slug(input.type);
  const meaning = slug(`${input.type} ${input.title} ${input.description}`);
  if (input.lensId === "functional") {
    if (/^(capability|outcome)$/.test(normalized)) return normalized;
    if (/feature|ability|product-function|user-value/.test(normalized)) return "capability";
    if (/result|goal|benefit/.test(normalized)) return "outcome";
    return normalized;
  }
  if (input.lensId === "user-journey") {
    if (input.contextOnly || /actor|persona|customer|operator|visitor|user/.test(normalized)) return "actor";
    if (/trigger|initiat|start|entry|launch/.test(normalized)) return "trigger";
    if (/decision|choice|branch|gate/.test(normalized)) return "decision";
    if (/outcome|result|success|failure|completion|end-state/.test(normalized)) return "outcome";
    if (/step|action|interaction|task/.test(normalized)) return "journey-step";
    return normalized;
  }
  if (input.lensId === "runtime") {
    if (/^(runtime-step|external-boundary|data-contract|event)$/.test(normalized)) return normalized;
    if (/external|boundary|platform|provider|terminal|operating-system|device|kernel|system-call|framework|daemon/.test(meaning)) return "external-boundary";
    if (/contract|payload|protocol|interface/.test(meaning)) return "data-contract";
    if (/event|signal|message|channel|notification/.test(meaning)) return "event";
    if (/runtime|entry|process|task|loop|cycle|execution|refresh|scan|render/.test(meaning)) return "runtime-step";
    return normalized;
  }
  if (input.lensId === "data") {
    if (/^(data-owner|data-state|data-store|data-entity|data-transform|data-sync|migration)$/.test(normalized)) return normalized;
    if (/migration|schema-change/.test(meaning)) return "migration";
    if (/sync|backup|replicat|transfer|movement|import|export/.test(meaning)) return "data-sync";
    if (/transform|project|derive|normaliz|validat|aggregate|mapping|mapper|projection|parse|format/.test(meaning)) return "data-transform";
    if (/state|session|memory|in-memory|transient|cache|buffer|snapshot/.test(meaning)) return "data-state";
    if (/store|storage|database|repository|ledger|persist|configuration-file/.test(meaning)) return "data-store";
    if (/owner|source|producer|collector|sampler|reader|adapter/.test(meaning)) return "data-owner";
    if (/entity|record|model|schema|document|payload|row/.test(meaning)) return "data-entity";
    return normalized;
  }
  if (input.lensId === "infrastructure") {
    if (/^(delivery-automation|build-artifact|deployable|hosting|managed-resource|external-boundary)$/.test(normalized)) return normalized;
    if (/pipeline|workflow|ci-cd|automation|deploy-job|build-job|build-tool|autotool|compile|test-tool/.test(meaning)) return "delivery-automation";
    if (/artifact|package|image|bundle|build-output|release|binary|executable/.test(meaning)) return "build-artifact";
    if (/external|boundary|third-party|provider|managed-service|kernel|operating-system|system-call|terminal|ncurses|framework|daemon|api/.test(meaning)) return "external-boundary";
    if (/hosting|host|runtime-platform|environment/.test(meaning)) return "hosting";
    if (/resource|database|bucket|queue|topic|secret|storage|network/.test(meaning)) return "managed-resource";
    if (/runtime|target|deployable|service|application|program/.test(meaning)) return "deployable";
    return normalized;
  }
  if (input.lensId === "code") {
    if (/module|subsystem|area|layer|package|service/.test(normalized)) return "module";
    if (/component|adapter|utility|helper|entrypoint/.test(normalized)) return "component";
    return normalized;
  }
  return normalized;
}

function edgeLabelIsUseful(value: string): boolean {
  const label = value.trim();
  return label.length >= 3
    && !/^(?:imports?|depends? on|dependency|uses?|connects? to|relates? to)$/i.test(label)
    // Lens labels are rendered between source and target, so directional phrases
    // such as "deploys to" and "is persisted by" are complete and useful here.
    && !/\b(?:and|or)$/i.test(label);
}

/**
 * Turn a provider-authored mental model into an evidence-bounded flow. The
 * resulting concepts are lens-local interpretations; canonical code identity
 * remains in the evidence flow and is referenced through custom properties.
 */
function compiledLensIssues(plan: ArchitectureLensPlan, nodes: ArchicodeNode[], edges: Flow["edges"]): string[] {
  const issues: string[] = [];
  if (nodes.length < 2) issues.push("fewer than two evidence-resolved lens nodes remain");
  if (!edges.length) issues.push("no evidence-resolved directional relationships remain");
  const connectedIds = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
  const isolated = nodes.filter((node) => !connectedIds.has(node.id)).length;

  if (plan.id === "functional") {
    const capabilityCount = nodes.filter((node) => node.type === "capability").length;
    if (capabilityCount < Math.max(2, Math.ceil(nodes.length / 2))) issues.push("compiled subjects are not predominantly product capabilities");
  }
  if (plan.id === "user-journey") {
    const types = new Set(nodes.map((node) => node.type));
    const ordered = nodes.filter((node) => /^(trigger|journey-step|decision|outcome)$/.test(node.type)).length;
    if (!types.has("actor")) issues.push("the compiled journey has no actor");
    if (!types.has("outcome")) issues.push("the compiled journey has no outcome");
    if (ordered < 2) issues.push("the compiled journey lacks ordered trigger, step, decision, or outcome roles");
  }
  if (plan.id === "data") {
    const roles = new Set(nodes.flatMap((node) => {
      if (node.type === "data-owner") return ["owner"];
      if (node.type === "data-entity") return ["entity"];
      if (node.type === "data-store" || node.type === "data-state") return ["store"];
      if (node.type === "data-transform") return ["transform"];
      if (node.type === "data-sync" || node.type === "migration") return ["movement"];
      return [];
    }));
    const requiredRoles = nodes.length >= 6 ? 3 : 2;
    if (roles.size < requiredRoles) issues.push(`compiled data roles collapse to ${roles.size}/${requiredRoles} required owner/entity/store/transform/movement roles`);
    if (nodes.length >= 4 && isolated > Math.max(1, Math.floor(nodes.length * 0.2))) issues.push(`${isolated}/${nodes.length} compiled data subjects are isolated`);
  }
  if (plan.id === "infrastructure") {
    const roles = new Set(nodes.flatMap((node) => {
      if (node.type === "delivery-automation") return ["delivery"];
      if (node.type === "build-artifact") return ["artifact"];
      if (node.type === "deployable" || node.type === "hosting" || node.type === "managed-resource") return ["runtime"];
      if (node.type === "external-boundary") return ["boundary"];
      return [];
    }));
    const requiredRoles = nodes.length >= 6 ? 3 : 2;
    if (roles.size < requiredRoles) issues.push(`compiled infrastructure roles collapse to ${roles.size}/${requiredRoles} required delivery/artifact/runtime/boundary roles`);
    if (nodes.length >= 4 && isolated > Math.max(1, Math.floor(nodes.length * 0.2))) issues.push(`${isolated}/${nodes.length} compiled infrastructure subjects are isolated`);
  }
  if (plan.id === "runtime") {
    const roles = new Set(nodes.flatMap((node) => {
      if (node.type === "runtime-step") return ["step"];
      if (node.type === "event") return ["event"];
      if (node.type === "data-contract") return ["contract"];
      if (node.type === "external-boundary") return ["boundary"];
      return [];
    }));
    if (roles.size < 2) issues.push("compiled runtime roles do not distinguish execution, events, contracts, or external boundaries");
  }
  if (plan.id === "code") {
    const collaborationEdges = edges.filter((edge) => edge.evidence?.relationKinds?.includes("collaboration")).length;
    if (collaborationEdges < Math.max(2, Math.floor(nodes.length / 3))) {
      issues.push("compiled module view does not explain enough collaboration between responsibilities");
    }
  }
  return [...new Set(issues)];
}

export function compileLensPlan(input: {
  baseFlow: Flow;
  projection: GraphProjection;
  plan: ArchitectureLensPlan;
  graph: ModuleGraph;
  checkedAt: string;
}): LensCompilationResult {
  const diagnostics: LensCompilationDiagnostics = {
    lensId: input.plan.id,
    status: "rejected",
    planProvided: true,
    proposedNodes: input.plan.nodes.length,
    resolvedNodes: 0,
    emittedNodes: 0,
    proposedEdges: input.plan.edges.length,
    emittedEdges: 0,
    droppedNodes: [],
    droppedEdges: [],
    normalizedTypes: [],
    issues: [],
    publicationBlocked: true
  };
  if (input.plan.id !== input.projection.id) {
    diagnostics.issues.push(`plan id ${input.plan.id} does not match projection ${input.projection.id}`);
    return { flow: null, diagnostics };
  }
  const knownFiles = new Set(input.graph.clusters.flatMap((cluster) => cluster.files));
  const projectNode = input.baseFlow.nodes.find((node) => node.id === "node-project");
  if (!projectNode) {
    diagnostics.issues.push("project context node was unavailable");
    return { flow: null, diagnostics };
  }
  const planNodes = new Map<string, {
    node: ArchicodeNode;
    sourcePaths: string[];
    anchorIds: string[];
    groupName?: string;
    parentId?: string;
  }>();
  for (const candidate of input.plan.nodes) {
    const contextOnly = Boolean(candidate.contextOnly && input.plan.id === "user-journey");
    const evidence = candidate.evidenceMembers.map((member) => evidenceForMember(member, input.graph, knownFiles));
    const sourcePaths = [...new Set(evidence.flatMap((item) => item.paths))];
    const anchorClusters = [...new Map(evidence.flatMap((item) => item.clusters).map((cluster) => [cluster.id, cluster])).values()];
    const anchorIds = anchorClusters.map((cluster) => subjectRefForCluster(cluster).id).sort();
    if (!contextOnly && !anchorIds.length) {
      diagnostics.droppedNodes.push({ id: candidate.id, reason: "no evidenceMembers resolved to canonical code subjects" });
      continue;
    }
    const nodeId = `node-lens-${slug(candidate.id)}`;
    if (planNodes.has(candidate.id) || [...planNodes.values()].some((item) => item.node.id === nodeId)) {
      diagnostics.droppedNodes.push({ id: candidate.id, reason: "duplicate provider id after normalization" });
      continue;
    }
    const fingerprint = createHash("sha256")
      .update([input.plan.id, candidate.id, ...anchorIds].join("\n"))
      .digest("hex")
      .slice(0, 20);
    let type = semanticType(input.plan, candidate.type, contextOnly);
    if (input.plan.id === "data" && type === "data-store" && !anchorClusters.some(clusterHasDurablePersistenceEvidence)) type = "data-state";
    if (slug(candidate.type) !== type) diagnostics.normalizedTypes.push({ nodeId: candidate.id, supplied: candidate.type, canonical: type });
    const semanticClaim = normalizeSemanticLensClaim({
      lensId: input.plan.id,
      projection: input.projection,
      title: candidate.title,
      description: candidate.description,
      type,
      sourcePaths,
      anchorClusters
    });
    const techStack = [...new Set(anchorClusters.flatMap((cluster) => [...cluster.languages, ...cluster.externalDeps.slice(0, 2)]))].slice(0, 6);
    const shape = type === "actor" ? "capsule" : type === "data-store" || type === "managed-resource" ? "database" : type === "context-note" ? "note" : type.includes("artifact") ? "document" : "rounded";
    planNodes.set(candidate.id, {
      node: archicodeNodeSchema.parse({
        id: nodeId,
        type,
        title: semanticClaim.title,
        description: semanticClaim.description,
        stage: "draft-approved-production",
        ignored: false,
        flags: [],
        locked: false,
        visual: { shape, backgroundColor: COLOR[input.plan.id] },
        position: { x: 120 + (planNodes.size % 4) * 340, y: 150 + Math.floor(planNodes.size / 4) * 230 },
        techStack,
        acceptanceCriteria: [],
        acceptanceChecks: [],
        subjectRef: {
          id: `${contextOnly ? "context" : "concept"}:${input.plan.id}:${fingerprint}`,
          kind: contextOnly ? "context-note" : "concept",
          evidenceStatus: contextOnly ? "context" : "inferred",
          scopeFingerprint: fingerprint
        },
        customProperties: {
          "Lens role": type,
          "Canonical code anchors": anchorIds.join(", ") || "none — context only",
          "Evidence paths": sourcePaths.slice(0, 12).join(", ") || "none — context only",
          "Evidence status": contextOnly ? "Context only; not claimed as repository implementation" : "Architectural interpretation grounded in canonical code subjects",
          "Claim basis": semanticClaim.status,
          ...(input.plan.id === "data" ? { "Storage durability": semanticClaim.status === "implemented-durable" ? "Concrete durable sink observed" : "No durable sink observed; transient, declared, or conceptual only" } : {}),
          ...(semanticClaim.relevantContracts.length ? { "Declared behavior evidence": semanticClaim.relevantContracts.map((contract) => `${contract.file}:${contract.line}`).join(", ") } : {}),
          ...(semanticClaim.corrections.length ? { "Semantic safeguards": semanticClaim.corrections.join(" ") } : {}),
          "Interpretation boundary": "This lens concept explains the codebase from one mental perspective; it does not replace canonical code ownership"
        },
        attachments: [],
        todos: [],
        updatedAt: input.checkedAt
      }),
      sourcePaths,
      anchorIds,
      groupName: candidate.groupName,
      parentId: candidate.parentId
    });
  }
  diagnostics.resolvedNodes = planNodes.size;
  diagnostics.emittedNodes = planNodes.size;

  for (const [candidateId, item] of planNodes) {
    if (!item.parentId) continue;
    if (!planNodes.has(item.parentId)) {
      diagnostics.issues.push(`drill-down node ${candidateId} lost its parent ${item.parentId} during evidence resolution`);
    }
  }
  if (diagnostics.issues.length) return { flow: null, diagnostics };

  // Drill-downs are a readability aid, not a publication gate. If a proposed
  // nested canvas has neither enough children nor an internal relationship,
  // flatten those children into the top canvas deterministically.
  const proposedChildren = new Map<string, string[]>();
  for (const [candidateId, item] of planNodes) {
    if (item.parentId) proposedChildren.set(item.parentId, [...(proposedChildren.get(item.parentId) ?? []), candidateId]);
  }
  for (const [parentId, childIds] of proposedChildren) {
    const childSet = new Set(childIds);
    const hasInternalRelationship = input.plan.edges.some((edge) => childSet.has(edge.source) && childSet.has(edge.target));
    if (childIds.length >= 2 && hasInternalRelationship) continue;
    for (const childId of childIds) {
      const child = planNodes.get(childId);
      if (child) child.parentId = undefined;
    }
  }

  const groupNames = [...new Set([...planNodes.values()].flatMap((item) => item.groupName && !item.parentId ? [item.groupName] : []))];
  const groups = groupNames.map((name, index) => flowGroupSchema.parse({ id: `group-${input.plan.id}-${index + 1}-${slug(name)}`, name, color: COLOR[input.plan.id] }));
  const groupByName = new Map(groups.map((group) => [group.name, group.id]));
  const childParentIds = [...new Set([...planNodes.values()].flatMap((item) => item.parentId ? [item.parentId] : []))];
  const subflowIdForParent = new Map(childParentIds.map((parentId) => [parentId, `subflow-lens-${input.plan.id}-${slug(parentId)}`]));
  const subflows = childParentIds.map((parentId) => {
    const parent = planNodes.get(parentId);
    return flowSubflowSchema.parse({
      id: subflowIdForParent.get(parentId),
      name: parent?.node.title ?? parentId,
      parentNodeId: parent?.node.id
    });
  });
  const nodes = [structuredClone(projectNode), ...[...planNodes.values()].map((item) => ({
    ...item.node,
    ...(item.parentId ? { subflowId: subflowIdForParent.get(item.parentId) } : {}),
    ...(item.groupName && !item.parentId && groupByName.has(item.groupName) ? { groupId: groupByName.get(item.groupName) } : {})
  }))];
  const edgeIds = new Set<string>();
  const edges = input.plan.edges.flatMap((edge) => {
    const source = planNodes.get(edge.source);
    const target = planNodes.get(edge.target);
    if (!source || !target) {
      diagnostics.droppedEdges.push({ source: edge.source, target: edge.target, reason: "source or target was removed during evidence resolution" });
      return [];
    }
    if (source.node.id === target.node.id) {
      diagnostics.droppedEdges.push({ source: edge.source, target: edge.target, reason: "self relationship" });
      return [];
    }
    if ((source.parentId ?? "root") !== (target.parentId ?? "root")) {
      diagnostics.droppedEdges.push({ source: edge.source, target: edge.target, reason: "relationship crosses perspective canvases" });
      return [];
    }
    if (!edgeLabelIsUseful(edge.label)) {
      diagnostics.droppedEdges.push({ source: edge.source, target: edge.target, reason: "relationship label was generic or incomplete" });
      return [];
    }
    const baseId = `edge-lens-${slug(edge.source)}--${slug(edge.target)}`;
    if (edgeIds.has(baseId)) {
      diagnostics.droppedEdges.push({ source: edge.source, target: edge.target, reason: "duplicate relationship" });
      return [];
    }
    edgeIds.add(baseId);
    const locations = [...new Set([...source.sourcePaths, ...target.sourcePaths])].slice(0, 8).map((path) => ({ path }));
    const label = edge.label.trim();
    return [flowEdgeSchema.parse({
      id: baseId,
      source: source.node.id,
      target: target.node.id,
      label,
      lineStyle: "dashed",
      evidence: {
        origin: "inferred",
        confidence: 0.6,
        relationKinds: [EDGE_KIND[input.plan.id]],
        locations,
        analyzerVersion: 1,
        checkedAt: input.checkedAt,
        verification: "ambiguous",
        freshness: "current"
      }
    })];
  });
  diagnostics.emittedEdges = edges.length;
  diagnostics.issues = compiledLensIssues(input.plan, nodes.filter((node) => node.id !== projectNode.id), edges);
  if (diagnostics.issues.length) return { flow: null, diagnostics };

  const flow = flowSchema.parse({
    ...input.baseFlow,
    nodes,
    edges,
    subflows,
    groups,
    updatedAt: input.checkedAt,
    perspective: {
      ...input.baseFlow.perspective,
      confidence: "medium",
      evidenceBasis: [...new Set([...(input.baseFlow.perspective?.evidenceBasis ?? []), "provider-authored lens concepts grounded to canonical code subjects", "bounded repository architecture documents"])],
      limitations: [...new Set([...(input.baseFlow.perspective?.limitations ?? []), "Concept nodes are evidence-bounded architectural interpretations, not additional implementation sources of truth."])],
      coverage: {
        subjects: planNodes.size,
        relations: edges.length,
        observedRelations: 0,
        inferredRelations: edges.length
      }
    }
  });
  diagnostics.status = "compiled";
  diagnostics.publicationBlocked = false;
  return { flow, diagnostics };
}

export function flowFromLensPlan(input: Parameters<typeof compileLensPlan>[0]): Flow | null {
  return compileLensPlan(input).flow;
}

const PERSPECTIVE_LENS_ID: Partial<Record<NonNullable<Flow["perspective"]>["kind"], ArchitectureLensPlan["id"]>> = {
  "product-capabilities": "functional",
  "user-journeys": "user-journey",
  "runtime-integrations": "runtime",
  "data-persistence": "data",
  "cloud-infrastructure": "infrastructure",
  "modules-components": "code"
};

function nodeEvidencePaths(node: ArchicodeNode): string[] {
  return (node.customProperties["Evidence paths"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value && value !== "none — context only");
}

/**
 * Reapply semantic truth boundaries after provider review. Reviewer patches may
 * improve prose, but they cannot upgrade a declared prompt or transient state
 * into a proven durable/external effect.
 */
export function enforceSemanticTruthOnAtlasOperations(
  operations: ResearchGraphOperation[],
  graph: ModuleGraph,
  flowIds?: ReadonlySet<string>
): ResearchGraphOperation[] {
  const projectionById = new Map((graph.projections ?? []).map((projection) => [projection.id, projection]));
  return operations.map((operation) => {
    const flowId = operation.kind === "create-flow"
      ? operation.flow.id
      : "flowId" in operation
        ? operation.flowId
        : undefined;
    if (flowIds && (!flowId || !flowIds.has(flowId))) return operation;
    if (operation.kind !== "create-flow" || !operation.flow.perspective) return operation;
    const lensId = PERSPECTIVE_LENS_ID[operation.flow.perspective.kind];
    const rawProjection = lensId ? projectionById.get(lensId) : undefined;
    if (!lensId || !rawProjection) return operation;
    const projection = normalizeProjectionSemanticScope(rawProjection, graph);
    const flow = structuredClone(operation.flow);
    const perspective = flow.perspective;
    if (!perspective) return operation;
    if (lensId === "data" && projection.title !== rawProjection.title) {
      flow.name = projection.title;
      flow.description = projection.description;
      flow.perspective = {
        ...perspective,
        question: projection.question,
        evidenceBasis: projection.evidenceBasis,
        limitations: [...new Set([...perspective.limitations, "No durable persistence sink was observed; this flow depicts runtime state and declared data concepts without upgrading them to durable storage."])]
      };
      const projectNode = flow.nodes.find((node) => node.id === "node-project");
      if (projectNode) {
        projectNode.title = `${projectNode.title.replace(/\s+—\s+.*$/, "")} — ${projection.title}`;
        projectNode.description = `${projection.question} ${projection.description}`;
      }
    }
    flow.nodes = flow.nodes.map((node) => {
      if (node.id === "node-project" || (node.subjectRef?.kind !== "concept" && node.subjectRef?.kind !== "context-note")) return node;
      const sourcePaths = nodeEvidencePaths(node);
      const sourceSet = new Set(sourcePaths);
      const anchorClusters = graph.clusters.filter((cluster) => cluster.files.some((file) => sourceSet.has(file) || [...sourceSet].some((source) => file.startsWith(`${source}/`))));
      let type = node.type;
      if (lensId === "data" && type === "data-store" && !anchorClusters.some(clusterHasDurablePersistenceEvidence)) type = "data-state";
      const semanticClaim = normalizeSemanticLensClaim({
        lensId,
        projection,
        title: node.title,
        description: node.description,
        type,
        sourcePaths,
        anchorClusters
      });
      return archicodeNodeSchema.parse({
        ...node,
        type,
        title: semanticClaim.title,
        description: semanticClaim.description,
        visual: type === "data-state" ? { ...node.visual, shape: "rounded" } : node.visual,
        customProperties: {
          ...node.customProperties,
          "Claim basis": semanticClaim.status,
          ...(lensId === "data" ? { "Storage durability": semanticClaim.status === "implemented-durable" ? "Concrete durable sink observed" : "No durable sink observed; transient, declared, or conceptual only" } : {}),
          ...(semanticClaim.relevantContracts.length ? { "Declared behavior evidence": semanticClaim.relevantContracts.map((contract) => `${contract.file}:${contract.line}`).join(", ") } : {}),
          ...(semanticClaim.corrections.length ? { "Semantic safeguards": semanticClaim.corrections.join(" ") } : {})
        }
      });
    });
    return { ...operation, flow: flowSchema.parse(flow) };
  });
}

export function semanticTruthSafeguardsForOperations(operations: ResearchGraphOperation[]): string[] {
  const flows = operations.flatMap((operation) => operation.kind === "create-flow" ? [operation.flow] : []);
  const correctedClaims = flows.flatMap((flow) => flow.nodes)
    .filter((node) => Boolean(node.customProperties["Semantic safeguards"])).length;
  const runtimeStateScope = flows.some((flow) => flow.perspective?.kind === "data-persistence" && flow.name === "Data Ownership & Runtime State");
  return [
    ...(correctedClaims ? [`Semantic truth safeguards reframed ${correctedClaims} provider-authored lens claim${correctedClaims === 1 ? "" : "s"} that lacked matching durable-storage or external-effect evidence.`] : []),
    ...(runtimeStateScope ? ["The data lens was scoped to runtime state because no concrete durable persistence sink was observed."] : [])
  ];
}
