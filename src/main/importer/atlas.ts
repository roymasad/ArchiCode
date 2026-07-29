import {
  archicodeNodeSchema,
  flowEdgeSchema,
  flowGroupSchema,
  flowSubflowSchema,
  flowSchema,
  type ArchitecturePerspectiveKind,
  type Flow,
  type ResearchGraphOperation
} from "../../shared/schema";
import { applyAnnotationMerges, emitImportOperations, prepareModuleGraphForEmission, subjectRefForCluster } from "./emit";
import { withArchitectureFindings } from "./architectureEvidence";
import { compileLensPlan, type LensCompilationDiagnostics } from "./lensFlows";
import { normalizeProjectionSemanticScope } from "./semanticTruth";
import { DETERMINISTIC_SEMANTIC_FALLBACK_LIMITATION } from "./semanticRoles";
import type { ArchitectureLensPlan, GraphProjection, ImportAnnotations, ModuleCluster, ModuleEdge, ModuleGraph } from "./types";

const PERSPECTIVE_KIND: Record<GraphProjection["id"], ArchitecturePerspectiveKind> = {
  system: "system-context",
  functional: "product-capabilities",
  "user-journey": "user-journeys",
  runtime: "runtime-integrations",
  "execution-traces": "execution-traces",
  data: "data-persistence",
  infrastructure: "cloud-infrastructure",
  code: "modules-components",
  "dependency-health": "dependency-health"
};

const LIMITATIONS: Record<GraphProjection["id"], string[]> = {
  system: ["Repository boundaries and manifests do not prove the live deployment topology."],
  functional: ["Capability names summarize code responsibilities; they are not a substitute for product requirements."],
  "user-journey": ["Only routes and interaction paths visible in source are shown; analytics and undocumented behavior are outside this view."],
  runtime: ["Only statically recoverable entrypoints and matched runtime contracts are shown; dynamic configuration may add paths."],
  "execution-traces": ["Only resolved calls and observed runtime contracts are followed; import-only reachability and dynamic dispatch are deliberately excluded."],
  data: ["Durable persistence is claimed only when a concrete repository sink is observed; otherwise this lens represents transient state or declared data concepts."],
  infrastructure: ["This reflects repository declarations, not the current state of cloud accounts or deployed resources."],
  code: ["Dense low-value relationships may be reduced for readability; the evidence structure flow retains hierarchical drill-down."],
  "dependency-health": ["Topology indicates coupling risk, not observed incidents, latency, or defect frequency."]
};

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "perspective";
}

function isRepositoryExternalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized === "localhost" || normalized.endsWith(".localhost") || normalized.endsWith(".internal") || normalized.endsWith(".local")) return false;
  if (/^(?:127\.|0\.|10\.|192\.168\.|169\.254\.)/.test(normalized)) return false;
  const private172 = normalized.match(/^172\.(\d{1,3})\./);
  if (private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return false;
  if (normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe80:")) return false;
  return true;
}

function perspectiveFlowId(baseFlowId: string, projection: GraphProjection): string {
  return `${baseFlowId}--${slug(PERSPECTIVE_KIND[projection.id])}`;
}

function mergeProjectedEdge(target: ModuleEdge, source: ModuleEdge): ModuleEdge {
  return {
    ...target,
    importCount: target.importCount + source.importCount,
    occurrences: (target.occurrences ?? target.importCount) + (source.occurrences ?? source.importCount),
    sampleImports: [...new Set([...target.sampleImports, ...source.sampleImports])].slice(0, 6),
    importedNames: [...new Set([...(target.importedNames ?? []), ...(source.importedNames ?? [])])].slice(0, 20),
    evidence: [...(target.evidence ?? []), ...(source.evidence ?? [])]
      .filter((item, index, all) => all.findIndex((candidate) => candidate.from === item.from && candidate.to === item.to && candidate.line === item.line && candidate.specifier === item.specifier) === index)
      .slice(0, 16),
    kinds: [...new Set([...(target.kinds ?? []), ...(source.kinds ?? [])])],
    relationKinds: [...new Set([...(target.relationKinds ?? []), ...(source.relationKinds ?? [])])],
    confidence: Math.min(target.confidence ?? 1, source.confidence ?? 1)
  };
}

function condensedDataProjection(graph: ModuleGraph, projection: GraphProjection): { projection: GraphProjection; edges: ModuleEdge[] } {
  if (projection.id !== "data") return { projection, edges: graph.edges };
  const byId = new Map(graph.clusters.map((cluster) => [cluster.id, cluster]));
  const evidenceById = new Map((projection.subjectEvidence ?? []).map((item) => [item.clusterId, item.signals]));
  const representative = (clusterId: string): string => {
    if (!(evidenceById.get(clusterId) ?? []).includes("direct persistence collaborator")) return clusterId;
    let current = byId.get(clusterId);
    while (current && current.tier > 2 && current.parentClusterId && byId.has(current.parentClusterId)) {
      current = byId.get(current.parentClusterId);
    }
    return current?.id ?? clusterId;
  };
  const representativeById = new Map(projection.clusterIds.map((clusterId) => [clusterId, representative(clusterId)]));
  const selected = new Set(representativeById.values());
  const allowedPairs = new Set(projection.edgePairs.map((edge) => `${edge.source}\u0000${edge.target}`));
  const edgesByPair = new Map<string, ModuleEdge>();
  for (const edge of graph.edges) {
    if (!allowedPairs.has(`${edge.source}\u0000${edge.target}`)) continue;
    const source = representativeById.get(edge.source);
    const target = representativeById.get(edge.target);
    if (!source || !target || source === target) continue;
    const projected = { ...edge, source, target };
    const key = `${source}\u0000${target}`;
    const existing = edgesByPair.get(key);
    edgesByPair.set(key, existing ? mergeProjectedEdge(existing, projected) : projected);
  }
  const signalsByRepresentative = new Map<string, Set<string>>();
  for (const clusterId of projection.clusterIds) {
    const targetId = representativeById.get(clusterId) as string;
    const signals = signalsByRepresentative.get(targetId) ?? new Set<string>();
    if (targetId === clusterId) for (const signal of evidenceById.get(clusterId) ?? []) signals.add(signal);
    else signals.add("aggregated direct persistence collaborators");
    signalsByRepresentative.set(targetId, signals);
  }
  const edges = [...edgesByPair.values()];
  return {
    projection: {
      ...projection,
      clusterIds: [...selected],
      edgePairs: edges.map(({ source, target }) => ({ source, target })),
      subjectEvidence: [...signalsByRepresentative].map(([clusterId, signals]) => ({ clusterId, signals: [...signals] }))
    },
    edges
  };
}

function projectionGraph(graph: ModuleGraph, originalProjection: GraphProjection): ModuleGraph {
  const condensed = condensedDataProjection(graph, originalProjection);
  const projection = condensed.projection;
  const clusterById = new Map(graph.clusters.map((cluster) => [cluster.id, cluster]));
  const representativeBySubject = new Map<string, string>();
  const representativeByCluster = new Map<string, string>();
  const selectedIds: string[] = [];
  const evidenceScope = (cluster: ModuleCluster): Set<string> => new Set(cluster.ownedFiles !== undefined ? cluster.ownedFiles : cluster.files);
  const nearEquivalentRepresentative = (cluster: ModuleCluster): string | undefined => {
    if (projection.id === "code" || cluster.catalogItem || cluster.catalogRef) return undefined;
    const scope = evidenceScope(cluster);
    if (scope.size < 3) return undefined;
    for (const selectedId of selectedIds) {
      const selectedCluster = clusterById.get(selectedId);
      if (!selectedCluster || selectedCluster.catalogItem || selectedCluster.catalogRef) continue;
      const selectedScope = evidenceScope(selectedCluster);
      if (selectedScope.size < 3) continue;
      const intersection = [...scope].filter((file) => selectedScope.has(file)).length;
      const union = new Set([...scope, ...selectedScope]).size;
      if (intersection / union >= 0.8) return selectedId;
    }
    return undefined;
  };
  for (const clusterId of projection.clusterIds) {
    const cluster = clusterById.get(clusterId);
    if (!cluster) continue;
    const subjectId = subjectRefForCluster(cluster).id;
    const representative = representativeBySubject.get(subjectId) ?? nearEquivalentRepresentative(cluster) ?? clusterId;
    if (!representativeBySubject.has(subjectId) && representative === clusterId) {
      representativeBySubject.set(subjectId, clusterId);
      selectedIds.push(clusterId);
    }
    representativeBySubject.set(subjectId, representative);
    representativeByCluster.set(clusterId, representative);
  }
  const selected = new Set(selectedIds);
  const pairKeys = new Set(projection.edgePairs.map((edge) => `${edge.source}\u0000${edge.target}`));
  const edgesByPair = new Map<string, ModuleEdge>();
  for (const edge of condensed.edges) {
    if (!pairKeys.has(`${edge.source}\u0000${edge.target}`)) continue;
    const source = representativeByCluster.get(edge.source);
    const target = representativeByCluster.get(edge.target);
    if (!source || !target || source === target) continue;
    const projected = { ...edge, source, target };
    const key = `${source}\u0000${target}`;
    const existing = edgesByPair.get(key);
    // Aliases can expose the same extracted relationship at multiple hierarchy
    // levels. Preserve all evidence but do not double-count the observation.
    edgesByPair.set(key, existing ? {
      ...mergeProjectedEdge(existing, projected),
      importCount: Math.max(existing.importCount, projected.importCount),
      occurrences: Math.max(existing.occurrences ?? existing.importCount, projected.occurrences ?? projected.importCount)
    } : projected);
  }
  const evidenceByRepresentative = new Map<string, Set<string>>();
  for (const item of projection.subjectEvidence ?? []) {
    const clusterId = representativeByCluster.get(item.clusterId);
    if (!clusterId) continue;
    const signals = evidenceByRepresentative.get(clusterId) ?? new Set<string>();
    item.signals.forEach((signal) => signals.add(signal));
    evidenceByRepresentative.set(clusterId, signals);
  }
  const edges = [...edgesByPair.values()];
  const canonicalProjection: GraphProjection = {
    ...projection,
    clusterIds: selectedIds,
    edgePairs: edges.map(({ source, target }) => ({ source, target })),
    subjectEvidence: [...evidenceByRepresentative].map(([clusterId, signals]) => ({ clusterId, signals: [...signals] }))
  };
  return {
    ...graph,
    clusters: graph.clusters
      .filter((cluster) => selected.has(cluster.id))
      .map((cluster): ModuleCluster => {
        return { ...cluster, tier: 1, parentClusterId: undefined };
      }),
    edges,
    projections: [canonicalProjection]
  };
}

function annotationsForPerspective(annotations: ImportAnnotations | null, clusterIds: Set<string>): ImportAnnotations | null {
  if (!annotations) return null;
  return {
    ...annotations,
    clusters: annotations.clusters
      .filter((cluster) => clusterIds.has(cluster.id))
      .map(({ mergeInto: _mergeInto, ...cluster }) => cluster),
    groups: annotations.groups
      .map((group) => ({ ...group, memberClusterIds: group.memberClusterIds.filter((id) => clusterIds.has(id)) }))
      .filter((group) => group.memberClusterIds.length > 0)
  };
}

function graphAndAnnotationsAfterMerges(
  graph: ModuleGraph,
  annotations: ImportAnnotations | null
): { graph: ModuleGraph; annotations: ImportAnnotations | null } {
  if (!annotations) return { graph, annotations };
  const direct = new Map(annotations.clusters.flatMap((cluster) => cluster.mergeInto && cluster.mergeInto !== cluster.id
    ? [[cluster.id, cluster.mergeInto] as const]
    : []));
  if (!direct.size) return { graph, annotations };
  const merged = applyAnnotationMerges(graph, annotations);
  const validIds = new Set(merged.clusters.map((cluster) => cluster.id));
  const resolve = (clusterId: string): string => {
    let current = clusterId;
    const seen = new Set<string>();
    while (direct.has(current) && !seen.has(current)) {
      seen.add(current);
      current = direct.get(current) as string;
    }
    return validIds.has(current) ? current : clusterId;
  };
  const projections = (graph.projections ?? []).map((projection): GraphProjection => {
    const clusterIds = [...new Set(projection.clusterIds.map(resolve).filter((id) => validIds.has(id)))];
    const pairs = new Map<string, { source: string; target: string }>();
    for (const edge of projection.edgePairs) {
      const source = resolve(edge.source);
      const target = resolve(edge.target);
      if (source === target || !validIds.has(source) || !validIds.has(target)) continue;
      pairs.set(`${source}\u0000${target}`, { source, target });
    }
    const evidence = new Map<string, Set<string>>();
    for (const item of projection.subjectEvidence ?? []) {
      const clusterId = resolve(item.clusterId);
      if (!validIds.has(clusterId)) continue;
      const signals = evidence.get(clusterId) ?? new Set<string>();
      item.signals.forEach((signal) => signals.add(signal));
      evidence.set(clusterId, signals);
    }
    return {
      ...projection,
      clusterIds,
      edgePairs: [...pairs.values()],
      subjectEvidence: [...evidence].map(([clusterId, signals]) => ({ clusterId, signals: [...signals] }))
    };
  });
  const architectureEvidence = graph.architectureEvidence ? {
    subjects: graph.architectureEvidence.subjects.map((subject) => ({
      ...subject,
      relatedClusterIds: [...new Set(subject.relatedClusterIds.map(resolve).filter((id) => validIds.has(id)))]
    })),
    relationships: graph.architectureEvidence.relationships.flatMap((relationship) => {
      const source = validIds.has(relationship.source) || direct.has(relationship.source) ? resolve(relationship.source) : relationship.source;
      const target = validIds.has(relationship.target) || direct.has(relationship.target) ? resolve(relationship.target) : relationship.target;
      return source === target ? [] : [{ ...relationship, source, target }];
    })
  } : undefined;
  return {
    graph: { ...merged, projections, architectureEvidence },
    annotations: {
      ...annotations,
      clusters: annotations.clusters
        .filter((cluster) => validIds.has(cluster.id))
        .map(({ mergeInto: _mergeInto, ...cluster }) => cluster)
    }
  };
}

function flowFromOperations(input: {
  id: string;
  projection: GraphProjection;
  graph: ModuleGraph;
  operations: ResearchGraphOperation[];
  projectName: string;
  checkedAt: string;
  globalLimitations: string[];
}): Flow {
  const nodes = input.operations
    .filter((operation): operation is Extract<ResearchGraphOperation, { kind: "create-node" }> => operation.kind === "create-node")
    .map((operation, index) => archicodeNodeSchema.parse({
      ...operation.node,
      position: { x: 120 + (index % 4) * 340, y: 120 + Math.floor(index / 4) * 230 },
      updatedAt: input.checkedAt
    }));
  const projectNode = nodes.find((node) => node.id === "node-project");
  if (projectNode) {
    const productTitle = projectNode.title.trim() || input.projectName;
    projectNode.type = "perspective";
    projectNode.title = `${productTitle} — ${input.projection.title}`;
    projectNode.description = `${input.projection.question} ${input.projection.description}`;
    projectNode.visual = { ...projectNode.visual, shape: "note" };
    projectNode.customProperties = {
      "Perspective question": input.projection.question,
      Confidence: input.projection.confidence,
      "Evidence basis": input.projection.evidenceBasis.join(", "),
      Limitations: [...LIMITATIONS[input.projection.id], ...input.globalLimitations].join(" ")
    };
  }
  const inclusionByNodeId = new Map((input.projection.subjectEvidence ?? []).map((item) => [
    item.clusterId.replace(/^cluster-/, "node-"),
    item.signals
  ]));
  for (const node of nodes) {
    const signals = inclusionByNodeId.get(node.id);
    if (!signals?.length) continue;
    node.customProperties = { ...node.customProperties, "Included because": signals.join("; ") };
  }
  const edges = input.operations
    .filter((operation): operation is Extract<ResearchGraphOperation, { kind: "create-edge" }> => operation.kind === "create-edge")
    .map((operation) => flowEdgeSchema.parse(operation.edge));
  const groups = input.operations
    .filter((operation): operation is Extract<ResearchGraphOperation, { kind: "create-group" }> => operation.kind === "create-group")
    .map((operation) => flowGroupSchema.parse(operation.group));
  const subflows = input.operations
    .filter((operation): operation is Extract<ResearchGraphOperation, { kind: "create-subflow" }> => operation.kind === "create-subflow")
    .map((operation) => flowSubflowSchema.parse(operation.subflow));
  if (!(input.projection.evidenceSubjectIds?.length)
    && (input.projection.id === "system" || input.projection.id === "runtime" || input.projection.id === "infrastructure")) {
    const externalNodeIds = new Map<string, string>();
    for (const cluster of input.graph.clusters) {
      const sourceNodeId = cluster.id.replace(/^cluster-/, "node-");
      if (!nodes.some((node) => node.id === sourceNodeId)) continue;
      for (const interaction of cluster.interactions ?? []) {
        if (interaction.kind !== "http-call" && interaction.kind !== "http-url") continue;
        let hostname: string;
        try {
          hostname = new URL(interaction.target).hostname.toLowerCase();
        } catch {
          continue;
        }
        if (!hostname || !isRepositoryExternalHostname(hostname)) continue;
        let targetNodeId = externalNodeIds.get(hostname);
        if (!targetNodeId) {
          targetNodeId = `node-external-${slug(hostname)}`;
          externalNodeIds.set(hostname, targetNodeId);
          nodes.push(archicodeNodeSchema.parse({
            id: targetNodeId,
            type: "external-system",
            title: hostname,
            description: `${hostname} is an external boundary observed in a literal HTTP endpoint. Its internal behavior and ownership are outside this repository.`,
            stage: "draft-approved-production",
            ignored: false,
            flags: [],
            locked: false,
            visual: { shape: "capsule", backgroundColor: "#6f7891" },
            position: { x: 120 + (nodes.length % 4) * 340, y: 120 + Math.floor(nodes.length / 4) * 230 },
            techStack: [],
            acceptanceCriteria: [],
            acceptanceChecks: [],
            subjectRef: { id: `external:${hostname}`, kind: "external-system", evidenceStatus: "observed", scopeFingerprint: hostname },
            customProperties: { "Evidence boundary": "External endpoint literal; implementation not present in this repository" },
            attachments: [],
            todos: [],
            updatedAt: input.checkedAt
          }));
        }
        const edgeId = `edge-${sourceNodeId.replace(/^node-/, "")}--external-${slug(hostname)}`;
        if (edges.some((edge) => edge.id === edgeId)) continue;
        edges.push(flowEdgeSchema.parse({
          id: edgeId,
          source: sourceNodeId,
          target: targetNodeId,
          label: `${interaction.method ?? "HTTP"} ${hostname}`,
          lineStyle: "solid",
          evidence: {
            origin: "extracted",
            confidence: interaction.confidence ?? 0.95,
            relationKinds: ["http", "external-boundary"],
            locations: [{ path: interaction.file, ...(interaction.line ? { line: interaction.line } : {}), fact: interaction.target }],
            analyzerVersion: 1,
            checkedAt: input.checkedAt,
            verification: "verified",
            freshness: "current"
          }
        }));
      }
    }
  }
  const observedRelations = edges.filter((edge) => edge.evidence?.origin === "extracted").length;
  return flowSchema.parse({
    id: input.id,
    name: input.projection.title,
    description: input.projection.description,
    ignored: false,
    perspective: {
      kind: PERSPECTIVE_KIND[input.projection.id],
      source: "codebase-importer",
      generated: true,
      question: input.projection.question,
      confidence: input.projection.confidence,
      evidenceBasis: input.projection.evidenceBasis,
      limitations: [...LIMITATIONS[input.projection.id], ...input.globalLimitations],
      checkedAt: input.checkedAt,
      coverage: {
        subjects: Math.max(0, nodes.length - 1),
        relations: edges.length,
        observedRelations,
        inferredRelations: Math.max(0, edges.length - observedRelations)
      }
    },
    nodes,
    edges,
    subflows,
    groups,
    updatedAt: input.checkedAt
  });
}

function augmentFlowWithArchitectureEvidence(input: {
  flow: Flow;
  projection: GraphProjection;
  graph: ModuleGraph;
  checkedAt: string;
}): Flow {
  const evidence = input.graph.architectureEvidence;
  const selectedSubjectIds = new Set(input.projection.evidenceSubjectIds ?? []);
  const selectedRelationshipIds = new Set(input.projection.evidenceRelationshipIds ?? []);
  if (!evidence || !selectedSubjectIds.size) return input.flow;
  const flow = structuredClone(input.flow);
  const subjectNodeIds = new Map<string, string>();
  const selectedSubjects = evidence.subjects.filter((subject) => {
    if (!selectedSubjectIds.has(subject.id)) return false;
    // Raw scanner entrypoints are useful evidence for trace canvases, but their
    // filename-shaped titles are scaffolding rather than a human architecture
    // concept. Provider-authored runtime plans already turn the same evidence
    // into named launch/loop/boundary responsibilities.
    if (subject.kind === "runtime-entrypoint") return input.projection.id === "execution-traces";
    return true;
  });
  const nodeTypeFor = (subject: (typeof selectedSubjects)[number]): string => {
    if (subject.kind === "architecture-finding") return "architecture-finding";
    if (subject.kind === "actor") return "actor";
    if (subject.kind === "runtime-entrypoint") return "runtime-step";
    if (subject.kind === "public-interface") return "public-interface";
    if (subject.kind === "message-channel") return "event";
    if (subject.kind === "message-broker") return "external-boundary";
    if (subject.kind === "data-store") return subject.properties?.Category === "data entity" ? "data-entity" : "data-store";
    return "external-system";
  };
  const visualFor = (subject: (typeof selectedSubjects)[number]): { shape: "rounded" | "rectangle" | "capsule" | "document" | "database" | "hexagon" | "note"; backgroundColor: string } => {
    if (subject.kind === "architecture-finding") return { shape: "note", backgroundColor: "#b8875f" };
    if (subject.kind === "actor") return { shape: "capsule", backgroundColor: "#c47f96" };
    if (subject.kind === "runtime-entrypoint") return { shape: "hexagon", backgroundColor: "#5f88a8" };
    if (subject.kind === "data-store") return { shape: "database", backgroundColor: "#5fa88a" };
    if (subject.kind === "message-broker" || subject.kind === "message-channel") return { shape: "capsule", backgroundColor: "#9a7fc4" };
    return { shape: "capsule", backgroundColor: "#6f7891" };
  };
  for (const [index, subject] of selectedSubjects.entries()) {
    const nodeId = `node-observed-${slug(subject.id)}`;
    subjectNodeIds.set(subject.id, nodeId);
    if (flow.nodes.some((node) => node.id === nodeId || node.subjectRef?.id === subject.id)) continue;
    const externalSubject = subject.kind === "external-system"
      || subject.kind === "message-broker"
      || (subject.kind === "data-store" && subject.properties?.Category !== "data entity");
    flow.nodes.push(archicodeNodeSchema.parse({
      id: nodeId,
      type: nodeTypeFor(subject),
      title: subject.title,
      description: subject.description,
      stage: "draft-approved-production",
      ignored: false,
      flags: [],
      locked: false,
      visual: visualFor(subject),
      position: { x: 120 + ((flow.nodes.length + index) % 4) * 340, y: 120 + Math.floor((flow.nodes.length + index) / 4) * 230 },
      techStack: subject.properties?.Package ? [subject.properties.Package] : [],
      acceptanceCriteria: [],
      acceptanceChecks: [],
      subjectRef: {
        id: subject.id,
        kind: externalSubject ? "external-system" : "concept",
        evidenceStatus: subject.kind === "architecture-finding" || subject.kind === "actor" ? "inferred" : "observed",
        scopeFingerprint: slug(subject.id)
      },
      customProperties: {
        ...(subject.properties ?? {}),
        "Evidence paths": subject.evidence.map((location) => location.path).filter((value, item, all) => all.indexOf(value) === item).join(", "),
        "Evidence confidence": subject.confidence.toFixed(2),
        "Evidence boundary": subject.properties?.["Evidence boundary"] ?? "Source-observed architecture subject; undocumented runtime state remains outside this graph"
      },
      attachments: [],
      todos: [],
      updatedAt: input.checkedAt
    }));
  }

  const clusterNodeId = (clusterId: string, locations: Array<{ path: string }>): string | null => {
    const direct = clusterId.replace(/^cluster-/, "node-");
    if (flow.nodes.some((node) => node.id === direct)) return direct;
    const cluster = input.graph.clusters.find((candidate) => candidate.id === clusterId);
    const paths = new Set([...locations.map((location) => location.path), ...(cluster?.files ?? [])]);
    const candidate = flow.nodes.find((node) => {
      const evidencePaths = (node.customProperties["Evidence paths"] ?? "").split(",").map((value) => value.trim()).filter(Boolean);
      const scopePaths = (node.implementationScope?.claims ?? []).map((claim) => claim.path);
      return [...evidencePaths, ...scopePaths].some((path) => [...paths].some((source) =>
        path === source || source.startsWith(`${path}/`) || path.startsWith(`${source}/`)
      ));
    });
    return candidate?.id ?? null;
  };
  const endpointNodeId = (endpoint: string, locations: Array<{ path: string }>): string | null =>
    subjectNodeIds.get(endpoint) ?? clusterNodeId(endpoint, locations);

  for (const relationship of evidence.relationships.filter((candidate) => selectedRelationshipIds.has(candidate.id))) {
    const source = endpointNodeId(relationship.source, relationship.evidence);
    const target = endpointNodeId(relationship.target, relationship.evidence);
    if (!source || !target || source === target) continue;
    const edgeId = `edge-observed-${slug(relationship.id)}`;
    if (flow.edges.some((edge) => edge.id === edgeId || (edge.source === source && edge.target === target && edge.label === relationship.label))) continue;
    flow.edges.push(flowEdgeSchema.parse({
      id: edgeId,
      source,
      target,
      label: relationship.label,
      lineStyle: relationship.origin === "inferred" ? "dashed" : "solid",
      evidence: {
        origin: relationship.origin,
        confidence: relationship.confidence,
        relationKinds: relationship.relationKinds,
        locations: relationship.evidence,
        analyzerVersion: 1,
        checkedAt: input.checkedAt,
        verification: relationship.origin === "extracted" ? "verified" : relationship.origin === "resolved" ? "unresolved" : "ambiguous",
        freshness: "current"
      }
    }));
  }
  const observedRelations = flow.edges.filter((edge) => edge.evidence?.origin === "extracted" || edge.evidence?.origin === "resolved").length;
  if (flow.perspective) {
    flow.perspective.coverage = {
      subjects: Math.max(0, flow.nodes.filter((node) => node.id !== "node-project").length),
      relations: flow.edges.length,
      observedRelations,
      inferredRelations: Math.max(0, flow.edges.length - observedRelations)
    };
  }
  return flowSchema.parse(flow);
}

/**
 * Keep one evidence-oriented hierarchy and add independently navigable perspective
 * flows. Perspective nodes reuse stable subjectRef values instead of becoming new truths.
 */
export function emitArchitectureAtlasOperations(input: {
  baseFlowId: string;
  moduleGraph: ModuleGraph;
  annotations: ImportAnnotations | null;
  projectName: string;
  codebaseHints: string[];
  checkedAt: string;
  globalLimitations?: string[];
  preparedModuleGraph?: ModuleGraph;
  lensPlans?: ArchitectureLensPlan[];
  expectLensPlans?: boolean;
  repairAttemptedLensIds?: ArchitectureLensPlan["id"][];
}): {
  operations: ResearchGraphOperation[];
  flowIds: string[];
  perspectiveFlowIds: string[];
  lensDiagnostics: LensCompilationDiagnostics[];
  omittedPerspectives: Array<{ id: GraphProjection["id"]; title: string; reason: string }>;
} {
  const mergedBase = graphAndAnnotationsAfterMerges(input.moduleGraph, input.annotations);
  const titleById = new Map((mergedBase.annotations?.clusters ?? []).map((cluster) => [cluster.id, cluster.title.trim()]));
  const merged = {
    ...mergedBase,
    graph: withArchitectureFindings({
      ...mergedBase.graph,
      clusters: mergedBase.graph.clusters.map((cluster) => ({
        ...cluster,
        title: titleById.get(cluster.id) || cluster.title
      }))
    })
  };
  const preparedEvidenceGraph = prepareModuleGraphForEmission(merged.graph, merged.annotations);
  const evidenceOperations = emitImportOperations({
    flowId: input.baseFlowId,
    moduleGraph: merged.graph,
    annotations: merged.annotations,
    projectName: input.projectName,
    codebaseHints: input.codebaseHints,
    checkedAt: input.checkedAt,
    preparedModuleGraph: preparedEvidenceGraph
  });
  const operations: ResearchGraphOperation[] = [{
    kind: "update-flow",
    flowId: input.baseFlowId,
    patch: {
      name: "Codebase Structure (Evidence)",
      description: "Code-derived hierarchy, implementation scopes, and evidence-backed relationships. Perspective flows reuse these subjects without becoming separate implementation truths."
    }
  }, ...evidenceOperations];
  const perspectiveFlowIds: string[] = [];
  const lensDiagnostics: LensCompilationDiagnostics[] = [];
  const omittedPerspectives: Array<{ id: GraphProjection["id"]; title: string; reason: string }> = [];
  const semanticLensIds = new Set<ArchitectureLensPlan["id"]>(["functional", "user-journey", "runtime", "data", "infrastructure", "code"]);
  const repairAttempted = new Set(input.repairAttemptedLensIds ?? []);
  for (const projection of merged.graph.projections ?? []) {
    if (projection.applicability && projection.applicability.status !== "applicable") {
      omittedPerspectives.push({
        id: projection.id,
        title: projection.title,
        reason: `${projection.title} was omitted: ${projection.applicability.reason} No substitute graph was generated.`
      });
      continue;
    }
    if (!projection.clusterIds.length) {
      omittedPerspectives.push({
        id: projection.id,
        title: projection.title,
        reason: `${projection.title} was omitted because repository analysis found no verified subjects for it. No substitute graph was generated.`
      });
      continue;
    }
    const graph = projectionGraph(merged.graph, projection);
    if (!graph.clusters.length) {
      omittedPerspectives.push({
        id: projection.id,
        title: projection.title,
        reason: `${projection.title} was not generated because none of its verified subjects survived canonical evidence resolution. No substitute graph was generated.`
      });
      continue;
    }
    const effectiveProjection = normalizeProjectionSemanticScope(graph.projections?.[0] ?? projection, merged.graph);
    const flowId = perspectiveFlowId(input.baseFlowId, effectiveProjection);
    const viewOperations = emitImportOperations({
      flowId,
      moduleGraph: graph,
      annotations: annotationsForPerspective(merged.annotations, new Set(graph.clusters.map((cluster) => cluster.id))),
      projectName: input.projectName,
      codebaseHints: input.codebaseHints,
      checkedAt: input.checkedAt
    });
    const baseFlow = flowFromOperations({
      id: flowId,
      projection: effectiveProjection,
      graph,
      operations: viewOperations,
      projectName: input.projectName,
      checkedAt: input.checkedAt,
      globalLimitations: input.globalLimitations ?? []
    });
    const semanticLensId = semanticLensIds.has(effectiveProjection.id as ArchitectureLensPlan["id"])
      ? effectiveProjection.id as ArchitectureLensPlan["id"]
      : undefined;
    const plan = semanticLensId ? input.lensPlans?.find((candidate) => candidate.id === semanticLensId) : undefined;
    const compiled = plan ? compileLensPlan({ baseFlow, projection: effectiveProjection, plan, graph: merged.graph, checkedAt: input.checkedAt }) : undefined;
    const missingDiagnostics: LensCompilationDiagnostics | undefined = semanticLensId && !plan && (input.expectLensPlans || Boolean(input.lensPlans?.length)) ? {
      lensId: semanticLensId,
      status: "missing-plan",
      planProvided: false,
      proposedNodes: 0,
      resolvedNodes: 0,
      emittedNodes: 0,
      proposedEdges: 0,
      emittedEdges: 0,
      droppedNodes: [],
      droppedEdges: [],
      normalizedTypes: [],
      issues: ["no provider-authored plan was retained for this detected lens"],
      publicationBlocked: true
    } : undefined;
    const lensDiagnostic = compiled?.diagnostics ?? missingDiagnostics;
    if (lensDiagnostic) {
      lensDiagnostic.repairAttempted = repairAttempted.has(lensDiagnostic.lensId);
      lensDiagnostics.push(lensDiagnostic);
    }
    const compilationFailure = lensDiagnostic?.publicationBlocked
      ? `Provider-authored ${effectiveProjection.title} could not be compiled safely (${lensDiagnostic.issues.join("; ")}). This flow is not eligible for publication.`
      : undefined;
    const deterministicSemanticFallback = semanticLensId && !plan && !input.expectLensPlans && baseFlow.perspective
      ? flowSchema.parse({
          ...baseFlow,
          perspective: {
            ...baseFlow.perspective,
            limitations: [...new Set([
              ...baseFlow.perspective.limitations,
              DETERMINISTIC_SEMANTIC_FALLBACK_LIMITATION
            ])]
          }
        })
      : baseFlow;
    // This technical projection is only an in-memory compilation scaffold.
    // The caller retries full-quality generation and aborts before graph writes
    // whenever the diagnostic remains marked as failed.
    const selectedFlow = compiled?.flow ?? (compilationFailure && baseFlow.perspective ? flowSchema.parse({
      ...baseFlow,
      perspective: {
        ...baseFlow.perspective,
        limitations: [...new Set([...baseFlow.perspective.limitations, compilationFailure])]
      }
    }) : deterministicSemanticFallback);
    const emittedFlow = augmentFlowWithArchitectureEvidence({
      flow: selectedFlow,
      projection: effectiveProjection,
      graph: merged.graph,
      checkedAt: input.checkedAt
    });
    operations.push({
      kind: "create-flow",
      flow: emittedFlow
    });
    perspectiveFlowIds.push(flowId);
  }
  return { operations, flowIds: [input.baseFlowId, ...perspectiveFlowIds], perspectiveFlowIds, lensDiagnostics, omittedPerspectives };
}

export type ReturnTypeOfArchitectureAtlas = ReturnType<typeof emitArchitectureAtlasOperations>;
