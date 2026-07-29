import path from "node:path";
import type { FileRole, GraphProjection, ModuleCluster, ModuleGraph, RepoScan } from "./types";
import { clusterHasDurablePersistenceEvidence } from "./semanticTruth";
import { withArchitectureFindings } from "./architectureEvidence";

function isSystemEntrypoint(file: string, cluster: ModuleCluster): boolean {
  const basename = path.posix.basename(file).toLowerCase();
  if (!/^index\.[^.]+$/.test(basename)) return true;
  if (file.split("/").length <= 2) return true;
  const boundaryPath = cluster.boundary?.path;
  return Boolean(boundaryPath && boundaryPath !== "." && (file === boundaryPath || file.startsWith(`${boundaryPath}/`)));
}

function isArchitecturalBoundaryInteraction(interaction: NonNullable<ModuleCluster["interactions"]>[number]): boolean {
  if (!["http-route", "http-call", "http-url", "ipc-handle", "ipc-send", "platform-host", "message-publish", "message-consume", "scheduler", "websocket", "grpc", "public-command"].includes(interaction.kind)) return false;
  // Framework development helpers are observable network calls, but they are
  // not a product process/trust boundary and should not displace one.
  return !/(?:^|\/)(?:__|@vite)|open-in-editor/i.test(interaction.target);
}

const MAX_COLLABORATORS_PER_RESPONSIBILITY = 4;
const MAX_CURATED_COLLABORATORS = 14;

function codeArchitectureImportance(cluster: ModuleCluster, entrypoints: Set<string>): number {
  const directlyOwnsEntrypoint = (cluster.ownedFiles ?? cluster.files).some((file) => entrypoints.has(file));
  const boundaryInteractions = (cluster.interactions ?? []).filter(isArchitecturalBoundaryInteraction).length;
  return (directlyOwnsEntrypoint ? 10_000 : 0)
    + (cluster.boundary ? 4_000 : 0)
    + (cluster.routes?.length ? 3_000 + cluster.routes.length * 25 : 0)
    + (boundaryInteractions ? 2_500 + boundaryInteractions * 50 : 0)
    + (cluster.catalogRef ? 1_500 : 0)
    + (cluster.metrics?.cyclic ? 900 : 0)
    + Math.round((cluster.metrics?.centrality ?? 0) * 800)
    + Math.min(400, (cluster.metrics?.incoming ?? 0) + (cluster.metrics?.outgoing ?? 0))
    + Math.min(300, Math.round(Math.log2(Math.max(1, cluster.loc)) * 30))
    + Math.min(200, cluster.files.length * 10);
}

/**
 * Modules & Components is a peer collaboration map, not a smaller copy of the
 * evidence hierarchy. Prefer concrete tier-two responsibilities when they
 * exist, rank them by observed collaboration and architectural importance, and
 * keep the result bounded across the repository.
 */
function curatedCodeSubjects(graph: ModuleGraph, clusters: ModuleCluster[], entrypoints: Set<string>): string[] {
  const eligible = clusters.filter((cluster) => cluster.tier <= 2
    && !cluster.catalogItem && !cluster.catalogRef
    && !["asset", "generated", "fixture", "docs"].includes(cluster.role ?? "mixed"));
  const roots = eligible.filter((cluster) => cluster.tier === 1);
  const candidateIds = new Set<string>();
  for (const root of roots) {
    const children = eligible
      .filter((cluster) => cluster.tier === 2 && cluster.parentClusterId === root.id)
      .sort((left, right) =>
        codeArchitectureImportance(right, entrypoints) - codeArchitectureImportance(left, entrypoints)
        || right.files.length - left.files.length
        || left.title.localeCompare(right.title));
    if (!children.length) candidateIds.add(root.id);
    for (const child of children.slice(0, MAX_COLLABORATORS_PER_RESPONSIBILITY)) candidateIds.add(child.id);
  }
  eligible
    .filter((cluster) => cluster.tier === 2 && (!cluster.parentClusterId || !eligible.some((candidate) => candidate.id === cluster.parentClusterId)))
    .forEach((cluster) => candidateIds.add(cluster.id));

  const collaborationWeight = new Map<string, number>();
  for (const edge of graph.edges) {
    if (!candidateIds.has(edge.source) || !candidateIds.has(edge.target) || edge.source === edge.target) continue;
    const weight = Math.max(1, edge.occurrences ?? edge.importCount);
    collaborationWeight.set(edge.source, (collaborationWeight.get(edge.source) ?? 0) + weight);
    collaborationWeight.set(edge.target, (collaborationWeight.get(edge.target) ?? 0) + weight);
  }
  return eligible
    .filter((cluster) => candidateIds.has(cluster.id))
    .sort((left, right) =>
      (codeArchitectureImportance(right, entrypoints) + (collaborationWeight.get(right.id) ?? 0) * 250)
      - (codeArchitectureImportance(left, entrypoints) + (collaborationWeight.get(left.id) ?? 0) * 250)
      || left.title.localeCompare(right.title))
    .slice(0, MAX_CURATED_COLLABORATORS)
    .map((cluster) => cluster.id);
}

function repositoryBoundaries(scan: RepoScan): Array<{ kind: string; path: string; manifest: string }> {
  const manifestKinds: Record<string, string> = {
    "package.json": "javascript-package",
    "cargo.toml": "rust-crate",
    "go.mod": "go-module",
    "composer.json": "php-package",
    "pubspec.yaml": "dart-package",
    "pyproject.toml": "python-package",
    "pom.xml": "maven-module",
    "build.gradle": "gradle-module",
    "build.gradle.kts": "gradle-module",
    "package.swift": "swift-package",
    "wrangler.toml": "cloudflare-worker",
    "serverless.yml": "serverless-service",
    "serverless.yaml": "serverless-service"
  };
  const boundaries: Array<{ kind: string; path: string; manifest: string }> = [];
  for (const file of scan.files) {
    const name = file.relPath.split("/").pop()?.toLowerCase() ?? "";
    const kind = manifestKinds[name] ?? (name.endsWith(".csproj") ? "dotnet-project" : undefined);
    if (!kind) continue;
    const boundaryPath = file.relPath.includes("/") ? file.relPath.slice(0, file.relPath.lastIndexOf("/")) : ".";
    boundaries.push({ kind, path: boundaryPath, manifest: file.relPath });
  }
  return boundaries.sort((a, b) => b.path.length - a.path.length || a.manifest.localeCompare(b.manifest));
}

function dependencyCommunities(graph: ModuleGraph): string[][] {
  const byTier = new Map<number, string[]>();
  for (const cluster of graph.clusters) {
    const list = byTier.get(cluster.tier) ?? [];
    list.push(cluster.id);
    byTier.set(cluster.tier, list);
  }
  const adjacency = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    const source = adjacency.get(edge.source) ?? new Set<string>();
    const target = adjacency.get(edge.target) ?? new Set<string>();
    source.add(edge.target);
    target.add(edge.source);
    adjacency.set(edge.source, source);
    adjacency.set(edge.target, target);
  }
  const communities: string[][] = [];
  for (const ids of byTier.values()) {
    const allowed = new Set(ids);
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      const members: string[] = [];
      const queue = [id];
      seen.add(id);
      while (queue.length) {
        const current = queue.shift() as string;
        members.push(current);
        for (const neighbor of adjacency.get(current) ?? []) {
          if (!allowed.has(neighbor) || seen.has(neighbor)) continue;
          seen.add(neighbor);
          queue.push(neighbor);
        }
      }
      if (members.length > 1) communities.push(members.sort());
    }
  }
  return communities;
}

function dominantRole(cluster: ModuleCluster, roleByFile: Map<string, FileRole>): ModuleCluster["role"] {
  const counts = new Map<FileRole, number>();
  for (const file of cluster.files) {
    const role = roleByFile.get(file) ?? "production";
    counts.set(role, (counts.get(role) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return cluster.catalogItem || cluster.catalogRef ? "config" : "mixed";
  return ranked.length > 1 && ranked[0][1] === ranked[1][1] ? "mixed" : ranked[0][0];
}

function stronglyConnectedComponents(graph: ModuleGraph): string[][] {
  const nodeIds = new Set(graph.clusters.map((cluster) => cluster.id));
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    const list = adjacency.get(edge.source) ?? [];
    list.push(edge.target);
    adjacency.set(edge.source, list);
  }
  let index = 0;
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];
  const visit = (nodeId: string): void => {
    indices.set(nodeId, index);
    lowlinks.set(nodeId, index);
    index += 1;
    stack.push(nodeId);
    onStack.add(nodeId);
    for (const target of adjacency.get(nodeId) ?? []) {
      if (!indices.has(target)) {
        visit(target);
        lowlinks.set(nodeId, Math.min(lowlinks.get(nodeId) as number, lowlinks.get(target) as number));
      } else if (onStack.has(target)) {
        lowlinks.set(nodeId, Math.min(lowlinks.get(nodeId) as number, indices.get(target) as number));
      }
    }
    if (lowlinks.get(nodeId) !== indices.get(nodeId)) return;
    const component: string[] = [];
    while (stack.length) {
      const member = stack.pop() as string;
      onStack.delete(member);
      component.push(member);
      if (member === nodeId) break;
    }
    if (component.length > 1) components.push(component.sort());
  };
  for (const nodeId of nodeIds) if (!indices.has(nodeId)) visit(nodeId);
  return components;
}

function projection(
  id: GraphProjection["id"],
  title: string,
  question: string,
  description: string,
  evidenceBasis: string[],
  confidence: GraphProjection["confidence"],
  clusterIds: string[],
  graph: ModuleGraph,
  edgeFilter: (edge: ModuleGraph["edges"][number]) => boolean = () => true
): GraphProjection {
  const uniqueClusterIds = [...new Set(clusterIds)];
  const included = new Set(uniqueClusterIds);
  return {
    id,
    title,
    question,
    description,
    evidenceBasis,
    confidence,
    clusterIds: uniqueClusterIds,
    edgePairs: graph.edges.filter((edge) => included.has(edge.source) && included.has(edge.target) && edgeFilter(edge)).map(({ source, target }) => ({ source, target }))
  };
}

function clusterSearchText(cluster: ModuleCluster): string {
  return [
    cluster.path,
    cluster.title,
    ...cluster.files,
    ...cluster.symbols,
    ...cluster.externalDeps,
    ...(cluster.routes ?? []),
    ...(cluster.interactions ?? []).flatMap((interaction) => [interaction.kind, interaction.target, interaction.reference ?? ""])
  ].join(" ").toLowerCase();
}

function normalizedSourceEvidenceTokens(cluster: ModuleCluster): Set<string> {
  const raw = [
    cluster.path,
    ...cluster.files,
    ...cluster.symbols,
    ...(cluster.routes ?? []),
    ...(cluster.interactions ?? []).flatMap((interaction) => [
      interaction.kind,
      interaction.target,
      interaction.reference ?? ""
    ])
  ]
    .join(" ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase();
  const tokens = raw.match(/[a-z][a-z0-9]*/g) ?? [];
  const result = new Set(tokens);
  for (const token of tokens) {
    if (/^(?:screens|pages|views|viewers|widgets|routes|routers|dialogs|modals|forms|presenters|controllers|panels|menus|interactions)$/.test(token)) {
      result.add(token.slice(0, -1));
    }
  }
  return result;
}

function hasUserInteractionEvidence(cluster: ModuleCluster, journeyEvidenceFiles: Set<string>): boolean {
  if (cluster.routes?.length || cluster.files.some((file) => journeyEvidenceFiles.has(file))) return true;
  const tokens = normalizedSourceEvidenceTokens(cluster);
  return [
    "ui",
    "ux",
    "frontend",
    "client",
    "screen",
    "page",
    "view",
    "viewer",
    "widget",
    "route",
    "router",
    "navigation",
    "dialog",
    "modal",
    "form",
    "presenter",
    "controller",
    "panel",
    "menu",
    "interaction",
    "interactive"
  ].some((token) => tokens.has(token));
}

function relatedProductionClusters(seedIds: Set<string>, graph: ModuleGraph, clusters: ModuleCluster[]): string[] {
  const byId = new Map(clusters.map((cluster) => [cluster.id, cluster]));
  const related = new Set(seedIds);
  for (const edge of graph.edges) {
    const touchesSeed = seedIds.has(edge.source) || seedIds.has(edge.target);
    if (!touchesSeed) continue;
    const neighborId = seedIds.has(edge.source) ? edge.target : edge.source;
    const neighbor = byId.get(neighborId);
    if (neighbor && ["production", "migration", "mixed"].includes(neighbor.role ?? "mixed")) related.add(neighborId);
  }
  return [...related];
}

function hasRoleForArchitecture(cluster: ModuleCluster): boolean {
  return !["test", "fixture", "generated", "asset", "docs", "tooling"].includes(cluster.role ?? "mixed");
}

function deepestMatches(ids: Set<string>, clusters: ModuleCluster[]): Set<string> {
  const result = new Set(ids);
  for (const cluster of clusters) {
    if (cluster.parentClusterId && ids.has(cluster.id)) result.delete(cluster.parentClusterId);
  }
  return result;
}

function connectedArchitectureSubjects(
  seeds: Set<string>,
  graph: ModuleGraph,
  clusters: ModuleCluster[],
  edgeFilter: (edge: ModuleGraph["edges"][number]) => boolean = () => true
): string[] {
  const byId = new Map(clusters.map((cluster) => [cluster.id, cluster]));
  const result = new Set(seeds);
  for (const edge of graph.edges) {
    if (!edgeFilter(edge)) continue;
    const neighborId = seeds.has(edge.source) ? edge.target : seeds.has(edge.target) ? edge.source : null;
    if (!neighborId) continue;
    const neighbor = byId.get(neighborId);
    if (neighbor && hasRoleForArchitecture(neighbor)) result.add(neighborId);
  }
  return [...result];
}

function subjectEvidence(
  ids: string[],
  clusters: ModuleCluster[],
  signalsFor: (cluster: ModuleCluster) => string[]
): Array<{ clusterId: string; signals: string[] }> {
  const byId = new Map(clusters.map((cluster) => [cluster.id, cluster]));
  return ids.flatMap((clusterId) => {
    const cluster = byId.get(clusterId);
    if (!cluster) return [];
    const signals = signalsFor(cluster).filter(Boolean);
    return [{ clusterId, signals: signals.length ? signals : ["connected evidence-bearing collaborator"] }];
  });
}

/** Add deterministic architectural signals without changing cluster membership. */
export function enrichModuleGraph(graph: ModuleGraph, scan: RepoScan): ModuleGraph {
  const roleByFile = new Map(scan.files.map((file) => [file.relPath, file.role ?? "production"] as const));
  const entrypoints = new Set(graph.entrypoints);
  const reachableClusters = new Set(graph.clusters.filter((cluster) => cluster.files.some((file) => entrypoints.has(file))).map((cluster) => cluster.id));
  const clusterAdjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = clusterAdjacency.get(edge.source) ?? [];
    list.push(edge.target);
    clusterAdjacency.set(edge.source, list);
  }
  const queue = [...reachableClusters];
  while (queue.length) {
    const clusterId = queue.shift() as string;
    for (const target of clusterAdjacency.get(clusterId) ?? []) {
      if (reachableClusters.has(target)) continue;
      reachableClusters.add(target);
      queue.push(target);
    }
  }

  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const edge of graph.edges) {
    outgoing.set(edge.source, (outgoing.get(edge.source) ?? 0) + (edge.occurrences ?? edge.importCount));
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + (edge.occurrences ?? edge.importCount));
  }
  const maxDegree = Math.max(1, ...graph.clusters.map((cluster) => (incoming.get(cluster.id) ?? 0) + (outgoing.get(cluster.id) ?? 0)));
  const cycles = stronglyConnectedComponents(graph);
  const communities = dependencyCommunities(graph);
  const communityByCluster = new Map<string, string>();
  communities.forEach((members, index) => members.forEach((member) => communityByCluster.set(member, `community-${index + 1}`)));
  const cyclicIds = new Set(cycles.flat());
  const boundaries = repositoryBoundaries(scan);
  const clusters = graph.clusters.map((cluster): ModuleCluster => ({
    ...cluster,
    role: dominantRole(cluster, roleByFile),
    communityId: communityByCluster.get(cluster.id),
    boundary: boundaries.find((boundary) => boundary.path === "." || cluster.files.some((file) => file === boundary.path || file.startsWith(`${boundary.path}/`))),
    metrics: {
      incoming: incoming.get(cluster.id) ?? 0,
      outgoing: outgoing.get(cluster.id) ?? 0,
      centrality: ((incoming.get(cluster.id) ?? 0) + (outgoing.get(cluster.id) ?? 0)) / maxDegree,
      entrypointReachable: reachableClusters.has(cluster.id),
      cyclic: cyclicIds.has(cluster.id)
    }
  }));
  const byId = new Map(clusters.map((cluster) => [cluster.id, cluster]));
  const rootFor = (cluster: ModuleCluster): string => {
    let current = cluster;
    while (current.parentClusterId && byId.has(current.parentClusterId)) current = byId.get(current.parentClusterId) as ModuleCluster;
    return current.id;
  };
  const boundaryEdges = graph.edges
    .filter((edge) => {
      const source = byId.get(edge.source);
      const target = byId.get(edge.target);
      return source && target && rootFor(source) !== rootFor(target);
    })
    .map(({ source, target }) => ({ source, target }));
  const hubs = clusters.filter((cluster) => (cluster.metrics?.centrality ?? 0) >= 0.6).map((cluster) => cluster.id);
  const roleCounts: Partial<Record<FileRole, number>> = {};
  for (const file of scan.files) roleCounts[file.role ?? "production"] = (roleCounts[file.role ?? "production"] ?? 0) + 1;

  const withMetrics: ModuleGraph = {
    ...graph,
    clusters,
    insights: { stronglyConnectedComponents: cycles, dependencyCommunities: communities, hubs, boundaryEdges, repositoryBoundaries: boundaries, roleCounts }
  };
  const evidenceGraph = withArchitectureFindings(withMetrics);
  const externalBoundaryClusterIds = new Set((evidenceGraph.architectureEvidence?.subjects ?? [])
    .filter((subject) => ["external-system", "data-store", "message-broker"].includes(subject.kind))
    .flatMap((subject) => subject.relatedClusterIds)
    .filter((clusterId) => clusters.find((cluster) => cluster.id === clusterId)?.tier === 1));
  const systemEvidenceClusterIds = new Set((evidenceGraph.architectureEvidence?.subjects ?? [])
    .filter((subject) => ["runtime-entrypoint", "public-interface", "external-system", "message-broker", "actor"].includes(subject.kind))
    .flatMap((subject) => subject.relatedClusterIds)
    .filter((clusterId) => clusters.find((cluster) => cluster.id === clusterId)?.tier === 1));
  // System Context is a process/trust/deployable boundary view, not a duplicate
  // of every top-level functional area. When a provider emits many roots, retain
  // the roots with entrypoints and observed runtime contracts, then use
  // dependency centrality only as a deterministic tie-breaker.
  const systemScore = (clusterId: string): number => {
    const cluster = byId.get(clusterId);
    if (!cluster) return 0;
    const interactions = (cluster.interactions ?? []).filter(isArchitecturalBoundaryInteraction);
    return (cluster.files.some((file) => entrypoints.has(file) && isSystemEntrypoint(file, cluster)) ? 1_000 : 0)
      + (interactions.some((interaction) => ["http-route", "ipc-handle", "platform-host"].includes(interaction.kind)) ? 800 : 0)
      + (interactions.some((interaction) => ["http-call", "http-url", "ipc-send"].includes(interaction.kind)) ? 650 : 0)
      + (externalBoundaryClusterIds.has(clusterId) ? 700 : 0)
      + (systemEvidenceClusterIds.has(clusterId) ? 700 : 0)
      + Math.round((cluster.metrics?.centrality ?? 0) * 100)
      + (cluster.role === "production" ? 25 : 0);
  };
  const systemPool = clusters.filter((cluster) => cluster.tier === 1
    && !["test", "fixture", "generated", "asset", "docs", "tooling"].includes(cluster.role ?? "mixed"))
    .map((cluster) => cluster.id);
  const evidencedSystemBoundaries = systemPool.filter((clusterId) => {
    const cluster = byId.get(clusterId);
    return Boolean(cluster && (cluster.files.some((file) => entrypoints.has(file) && isSystemEntrypoint(file, cluster))
      || cluster.interactions?.some(isArchitecturalBoundaryInteraction)
      || externalBoundaryClusterIds.has(clusterId)
      || systemEvidenceClusterIds.has(clusterId)));
  });
  // No generic-root substitute: if evidence does not establish a system
  // boundary, the perspective remains empty and validation reports that fact.
  const system = evidencedSystemBoundaries
    .sort((leftId, rightId) => systemScore(rightId) - systemScore(leftId) || leftId.localeCompare(rightId))
    .slice(0, 6);
  const functionalSupportPath = /(?:^|\/)(?:l10n|locales?|models?|providers?|constants?|config|types?|tests?|ios|android|gradle|assets?|packages)(?:\/|$)/i;
  const functionalEligible = (cluster: ModuleCluster): boolean =>
    ["production", "migration", "mixed"].includes(cluster.role ?? "mixed")
    && !cluster.path.startsWith(".")
    && !functionalSupportPath.test(cluster.path);
  const functional: string[] = [];
  for (const root of clusters.filter((cluster) => cluster.tier === 1)) {
    const meaningfulChildren = clusters.filter((cluster) => cluster.parentClusterId === root.id
      && cluster.tier === 2
      && functionalEligible(cluster)
      && (cluster.files.length >= 2
        || cluster.files.some((file) => entrypoints.has(file))
        || Boolean(cluster.routes?.length)
        || Boolean(cluster.interactions?.length)
        || Boolean(cluster.catalogRef)));
    if (meaningfulChildren.length) functional.push(...meaningfulChildren.map((cluster) => cluster.id));
    else if (functionalEligible(root)) functional.push(root.id);
  }
  // The canonical evidence flow already retains the complete hierarchy.
  // Modules & Components instead selects a bounded set of peer collaborators.
  const code = curatedCodeSubjects(evidenceGraph, clusters, entrypoints);
  const runtimeRelations = new Set(["calls", "runtime-load", "ipc", "http", "hosts", "shared-data"]);
  const runtimeInteractionKinds = new Set(["http-call", "http-url", "http-route", "ipc-handle", "ipc-send", "platform-host", "shared-write", "shared-read", "message-publish", "message-consume", "scheduler", "websocket", "grpc", "public-command"]);
  const runtimeSeeds = deepestMatches(new Set(clusters
    .filter((cluster) => hasRoleForArchitecture(cluster)
      && (cluster.files.some((file) => entrypoints.has(file))
        || Boolean(cluster.routes?.length)
        || Boolean(cluster.interactions?.some((interaction) => runtimeInteractionKinds.has(interaction.kind)))
        || externalBoundaryClusterIds.has(rootFor(cluster))))
    .map((cluster) => cluster.id)), clusters);
  for (const edge of graph.edges) {
    if ((edge.relationKinds ?? []).some((kind) => runtimeRelations.has(kind)) || (edge.kinds ?? []).includes("dynamic")) {
      runtimeSeeds.add(edge.source);
      runtimeSeeds.add(edge.target);
    }
  }
  // A source dependency leaving an observed runtime seed is direct evidence of
  // a runtime collaborator even when a parser cannot classify the call kind.
  // Keep this to one hop so Runtime remains a story, not another code inventory.
  const initialRuntimeSeeds = new Set(runtimeSeeds);
  const directRuntimeCollaborators = new Set<string>();
  const directRuntimeEdgeKeys = new Set<string>();
  for (const edge of graph.edges) {
    if (!initialRuntimeSeeds.has(edge.source) || initialRuntimeSeeds.has(edge.target)) continue;
    const target = byId.get(edge.target);
    if (!target || !hasRoleForArchitecture(target)) continue;
    directRuntimeCollaborators.add(edge.target);
    directRuntimeEdgeKeys.add(`${edge.source}\u0000${edge.target}`);
  }
  // Reuse connected, already-detected system boundaries in the runtime story.
  // Do not blindly copy System Context: a broad repository root whose files are
  // already represented by runtime seeds adds no new boundary and becomes an
  // isolated duplicate in small projects.
  const runtimeSeedFiles = new Set([...runtimeSeeds].flatMap((clusterId) => byId.get(clusterId)?.files ?? []));
  const systemIds = new Set(system);
  const runtimeBoundaryIds = new Set(system.filter((clusterId) => {
    const cluster = byId.get(clusterId);
    if (!cluster) return false;
    const explicitlyObserved = cluster.files.some((file) => entrypoints.has(file) && isSystemEntrypoint(file, cluster))
      || Boolean(cluster.interactions?.some(isArchitecturalBoundaryInteraction))
      || externalBoundaryClusterIds.has(clusterId);
    if (explicitlyObserved) return true;
    const contributesUnrepresentedFiles = cluster.files.some((file) => !runtimeSeedFiles.has(file));
    if (!contributesUnrepresentedFiles) return false;
    return graph.edges.some((edge) => {
      if (edge.source !== clusterId && edge.target !== clusterId) return false;
      const other = edge.source === clusterId ? edge.target : edge.source;
      return runtimeSeeds.has(other) || systemIds.has(other);
    });
  }));
  const runtime = [...new Set([...runtimeSeeds, ...directRuntimeCollaborators, ...runtimeBoundaryIds])].filter((id) => {
    const cluster = byId.get(id);
    return Boolean(cluster && hasRoleForArchitecture(cluster));
  });
  const runtimeSelected = new Set(runtime);
  const runtimeIntegrationEdge = (edge: ModuleGraph["edges"][number]): boolean =>
    (edge.relationKinds ?? []).some((kind) => runtimeRelations.has(kind))
    || (edge.kinds ?? []).includes("dynamic")
    || directRuntimeEdgeKeys.has(`${edge.source}\u0000${edge.target}`)
    || (runtimeSelected.has(edge.source)
      && runtimeSelected.has(edge.target)
      && (runtimeBoundaryIds.has(edge.source) || runtimeBoundaryIds.has(edge.target)));
  const journeyEvidenceFiles = new Set((graph.behavioralContracts ?? [])
    .filter((contract) => contract.kind === "journey-step" || contract.kind === "decision")
    .map((contract) => contract.file));
  const uxSeeds = deepestMatches(new Set(clusters
    .filter((cluster) => hasRoleForArchitecture(cluster) && hasUserInteractionEvidence(cluster, journeyEvidenceFiles))
    .map((cluster) => cluster.id)), clusters);
  const userJourneyRelations = new Set(["calls", "runtime-load", "ipc", "http", "hosts", "shared-data"]);
  const userJourney = connectedArchitectureSubjects(uxSeeds, withMetrics, clusters, (edge) =>
    (edge.relationKinds ?? []).some((kind) => userJourneyRelations.has(kind)) || (edge.kinds ?? []).includes("dynamic")
  );
  // Deliberately avoid generic terms such as "data" and "model". They routinely tag
  // static media, view models, and test data as persistence architecture.
  const dataPattern = /(?:^|[\/_\-.])(db|database|storage|stores?|state|repositories|persistence|entities|schemas?|migrations?|cache)(?:[\/_\-.]|$)|\b(database|storage|repository|persistence|schema|migration|sqlite|postgres|mysql|mongodb?|redis|prisma|sequelize|typeorm|coredata|firestore|dynamodb|realm|pinia|redux|mobx)\b/i;
  const observedDataClusterIds = new Set((evidenceGraph.architectureEvidence?.subjects ?? [])
    .filter((subject) => subject.kind === "data-store")
    .flatMap((subject) => subject.relatedClusterIds));
  // Transient framework state is useful evidence inside a Data lens, but it is
  // too ubiquitous to make that lens applicable by itself. Reads, writes,
  // entities, repository structure, or a provider-grounded semantic assessment
  // must establish the architecture-level data story.
  const dataInteractionKinds = new Set(["shared-write", "shared-read", "data-entity"]);
  const dataSeeds = deepestMatches(new Set(clusters
    .filter((cluster) => hasRoleForArchitecture(cluster) && (
      cluster.role === "migration"
      || dataPattern.test(clusterSearchText(cluster))
      || observedDataClusterIds.has(cluster.id)
      || Boolean(cluster.interactions?.some((interaction) => dataInteractionKinds.has(interaction.kind)))
    ))
    .map((cluster) => cluster.id)), clusters);
  const durableDataSeeds = new Set([...dataSeeds].filter((clusterId) => {
    const cluster = byId.get(clusterId);
    return Boolean(cluster && clusterHasDurablePersistenceEvidence(cluster));
  }));
  const hasDurableData = durableDataSeeds.size > 0;
  const dataOperationPattern = /\b(read|write|save|load|query|insert|update|delete|persist|hydrate|sync|cache|repository|store|database|transaction|migration)\w*/i;
  const meaningfulDataEdge = (edge: ModuleGraph["edges"][number]): boolean =>
    (edge.relationKinds ?? []).includes("shared-data")
    || dataOperationPattern.test([...(edge.importedNames ?? []), ...(edge.evidence ?? []).map((item) => item.specifier)].join(" "));
  const data = connectedArchitectureSubjects(dataSeeds, withMetrics, clusters, (edge) =>
    (dataSeeds.has(edge.source) || dataSeeds.has(edge.target)) && meaningfulDataEdge(edge)
  );
  const infrastructurePattern = /(?:^|[\/_\-.])(infra|infrastructure|deploy|deployment|docker|kubernetes|k8s|helm|terraform|pulumi|cloudformation|serverless|wrangler|cloudflare|nginx|gateway|ci|cd)(?:[\/_\-.]|$)|\b(aws|azure|gcp|firebase|vercel|netlify|load.?balancer)\b/i;
  const observedInfrastructureClusterIds = new Set((evidenceGraph.architectureEvidence?.subjects ?? [])
    .filter((subject) => ["cloud", "observability", "message broker"].includes(subject.properties?.Category ?? ""))
    .flatMap((subject) => subject.relatedClusterIds));
  const infrastructureSeeds = deepestMatches(new Set(clusters
    .filter((cluster) => !["test", "fixture", "generated", "asset", "docs"].includes(cluster.role ?? "mixed")
      && (infrastructurePattern.test(clusterSearchText(cluster)) || observedInfrastructureClusterIds.has(cluster.id)))
    .map((cluster) => cluster.id)), clusters);
  const infrastructure = connectedArchitectureSubjects(infrastructureSeeds, withMetrics, clusters, (edge) => infrastructureSeeds.has(edge.source) || infrastructureSeeds.has(edge.target));
  const architectureEvidence = evidenceGraph.architectureEvidence ?? { subjects: [], relationships: [] };
  const findingClusterIds = architectureEvidence.subjects
    .filter((subject) => subject.kind === "architecture-finding")
    .flatMap((subject) => subject.relatedClusterIds);
  const health = [...new Set(findingClusterIds.length ? findingClusterIds : [...cyclicIds, ...hubs])].slice(0, 18);
  const tierOneIds = new Set(clusters.filter((cluster) => cluster.tier === 1).map((cluster) => cluster.id));
  const traceSeeds = architectureEvidence.subjects
    .filter((subject) => subject.kind === "runtime-entrypoint" || subject.kind === "public-interface")
    .map((subject) => ({
      subject,
      clusterId: subject.relatedClusterIds.find((clusterId) => tierOneIds.has(clusterId))
    }))
    .filter((item): item is { subject: typeof item.subject; clusterId: string } => Boolean(item.clusterId))
    .slice(0, 6);
  const traceRelationKinds = new Set(["calls", "runtime-load", "ipc", "http", "hosts", "event", "shared-data"]);
  const traceClusterIds = new Set<string>();
  const tracePairKeys = new Set<string>();
  for (const seed of traceSeeds) {
    const pending: Array<{ clusterId: string; depth: number }> = [{ clusterId: seed.clusterId, depth: 0 }];
    const visited = new Set<string>();
    while (pending.length && visited.size < 7) {
      const current = pending.shift() as { clusterId: string; depth: number };
      if (visited.has(current.clusterId)) continue;
      visited.add(current.clusterId);
      traceClusterIds.add(current.clusterId);
      if (current.depth >= 3) continue;
      const nextEdges = evidenceGraph.edges
        .filter((edge) => edge.source === current.clusterId
          && tierOneIds.has(edge.target)
          && ((edge.relationKinds ?? []).some((kind) => traceRelationKinds.has(kind)) || (edge.kinds ?? []).includes("dynamic")))
        .sort((left, right) => (right.occurrences ?? right.importCount) - (left.occurrences ?? left.importCount))
        .slice(0, 3);
      for (const edge of nextEdges) {
        tracePairKeys.add(`${edge.source}\u0000${edge.target}`);
        pending.push({ clusterId: edge.target, depth: current.depth + 1 });
      }
    }
  }
  const tracePairs = [...tracePairKeys].map((key) => {
    const [source, target] = key.split("\u0000");
    return { source, target };
  });
  const traceSubjectIds = new Set(traceSeeds
    .filter((seed) => traceClusterIds.has(seed.clusterId))
    .map((seed) => seed.subject.id));
  for (const subject of architectureEvidence.subjects) {
    if (!["external-system", "data-store", "message-broker", "message-channel"].includes(subject.kind)) continue;
    if (subject.relatedClusterIds.some((clusterId) => traceClusterIds.has(clusterId))) traceSubjectIds.add(subject.id);
  }
  const evidenceSelection = (
    clusterIds: string[],
    subjectPredicate: (subject: (typeof architectureEvidence.subjects)[number]) => boolean
  ): { evidenceSubjectIds: string[]; evidenceRelationshipIds: string[] } => {
    const selectedClusters = new Set(clusterIds);
    const evidenceSubjectIds = architectureEvidence.subjects
      .filter((subject) => subjectPredicate(subject) && subject.relatedClusterIds.some((clusterId) => selectedClusters.has(clusterId)))
      .sort((left, right) => right.confidence - left.confidence || right.evidence.length - left.evidence.length || left.id.localeCompare(right.id))
      .slice(0, 12)
      .map((subject) => subject.id);
    const selectedSubjects = new Set(evidenceSubjectIds);
    const evidenceRelationshipIds = architectureEvidence.relationships
      .filter((relationship) => {
        const sourceSelected = selectedSubjects.has(relationship.source) || selectedClusters.has(relationship.source);
        const targetSelected = selectedSubjects.has(relationship.target) || selectedClusters.has(relationship.target);
        return sourceSelected && targetSelected;
      })
      .map((relationship) => relationship.id);
    return { evidenceSubjectIds, evidenceRelationshipIds };
  };
  const projections = [
    projection("system", "System Context", "What are the major systems and boundaries?", "Top-level process, trust, deployable, and external boundaries; internal functional areas remain in their dedicated lenses.", ["entrypoints", "runtime and trust boundaries", "external service evidence", "repository manifests"], "high", system, evidenceGraph),
    projection("functional", "Product Capabilities", "What does the product expose or enable, and where are those responsibilities owned?", "User, API, CLI, and library-facing capabilities grounded in observable interfaces and source behavior.", ["public routes and entrypoints", "exported public surface", "production responsibilities", "source-observed behavioral contracts"], "medium", functional, evidenceGraph),
    projection("user-journey", "User Journeys & UX", "How do user-facing routes and interactions traverse the system?", "Route- and UI-bearing components with their direct production collaborators. This is code-observed interaction structure, not a claimed product specification.", ["routes", "UI symbols and paths", "direct dependencies", "ordered source-observed behavioral contracts"], "exploratory", userJourney, evidenceGraph),
    projection("runtime", "Runtime & Integration Flows", "What executes, calls, hosts, or communicates at runtime?", "Entrypoints, public runtime contracts, connected system boundaries, external services, and evidence-bearing communication relationships.", ["entrypoints", "runtime relation kinds", "connected system boundaries", "public routes", "external SDK and endpoint evidence"], "medium", runtime, evidenceGraph, runtimeIntegrationEdge),
    projection(
      "data",
      hasDurableData ? "Data Ownership & Persistence" : "Data Ownership & Runtime State",
      hasDurableData ? "Where is data owned, transformed, stored, and migrated?" : "Where is runtime data owned, transformed, and passed through the system?",
      hasDurableData
        ? "Persistence-bearing components and evidence-backed read, write, synchronization, and migration collaborators."
        : "Evidence-backed transient state, data concepts, transformations, and movement. No durable persistence sink was observed in this repository.",
      hasDurableData
        ? ["storage and schema signals", "migrations", "named data operations and shared-data contracts"]
        : ["application-state signals", "named data operations", "no durable persistence sink observed"],
      "medium",
      data,
      evidenceGraph,
      (edge) => (dataSeeds.has(edge.source) || dataSeeds.has(edge.target)) && meaningfulDataEdge(edge)
    ),
    projection("infrastructure", "Cloud & Infrastructure", "How is the system deployed, hosted, and connected to managed infrastructure?", "Deployment, cloud, container, gateway, delivery, and managed external-service evidence detected in the repository.", ["infrastructure paths and symbols", "cloud SDK usage", "deployment configuration"], "medium", infrastructure, evidenceGraph, (edge) => infrastructureSeeds.has(edge.source) || infrastructureSeeds.has(edge.target)),
    projection("execution-traces", "Entrypoint & Request Traces", "Where does observed execution travel after entering the system?", "Bounded call/runtime paths from source-observed entrypoints and routes. Import-only reachability is deliberately excluded.", ["entrypoints and routes", "resolved calls", "runtime contracts", "maximum three architecture hops"], "high", [...traceClusterIds], evidenceGraph, (edge) => tracePairKeys.has(`${edge.source}\u0000${edge.target}`)),
    projection("code", "Modules & Components", "Which implementation responsibilities collaborate to deliver the system?", "A concise peer map of important implementation responsibilities and their observed dependencies; exhaustive ownership and hierarchy remain in Codebase Structure.", ["architectural importance", "entrypoints and boundaries", "observed static collaboration"], "high", code, evidenceGraph),
    projection("dependency-health", "Dependency Health", "Where are coupling, hubs, and cycles likely to make change risky?", "Named, evidence-backed dependency cycles and high-coupling hotspots connected to the affected implementation areas.", ["dependency centrality", "strongly connected components", "source-located import evidence"], "high", health, evidenceGraph)
  ];
  const absenceReasons: Record<GraphProjection["id"], string> = {
    system: "Deterministic analysis found no verified top-level system boundary; detector absence is not proof that the perspective is inapplicable.",
    functional: "Deterministic analysis found no verified public capability or production responsibility; detector absence is not proof that the perspective is inapplicable.",
    "user-journey": "Deterministic analysis found no route, UI, CLI interaction, or ordered user-facing behavior; detector absence is not proof that the perspective is inapplicable.",
    runtime: "Deterministic analysis found no verified runtime entrypoint, integration, or communication boundary; detector absence is not proof that the perspective is inapplicable.",
    data: "Deterministic analysis found no verified store, runtime state, transformation, or data movement; detector absence is not proof that the perspective is inapplicable.",
    infrastructure: "Deterministic analysis found no verified build, delivery, deployment, hosting, or managed-infrastructure evidence; detector absence is not proof that the perspective is inapplicable.",
    "execution-traces": "Deterministic analysis could not resolve a bounded execution path from an entrypoint; detector absence is not proof that the perspective is inapplicable.",
    code: "Deterministic analysis found no implementation module or component; detector absence is not proof that the perspective is inapplicable.",
    "dependency-health": "Deterministic analysis found no evidence-backed dependency cycle or high-coupling hotspot; detector absence is not proof that the perspective is inapplicable."
  };
  for (const item of projections) {
    item.applicability = item.clusterIds.length
      ? {
          status: "applicable",
          reason: `${item.title} has verified repository subjects.`,
          evidence: [...item.evidenceBasis]
        }
      : {
          status: "uncertain",
          reason: absenceReasons[item.id],
          evidence: [...item.evidenceBasis]
        };
  }
  Object.assign(projections.find((item) => item.id === "system") ?? {}, evidenceSelection(system, (subject) =>
    ["runtime-entrypoint", "public-interface", "external-system", "data-store", "message-broker", "actor"].includes(subject.kind)
  ));
  Object.assign(projections.find((item) => item.id === "functional") ?? {}, evidenceSelection(functional, (subject) =>
    subject.kind === "public-interface" || subject.kind === "runtime-entrypoint"
  ));
  Object.assign(projections.find((item) => item.id === "runtime") ?? {}, evidenceSelection(runtime, (subject) =>
    ["external-system", "message-broker", "message-channel", "runtime-entrypoint", "public-interface"].includes(subject.kind)
      || (subject.kind === "data-store" && subject.properties?.Category !== "data entity")
  ));
  Object.assign(projections.find((item) => item.id === "data") ?? {}, evidenceSelection(data, (subject) =>
    subject.kind === "data-store"
  ));
  Object.assign(projections.find((item) => item.id === "infrastructure") ?? {}, evidenceSelection(infrastructure, (subject) =>
    ["external-system", "message-broker"].includes(subject.kind) && ["cloud", "observability", "message broker"].includes(subject.properties?.Category ?? "")
  ));
  Object.assign(projections.find((item) => item.id === "dependency-health") ?? {}, evidenceSelection(health, (subject) =>
    subject.kind === "architecture-finding"
  ));
  Object.assign(projections.find((item) => item.id === "execution-traces") ?? {}, evidenceSelection([...traceClusterIds], (subject) =>
    traceSubjectIds.has(subject.id)
  ));
  for (const item of projections) {
    if (item.id === "functional" || item.id === "user-journey" || item.id === "data") item.behavioralContracts = graph.behavioralContracts ?? [];
  }
  for (const item of projections) {
    item.subjectEvidence = subjectEvidence(item.clusterIds, clusters, (cluster) => {
      if (item.id === "system") return [
        cluster.files.some((file) => entrypoints.has(file) && isSystemEntrypoint(file, cluster)) ? "entrypoint boundary" : "",
        cluster.interactions?.some(isArchitecturalBoundaryInteraction) ? "source-observed runtime boundary" : "",
        externalBoundaryClusterIds.has(cluster.id) ? "source-observed external boundary" : "",
        systemEvidenceClusterIds.has(cluster.id) ? "source-observed public or executable boundary" : ""
      ];
      if (item.id === "functional") return [`${cluster.role ?? "mixed"} responsibility`, cluster.symbols.length ? `${cluster.symbols.length} exported symbols` : "file ownership"];
      if (item.id === "user-journey") return [uxSeeds.has(cluster.id) ? (cluster.routes?.length ? `routes: ${cluster.routes.join(", ")}` : "UI or interaction signal") : "direct user-journey collaborator", cluster.interactions?.length ? `${cluster.interactions.length} runtime interactions` : ""];
      if (item.id === "runtime") return [
        cluster.files.some((file) => entrypoints.has(file)) ? "entrypoint" : "",
        runtimeBoundaryIds.has(cluster.id) ? "detected runtime or system boundary" : "",
        directRuntimeCollaborators.has(cluster.id) ? "direct dependency of detected runtime boundary" : "",
        cluster.interactions?.length ? `${cluster.interactions.length} runtime interactions` : "runtime contract endpoint"
      ];
      if (item.id === "data") return [dataSeeds.has(cluster.id)
        ? (cluster.role === "migration" ? "migration" : clusterHasDurablePersistenceEvidence(cluster) ? "durable storage/schema signal" : "transient application-state signal")
        : hasDurableData ? "direct persistence collaborator" : "direct runtime-state collaborator"];
      if (item.id === "infrastructure") return [infrastructureSeeds.has(cluster.id) ? (cluster.boundary ? `manifest: ${cluster.boundary.manifest}` : "deployment/infrastructure signal") : "direct infrastructure collaborator"];
      if (item.id === "dependency-health") return [cluster.metrics?.cyclic ? "dependency cycle member" : "", (cluster.metrics?.centrality ?? 0) >= 0.6 ? `high centrality ${(cluster.metrics?.centrality ?? 0).toFixed(2)}` : ""];
      return [`${cluster.files.length} owned files`, cluster.symbols.length ? `${cluster.symbols.length} exported symbols` : "static dependency evidence"];
    });
  }
  evidenceGraph.projections = projections;
  return evidenceGraph;
}
