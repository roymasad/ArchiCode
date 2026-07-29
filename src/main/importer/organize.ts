import path from "node:path";
import { z } from "zod";
import { aggregateEdges, appendCatalogClusters, humanizeSegment, slugForClusterPath } from "./aggregate";
import { enrichModuleGraph } from "./insights";
import { buildObservedArchitectureEvidence } from "./architectureEvidence";
import { rankClusterSymbolRefs } from "./symbolRanking";
import { rankArchitectureInteractions, type ContentInventory } from "./inventory";
import type {
  ArchitectureLensPlan,
  CodebaseImportDetail,
  CodebaseImportLevels,
  FileDependencyGraph,
  ImportAnnotations,
  ModuleCluster,
  ModuleGraph,
  ParsedFile,
  RepoScan
} from "./types";

/**
 * The LLM proposes a *functional* hierarchy (what belongs together conceptually);
 * this module turns that proposal into a ModuleGraph whose membership, coverage,
 * and edges are enforced deterministically — the LLM can group and name, but every
 * node traces to real files/catalog items and every edge to real import statements.
 */

export const architectureNodeSchema = z.object({
  id: z.string(),
  parentId: z.string().nullable().optional(),
  title: z.string().default(""),
  type: z.string().default(""),
  description: z.string().default(""),
  techStack: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  visual: z.object({ backgroundColor: z.string().optional(), shape: z.string().optional() }).optional(),
  groupName: z.string().optional(),
  members: z.array(z.string()).default([]),
  catalogItems: z.array(z.string()).default([])
});

export const architectureLensNodeSchema = z.object({
  id: z.string().trim().min(1),
  parentId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  type: z.string().trim().min(1),
  description: z.string().trim().min(1),
  evidenceMembers: z.array(z.string().trim().min(1)).max(24).default([]),
  groupName: z.string().trim().min(1).optional(),
  contextOnly: z.boolean().optional()
});

export const architectureLensEdgeSchema = z.object({
  source: z.string().trim().min(1),
  target: z.string().trim().min(1),
  label: z.string().trim().min(1)
});

export const architectureLensPlanSchema = z.object({
  id: z.enum(["functional", "user-journey", "runtime", "data", "infrastructure", "code"]),
  nodes: z.array(architectureLensNodeSchema).max(16).default([]),
  // Confidence is deliberately not provider-authored. Every relationship in this
  // envelope is an architectural interpretation; emission assigns evidence
  // confidence from provenance instead of trusting model self-scoring.
  edges: z.array(architectureLensEdgeSchema).max(32).default([])
});

export const architectureSpecSchema = z.object({
  analysis: z.string().default(""),
  projectNode: z.object({
    title: z.string().default(""),
    description: z.string().default(""),
    techStack: z.array(z.string()).default([]),
    acceptanceCriteria: z.array(z.string()).default([]),
    visual: z.object({ backgroundColor: z.string().optional(), shape: z.string().optional() }).optional()
  }),
  architecture: z.array(architectureNodeSchema).default([]),
  lenses: z.array(architectureLensPlanSchema).max(6).default([]),
  edgeLabels: z.array(z.object({ source: z.string(), target: z.string(), label: z.string() })).default([]),
  subflowNames: z.array(z.string()).default([]),
  summary: z.string().default("")
});

export type ArchitectureSpec = z.infer<typeof architectureSpecSchema>;

function lensScope(node: ArchitectureLensPlan["nodes"][number]): string {
  return node.parentId ?? "root";
}

/**
 * Technology-neutral shape checks for the human mental model promised by each
 * lens. These never assert repository facts; they only reject plumbing-shaped
 * projections before they are presented as capabilities, journeys, data flows,
 * or infrastructure flows.
 */
export function lensPlanQualityIssues(plan: ArchitectureLensPlan): string[] {
  const issues: string[] = [];
  const types = plan.nodes.map((node) => node.type.toLowerCase());
  const grounded = plan.nodes.filter((node) => node.contextOnly || node.evidenceMembers.length > 0);
  if (plan.nodes.length < 2) issues.push("fewer than two useful nodes");
  if (grounded.length !== plan.nodes.length) issues.push("contains nodes without repository evidence");
  const nodeById = new Map(plan.nodes.map((node) => [node.id, node]));
  for (const node of plan.nodes) {
    if (!node.parentId) continue;
    if (node.parentId === node.id || !nodeById.has(node.parentId)) {
      issues.push(`node ${node.id} references an invalid drill-down parent`);
      continue;
    }
    const parent = nodeById.get(node.parentId);
    if (parent?.parentId) issues.push("drill-down hierarchy exceeds one nested level");
  }
  for (const edge of plan.edges) {
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    if (source && target && lensScope(source) !== lensScope(target)) {
      issues.push(`relationship ${edge.source} → ${edge.target} crosses perspective canvases`);
    }
  }
  if (!plan.edges.length) issues.push("contains no useful directional relationships");

  if (plan.id === "functional") {
    const capabilityCount = types.filter((type) => /capability|outcome|product/.test(type)).length;
    if (capabilityCount < Math.max(2, Math.ceil(plan.nodes.length / 2))) issues.push("is dominated by technical layers instead of product capabilities");
  }
  if (plan.id === "user-journey") {
    const actorCount = plan.nodes.filter((node) => node.contextOnly || /actor|persona|user/.test(node.type.toLowerCase())).length;
    const orderedStepCount = types.filter((type) => /trigger|step|decision|outcome|action|journey/.test(type)).length;
    const outcomeCount = types.filter((type) => type === "outcome").length;
    if (!actorCount) issues.push("has no actor or initiating context");
    if (orderedStepCount < 2) issues.push("does not contain ordered journey steps or outcomes");
    if (!outcomeCount) issues.push("has no outcome");
  }
  if (plan.id === "data") {
    const roles = new Set<string>();
    for (const type of types) {
      if (/owner|entity|record|model/.test(type)) roles.add("entity");
      if (/state|store|database|repository|ledger/.test(type)) roles.add("store");
      if (/transform|project|derive|validation/.test(type)) roles.add("transform");
      if (/migration|sync|backup|replication/.test(type)) roles.add("movement");
    }
    if (roles.size < 2) issues.push("does not distinguish data owners, stores, transformations, or movement");
  }
  if (plan.id === "infrastructure") {
    const roles = new Set<string>();
    for (const type of types) {
      if (type === "delivery-automation") {
        roles.add("delivery");
      } else if (type === "build-artifact") {
        roles.add("artifact");
      } else if (type === "deployable" || type === "hosting" || type === "managed-resource") {
        roles.add("runtime");
      } else if (type === "external-boundary") {
        roles.add("boundary");
      } else {
        if (/pipeline|workflow|build-job|deploy-job|automation/.test(type)) roles.add("delivery");
        if (/artifact|package|image|bundle/.test(type)) roles.add("artifact");
        if (/runtime|host|service|target|resource/.test(type)) roles.add("runtime");
        if (/external|boundary|managed|provider/.test(type)) roles.add("boundary");
      }
    }
    if (roles.size < 2) issues.push("does not connect delivery, artifacts, runtimes, or external boundaries");
  }
  if (plan.id === "runtime") {
    const runtimeRoles = types.filter((type) => /runtime|entry|process|event|contract|boundary|effect/.test(type)).length;
    if (runtimeRoles < Math.max(2, Math.ceil(plan.nodes.length / 2))) issues.push("is dominated by static implementation inventory instead of execution and integration roles");
  }
  if (plan.id === "code") {
    if (plan.edges.length < Math.max(2, Math.floor(plan.nodes.length / 2))) issues.push("does not explain enough collaboration between implementation responsibilities");
  }
  return issues;
}

export function sanitizedLensPlans(spec: ArchitectureSpec): ArchitectureLensPlan[] {
  const seen = new Set<string>();
  return spec.lenses.flatMap((lens) => {
    if (seen.has(lens.id) || lens.nodes.length < 2) return [];
    const nodeIds = new Set<string>();
    const nodes = lens.nodes.filter((node) => {
      if (nodeIds.has(node.id)) return false;
      nodeIds.add(node.id);
      return node.contextOnly || node.evidenceMembers.length > 0;
    });
    const retainedIds = new Set(nodes.map((node) => node.id));
    if (nodes.length < 2) return [];
    const plan = {
      ...lens,
      nodes,
      edges: lens.edges.filter((edge) => edge.source !== edge.target && retainedIds.has(edge.source) && retainedIds.has(edge.target))
    } as ArchitectureLensPlan;
    if (lensPlanQualityIssues(plan).length) return [];
    seen.add(lens.id);
    return [plan];
  });
}

type WorkNode = {
  id: string;
  parentId: string | null;
  spec: z.infer<typeof architectureNodeSchema>;
  ownedFiles: string[];
  catalogClaims: string[];
  children: WorkNode[];
  tier: number;
};

const SCOPE_BUDGET: Record<CodebaseImportDetail, number> = { light: 10, balanced: 16, deep: 30 };

export function transformArchitecture(input: {
  spec: ArchitectureSpec;
  scan: RepoScan;
  parsed: ParsedFile[];
  fileGraph: FileDependencyGraph;
  inventory: ContentInventory;
  levels: CodebaseImportLevels;
  detail: CodebaseImportDetail;
  granularity: ModuleGraph["granularity"];
  semanticLinks?: ModuleGraph["semanticLinks"];
  /** Hierarchy-independent repository structure used as deterministic ownership evidence. */
  baselineGraph?: ModuleGraph;
}): {
  moduleGraph: ModuleGraph;
  annotations: ImportAnnotations;
  notes: string[];
  placementBasis: Record<string, "anchor" | "dependency" | "semantic" | "structure" | "proximity">;
} | null {
  const { spec, scan, parsed, fileGraph, inventory, levels, detail } = input;
  const levelCount = Number(levels);
  const notes: string[] = [];
  const allFiles = scan.files.map((file) => file.relPath);
  const fileSet = new Set(allFiles);
  const directoryPrefixes = new Set<string>();
  for (const file of allFiles) {
    let directory = path.posix.dirname(file);
    while (directory && directory !== ".") {
      directoryPrefixes.add(`${directory}/`);
      const parent = path.posix.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }

  // 1. Sanitize node ids and build the node table.
  const nodes = new Map<string, WorkNode>();
  const normalizedIdByRawId = new Map<string, string>();
  for (const nodeSpec of spec.architecture) {
    const rawId = nodeSpec.id.trim();
    const baseId = slugForClusterPath(rawId).replace(/^cluster-/, "");
    if (!baseId || normalizedIdByRawId.has(rawId) || !nodeSpec.title.trim()) continue;
    let id = baseId;
    for (let suffix = 2; nodes.has(id); suffix += 1) id = `${baseId}-${suffix}`;
    normalizedIdByRawId.set(rawId, id);
    if (id !== baseId) {
      notes.push(`Normalized colliding architecture node id "${rawId}" to "${id}".`);
    }
    nodes.set(id, { id, parentId: null, spec: nodeSpec, ownedFiles: [], catalogClaims: [], children: [], tier: 1 });
  }
  if (nodes.size < 2) return null;

  // 2. Resolve parents (unknown parent -> root), break cycles, clamp depth to levels.
  for (const node of nodes.values()) {
    const rawParentId = node.spec.parentId?.trim() ?? "";
    const normalizedParent = rawParentId
      ? normalizedIdByRawId.get(rawParentId) ?? slugForClusterPath(rawParentId).replace(/^cluster-/, "")
      : null;
    node.parentId = normalizedParent && nodes.has(normalizedParent) && normalizedParent !== node.id ? normalizedParent : null;
  }
  for (const node of nodes.values()) {
    const seen = new Set<string>([node.id]);
    let current = node.parentId;
    while (current) {
      if (seen.has(current)) {
        node.parentId = null;
        notes.push(`Broke a parent cycle at "${node.id}".`);
        break;
      }
      seen.add(current);
      current = nodes.get(current)?.parentId ?? null;
    }
  }
  const depthOf = (node: WorkNode): number => {
    let depth = 1;
    let current = node.parentId;
    while (current) {
      depth += 1;
      current = nodes.get(current)?.parentId ?? null;
    }
    return depth;
  };
  for (const node of nodes.values()) {
    while (depthOf(node) > levelCount) {
      const parent = nodes.get(node.parentId as string);
      node.parentId = parent?.parentId ?? null;
    }
  }

  // 3. Membership: exact file claims beat longer dir-prefix claims beat shorter ones.
  type Claim = { nodeId: string; prefix: string; exact: boolean };
  const claims: Claim[] = [];
  const claimKeys = new Set<string>();
  let ignoredMemberClaims = 0;
  for (const node of nodes.values()) {
    for (const member of node.spec.members) {
      const raw = member.trim();
      const clean = raw.replace(/^\.\//, "").replace(/^\/+/, "");
      let claim: Claim | null = null;
      if (raw === "." || raw === "./" || raw === "/") {
        claim = { nodeId: node.id, prefix: "", exact: false };
      } else if (fileSet.has(clean)) {
        claim = { nodeId: node.id, prefix: clean, exact: true };
      } else {
        const prefix = clean.endsWith("/") ? clean : `${clean}/`;
        if (clean && directoryPrefixes.has(prefix)) claim = { nodeId: node.id, prefix, exact: false };
      }
      if (!claim) {
        ignoredMemberClaims += 1;
        continue;
      }
      const key = `${claim.nodeId}\0${claim.exact ? "file" : "directory"}\0${claim.prefix}`;
      if (claimKeys.has(key)) continue;
      claimKeys.add(key);
      claims.push(claim);
    }
  }
  if (ignoredMemberClaims) {
    notes.push(`Ignored ${ignoredMemberClaims} architecture member claim${ignoredMemberClaims === 1 ? "" : "s"} that did not match the scanned repository.`);
  }
  const ownerByFile = new Map<string, string>();
  const placementBasis = new Map<string, "anchor" | "dependency" | "semantic" | "structure" | "proximity">();
  for (const file of allFiles) {
    let best: Claim | null = null;
    for (const claim of claims) {
      const matches = claim.exact ? claim.prefix === file : file.startsWith(claim.prefix);
      if (!matches) continue;
      if (!best || (claim.exact && !best.exact) || (claim.exact === best.exact && claim.prefix.length > best.prefix.length)) {
        best = claim;
      }
    }
    if (best) {
      ownerByFile.set(file, best.nodeId);
      placementBasis.set(file, "anchor");
    }
  }

  // Provider paths are representative anchors, not an exhaustive ownership
  // manifest. Compile every remaining file into those authored responsibilities
  // using repository-derived affinity. This is the normal ownership algorithm,
  // not a fallback or a reason to regenerate otherwise useful architecture.
  const unanchored = allFiles.filter((file) => !ownerByFile.has(file));
  if (unanchored.length) {
    const anchorsByNode = new Map<string, string[]>();
    for (const [file, owner] of ownerByFile) {
      anchorsByNode.set(owner, [...(anchorsByNode.get(owner) ?? []), file]);
    }
    if (!anchorsByNode.size) return null;

    const dependencyByFile = new Map<string, Map<string, number>>();
    const addDependency = (source: string, target: string, weight: number): void => {
      const links = dependencyByFile.get(source) ?? new Map<string, number>();
      links.set(target, (links.get(target) ?? 0) + weight);
      dependencyByFile.set(source, links);
    };
    for (const edge of fileGraph.edges) {
      const weight = edge.occurrences ?? 1;
      addDependency(edge.from, edge.to, weight);
      addDependency(edge.to, edge.from, weight);
    }
    const semanticByFile = new Map<string, Map<string, number>>();
    const addSemantic = (source: string, target: string, score: number): void => {
      const links = semanticByFile.get(source) ?? new Map<string, number>();
      links.set(target, Math.max(links.get(target) ?? 0, score));
      semanticByFile.set(source, links);
    };
    for (const link of input.semanticLinks ?? []) {
      addSemantic(link.source, link.target, link.score);
      addSemantic(link.target, link.source, link.score);
    }
    const narrowBaselineOwner = new Map<string, string>();
    const baselineClusters = [...(input.baselineGraph?.clusters ?? [])]
      .sort((left, right) => left.files.length - right.files.length || right.tier - left.tier);
    for (const cluster of baselineClusters) {
      for (const file of cluster.files) {
        if (!narrowBaselineOwner.has(file)) narrowBaselineOwner.set(file, cluster.id);
      }
    }
    const sharedDirectoryDepth = (left: string, right: string): number => {
      const leftParts = path.posix.dirname(left).split("/").filter((part) => part && part !== ".");
      const rightParts = path.posix.dirname(right).split("/").filter((part) => part && part !== ".");
      let depth = 0;
      while (depth < leftParts.length && leftParts[depth] === rightParts[depth]) depth += 1;
      return depth;
    };
    for (const file of unanchored) {
      const dependencyLinks = dependencyByFile.get(file) ?? new Map<string, number>();
      const semanticLinks = semanticByFile.get(file) ?? new Map<string, number>();
      const baselineOwner = narrowBaselineOwner.get(file);
      const ranked = [...anchorsByNode].map(([nodeId, anchors]) => {
        const dependency = anchors.reduce((sum, anchor) => sum + (dependencyLinks.get(anchor) ?? 0), 0);
        const semantic = anchors.reduce((sum, anchor) => sum + (semanticLinks.get(anchor) ?? 0), 0);
        const structure = baselineOwner
          ? anchors.filter((anchor) => narrowBaselineOwner.get(anchor) === baselineOwner).length
          : 0;
        const proximity = Math.max(0, ...anchors.map((anchor) => sharedDirectoryDepth(file, anchor)));
        const basis = dependency > 0
          ? "dependency" as const
          : semantic > 0
            ? "semantic" as const
            : structure > 0
              ? "structure" as const
              : "proximity" as const;
        return { nodeId, dependency, semantic, structure, proximity, basis };
      }).sort((left, right) =>
        right.dependency - left.dependency
        || right.semantic - left.semantic
        || right.structure - left.structure
        || right.proximity - left.proximity
        || left.nodeId.localeCompare(right.nodeId));
      const selected = ranked[0];
      if (!selected) return null;
      ownerByFile.set(file, selected.nodeId);
      placementBasis.set(file, selected.basis);
    }
    const counts = new Map<string, number>();
    for (const file of unanchored) {
      const basis = placementBasis.get(file) ?? "proximity";
      counts.set(basis, (counts.get(basis) ?? 0) + 1);
    }
    notes.push(
      `Compiled ${unanchored.length} non-anchor file${unanchored.length === 1 ? "" : "s"} into provider-authored responsibilities `
      + `using repository affinity (${[...counts].map(([basis, count]) => `${basis}: ${count}`).join(", ")}).`
    );
  }
  for (const [file, owner] of ownerByFile) nodes.get(owner)?.ownedFiles.push(file);

  // 4. Catalog item claims ("file::key" or "file::*").
  const itemsById = new Map(inventory.catalogs.flatMap((catalog) => catalog.items.map((item) => [item.id, { catalog, item }] as const)));
  const claimedItems = new Set<string>();
  for (const node of nodes.values()) {
    for (const ref of node.spec.catalogItems) {
      if (ref.endsWith("::*")) {
        const file = ref.slice(0, -3);
        for (const [id, entry] of itemsById) {
          if (entry.catalog.file === file && !claimedItems.has(id)) {
            node.catalogClaims.push(id);
            claimedItems.add(id);
          }
        }
      } else if (itemsById.has(ref) && !claimedItems.has(ref)) {
        node.catalogClaims.push(ref);
        claimedItems.add(ref);
      }
    }
  }

  // 5. Drop nodes that own nothing (reparent children), then compute tiers.
  let dropped = true;
  while (dropped) {
    dropped = false;
    for (const node of [...nodes.values()]) {
      const hasChildren = [...nodes.values()].some((candidate) => candidate.parentId === node.id);
      if (!node.ownedFiles.length && !node.catalogClaims.length && !hasChildren) {
        nodes.delete(node.id);
        dropped = true;
      }
    }
  }
  if (nodes.size < 2) return null;
  for (const node of nodes.values()) node.tier = depthOf(node);

  // 6. Scope budgets: merge the smallest siblings beyond the budget.
  const budget = SCOPE_BUDGET[detail];
  const protectedBoundaryFiles = new Set([
    ...inventory.entrypoints,
    ...inventory.interactions
      .filter((interaction) => ["http-route", "ipc-handle", "platform-host"].includes(interaction.kind) && (interaction.confidence ?? 1) >= 0.9)
      .map((interaction) => interaction.file)
  ]);
  const byParent = new Map<string | null, WorkNode[]>();
  for (const node of nodes.values()) {
    const list = byParent.get(node.parentId) ?? [];
    list.push(node);
    byParent.set(node.parentId, list);
  }
  for (const [parentId, siblings] of byParent) {
    if (siblings.length <= budget) continue;
    const retentionWeight = (node: WorkNode): number => (node.ownedFiles.some((file) => protectedBoundaryFiles.has(file)) ? 10_000 : 0)
      + node.ownedFiles.length
      + node.catalogClaims.length;
    const sorted = [...siblings].sort((a, b) => retentionWeight(b) - retentionWeight(a));
    const overflow = sorted.slice(budget - 1);
    const target = sorted[budget - 1];
    for (const node of overflow) {
      if (node === target) continue;
      target.ownedFiles.push(...node.ownedFiles);
      target.catalogClaims.push(...node.catalogClaims);
      for (const child of [...nodes.values()]) {
        if (child.parentId === node.id) child.parentId = target.id;
      }
      nodes.delete(node.id);
    }
    const parentTitle = parentId ? nodes.get(parentId)?.spec.title ?? "Scope" : "Root";
    target.spec = { ...target.spec, title: `${parentTitle} · Other`, description: "" };
    notes.push(`Merged ${overflow.length - 1} small nodes into "${target.spec.title}" to respect the ${detail} detail budget.`);
    for (const node of nodes.values()) node.tier = depthOf(node);
  }

  // 7. Build ModuleClusters with subtree file sets and derived metadata.
  const subtreeFiles = (node: WorkNode): string[] => {
    const collected = [...node.ownedFiles];
    for (const child of nodes.values()) {
      if (child.parentId === node.id) collected.push(...subtreeFiles(child));
    }
    return collected;
  };

  const languageByFile = new Map(scan.files.map((file) => [file.relPath, file.language]));
  const parsedByFile = new Map(parsed.map((file) => [file.relPath, file]));
  const sizeByFile = new Map(scan.files.map((file) => [file.relPath, file.sizeBytes]));
  const roleByFile = new Map(scan.files.map((file) => [file.relPath, file.role ?? "production"] as const));
  const fileRankFactor = (file: string): number => {
    const role = roleByFile.get(file);
    return role === "asset" ? 0.001 : role === "docs" ? 0.01 : role === "test" ? 1 : role === "config" ? 2 : 5;
  };
  const fileWeight = (file: string): number => ((parsedByFile.get(file)?.loc || 0) * 1000 + (sizeByFile.get(file) ?? 0)) * fileRankFactor(file);
  const dependencyDegree = new Map<string, number>();
  for (const edge of fileGraph.edges) {
    const weight = edge.occurrences ?? 1;
    dependencyDegree.set(edge.from, (dependencyDegree.get(edge.from) ?? 0) + weight);
    dependencyDegree.set(edge.to, (dependencyDegree.get(edge.to) ?? 0) + weight);
  }
  const entrypoints = new Set(inventory.entrypoints);
  const symbolScore = (file: string): number => (entrypoints.has(file) ? 1_000 : 0) + (dependencyDegree.get(file) ?? 0) * 10 + fileRankFactor(file);
  const routesByFile = new Map<string, string[]>();
  for (const route of inventory.routes) {
    const list = routesByFile.get(route.file) ?? [];
    list.push(route.route);
    routesByFile.set(route.file, list);
  }
  const interactionsByFile = new Map<string, NonNullable<ModuleCluster["interactions"]>>();
  for (const interaction of inventory.interactions) {
    const list = interactionsByFile.get(interaction.file) ?? [];
    list.push(interaction);
    interactionsByFile.set(interaction.file, list);
  }
  const clusters: ModuleCluster[] = [];
  const clusterIdFor = (nodeId: string): string => `cluster-${nodeId}`;
  const unitForTier = (tier: number): ModuleCluster["unit"] => (["area", "module", "component", "file"][Math.min(tier - 1, 3)] as ModuleCluster["unit"]);
  for (const node of nodes.values()) {
    const files = [...new Set(subtreeFiles(node))];
    const owned = new Set(node.ownedFiles);
    const externals = new Map<string, number>();
    for (const file of files) {
      for (const dep of fileGraph.externalsByFile.get(file) ?? []) externals.set(dep, (externals.get(dep) ?? 0) + 1);
    }
    const symbolRefs = rankClusterSymbolRefs(files, parsedByFile, (file) => symbolScore(file) + (owned.has(file) ? 10_000 : 0));
    const symbols = [...new Set(symbolRefs.map((symbol) => symbol.name))];
    clusters.push({
      id: clusterIdFor(node.id),
      path: node.ownedFiles[0] ? path.posix.dirname(node.ownedFiles[0]) : `(${node.id})`,
      title: node.spec.title,
      unit: unitForTier(node.tier),
      tier: node.tier,
      parentClusterId: node.parentId ? clusterIdFor(node.parentId) : undefined,
      files,
      ownedFiles: [...node.ownedFiles],
      loc: files.reduce((sum, file) => sum + (parsedByFile.get(file)?.loc ?? 0), 0),
      languages: [...new Set(files.map((file) => languageByFile.get(file)).filter(Boolean))] as string[],
      topFiles: [...files].sort((a, b) => fileWeight(b) - fileWeight(a)).slice(0, 5),
      externalDeps: [...externals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name]) => name),
      docTitles: files.filter((file) => /readme|architecture|contributing|changelog|docs?\//i.test(file)).slice(0, 4).map((file) => path.posix.basename(file)),
      symbols,
      symbolRefs,
      routes: [...new Set(files.flatMap((file) => routesByFile.get(file) ?? []))].slice(0, 20),
      interactions: rankArchitectureInteractions(files.flatMap((file) => interactionsByFile.get(file) ?? [])).slice(0, 30)
    });
    // Claimed catalog items become child item nodes when a deeper tier exists.
    if (node.catalogClaims.length) {
      const itemTier = Math.min(node.tier + 1, levelCount);
      const itemParent = itemTier > node.tier ? clusterIdFor(node.id) : clusters[clusters.length - 1].parentClusterId ?? clusterIdFor(node.id);
      for (const claimId of node.catalogClaims) {
        const entry = itemsById.get(claimId);
        if (!entry) continue;
        clusters.push({
          id: slugForClusterPath(`${entry.catalog.file}-item-${entry.item.key}`),
          path: `${entry.catalog.file}#${entry.item.key}`,
          title: entry.item.title,
          unit: "file",
          tier: itemTier,
          parentClusterId: itemParent,
          files: [],
          loc: 0,
          languages: [],
          topFiles: [entry.catalog.file],
          externalDeps: [],
          docTitles: [],
          symbols: [],
          catalogItem: { key: entry.item.key, title: entry.item.title, note: entry.item.note, file: entry.catalog.file }
        });
      }
    }
  }

  // If the LLM returned a shallower tree than the user asked for, deepen large leaf
  // nodes into component children deterministically — levels must never come back empty.
  deepenLeafClusters(clusters, { parsedByFile, languageByFile, roleByFile, fileGraph, fileWeight, symbolScore, entrypoints }, levelCount, detail, notes);

  // Catalogs the LLM ignored still get deterministic placement — no blindspots.
  const unplacedInventory: ContentInventory = {
    ...inventory,
    catalogs: inventory.catalogs.filter((catalog) => !catalog.items.some((item) => claimedItems.has(item.id)))
  };
  appendCatalogClusters(clusters, unplacedInventory, levelCount);

  const edges = aggregateEdges(clusters, fileGraph);

  // 8. Annotations from the spec, with edge labels kept only for derived edges.
  const derivedPairs = new Set(edges.map((edge) => `${edge.source} ${edge.target}`));
  const annotations: ImportAnnotations = {
    projectNode: {
      title: spec.projectNode.title,
      description: spec.projectNode.description,
      techStack: spec.projectNode.techStack,
      acceptanceCriteria: spec.projectNode.acceptanceCriteria,
      visual: spec.projectNode.visual
    },
    clusters: [...nodes.values()].map((node) => ({
      id: clusterIdFor(node.id),
      title: node.spec.title,
      type: node.spec.type,
      description: node.spec.description,
      techStack: node.spec.techStack,
      acceptanceCriteria: node.spec.acceptanceCriteria,
      visual: node.spec.visual,
      groupName: node.spec.groupName
    })),
    groups: buildGroups(nodes),
    edgeLabels: spec.edgeLabels
      .map((edgeLabel) => ({
        source: clusterIdFor(normalizedIdByRawId.get(edgeLabel.source.trim()) ?? slugForClusterPath(edgeLabel.source).replace(/^cluster-/, "")),
        target: clusterIdFor(normalizedIdByRawId.get(edgeLabel.target.trim()) ?? slugForClusterPath(edgeLabel.target).replace(/^cluster-/, "")),
        label: edgeLabel.label
      }))
      .filter((edgeLabel) => derivedPairs.has(`${edgeLabel.source} ${edgeLabel.target}`)),
    subflowNames: spec.subflowNames.slice(0, levelCount - 1),
    summary: spec.summary
  };
  while (annotations.subflowNames.length < levelCount - 1) {
    annotations.subflowNames.push(["Modules", "Components", "Details"][annotations.subflowNames.length] ?? "Details");
  }
  const maxTier = Math.max(1, ...clusters.map((cluster) => cluster.tier));
  annotations.subflowNames = annotations.subflowNames.slice(0, Math.max(0, maxTier - 1));

  const moduleGraph: ModuleGraph = {
    clusters,
    edges,
    levels,
    granularity: input.granularity,
    entrypoints: inventory.entrypoints,
    semanticLinks: input.semanticLinks ?? [],
    behavioralContracts: inventory.behavioralContracts ?? []
  };
  moduleGraph.architectureEvidence = buildObservedArchitectureEvidence({
    graph: moduleGraph,
    parsed,
    fileGraph,
    inventory,
    scan
  });
  return {
    moduleGraph: enrichModuleGraph(moduleGraph, scan),
    annotations,
    notes,
    placementBasis: Object.fromEntries(placementBasis)
  };
}

const CHILDREN_PER_PARENT: Record<CodebaseImportDetail, number> = { light: 4, balanced: 6, deep: 10 };
const GENERATED_CHILDREN_PER_ROOT: Record<CodebaseImportDetail, number> = { light: 16, balanced: 36, deep: 60 };
const MIN_FILES_TO_DEEPEN = 5;

/** Group files only when the repository exposes a real directory partition. */
function partitionFilesByPath(files: string[]): Array<{ key: string; files: string[] }> {
  const dirs = files.map((file) => path.posix.dirname(file));
  let prefix = dirs[0] ?? "";
  for (const dir of dirs) {
    while (prefix && dir !== prefix && !dir.startsWith(`${prefix}/`)) {
      prefix = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
    }
  }
  const groups = new Map<string, string[]>();
  const directFiles: string[] = [];
  for (const file of files) {
    const rest = prefix ? file.slice(prefix.length + 1) : file;
    const slash = rest.indexOf("/");
    if (slash === -1) {
      directFiles.push(file);
      continue;
    }
    const key = prefix ? `${prefix}/${rest.slice(0, slash)}` : rest.slice(0, slash);
    const list = groups.get(key) ?? [];
    list.push(file);
    groups.set(key, list);
  }
  const directoryPartitions = [...groups.entries()]
    .filter(([, groupFiles]) => groupFiles.length >= 2)
    .map(([key, groupFiles]) => ({ key, files: groupFiles }));
  const directPartition = directFiles.length >= 2
    ? [{ key: prefix ? `${prefix}/direct` : "direct", files: directFiles }]
    : [];
  const partitions = [...directoryPartitions, ...directPartition];
  return partitions.length >= 2 ? partitions : [];
}

/** Production structure gets the detail budget before mirrored tests, assets, and config. */
function partitionClusterFiles(
  cluster: ModuleCluster,
  roleByFile: Map<string, RepoScan["files"][number]["role"]>,
  budget: number
): Array<{ key: string; files: string[] }> {
  const production = cluster.files.filter((file) => (roleByFile.get(file) ?? "production") === "production");
  if (production.length >= 3) {
    const primary = partitionFilesByPath(production);
    if (primary.length >= 2) {
      const supporting = cluster.files.filter((file) => !production.includes(file));
      if (supporting.length && primary.length < budget) {
        primary.push({ key: `${cluster.path}/verification-support`, files: supporting });
      }
      return primary;
    }
  }
  return partitionFilesByPath(cluster.files);
}

function deepenLeafClusters(
  clusters: ModuleCluster[],
  meta: {
    parsedByFile: Map<string, ParsedFile>;
    languageByFile: Map<string, ModuleCluster["languages"][number] | null>;
    roleByFile: Map<string, RepoScan["files"][number]["role"]>;
    fileGraph: FileDependencyGraph;
    fileWeight: (file: string) => number;
    symbolScore: (file: string) => number;
    entrypoints: Set<string>;
  },
  levelCount: number,
  detail: CodebaseImportDetail,
  notes: string[]
): void {
  const budget = CHILDREN_PER_PARENT[detail];
  const generatedByRoot = new Map<string, number>();
  const clusterById = (): Map<string, ModuleCluster> => new Map(clusters.map((cluster) => [cluster.id, cluster]));
  const rootFor = (cluster: ModuleCluster): ModuleCluster => {
    const byId = clusterById();
    let current = cluster;
    while (current.parentClusterId && byId.has(current.parentClusterId)) current = byId.get(current.parentClusterId) as ModuleCluster;
    return current;
  };
  const internalWeight = (cluster: ModuleCluster): number => meta.fileGraph.edges
    .filter((edge) => cluster.files.includes(edge.from) && cluster.files.includes(edge.to))
    .reduce((sum, edge) => sum + (edge.occurrences ?? 1), 0);
  let deepened = 0;
  let frontier = [...clusters];
  while (frontier.length) {
    frontier.sort((left, right) =>
      (right.files.filter((file) => (meta.roleByFile.get(file) ?? "production") === "production").length * 20 + internalWeight(right))
      - (left.files.filter((file) => (meta.roleByFile.get(file) ?? "production") === "production").length * 20 + internalWeight(left))
    );
    const next: ModuleCluster[] = [];
    for (const cluster of frontier) {
      if (cluster.tier >= levelCount || cluster.files.length < MIN_FILES_TO_DEEPEN) continue;
      if (clusters.some((candidate) => candidate.parentClusterId === cluster.id)) continue;
      const productionCount = cluster.files.filter((file) => {
        const role = meta.roleByFile.get(file) ?? "production";
        return role === "production" || role === "migration";
      }).length;
      // Config/docs/asset-only clusters (dotfiles, legal pages, media) stay a single node:
      // exploding them into per-file children adds noise, not architecture.
      if (!productionCount) continue;
      const root = rootFor(cluster);
      const vendorBoundary = /^(packages|vendor|third[_-]?party)(\/|$)/i.test(root.path);
      const rootBudget = vendorBoundary ? Math.max(4, Math.floor(GENERATED_CHILDREN_PER_ROOT[detail] / 2)) : GENERATED_CHILDREN_PER_ROOT[detail];
      const remainingRootBudget = rootBudget - (generatedByRoot.get(root.id) ?? 0);
      // Substantial product features always get at least a minimal split, even when the
      // root budget ran out — a flat headline feature confuses more than a few extra nodes.
      const guaranteedMinimalSplit = !vendorBoundary && productionCount >= MIN_FILES_TO_DEEPEN;
      if (remainingRootBudget < 3 && !guaranteedMinimalSplit) continue;
      let partitions = partitionClusterFiles(cluster, meta.roleByFile, budget);
      if (partitions.length < 2) continue;
      const architecturalPriority = (partition: { files: string[] }): number => {
        const scores = partition.files.map((file) => meta.symbolScore(file));
        return (partition.files.some((file) => meta.entrypoints.has(file)) ? 1_000_000 : 0)
          + (scores.length ? Math.max(...scores) * 1_000 : 0)
          + scores.reduce((sum, score) => sum + score, 0)
          + Math.min(100, partition.files.length);
      };
      partitions.sort((a, b) => architecturalPriority(b) - architecturalPriority(a) || a.key.localeCompare(b.key));
      const effectiveBudget = Math.max(Math.min(budget, remainingRootBudget), guaranteedMinimalSplit ? 3 : 0);
      if (partitions.length > effectiveBudget) {
        // Keep overflow owned by the honest parent instead of manufacturing an
        // opaque "Other" drill-down merely to satisfy the visual budget.
        partitions = partitions.slice(0, effectiveBudget);
      }
      for (const partition of partitions) {
        const isSingleFile = partition.files.length === 1 && partition.key === partition.files[0];
        const symbolRefs = rankClusterSymbolRefs(partition.files, meta.parsedByFile, meta.symbolScore);
        const child: ModuleCluster = {
          id: uniqueClusterId(clusters, slugForClusterPath(partition.key)),
          path: partition.key,
          title: humanizeSegment(partition.key.split("/").pop() ?? partition.key),
          unit: isSingleFile ? "file" : "component",
          tier: cluster.tier + 1,
          parentClusterId: cluster.id,
          files: partition.files,
          loc: partition.files.reduce((sum, file) => sum + (meta.parsedByFile.get(file)?.loc ?? 0), 0),
          languages: [...new Set(partition.files.map((file) => meta.languageByFile.get(file)).filter(Boolean))] as string[],
          topFiles: [...partition.files].sort((a, b) => meta.fileWeight(b) - meta.fileWeight(a)).slice(0, 5),
          externalDeps: [],
          docTitles: [],
          symbols: [...new Set(symbolRefs.map((symbol) => symbol.name))],
          symbolRefs
        };
        clusters.push(child);
        next.push(child);
        deepened += 1;
      }
      generatedByRoot.set(root.id, (generatedByRoot.get(root.id) ?? 0) + partitions.length);
    }
    frontier = next;
  }
  if (deepened) notes.push(`Added ${deepened} component node${deepened === 1 ? "" : "s"} beneath large areas the architecture left flat.`);
}

function uniqueClusterId(clusters: ModuleCluster[], candidate: string): string {
  if (!clusters.some((cluster) => cluster.id === candidate)) return candidate;
  let suffix = 2;
  while (clusters.some((cluster) => cluster.id === `${candidate}-${suffix}`)) suffix += 1;
  return `${candidate}-${suffix}`;
}

function buildGroups(nodes: Map<string, WorkNode>): ImportAnnotations["groups"] {
  const groups = new Map<string, { name: string; memberClusterIds: string[]; tier: number }>();
  for (const node of nodes.values()) {
    const name = node.spec.groupName?.trim();
    if (!name) continue;
    const existing = groups.get(name);
    if (existing) {
      if (existing.tier === node.tier) existing.memberClusterIds.push(`cluster-${node.id}`);
      continue;
    }
    groups.set(name, { name, memberClusterIds: [`cluster-${node.id}`], tier: node.tier });
  }
  return [...groups.values()]
    .filter((group) => group.memberClusterIds.length >= 2)
    .map(({ name, memberClusterIds }) => ({ name, memberClusterIds }));
}
