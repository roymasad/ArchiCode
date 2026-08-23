import { nodeVisualShapeSchema, type CodebaseMappingGranularity } from "../../shared/schema";
import pLimit from "p-limit";
import { humanizeSegment, slugForClusterPath } from "./aggregate";
import { architectureLensEdgeSchema, architectureLensNodeSchema, architectureLensPlanSchema, architectureNodeSchema, architectureSpecSchema, lensPlanQualityIssues, sanitizedLensPlans, transformArchitecture, type ArchitectureSpec } from "./organize";
import { normalizedProviderLensNodeType, type LensCompilationDiagnostics } from "./lensFlows";
import type { ContentInventory } from "./inventory";
import { perspectiveContractLines, perspectiveKindForLens } from "./perspectiveContracts";
import {
  CodebaseImportCancelledError,
  type CodebaseImportDetail,
  CodebaseImportInput,
  CodebaseImportProviderCallOptions,
  CodebaseImportLevels,
  FileDependencyGraph,
  ArchitectureLensPlan,
  ImportAnnotationCluster,
  ImportAnnotations,
  ModuleGraph,
  ParsedFile,
  RepoScan
} from "./types";
import {
  ARCHICODE_CANONICAL_IMPORT_OUTPUT_SCHEMA,
  ARCHICODE_EDGE_LABELS_OUTPUT_SCHEMA,
  ARCHICODE_HIERARCHY_OUTPUT_SCHEMA,
  ARCHICODE_IMPORT_OUTPUT_SCHEMA,
  architectureLensOutputSchema
} from "./structuredOutput";
import { PROVIDER_SEMANTIC_LENS_IDS } from "./semanticRoles";

type MapperInput = {
  projectRoot: string;
  moduleGraph: ModuleGraph;
  scan: RepoScan;
  parsed: ParsedFile[];
  fileGraph: FileDependencyGraph;
  inventory: ContentInventory;
  levels: CodebaseImportLevels;
  detail: CodebaseImportDetail;
  granularity: CodebaseMappingGranularity;
  codebaseHints: string[];
  provider?: CodebaseImportInput["provider"];
  callProvider: (prompt: string, options?: CodebaseImportProviderCallOptions) => Promise<string>;
  onProgress?: (label: string, detail?: string) => void;
};

export type ImportArchitectureValidationDiagnostics = {
  attempts: number;
  stageAttempts?: {
    hierarchy: number;
    lenses: Partial<Record<ArchitectureLensPlan["id"], number>>;
  };
  rejectedAttempts?: Array<{
    stage: "hierarchy" | ArchitectureLensPlan["id"];
    attempt: number;
    issues: string[];
  }>;
  architectureNodesRetained: number;
  architectureNodesDropped: number;
  lensIdsRetained: ArchitectureLensPlan["id"][];
  missingLensIds: ArchitectureLensPlan["id"][];
  lensNodesDropped: number;
  lensEdgesDropped: number;
  invalidOptionalFieldsIgnored: number;
  providerConfidenceFieldsIgnored: number;
  canonicalRefinements?: string[];
  omittedLensIds?: Array<{
    id: ArchitectureLensPlan["id"];
    status: "not-applicable" | "uncertain";
    reason: string;
    evidenceMembers: string[];
  }>;
  evidenceBudget?: ImportEvidenceBudgetDiagnostics;
  issues: string[];
};

/** Legacy values remain readable in persisted reports; new imports only emit complete. */
export type ArchitectureSynthesisStatus = "complete" | "recovered" | "topology-fallback";

type MapperResult = {
  annotations: ImportAnnotations | null;
  analysis: string;
  lensPlans?: ArchitectureLensPlan[];
  synthesisStatus: ArchitectureSynthesisStatus;
  /** Present when the LLM successfully organized a functional hierarchy; replaces the folder-based graph. */
  organizedGraph?: ModuleGraph;
  allowHierarchicalRefinement?: boolean;
  diagnostics?: ImportArchitectureValidationDiagnostics;
};

const ARCHITECTURE_TRANSPORT_ATTEMPTS = 4;
const ARCHITECTURE_CONTENT_ATTEMPTS = 2;

class ArchitectureProviderTransportExhaustedError extends Error {
  constructor(
    message: string,
    readonly attempts: number
  ) {
    super(message);
    this.name = "ArchitectureProviderTransportExhaustedError";
  }
}

async function callArchitectureProviderWithTransportRetry(input: {
  callProvider: MapperInput["callProvider"];
  prompt: string;
  stableContext: string;
  stage: string;
  onProgress?: MapperInput["onProgress"];
  options?: Omit<CodebaseImportProviderCallOptions, "stableContext">;
}): Promise<{ raw: string; attempts: number }> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= ARCHITECTURE_TRANSPORT_ATTEMPTS; attempt += 1) {
    try {
      return {
        raw: await input.callProvider(input.prompt, {
          ...input.options,
          stableContext: input.stableContext
        }),
        attempts: attempt
      };
    } catch (error) {
      if (error instanceof CodebaseImportCancelledError) throw error;
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < ARCHITECTURE_TRANSPORT_ATTEMPTS) {
        input.onProgress?.(
          `Retrying ${input.stage} connection (${attempt}/3)`,
          `${lastError.message} Retrying the identical full-quality request.`
        );
      }
    }
  }
  throw new ArchitectureProviderTransportExhaustedError(
    `${input.stage} provider call failed after ${ARCHITECTURE_TRANSPORT_ATTEMPTS} transport attempts. ${lastError?.message ?? "No response was returned."}`,
    ARCHITECTURE_TRANSPORT_ATTEMPTS
  );
}

const MAX_ATOM_FILES = 800;
const DEFAULT_IMPORT_CONTEXT_WINDOW_TOKENS = 128_000;
const DEFAULT_IMPORT_MAX_OUTPUT_TOKENS = 48_000;
const MIN_IMPORT_PROMPT_RESERVE_TOKENS = 12_000;
const EVIDENCE_CONTEXT_SAFETY_FACTOR = 0.9;
const CONSERVATIVE_CODE_CHARS_PER_TOKEN = 3;

export type ImportEvidenceBudgetDiagnostics = {
  contextWindowTokens: number;
  contextWindowSource: "configured" | "detected-model" | "detected-provider" | "known-model" | "default";
  maxOutputTokens: number;
  promptReserveTokens: number;
  evidenceTokenBudget: number;
  evidenceCharacterBudget: number;
  fullEvidenceCharacters: number;
  selectedEvidenceCharacters: number;
  constrained: boolean;
  selectionStrategy: "architecture-value-tiers-v1";
  priorityCoverage: {
    core: number;
    grounding: number;
    supplemental: number;
  };
  priorityItems: Record<"core" | "grounding" | "supplemental", {
    selected: number;
    total: number;
  }>;
  redundantItemsRemoved: number;
};

export function computeImportEvidenceBudget(provider?: CodebaseImportInput["provider"]): Omit<
  ImportEvidenceBudgetDiagnostics,
  "fullEvidenceCharacters" | "selectedEvidenceCharacters" | "constrained" | "selectionStrategy" | "priorityCoverage" | "priorityItems" | "redundantItemsRemoved"
> {
  const contextWindowTokens = Math.max(1, Math.floor(provider?.contextWindowTokens ?? DEFAULT_IMPORT_CONTEXT_WINDOW_TOKENS));
  const maxOutputTokens = Math.max(1, Math.floor(provider?.effectiveMaxOutputTokens ?? DEFAULT_IMPORT_MAX_OUTPUT_TOKENS));
  const promptReserveTokens = Math.max(MIN_IMPORT_PROMPT_RESERVE_TOKENS, Math.ceil(contextWindowTokens * 0.05));
  const rawEvidenceTokens = contextWindowTokens - maxOutputTokens - promptReserveTokens;
  const evidenceTokenBudget = Math.floor(Math.max(0, rawEvidenceTokens) * EVIDENCE_CONTEXT_SAFETY_FACTOR);
  return {
    contextWindowTokens,
    contextWindowSource: provider?.contextWindowSource ?? (provider?.contextWindowTokens ? "configured" : "default"),
    maxOutputTokens,
    promptReserveTokens,
    evidenceTokenBudget,
    evidenceCharacterBudget: evidenceTokenBudget * CONSERVATIVE_CODE_CHARS_PER_TOKEN
  };
}

const EVIDENCE_ARRAY_FLOORS: Record<string, number> = {
  files: 48,
  structuralFallbackFiles: 0,
  otherFiles: 0,
  directoryImportEdges: 32,
  catalogs: 2,
  items: 2,
  routes: 12,
  interactions: 16,
  entrypoints: 8,
  dependencyInsights: 8,
  subjects: 16,
  relationships: 24,
  architectureLenses: 4,
  candidatePaths: 8,
  semanticRelationships: 0,
  architectureCandidates: 48,
  architectureDocuments: 0,
  behavioralEvidenceHotspots: 8,
  behavioralContracts: 8,
  folderGroupingHint: 0,
  evidence: 2,
  topFiles: 2,
  symbols: 2,
  sym: 2,
  semantic: 0
};

type EvidencePriority = "core" | "grounding" | "supplemental";
type EvidencePriorityCoverage = Record<EvidencePriority, number>;

const CORE_EVIDENCE_KEYS = new Set([
  "files",
  "directoryImportEdges",
  "routes",
  "interactions",
  "entrypoints",
  "dependencyInsights",
  "subjects",
  "relationships",
  "architectureLenses",
  "candidatePaths",
  "architectureCandidates"
]);

const SUPPLEMENTAL_EVIDENCE_KEYS = new Set([
  "structuralFallbackFiles",
  "otherFiles",
  "semanticRelationships",
  "architectureDocuments",
  "folderGroupingHint",
  "semantic",
  "excerpt",
  "content",
  "text"
]);

function evidencePriority(propertyName: string): EvidencePriority {
  if (CORE_EVIDENCE_KEYS.has(propertyName)) return "core";
  if (SUPPLEMENTAL_EVIDENCE_KEYS.has(propertyName)) return "supplemental";
  return "grounding";
}

function deduplicatedEvidence(value: unknown): { value: unknown; removed: number } {
  if (Array.isArray(value)) {
    let removed = 0;
    const seen = new Set<string>();
    const items: unknown[] = [];
    for (const item of value) {
      const nested = deduplicatedEvidence(item);
      removed += nested.removed;
      const serialized = JSON.stringify(nested.value) ?? String(nested.value);
      if (seen.has(serialized)) {
        removed += 1;
        continue;
      }
      seen.add(serialized);
      items.push(nested.value);
    }
    return { value: items, removed };
  }
  if (value && typeof value === "object") {
    let removed = 0;
    const entries = Object.entries(value).map(([key, item]) => {
      const nested = deduplicatedEvidence(item);
      removed += nested.removed;
      return [key, nested.value] as const;
    });
    return { value: Object.fromEntries(entries), removed };
  }
  return { value, removed: 0 };
}

function evidenceAtPriorityCoverage(
  value: unknown,
  coverage: EvidencePriorityCoverage,
  propertyName = ""
): unknown {
  const priority = evidencePriority(propertyName);
  const scale = coverage[priority];
  if (Array.isArray(value)) {
    const floor = Math.min(value.length, EVIDENCE_ARRAY_FLOORS[propertyName] ?? 0);
    const count = scale >= 1
      ? value.length
      : Math.min(value.length, Math.max(floor, Math.ceil(value.length * scale)));
    return value.slice(0, count).map((item) => evidenceAtPriorityCoverage(item, coverage, propertyName));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, evidenceAtPriorityCoverage(item, coverage, key)]));
  }
  if (
    typeof value === "string"
    && value.length > 4_000
    && /^(excerpt|note|text|description|content)$/i.test(propertyName)
    && scale < 1
  ) {
    return value.slice(0, Math.max(1_000, Math.ceil(value.length * scale)));
  }
  return value;
}

function roundedPriorityCoverage(coverage: EvidencePriorityCoverage): EvidencePriorityCoverage {
  return {
    core: Number(coverage.core.toFixed(4)),
    grounding: Number(coverage.grounding.toFixed(4)),
    supplemental: Number(coverage.supplemental.toFixed(4))
  };
}

type EvidencePriorityItemCounts = Record<EvidencePriority, number>;

function evidencePriorityItemCounts(
  value: unknown,
  propertyName = "",
  counts: EvidencePriorityItemCounts = { core: 0, grounding: 0, supplemental: 0 }
): EvidencePriorityItemCounts {
  if (Array.isArray(value)) {
    counts[evidencePriority(propertyName)] += value.length;
    for (const item of value) evidencePriorityItemCounts(item, propertyName, counts);
    return counts;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) evidencePriorityItemCounts(item, key, counts);
  }
  return counts;
}

type SelectedEvidenceSerialization = {
  json: string;
  priorityCoverage: EvidencePriorityCoverage;
  priorityItems: ImportEvidenceBudgetDiagnostics["priorityItems"];
};

function selectedEvidenceJson(
  groundTruth: Record<string, unknown>,
  coverage: EvidencePriorityCoverage,
  fullItemCounts: EvidencePriorityItemCounts,
  redundantItemsRemoved: number,
  constrained: boolean
): SelectedEvidenceSerialization {
  const selected = evidenceAtPriorityCoverage(groundTruth, coverage) as Record<string, unknown>;
  const selectedItemCounts = evidencePriorityItemCounts(selected);
  const priorityCoverage = roundedPriorityCoverage({
    core: fullItemCounts.core ? selectedItemCounts.core / fullItemCounts.core : 1,
    grounding: fullItemCounts.grounding ? selectedItemCounts.grounding / fullItemCounts.grounding : 1,
    supplemental: fullItemCounts.supplemental ? selectedItemCounts.supplemental / fullItemCounts.supplemental : 1
  });
  const priorityItems = {
    core: { selected: selectedItemCounts.core, total: fullItemCounts.core },
    grounding: { selected: selectedItemCounts.grounding, total: fullItemCounts.grounding },
    supplemental: { selected: selectedItemCounts.supplemental, total: fullItemCounts.supplemental }
  };
  return {
    json: JSON.stringify({
      ...selected,
      evidenceSelection: {
        contextConstrained: constrained,
        strategy: "architecture-value-tiers-v1",
        priorityCoverage,
        priorityItems,
        redundantItemsRemoved
      }
    }),
    priorityCoverage,
    priorityItems
  };
}

export function fitImportEvidenceToBudget(
  groundTruth: Record<string, unknown>,
  provider?: CodebaseImportInput["provider"]
): { json: string; diagnostics: ImportEvidenceBudgetDiagnostics } {
  const budget = computeImportEvidenceBudget(provider);
  const deduplicated = deduplicatedEvidence(groundTruth);
  const normalizedGroundTruth = deduplicated.value as Record<string, unknown>;
  const fullItemCounts = evidencePriorityItemCounts(normalizedGroundTruth);
  const fullCoverage: EvidencePriorityCoverage = { core: 1, grounding: 1, supplemental: 1 };
  const fullSelection = selectedEvidenceJson(normalizedGroundTruth, fullCoverage, fullItemCounts, deduplicated.removed, false);
  if (fullSelection.json.length <= budget.evidenceCharacterBudget) {
    return {
      json: fullSelection.json,
      diagnostics: {
        ...budget,
        fullEvidenceCharacters: fullSelection.json.length,
        selectedEvidenceCharacters: fullSelection.json.length,
        constrained: false,
        selectionStrategy: "architecture-value-tiers-v1",
        priorityCoverage: fullSelection.priorityCoverage,
        priorityItems: fullSelection.priorityItems,
        redundantItemsRemoved: deduplicated.removed
      }
    };
  }

  const coverage: EvidencePriorityCoverage = { core: 0, grounding: 0, supplemental: 0 };
  const minimumSelection = selectedEvidenceJson(normalizedGroundTruth, coverage, fullItemCounts, deduplicated.removed, true);
  if (minimumSelection.json.length > budget.evidenceCharacterBudget) {
    throw new Error(
      `The selected model context cannot fit the minimum architecture evidence set `
      + `(${minimumSelection.json.length.toLocaleString()} required characters, ${budget.evidenceCharacterBudget.toLocaleString()} available). `
      + "Choose a model with a larger context window or reduce the repository scope. No graph was generated."
    );
  }

  let selected = minimumSelection;
  for (const priority of ["core", "grounding", "supplemental"] as const) {
    const fullPriorityCoverage = { ...coverage, [priority]: 1 };
    const fullPrioritySelection = selectedEvidenceJson(normalizedGroundTruth, fullPriorityCoverage, fullItemCounts, deduplicated.removed, true);
    if (fullPrioritySelection.json.length <= budget.evidenceCharacterBudget) {
      coverage[priority] = 1;
      selected = fullPrioritySelection;
      continue;
    }
    let low = 0;
    let high = 1;
    for (let iteration = 0; iteration < 24; iteration += 1) {
      const scale = (low + high) / 2;
      const candidateCoverage = { ...coverage, [priority]: scale };
      const candidate = selectedEvidenceJson(normalizedGroundTruth, candidateCoverage, fullItemCounts, deduplicated.removed, true);
      if (candidate.json.length <= budget.evidenceCharacterBudget) {
        low = scale;
        selected = candidate;
      } else {
        high = scale;
      }
    }
    coverage[priority] = low;
    break;
  }
  return {
    json: selected.json,
    diagnostics: {
      ...budget,
      fullEvidenceCharacters: fullSelection.json.length,
      selectedEvidenceCharacters: selected.json.length,
      constrained: true,
      selectionStrategy: "architecture-value-tiers-v1",
      priorityCoverage: selected.priorityCoverage,
      priorityItems: selected.priorityItems,
      redundantItemsRemoved: deduplicated.removed
    }
  };
}

const GRANULARITY_PITCH: Record<CodebaseMappingGranularity, string> = {
  system: "big-picture systems: describe business purpose and system boundaries, not code details",
  module: "modules and packages: describe each module's responsibility and its role in the product",
  component: "components inside modules: describe concrete responsibilities, key abstractions, and collaborators",
  file: "individual files: describe what each file implements and why it exists"
};

function groundTruthContext(input: MapperInput): { json: string; diagnostics: ImportEvidenceBudgetDiagnostics } {
  const codeFiles = input.parsed.filter((file) => !file.parseError);
  const parsedPaths = new Set(input.parsed.map((file) => file.relPath));
  const scanByPath = new Map(input.scan.files.map((file) => [file.relPath, file]));
  const degree = new Map<string, number>();
  for (const edge of input.fileGraph.edges) {
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + (edge.occurrences ?? 1));
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + (edge.occurrences ?? 1));
  }
  const entrypoints = new Set(input.inventory.entrypoints);
  const rankedCodeFiles = [...codeFiles].sort((a, b) => {
    const score = (file: ParsedFile): number => (degree.get(file.relPath) ?? 0) + (entrypoints.has(file.relPath) ? 100 : 0) + (scanByPath.get(file.relPath)?.role === "production" ? 10 : 0);
    return score(b) - score(a) || b.loc - a.loc;
  });
  const atoms = rankedCodeFiles.slice(0, MAX_ATOM_FILES).map((file) => ({
    p: file.relPath,
    loc: file.loc,
    role: scanByPath.get(file.relPath)?.role,
    sym: file.symbols.slice(0, 8),
    semantic: (file.semanticSymbols ?? []).slice(0, 12).map((symbol) => ({ name: symbol.name, kind: symbol.kind, parent: symbol.parentName }))
  }));
  const otherFiles = input.scan.files.filter((file) => !(file.detectedLanguage ?? file.language)).map((file) => file.relPath);
  const structuralFallbackFiles = input.scan.files
    .filter((file) => file.detectedLanguage && !parsedPaths.has(file.relPath))
    .slice(0, MAX_ATOM_FILES)
    .map((file) => ({ p: file.relPath, language: file.detectedLanguage, role: file.role, bytes: file.sizeBytes }));
  const dirEdges = [...input.moduleGraph.edges].sort((a, b) => (b.occurrences ?? b.importCount) - (a.occurrences ?? a.importCount)).slice(0, 160).map((edge) => ({
    from: input.moduleGraph.clusters.find((cluster) => cluster.id === edge.source)?.path ?? edge.source,
    to: input.moduleGraph.clusters.find((cluster) => cluster.id === edge.target)?.path ?? edge.target,
    imports: edge.importCount,
    occurrences: edge.occurrences,
    kinds: edge.kinds,
    relations: edge.relationKinds,
    importedNames: edge.importedNames,
    evidence: edge.evidence?.slice(0, 4)
  }));
  const groundTruth = {
    files: atoms,
    filesTruncated: codeFiles.length > atoms.length,
    structuralFallbackFiles,
    structuralFallbackTruncated: (input.scan.stats.structuralFallbackFiles ?? 0) > structuralFallbackFiles.length,
    fileCount: input.scan.stats.totalFiles,
    // Keep the complete inventory here. The model-aware evidence selector below
    // trims by architectural priority only when the selected context requires
    // it; a fixed count silently hid files even in large-context models.
    otherFiles,
    directoryImportEdges: dirEdges,
    catalogs: input.inventory.catalogs.map((catalog) => ({
      file: catalog.file,
      itemRefFormat: `${catalog.file}::<key> or ${catalog.file}::*`,
      items: catalog.items.map((item) => ({ key: item.key, title: item.title, note: item.note }))
    })),
    routes: input.inventory.routes,
    interactions: input.inventory.interactions,
    entrypoints: input.inventory.entrypoints,
    dependencyInsights: input.moduleGraph.insights,
    architectureEvidence: {
      subjects: (input.moduleGraph.architectureEvidence?.subjects ?? []).slice(0, 80),
      relationships: (input.moduleGraph.architectureEvidence?.relationships ?? []).slice(0, 160)
    },
    architectureLenses: (input.moduleGraph.projections ?? []).map((projection) => ({
      id: projection.id,
      title: projection.title,
      question: projection.question,
      confidence: projection.confidence,
      evidenceBasis: projection.evidenceBasis,
      candidatePaths: projection.clusterIds
        .map((clusterId) => input.moduleGraph.clusters.find((cluster) => cluster.id === clusterId)?.path)
        .filter(Boolean)
        .slice(0, 40)
    })),
    semanticRelationships: (input.moduleGraph.semanticLinks ?? []).slice(0, 160),
    architectureCandidates: input.moduleGraph.clusters.map((cluster) => ({
      id: cluster.id,
      path: cluster.path,
      level: cluster.tier,
      role: cluster.role,
      boundary: cluster.boundary,
      community: cluster.communityId,
      centrality: cluster.metrics?.centrality,
      entrypointReachable: cluster.metrics?.entrypointReachable,
      routes: cluster.routes,
      interactions: cluster.interactions,
      topFiles: cluster.topFiles,
      symbols: cluster.symbols
    })),
    architectureDocuments: input.inventory.architectureDocuments ?? [],
    behavioralEvidenceHotspots: input.inventory.evidenceHotspots ?? [],
    behavioralContracts: input.inventory.behavioralContracts ?? [],
    folderGroupingHint: input.moduleGraph.clusters
      .filter((cluster) => !cluster.catalogItem && !cluster.catalogRef)
      .map((cluster) => ({ path: cluster.path, level: cluster.tier, fileCount: cluster.files.length }))
  };
  return fitImportEvidenceToBudget(groundTruth, input.provider);
}

function organizePrompt(input: MapperInput, canonicalOnly = false): string {
  const totalLevels = Number(input.levels);
  return [
    "You are the architect for a visual map of an existing repository. Deterministic analysis already extracted the ground truth below: every code file (with its exported symbols), real import relationships between directories, detected catalogs/registries with their items, and entrypoints.",
    "Design an ENGINEERING ARCHITECTURE ATLAS of this product as a hierarchy of named nodes. Group by what things do and mean — systems, product capabilities, user journeys, runtime/integration paths, data ownership, infrastructure, modules, and components — not by mirroring folder nesting. The folder grouping is provided only as a hint.",
    "The importer will persist one evidence-backed code-structure hierarchy plus separate first-class perspective flows for the supplied architectureLenses. Every repeated code subject in those flows is joined back to the same canonical evidence identity. Your job is to organize and name the evidence subjects well enough that each derived flow is useful; do not duplicate subjects inside this hierarchy or pretend every repository contains every kind of flow.",
    "",
    "Hard rules:",
    `- The hierarchy is at most ${totalLevels} level${totalLevels === 1 ? "" : "s"} deep (root nodes have parentId null).`,
    "- Every node provides 3–10 representative repository anchors via \"members\": directory prefixes ending in \"/\" and/or exact file paths. Anchors ground the responsibility; deterministic repository affinity assigns the remaining files. Do not enumerate the whole repository.",
    "- Do NOT invent files, directories, or dependencies. Edges between nodes are derived automatically from real import statements of the files you assign; you cannot create edges.",
    "- semanticRelationships are meaning-based discovery hints only. Use them to notice possible functional affinity, but never let them override file membership, exported symbols, real imports, routes, entrypoints, or dependency insights, and never treat them as proof of a dependency.",
    "- architectureEvidence contains normalized source-observed public interfaces, runtime entrypoints, external systems, datastores/message channels, and dependency findings. Use it to distinguish lenses by the question they answer. A manifest or SDK import proves code usage, not live deployment or ownership.",
    "- Make root subjects read as system/deployable boundaries, then organize coherent responsibility drill-downs. The importer derives independent product/UX, runtime/integration, data, infrastructure, module/component, and dependency-health flows from the same subjects. Never manufacture a cloud, database, UX, or runtime subject merely to fill a category.",
    "- Canonical boundary integrity: never combine code that executes in different processes/trust zones or combines an external-facing server/worker/IPC boundary with browser/mobile UI state merely because it shares a package, feature, or request path. Give independently deployable/runtime responsibilities separate canonical subjects; keep shared utilities beneath the boundary that owns them.",
    "- Each parent with children must open into a coherent engineering question, not a miscellaneous folder dump. Its children should collectively explain a capability, deployable boundary, or implementation decomposition; cross-cutting request paths and data lifecycles will be assembled as separate perspective flows.",
    "- Catalog items are real product content: place them with \"catalogItems\" refs (\"<file>::*\" for all of a catalog's items, or individual \"<file>::<key>\" refs) under the node that owns that content. Give catalog-owning nodes meaningful names.",
    `- Write at the level of ${GRANULARITY_PITCH[input.granularity]}.`,
    "- The \"description\" field is the node's source of truth for coding agents. Scale its depth to the complexity of what the node covers. For complex nodes write 3-8 sentences packed with anchored facts from the ground truth — concrete file paths, exported symbols, responsibilities, data flow, invariants, and how it collaborates with its neighbors. Distinguish direct observations (files, symbols, routes, imports, runtime contracts) from architectural interpretation; do not present inferred intent as proven behavior. Simple nodes can stay at 1-2 sentences. Never pad with generic filler and never use vague briefing language (\"such as\", \"etc\", \"various\", \"and more\").",
    "- acceptanceCriteria: include only concrete, source-specific checks that would catch a real behavioral or structural regression. Return [] when the evidence supports only generic statements such as keeping responsibilities represented, relationships visible, or future changes aligned. techStack: real technologies visible in that node's files.",
    `- visual.shape ∈ {${nodeVisualShapeSchema.options.join(", ")}}; use shape semantics (database = data/storage, document = docs/content, hexagon = services/entrypoints, note = catalogs). visual.backgroundColor is #RRGGBB; encode functional domains with consistent colors.`,
    "- groupName: optional visual grouping label shared by related sibling nodes.",
    "- Nested nodes become drill-down detail flows automatically: a parent node with children can be opened to reveal them. Every detail flow should tell a useful engineering story at that zoom (responsibilities and their meaningful relationships), while simple nodes stay flat.",
    "- Co-design before committing: mentally walk the main entrypoints through their runtime collaborators and verify that the proposed hierarchy gives Product, Journey, Data, Runtime, and Infrastructure lenses meaningful anchors. Do not finalize a hierarchy whose broad buckets erase the execution path or force a lens into disconnected file inventory.",
    "- Zoom coherence: a child's title must never restate its parent's (no \"Progress & Export\" parent containing \"Progress & Export Services\"); opening a node must reveal distinctly named parts. Sibling titles must be distinguishable at a glance — never two siblings whose names differ only by one abstract word.",
    "- Layering: UI dialogs, prompts, and widgets belong with the feature they serve, never inside persistence, configuration, or platform-service nodes.",
    canonicalOnly
      ? "- This call returns only the canonical hierarchy. Do not return lenses or omittedLenses; those perspectives are generated in separate bounded calls after this hierarchy passes validation."
      : "- Also author lens-specific mental models in lenses. These are not alternate code graphs: each interpretive node must cite real evidenceMembers (exact repository files or directory prefixes) that resolve back to canonical code subjects. contextOnly is allowed only for actors or explanatory boundary notes.",
    "- Perspective drill-downs use node.parentId. Keep the top canvas near seven subjects for readability; when more useful detail exists, place it under a meaningful parent. A drill-down needs at least two children and a useful child-to-child relationship. Relationships may not cross canvases. Simple perspectives may remain flat.",
    "- Treat behavioralEvidenceHotspots as routed evidence: use route/UI/state snippets for journeys, human-facing rules and domain vocabulary for Product Capabilities, runtime contracts for Runtime/Infrastructure, and state/schema/read-write snippets for Data. They supplement—not override—file membership and observed relationships.",
    "- behavioralContracts with evidenceMode=declared come from prompts, policies, prose rules, or configured dialogue. They prove that the repository declares an intended behavior, but do NOT prove a database write, durable persistence, submitted order, registered rating, completed payment, deployed resource, external side effect, embedded catalog, or other implementation outcome.",
    "- Claim durable storage or completed external effects only when ground truth contains a concrete matching sink/channel such as a database/repository/schema/migration, shared write, matching HTTP/IPC/event operation, or catalog item. A generic application store/state module is transient unless stronger evidence proves otherwise.",
    "- Assess every semantic lens id: functional, user-journey, runtime, data, infrastructure, and code. Technology-specific hints are optional evidence adapters, never the definition of applicability.",
    canonicalOnly
      ? "- Use perspective requirements only to ensure the canonical hierarchy preserves useful anchors; do not emit perspective nodes in this call."
      : "- Return every supported perspective in lenses. For every unsupported or genuinely unresolved perspective, return an omittedLenses entry with status not-applicable or uncertain, a concrete reason, and exact repository evidenceMembers. Unknown technology is uncertain, never proof that a perspective is absent.",
    canonicalOnly ? "- Return 2-16 high-value hierarchy nodes. Keep every description below 1,200 characters, include at most 6 acceptance criteria, and include at most 10 representative members per node." : "",
    "- Product Capabilities must be written as user/business value (what the product lets someone accomplish), not folders, screens, providers, widgets, or technical layers. A capability may anchor to files across several folders.",
    "- Derive Product Capabilities first from observable interfaces in architectureEvidence (routes, CLI commands, runtime entrypoints, and public API symbols), then enrich them with behavioralContracts and UI/domain evidence. Do not require prose contracts when implemented interfaces exist.",
    "- Product coverage must include each distinct user-visible/domain outcome evidenced by routes, UI actions, catalogs, long human-facing rules/prompts, or state actions. Do not reduce the product to its transport mechanism when domain behavior is present.",
    "- User Journeys must be ordered actor/trigger/step/decision/outcome flows. Arrows describe what happens next, never generic imports or dependencies.",
    "- Runtime must show behavioral execution paths and integration effects, not filename-shaped entrypoint inventory. Name entrypoint responsibilities by what happens at launch and follow them into loops, contracts, boundaries, or effects proven by evidence.",
    "- Data must distinguish owners, transient application state, durable stores, entities, reads/writes, transformations, migrations, and synchronization. Do not include UI/localization merely because it depends on a data-bearing module. If no durable sink exists, describe runtime state honestly instead of inventing persistence.",
    "- Infrastructure must connect source/build automation to deployable artifacts, hosting/runtime targets, managed resources, and external boundaries when repository declarations prove them. Do not invent live cloud state.",
    "- Modules & Components must explain collaboration between selective responsibilities. It may use drill-downs for coherent responsibility areas, but must not reproduce the canonical ownership hierarchy.",
    "- Omit a data or infrastructure lens when the repository evidence does not support one. Keep each emitted lens to 3-12 high-value nodes and use concrete verb-phrase edges.",
    "- Perspective-specific generation contracts:",
    ...perspectiveContractLines([
      "system-context",
      "product-capabilities",
      "user-journeys",
      "runtime-integrations",
      "data-persistence",
      "cloud-infrastructure",
      "modules-components",
      "dependency-health"
    ]).map((contract) => `  - ${contract}`),
    "- edgeLabels: optional labels for dependencies you expect between your nodes (referencing your node ids); labels for edges that don't materialize are dropped. Every label must be a complete verb phrase — never end on a preposition or conjunction.",
    input.codebaseHints.length ? `Detected stack hints: ${input.codebaseHints.join(", ")}.` : "",
    "",
    "The immutable deterministic ground truth is supplied separately as cacheable stable context. Treat it as part of this request.",
    "",
    "Respond with ONLY this JSON envelope:",
    "```json",
    JSON.stringify({
      archicodeImport: {
        analysis: "2-4 sentences: what this codebase is and how it is organized.",
        projectNode: { title: "Product name", description: "…", techStack: ["…"], acceptanceCriteria: ["…"], visual: { shape: "hexagon" } },
        architecture: [
          { id: "core-domain", parentId: null, title: "<functional area name>", type: "system", description: "…", techStack: ["…"], acceptanceCriteria: ["…"], visual: { backgroundColor: "#4f83cc", shape: "rounded" }, groupName: "<optional group>", members: ["<dir>/"], catalogItems: [] },
          { id: "content-catalog", parentId: "core-domain", title: "<catalog name>", type: "catalog", description: "…", techStack: ["…"], acceptanceCriteria: ["…"], visual: { shape: "note" }, members: ["<file>"], catalogItems: ["<file>::*"] }
        ],
        ...(canonicalOnly ? {} : { lenses: [
          {
            id: "functional",
            nodes: [
              { id: "manage-work", title: "Manage Work", type: "capability", description: "A top-level capability that opens a focused workflow.", evidenceMembers: ["src/features/work/"] },
              { id: "understand-progress", title: "Understand Progress", type: "capability", description: "A distinct top-level outcome that consumes the managed work state.", evidenceMembers: ["src/features/progress/"] },
              { id: "create-work", parentId: "manage-work", title: "Create Work", type: "capability", description: "The creation outcome grounded in the cited implementation.", evidenceMembers: ["src/features/work/create/"] },
              { id: "share-work", parentId: "manage-work", title: "Share Work", type: "capability", description: "The sharing outcome grounded in its cited implementation.", evidenceMembers: ["src/features/sharing/"] },
              { id: "track-progress", parentId: "manage-work", title: "Track Progress", type: "capability", description: "The progress outcome grounded in its cited implementation.", evidenceMembers: ["src/features/progress/"] }
            ],
            edges: [
              { source: "manage-work", target: "understand-progress", label: "provides activity for progress understanding" },
              { source: "create-work", target: "share-work", label: "makes work available to share" },
              { source: "share-work", target: "track-progress", label: "feeds shared activity into progress tracking" }
            ]
          },
          {
            id: "user-journey",
            nodes: [
              { id: "person", title: "Person", type: "actor", description: "The product user who initiates the observed route.", evidenceMembers: [], contextOnly: true },
              { id: "start-work", title: "Starts Work", type: "journey-step", description: "The first source-observed interaction step.", evidenceMembers: ["src/features/work/start.ts"] }
            ],
            edges: [{ source: "person", target: "start-work", label: "starts the journey by" }]
          }
        ] }),
        ...(canonicalOnly ? {} : { omittedLenses: [
          {
            id: "infrastructure",
            status: "not-applicable",
            reason: "The repository contains application source but no evidenced build, delivery, hosting, or runtime-target chain.",
            evidenceMembers: ["package.json"]
          }
        ] }),
        edgeLabels: [{ source: "core-domain", target: "content-catalog", label: "…" }],
        summary: "One-line description of the map."
      }
    }, null, 2),
    "```"
  ].filter((line) => line !== "").join("\n");
}

function canonicalRuntimeBoundaryRefinement(spec: ArchitectureSpec, input: MapperInput): { spec: ArchitectureSpec; refinements: string[] } {
  const transformed = transformArchitecture({
    spec,
    scan: input.scan,
    parsed: input.parsed,
    fileGraph: input.fileGraph,
    inventory: input.inventory,
    levels: input.levels,
    detail: input.detail,
    granularity: input.granularity,
    semanticLinks: input.moduleGraph.semanticLinks
  });
  if (!transformed) return { spec, refinements: [] };
  const boundaryFiles = new Set(input.inventory.interactions
    .filter((interaction) => ["http-route", "ipc-handle", "platform-host"].includes(interaction.kind) && (interaction.confidence ?? 1) >= 0.9)
    .map((interaction) => interaction.file));
  const clientResponsibility = /(?:^|\/)(?:ui|view|views|screen|screens|page|pages|component|components|widget|widgets|store|stores|state)(?:\/|\.)/i;
  const refinements: string[] = [];
  let architecture = [...spec.architecture];
  const usedIds = new Set(architecture.map((node) => node.id));
  for (const cluster of transformed.moduleGraph.clusters) {
    const ownedFiles = cluster.ownedFiles ?? [];
    const ownedBoundaryFiles = ownedFiles.filter((file) => boundaryFiles.has(file));
    const ownedClientFiles = ownedFiles.filter((file) => clientResponsibility.test(file));
    if (!ownedBoundaryFiles.length || !ownedClientFiles.length) continue;
    const nodeIndex = architecture.findIndex((node) => `cluster-${slugForClusterPath(node.id).replace(/^cluster-/, "")}` === cluster.id);
    if (nodeIndex < 0) continue;
    const original = architecture[nodeIndex];
    const boundaryFileSet = new Set(ownedBoundaryFiles);
    let splitId = `${original.id}-runtime-boundary`;
    let suffix = 2;
    while (usedIds.has(splitId)) splitId = `${original.id}-runtime-boundary-${suffix++}`;
    usedIds.add(splitId);
    const interactions = input.inventory.interactions.filter((interaction) => boundaryFileSet.has(interaction.file));
    const observedContracts = [...new Set(interactions.map((interaction) => `${interaction.kind}:${interaction.target}`))].slice(0, 8);
    const boundaryStem = ownedBoundaryFiles.length === 1
      ? ownedBoundaryFiles[0].split("/").pop()?.replace(/\.[^.]+$/, "") ?? "Request"
      : "Request";
    architecture[nodeIndex] = {
      ...original,
      members: original.members.filter((member) => !boundaryFileSet.has(member.replace(/^\.\//, "")))
    };
    architecture.push(architectureNodeSchema.parse({
      id: splitId,
      parentId: original.parentId ?? null,
      title: `${humanizeSegment(boundaryStem)} Runtime Boundary`,
      type: "system",
      description: `${ownedBoundaryFiles.join(", ")} implement an independently evidenced runtime/trust boundary (${observedContracts.join(", ") || "request handling"}). It is kept separate from client UI or application-state code even when both responsibilities share a package or feature path.`,
      techStack: [],
      acceptanceCriteria: observedContracts.slice(0, 4).map((contract) => `${contract} remains implemented by this runtime boundary.`),
      visual: { shape: "hexagon" },
      groupName: original.groupName,
      members: ownedBoundaryFiles,
      catalogItems: []
    }));
    refinements.push(`Split ${ownedBoundaryFiles.join(", ")} from client responsibility files ${ownedClientFiles.join(", ")} in ${original.title}; independently evidenced runtime/trust boundaries cannot share one canonical subject.`);
  }
  return refinements.length
    ? { spec: architectureSpecSchema.parse({ ...spec, architecture }), refinements }
    : { spec, refinements };
}

function extractEnvelope(raw: string): Record<string, unknown> | null {
  const candidates: string[] = [];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/g) ?? [];
  for (const block of fenced) {
    candidates.push(block.replace(/```(?:json)?\s*/, "").replace(/```\s*$/, ""));
  }
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const envelope = (parsed.archicodeImport ?? parsed) as Record<string, unknown>;
      if (envelope && typeof envelope === "object" && ["projectNode", "architecture", "lenses", "clusters"].some((key) => key in envelope)) return envelope;
    } catch {
      continue;
    }
  }
  return extractTruncatedCanonicalEnvelope(raw);
}

function jsonValueAfterKey(raw: string, key: string): unknown {
  const keyIndex = raw.indexOf(JSON.stringify(key));
  if (keyIndex < 0) return undefined;
  const colonIndex = raw.indexOf(":", keyIndex + key.length + 2);
  if (colonIndex < 0) return undefined;
  let start = colonIndex + 1;
  while (/\s/.test(raw[start] ?? "")) start += 1;
  if (raw[start] === "\"") {
    let escaped = false;
    for (let index = start + 1; index < raw.length; index += 1) {
      const character = raw[index];
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        try {
          return JSON.parse(raw.slice(start, index + 1));
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }
  if (raw[start] !== "{" && raw[start] !== "[") return undefined;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const character = raw[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") {
      inString = true;
      continue;
    }
    if (character === "{" || character === "[") stack.push(character);
    else if (character === "}" || character === "]") {
      const expected = character === "}" ? "{" : "[";
      if (stack.at(-1) !== expected) return undefined;
      stack.pop();
      if (!stack.length) {
        try {
          return JSON.parse(raw.slice(start, index + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function completeObjectItemsAfterArrayKey(raw: string, key: string): unknown[] {
  const keyIndex = raw.indexOf(JSON.stringify(key));
  if (keyIndex < 0) return [];
  const arrayStart = raw.indexOf("[", keyIndex + key.length + 2);
  if (arrayStart < 0) return [];
  const items: unknown[] = [];
  let objectStart = -1;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = arrayStart + 1; index < raw.length; index += 1) {
    const character = raw[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") {
      inString = true;
      continue;
    }
    if (character === "]" && objectStart < 0) break;
    if (character === "{" || character === "[") {
      if (objectStart < 0) {
        if (character !== "{") continue;
        objectStart = index;
      }
      stack.push(character);
      continue;
    }
    if ((character === "}" || character === "]") && objectStart >= 0) {
      const expected = character === "}" ? "{" : "[";
      if (stack.at(-1) !== expected) break;
      stack.pop();
      if (!stack.length) {
        try {
          items.push(JSON.parse(raw.slice(objectStart, index + 1)));
        } catch {
          break;
        }
        objectStart = -1;
      }
    }
  }
  return items;
}

/**
 * agy can mark a structured model step DONE while returning JSON cut off in
 * the final array element. Recover only fully closed canonical nodes; the
 * normal schema parser and repository projection still validate every item.
 */
function extractTruncatedCanonicalEnvelope(raw: string): Record<string, unknown> | null {
  if (!raw.includes('"archicodeImport"') || !raw.includes('"architecture"')) return null;
  const projectNode = jsonValueAfterKey(raw, "projectNode");
  const architecture = completeObjectItemsAfterArrayKey(raw, "architecture");
  if (!objectRecord(projectNode) || architecture.length < 2) return null;
  return {
    analysis: typeof jsonValueAfterKey(raw, "analysis") === "string" ? jsonValueAfterKey(raw, "analysis") : "",
    projectNode,
    architecture,
    lenses: [],
    edgeLabels: [],
    subflowNames: [],
    summary: ""
  };
}

type ParsedArchitectureResponse = {
  spec: ArchitectureSpec | null;
  diagnostics: ImportArchitectureValidationDiagnostics;
};

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function textArray(value: unknown, limit: number): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim()).slice(0, limit)
    : [];
}

function projectNodeFromEnvelope(envelope: Record<string, unknown>): ArchitectureSpec["projectNode"] {
  const project = objectRecord(envelope.projectNode) ?? {};
  const visual = objectRecord(project.visual);
  return {
    title: typeof project.title === "string" ? project.title.trim() : "",
    description: typeof project.description === "string" ? project.description.trim() : "",
    techStack: textArray(project.techStack, 20),
    acceptanceCriteria: textArray(project.acceptanceCriteria, 12),
    ...(visual ? { visual: {
      ...(typeof visual.backgroundColor === "string" ? { backgroundColor: visual.backgroundColor } : {}),
      ...(typeof visual.shape === "string" ? { shape: visual.shape } : {})
    } } : {})
  };
}

export function parseArchitectureResponse(raw: string, requiredLensIds: ArchitectureLensPlan["id"][] = []): ParsedArchitectureResponse {
  const envelope = extractEnvelope(raw);
  const emptyDiagnostics: ImportArchitectureValidationDiagnostics = {
    attempts: 1,
    architectureNodesRetained: 0,
    architectureNodesDropped: 0,
    lensIdsRetained: [],
    missingLensIds: [...requiredLensIds],
    lensNodesDropped: 0,
    lensEdgesDropped: 0,
    invalidOptionalFieldsIgnored: 0,
    providerConfidenceFieldsIgnored: 0,
    issues: []
  };
  if (!envelope) return { spec: null, diagnostics: { ...emptyDiagnostics, issues: ["Response did not contain a parseable archicodeImport JSON object."] } };

  let invalidOptionalFieldsIgnored = 0;
  const rawArchitecture = Array.isArray(envelope.architecture) ? envelope.architecture : [];
  const architecture = rawArchitecture.slice(0, 96).flatMap((candidate) => {
    const value = objectRecord(candidate);
    if (!value || typeof value.id !== "string" || !value.id.trim() || typeof value.title !== "string" || !value.title.trim()) return [];
    const strings = (field: string, limit?: number): string[] => {
      const raw = value[field];
      if (raw === undefined) return [];
      if (!Array.isArray(raw)) {
        invalidOptionalFieldsIgnored += 1;
        return [];
      }
      const valid = raw
        .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
        .map((item) => item.trim());
      const unique = [...new Set(valid)];
      const retained = limit === undefined ? unique : unique.slice(0, limit);
      invalidOptionalFieldsIgnored += (raw.length - valid.length) + Math.max(0, unique.length - retained.length);
      return retained;
    };
    const visual = objectRecord(value.visual);
    if (value.visual !== undefined && !visual) invalidOptionalFieldsIgnored += 1;
    const parentId = value.parentId === null || typeof value.parentId === "string" ? value.parentId : undefined;
    if (value.parentId !== undefined && parentId === undefined) invalidOptionalFieldsIgnored += 1;
    const parsed = architectureNodeSchema.safeParse({
      id: value.id.trim(),
      parentId,
      title: value.title.trim(),
      type: typeof value.type === "string" ? value.type.trim() : "",
      description: typeof value.description === "string" ? value.description.trim() : "",
      techStack: strings("techStack", 20),
      acceptanceCriteria: strings("acceptanceCriteria", 12),
      ...(visual ? { visual: {
        ...(typeof visual.backgroundColor === "string" ? { backgroundColor: visual.backgroundColor } : {}),
        ...(typeof visual.shape === "string" ? { shape: visual.shape } : {})
      } } : {}),
      ...(typeof value.groupName === "string" && value.groupName.trim() ? { groupName: value.groupName.trim() } : {}),
      // Provider output is already bounded by the response-token ceiling.
      // Membership is instead bounded and validated against the actual scan
      // during transformation; a per-node count cap corrupts flat repositories.
      members: strings("members"),
      catalogItems: strings("catalogItems")
    });
    return parsed.success ? [parsed.data] : [];
  });
  const rawLenses = Array.isArray(envelope.lenses) ? envelope.lenses : [];
  let lensNodesDropped = 0;
  let lensEdgesDropped = 0;
  let providerConfidenceFieldsIgnored = 0;
  const lenses = rawLenses.slice(0, 8).flatMap((candidate) => {
    const value = objectRecord(candidate);
    if (!value) return [];
    const id = value?.id;
    if (id !== "functional" && id !== "user-journey" && id !== "runtime" && id !== "data" && id !== "infrastructure" && id !== "code") return [];
    const rawNodes = Array.isArray(value.nodes) ? value.nodes : [];
    const nodes = rawNodes.slice(0, 16).flatMap((node) => {
      const nodeValue = objectRecord(node);
      if (!nodeValue) return [];
      const evidenceMembers = textArray(nodeValue.evidenceMembers, 24);
      if (nodeValue.evidenceMembers !== undefined) {
        invalidOptionalFieldsIgnored += Array.isArray(nodeValue.evidenceMembers)
          ? nodeValue.evidenceMembers.length - evidenceMembers.length
          : 1;
      }
      const parsed = architectureLensNodeSchema.safeParse({
        id: nodeValue.id,
        ...(typeof nodeValue.parentId === "string" && nodeValue.parentId.trim() ? { parentId: nodeValue.parentId.trim() } : {}),
        title: nodeValue.title,
        type: typeof nodeValue.type === "string"
          && typeof nodeValue.title === "string"
          && typeof nodeValue.description === "string"
          ? normalizedProviderLensNodeType({
              lensId: id,
              type: nodeValue.type,
              title: nodeValue.title,
              description: nodeValue.description,
              contextOnly: nodeValue.contextOnly === true
            })
          : nodeValue.type,
        description: nodeValue.description,
        evidenceMembers,
        ...(typeof nodeValue.groupName === "string" && nodeValue.groupName.trim() ? { groupName: nodeValue.groupName.trim() } : {}),
        ...(typeof nodeValue.contextOnly === "boolean" ? { contextOnly: nodeValue.contextOnly } : {})
      });
      return parsed.success ? [parsed.data] : [];
    });
    lensNodesDropped += rawNodes.length - nodes.length;
    const rawEdges = Array.isArray(value.edges) ? value.edges : [];
    providerConfidenceFieldsIgnored += rawEdges.filter((edge) => Boolean(objectRecord(edge)) && "confidence" in (objectRecord(edge) as Record<string, unknown>)).length;
    const edges = rawEdges.slice(0, 32).flatMap((edge) => {
      const parsed = architectureLensEdgeSchema.safeParse(edge);
      return parsed.success ? [parsed.data] : [];
    });
    lensEdgesDropped += rawEdges.length - edges.length;
    const parsed = architectureLensPlanSchema.safeParse({ id, nodes, edges });
    return parsed.success ? [parsed.data] : [];
  });
  const omittedLensIds = (Array.isArray(envelope.omittedLenses) ? envelope.omittedLenses : [])
    .slice(0, PROVIDER_SEMANTIC_LENS_IDS.length)
    .flatMap((candidate) => {
      const value = objectRecord(candidate);
      if (!value) return [];
      const id = value.id;
      const status = value.status;
      const reason = typeof value.reason === "string" ? value.reason.trim() : "";
      const evidenceMembers = textArray(value.evidenceMembers, 24);
      if (
        !PROVIDER_SEMANTIC_LENS_IDS.includes(id as typeof PROVIDER_SEMANTIC_LENS_IDS[number])
        || (status !== "not-applicable" && status !== "uncertain")
        || !reason
        || !evidenceMembers.length
      ) return [];
      return [{
        id: id as ArchitectureLensPlan["id"],
        status: status as "not-applicable" | "uncertain",
        reason,
        evidenceMembers
      }];
    });
  const rawEdgeLabels = Array.isArray(envelope.edgeLabels) ? envelope.edgeLabels : [];
  const edgeLabels = rawEdgeLabels.slice(0, 240).flatMap((candidate) => {
    const value = objectRecord(candidate);
    if (!value || typeof value.source !== "string" || typeof value.target !== "string" || typeof value.label !== "string") return [];
    return [{ source: value.source, target: value.target, label: value.label }];
  });
  const spec = architectureSpecSchema.parse({
    analysis: typeof envelope.analysis === "string" ? envelope.analysis : "",
    projectNode: projectNodeFromEnvelope(envelope),
    architecture,
    lenses,
    edgeLabels,
    subflowNames: textArray(envelope.subflowNames, 8),
    summary: typeof envelope.summary === "string" ? envelope.summary : ""
  });
  const acceptedPlans = sanitizedLensPlans(spec);
  const acceptedIds = new Set(acceptedPlans.map((lens) => lens.id));
  const issues: string[] = [];
  if (architecture.length < 2) issues.push(`Functional hierarchy retained ${architecture.length}/2 required architecture nodes.`);
  if (rawArchitecture.length > architecture.length) issues.push(`Dropped ${rawArchitecture.length - architecture.length} invalid architecture node${rawArchitecture.length - architecture.length === 1 ? "" : "s"}.`);
  if (lensNodesDropped) issues.push(`Dropped ${lensNodesDropped} invalid lens node${lensNodesDropped === 1 ? "" : "s"}.`);
  if (lensEdgesDropped) issues.push(`Dropped ${lensEdgesDropped} invalid lens relationship${lensEdgesDropped === 1 ? "" : "s"}.`);
  if (invalidOptionalFieldsIgnored) issues.push(`Ignored ${invalidOptionalFieldsIgnored} invalid optional field value${invalidOptionalFieldsIgnored === 1 ? "" : "s"} while retaining their valid parent sections.`);
  if (providerConfidenceFieldsIgnored) issues.push(`Ignored ${providerConfidenceFieldsIgnored} provider confidence value${providerConfidenceFieldsIgnored === 1 ? "" : "s"}; ArchiCode derives relationship confidence from evidence provenance.`);
  for (const lens of spec.lenses) {
    if (acceptedIds.has(lens.id)) continue;
    const qualityIssues = lensPlanQualityIssues(lens as ArchitectureLensPlan);
    if (qualityIssues.length) issues.push(`${lens.id} lens ${qualityIssues.join("; ")}.`);
  }
  const missingLensIds = requiredLensIds.filter((id) => !acceptedIds.has(id));
  if (missingLensIds.length) issues.push(`Missing useful lens plans: ${missingLensIds.join(", ")}.`);
  return {
    spec,
    diagnostics: {
      attempts: 1,
      architectureNodesRetained: architecture.length,
      architectureNodesDropped: Math.max(0, rawArchitecture.length - architecture.length),
      lensIdsRetained: acceptedPlans.map((lens) => lens.id),
      missingLensIds,
      lensNodesDropped,
      lensEdgesDropped,
      invalidOptionalFieldsIgnored,
      providerConfidenceFieldsIgnored,
      ...(omittedLensIds.length ? { omittedLensIds } : {}),
      issues
    }
  };
}

function parseJsonCandidates(raw: string): Record<string, unknown>[] {
  const candidates: string[] = [];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/g) ?? [];
  for (const block of fenced) candidates.push(block.replace(/```(?:json)?\s*/, "").replace(/```\s*$/, ""));
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
  return candidates.flatMap((candidate) => {
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? [parsed as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}

/** Label only the exact edges that survived hierarchy projection and density reduction. */
export async function requestDerivedEdgeLabels(input: {
  moduleGraph: ModuleGraph;
  existingLabels?: ImportAnnotations["edgeLabels"];
  /** Nodes renamed after the original labels were authored. */
  changedClusterIds?: string[];
  callProvider: (prompt: string, options?: CodebaseImportProviderCallOptions) => Promise<string>;
}): Promise<{ edgeLabels: ImportAnnotations["edgeLabels"] }> {
  const clusterById = new Map(input.moduleGraph.clusters.map((cluster) => [cluster.id, cluster]));
  const existingByPair = new Map((input.existingLabels ?? []).map((edge) => [`${edge.source} ${edge.target}`, edge.label]));
  const changedClusterIds = new Set(input.changedClusterIds ?? []);
  const usefulExistingLabel = (value: string | undefined): boolean => Boolean(value
    && value.trim().length >= 3
    && !/^(?:imports?|dependency|depends? on|uses?|calls?|connects? to)(?:\s*\(\d+\))?$/i.test(value.trim()));
  const rankedEdges = [...input.moduleGraph.edges]
    .filter((edge) => changedClusterIds.has(edge.source)
      || changedClusterIds.has(edge.target)
      || !usefulExistingLabel(existingByPair.get(`${edge.source} ${edge.target}`)))
    .sort((left, right) => (right.occurrences ?? right.importCount) - (left.occurrences ?? left.importCount))
    .slice(0, 120);
  if (!rankedEdges.length) return { edgeLabels: [] };
  const stableContext = [
    "Immutable finalized edges requiring labels:",
    JSON.stringify(rankedEdges.map((edge) => ({
      source: edge.source,
      sourceTitle: clusterById.get(edge.source)?.title ?? edge.source,
      target: edge.target,
      targetTitle: clusterById.get(edge.target)?.title ?? edge.target,
      bidirectional: edge.bidirectional || undefined,
      relations: edge.relationKinds,
      importedNames: edge.importedNames,
      samples: edge.sampleImports.slice(0, 3),
      evidence: edge.evidence?.slice(0, 6)
    })))
  ].join("\n");
  const prompt = [
    "You are labeling the finalized visible edges of an architecture graph. Every edge below is derived from code evidence and already survived scope projection and readability filtering.",
    "Return a concise, directional verb phrase for every edge (normally 2-8 words). Explain what the source gets from or does with the target. Prefer concrete behavior over generic words like dependency, imports, uses, or calls. Do not add counts and do not invent edges.",
    "Every label must read as a complete phrase on its own: never end on a preposition or conjunction (write \"loads validated reports\", NOT \"loads validated reports from\").",
    "Runtime evidence is authoritative: preserve the HTTP/IPC mechanism or describe the concrete contract. Imported names and samples are grounding evidence, not text that must be copied verbatim.",
    "",
    "Finalized edges: supplied as cacheable stable context.",
    "Return ONLY this JSON envelope:",
    JSON.stringify({ archicodeEdgeLabels: { edgeLabels: [{ source: "cluster-source", target: "cluster-target", label: "loads validated reports" }] } }, null, 2)
  ].join("\n");
  const allowedPairs = new Set(rankedEdges.map((edge) => `${edge.source} ${edge.target}`));
  const failures: string[] = [];
  for (let attempt = 1; attempt <= ARCHITECTURE_CONTENT_ATTEMPTS; attempt += 1) {
    const attemptPrompt = failures.length
      ? `${prompt}\n\nPrevious content attempt failed:\n${failures.join("\n")}\nReturn a complete replacement covering every finalized edge.`
      : prompt;
    let raw: string;
    try {
      raw = (await callArchitectureProviderWithTransportRetry({
        callProvider: input.callProvider,
        prompt: attemptPrompt,
        stableContext,
        stage: "finalized-edge labeling",
        options: { structuredOutputSchema: ARCHICODE_EDGE_LABELS_OUTPUT_SCHEMA }
      })).raw;
    } catch (error) {
      throw new Error(`Finalized-edge labeling stopped after transport retries were exhausted. ${error instanceof Error ? error.message : String(error)}`);
    }
    let bestCount = 0;
    for (const parsed of parseJsonCandidates(raw)) {
      const envelope = parsed.archicodeEdgeLabels && typeof parsed.archicodeEdgeLabels === "object"
        ? parsed.archicodeEdgeLabels as Record<string, unknown>
        : parsed;
      if (!Array.isArray(envelope.edgeLabels)) continue;
      const seen = new Set<string>();
      const edgeLabels = envelope.edgeLabels.flatMap((candidate) => {
        if (!candidate || typeof candidate !== "object") return [];
        const { source, target, label } = candidate as Record<string, unknown>;
        if (typeof source !== "string" || typeof target !== "string" || typeof label !== "string") return [];
        const key = `${source} ${target}`;
        const normalized = label.trim().replace(/\s+/g, " ").slice(0, 120);
        if (!allowedPairs.has(key) || seen.has(key) || !normalized) return [];
        seen.add(key);
        return [{ source, target, label: normalized }];
      });
      bestCount = Math.max(bestCount, edgeLabels.length);
      if (edgeLabels.length === rankedEdges.length) return { edgeLabels };
    }
    failures.push(`Attempt ${attempt}: covered ${bestCount}/${rankedEdges.length} finalized relationships.`);
  }
  throw new Error(`Finalized-edge labeling failed after ${ARCHITECTURE_CONTENT_ATTEMPTS} content attempts. ${failures.join(" ")}`);
}

/**
 * Refine visible deep nodes that were added deterministically after the first architecture
 * response. One focused call per substantial top-level area prevents large-repo evidence
 * starvation while preserving every existing strong annotation.
 */
export type HierarchyTitleCollision = {
  nodeIds: string[];
  message: string;
};

function comparableHierarchyTitle(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

/** Language-neutral final-title check: exact parent echoes and exact sibling twins only. */
export function hierarchyTitleCollisions(
  moduleGraph: ModuleGraph,
  annotations: ImportAnnotations
): HierarchyTitleCollision[] {
  const titleById = new Map(moduleGraph.clusters.map((cluster) => [
    cluster.id,
    annotations.clusters.find((annotation) => annotation.id === cluster.id)?.title?.trim() || cluster.title
  ]));
  const collisions: HierarchyTitleCollision[] = [];
  for (const cluster of moduleGraph.clusters) {
    if (!cluster.parentClusterId) continue;
    const title = comparableHierarchyTitle(titleById.get(cluster.id) ?? "");
    const parentTitle = comparableHierarchyTitle(titleById.get(cluster.parentClusterId) ?? "");
    if (title && title === parentTitle) {
      collisions.push({
        nodeIds: [cluster.id],
        message: `"${titleById.get(cluster.id)}" repeats its parent title`
      });
    }
  }
  const siblingsByParent = new Map<string, ModuleGraph["clusters"]>();
  for (const cluster of moduleGraph.clusters) {
    const parentId = cluster.parentClusterId ?? "(root)";
    siblingsByParent.set(parentId, [...(siblingsByParent.get(parentId) ?? []), cluster]);
  }
  for (const siblings of siblingsByParent.values()) {
    const byTitle = new Map<string, typeof siblings>();
    for (const cluster of siblings) {
      const normalized = comparableHierarchyTitle(titleById.get(cluster.id) ?? "");
      if (!normalized) continue;
      byTitle.set(normalized, [...(byTitle.get(normalized) ?? []), cluster]);
    }
    for (const duplicates of byTitle.values()) {
      if (duplicates.length < 2) continue;
      collisions.push({
        nodeIds: duplicates.map((cluster) => cluster.id),
        message: `Sibling nodes ${duplicates.map((cluster) => cluster.id).join(", ")} share the title "${titleById.get(duplicates[0].id)}"`
      });
    }
  }
  return collisions;
}

export async function requestHierarchicalAnnotations(input: {
  moduleGraph: ModuleGraph;
  annotations: ImportAnnotations;
  callProvider: (prompt: string, options?: CodebaseImportProviderCallOptions) => Promise<string>;
  beforeArea?: (title: string, index: number, total: number) => void;
  assertNotCancelled?: () => void;
  /** Focused repair after final-title validation; existing annotations may be replaced. */
  targetClusterIds?: ReadonlySet<string>;
}): Promise<{ clusters: ImportAnnotationCluster[] }> {
  const byId = new Map(input.moduleGraph.clusters.map((cluster) => [cluster.id, cluster]));
  const existingById = new Map(input.annotations.clusters.map((cluster) => [cluster.id, cluster]));
  const topAncestor = (clusterId: string) => {
    let current = byId.get(clusterId);
    while (current?.parentClusterId && byId.has(current.parentClusterId)) current = byId.get(current.parentClusterId);
    return current;
  };
  const missingByArea = new Map<string, typeof input.moduleGraph.clusters>();
  for (const cluster of input.moduleGraph.clusters) {
    if (input.targetClusterIds ? !input.targetClusterIds.has(cluster.id) : existingById.has(cluster.id)) continue;
    const area = topAncestor(cluster.id);
    if (!area) continue;
    missingByArea.set(area.id, [...(missingByArea.get(area.id) ?? []), cluster]);
  }
  const areas = [...missingByArea.entries()]
    .filter(([, clusters]) => input.targetClusterIds ? clusters.length >= 1 : clusters.length >= 2)
    .sort((left, right) => right[1].length - left[1].length)
    .slice(0, 8);
  const stableContext = [
    "Immutable global hierarchy and relationship context shared by every subsystem refinement:",
    JSON.stringify({
      clusters: input.moduleGraph.clusters.slice(0, 600).map((cluster) => ({ id: cluster.id, parentClusterId: cluster.parentClusterId, path: cluster.path, title: existingById.get(cluster.id)?.title || cluster.title })),
      edges: input.moduleGraph.edges.slice(0, 800).map((edge) => ({ source: edge.source, target: edge.target, relations: edge.relationKinds, importedNames: edge.importedNames }))
    })
  ].join("\n");
  const limit = pLimit(2);
  const areaResults = await Promise.all(areas.map(([areaId, allTargets], areaIndex) => limit(async (): Promise<{ clusters: ImportAnnotationCluster[] }> => {
    input.assertNotCancelled?.();
    const area = byId.get(areaId) as NonNullable<ReturnType<typeof topAncestor>>;
    const targets = allTargets.slice(0, 60);
    input.beforeArea?.(existingById.get(areaId)?.title || area.title, areaIndex, areas.length);
    const targetIds = new Set(targets.map((cluster) => cluster.id));
    const titleFor = (clusterId: string): string => existingById.get(clusterId)?.title || byId.get(clusterId)?.title || clusterId;
    const prompt = [
      "You are refining one subsystem of an existing architecture map. The hierarchy, memberships, and edges are fixed code-derived ground truth.",
      "Rename and describe ONLY the target nodes below. These nodes were added or structurally promoted deterministically after the system-level architecture pass and currently have folder-like names or mechanical descriptions.",
      "Give each node a functional, concrete title and a grounded description. For multi-file nodes write 2-5 sentences explaining responsibility, key files/symbols, data flow, and collaborators. For single files write 1-3 precise sentences. Never invent behavior, files, or edges.",
      "Avoid folder-only titles like Helpers, Model, Screens, Widgets, Src, Lib, or Test. Acceptance criteria must be verifiable. Use only technologies shown in evidence.",
      "Titles must decompose, not echo: never give a node a title that mostly repeats its parent's title (parent \"Persistence & Sync\" must not contain \"Persistence & Sync Services\"). Sibling titles must be clearly distinguishable from each other.",
      "",
      `Subsystem: ${existingById.get(areaId)?.title || area.title}`,
      `Subsystem description: ${existingById.get(areaId)?.description || area.path}`,
      "Targets and full local evidence:",
      "```json",
      JSON.stringify(targets.map((cluster) => ({
        id: cluster.id,
        currentTitle: cluster.title,
        parent: cluster.parentClusterId ? { id: cluster.parentClusterId, title: titleFor(cluster.parentClusterId) } : undefined,
        path: cluster.path,
        unit: cluster.unit,
        fileCount: cluster.files.length,
        files: [...new Set([...(cluster.topFiles ?? []), ...(cluster.ownedFiles ?? []), ...cluster.files])].slice(0, 16),
        languages: cluster.languages,
        symbols: cluster.symbols.slice(0, 16),
        symbolRefs: cluster.symbolRefs?.slice(0, 16),
        externalDeps: cluster.externalDeps,
        routes: cluster.routes,
        interactions: cluster.interactions,
        relationships: input.moduleGraph.edges
          .filter((edge) => edge.source === cluster.id || edge.target === cluster.id)
          .slice(0, 16)
          .map((edge) => ({
            direction: edge.source === cluster.id ? "outgoing" : "incoming",
            neighbor: titleFor(edge.source === cluster.id ? edge.target : edge.source),
            importedNames: edge.importedNames,
            relations: edge.relationKinds,
            evidence: edge.evidence?.slice(0, 4)
          }))
      }))),
      "```",
      "Return every target you can ground confidently. Do not return subsystem or non-target IDs.",
      "Return ONLY this JSON envelope:",
      JSON.stringify({ archicodeHierarchy: { clusters: [{ id: "cluster-exact-id", title: "Functional responsibility", type: "component", description: "Grounded description.", techStack: ["Dart"], acceptanceCriteria: ["Concrete check"] }] } }, null, 2)
    ].join("\n");
    const failures: string[] = [];
    for (let attempt = 1; attempt <= ARCHITECTURE_CONTENT_ATTEMPTS; attempt += 1) {
      let raw: string;
      const controller = new AbortController();
      const cancellationTimer = input.assertNotCancelled ? setInterval(() => {
        try {
          input.assertNotCancelled?.();
        } catch {
          controller.abort();
        }
      }, 250) : undefined;
      try {
        const attemptPrompt = failures.length
          ? `${prompt}\n\nPrevious content attempt failed:\n${failures.join("\n")}\nReturn a complete replacement covering every target.`
          : prompt;
        raw = (await callArchitectureProviderWithTransportRetry({
          callProvider: input.callProvider,
          prompt: attemptPrompt,
          stableContext,
          stage: `${existingById.get(areaId)?.title || area.title} hierarchy refinement`,
          options: {
            signal: controller.signal,
            structuredOutputSchema: ARCHICODE_HIERARCHY_OUTPUT_SCHEMA
          }
        })).raw;
      } catch (error) {
        input.assertNotCancelled?.();
        throw new Error(`${existingById.get(areaId)?.title || area.title} hierarchy refinement stopped after transport retries were exhausted. ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (cancellationTimer) clearInterval(cancellationTimer);
      }
      input.assertNotCancelled?.();
      let validEnvelopeFound = false;
      let bestAccepted: ImportAnnotationCluster[] = [];
      for (const parsed of parseJsonCandidates(raw)) {
        const envelope = parsed.archicodeHierarchy && typeof parsed.archicodeHierarchy === "object"
          ? parsed.archicodeHierarchy as Record<string, unknown>
          : parsed;
        if (!Array.isArray(envelope.clusters)) continue;
        validEnvelopeFound = true;
        const seen = new Set<string>();
        const accepted = envelope.clusters.flatMap((candidate) => {
          if (!candidate || typeof candidate !== "object") return [];
          const value = candidate as Record<string, unknown>;
          if (typeof value.id !== "string" || !targetIds.has(value.id) || seen.has(value.id)) return [];
          const title = typeof value.title === "string" ? value.title.trim() : "";
          const description = typeof value.description === "string" ? value.description.trim() : "";
          if (!title || description.length < 40) return [];
          const cluster = byId.get(value.id);
          if (!cluster) return [];
          seen.add(value.id);
          return [{
            id: value.id,
            title: title.slice(0, 100),
            type: typeof value.type === "string" && value.type.trim() ? value.type.trim().slice(0, 40) : cluster.unit,
            description,
            techStack: Array.isArray(value.techStack) ? value.techStack.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim()).slice(0, 6) : [],
            acceptanceCriteria: Array.isArray(value.acceptanceCriteria) ? value.acceptanceCriteria.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim()).slice(0, 4) : []
          }];
        });
        if (accepted.length > bestAccepted.length) bestAccepted = accepted;
      }
      // A valid response may intentionally omit nodes the model cannot ground.
      // That is evidence restraint, not a substitute result: the canonical
      // code-derived nodes remain unchanged and no weaker content is inserted.
      if (validEnvelopeFound) return { clusters: bestAccepted };
      failures.push(`Attempt ${attempt}: response was not valid archicodeHierarchy JSON.`);
    }
    throw new Error(`${existingById.get(areaId)?.title || area.title} hierarchical refinement failed after ${ARCHITECTURE_CONTENT_ATTEMPTS} content attempts. ${failures.join(" ")}`);
  })));
  const synthesized = areaResults.flatMap((result) => result.clusters);
  return { clusters: synthesized };
}

function mergeAcceptedLensPlans(
  target: Map<ArchitectureLensPlan["id"], ArchitectureLensPlan>,
  spec: ArchitectureSpec | null,
  requiredLensIds: ArchitectureLensPlan["id"][]
): void {
  if (!spec) return;
  for (const plan of sanitizedLensPlans(spec)) {
    if (requiredLensIds.includes(plan.id) && !target.has(plan.id)) target.set(plan.id, plan);
  }
}

type LensOmission = NonNullable<ImportArchitectureValidationDiagnostics["omittedLensIds"]>[number];

function normalizedEvidenceMember(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function evidenceMemberMatchesFile(member: string, file: string): boolean {
  const normalized = normalizedEvidenceMember(member);
  return Boolean(normalized) && (file === normalized || file.startsWith(`${normalized}/`));
}

function validatedLensOmissions(
  candidates: LensOmission[] | undefined,
  scan: RepoScan
): Map<ArchitectureLensPlan["id"], LensOmission> {
  const knownFiles = scan.files.map((file) => file.relPath);
  const result = new Map<ArchitectureLensPlan["id"], LensOmission>();
  for (const candidate of candidates ?? []) {
    if (result.has(candidate.id)) continue;
    const evidenceMembers = candidate.evidenceMembers.filter((member) =>
      knownFiles.some((file) => evidenceMemberMatchesFile(member, file))
    );
    if (!evidenceMembers.length) continue;
    result.set(candidate.id, { ...candidate, evidenceMembers });
  }
  return result;
}

function evidenceClusterIdsForPlan(plan: ArchitectureLensPlan, graph: ModuleGraph): string[] {
  const selected = new Set<string>();
  for (const member of plan.nodes.flatMap((node) => node.contextOnly ? [] : node.evidenceMembers)) {
    const candidates = graph.clusters.filter((cluster) =>
      cluster.files.some((file) => evidenceMemberMatchesFile(member, file))
    );
    const deepestTier = Math.max(0, ...candidates.map((cluster) => cluster.tier));
    for (const cluster of candidates) {
      if (cluster.tier === deepestTier) selected.add(cluster.id);
    }
  }
  return [...selected];
}

function reconcileProviderLensApplicability(input: {
  graph: ModuleGraph;
  plans: ReadonlyMap<ArchitectureLensPlan["id"], ArchitectureLensPlan>;
  omissions: ReadonlyMap<ArchitectureLensPlan["id"], LensOmission>;
  confirmedApplicableOmissionIds: ReadonlySet<ArchitectureLensPlan["id"]>;
}): ModuleGraph {
  return {
    ...input.graph,
    projections: input.graph.projections?.map((projection) => {
      if (!PROVIDER_SEMANTIC_LENS_IDS.includes(projection.id as typeof PROVIDER_SEMANTIC_LENS_IDS[number])) {
        return projection;
      }
      const id = projection.id as ArchitectureLensPlan["id"];
      const plan = input.plans.get(id);
      const providerClusterIds = plan ? evidenceClusterIdsForPlan(plan, input.graph) : [];
      if (plan && providerClusterIds.length) {
        return {
          ...projection,
          clusterIds: [...new Set([...projection.clusterIds, ...providerClusterIds])],
          applicability: {
            status: "applicable",
            reason: `${projection.title} is supported by provider-identified repository evidence.`,
            evidence: [...new Set([
              ...projection.evidenceBasis,
              ...plan.nodes.flatMap((node) => node.evidenceMembers)
            ])]
          }
        };
      }
      const omission = input.omissions.get(id);
      if (
        omission
        && !plan
        && (
          input.confirmedApplicableOmissionIds.has(id)
          || projection.applicability?.status !== "applicable"
        )
      ) {
        return {
          ...projection,
          applicability: {
            status: omission.status,
            reason: omission.reason,
            evidence: omission.evidenceMembers
          }
        };
      }
      if (projection.applicability?.status === "applicable") return projection;
      return {
        ...projection,
        applicability: {
          status: "uncertain",
          reason: `${projection.title} was not established by deterministic evidence and the provider returned neither a grounded lens nor an evidence-backed not-applicable decision.`,
          evidence: [...projection.evidenceBasis]
        }
      };
    })
  };
}

function lensValidationIssues(parsed: ParsedArchitectureResponse, requestedLensIds: ArchitectureLensPlan["id"][]): string[] {
  if (!parsed.spec) return parsed.diagnostics.issues.length
    ? parsed.diagnostics.issues
    : ["Response did not contain a parseable lens JSON object."];
  const accepted = new Set(sanitizedLensPlans(parsed.spec).map((plan) => plan.id));
  return requestedLensIds.flatMap((id) => {
    if (accepted.has(id)) return [];
    const proposed = parsed.spec?.lenses.find((lens) => lens.id === id);
    const qualityIssues = proposed ? lensPlanQualityIssues(proposed as ArchitectureLensPlan) : [];
    return [`${id}: ${qualityIssues.length ? qualityIssues.join("; ") : "lens was missing or structurally invalid"}`];
  });
}

function architectureLensStagePrompt(input: {
  requestedLensIds: ArchitectureLensPlan["id"][];
  acceptedLensIds: ArchitectureLensPlan["id"][];
  hierarchy: ArchitectureSpec;
  failures: string[];
}): string {
  return [
    "archicodeLensRepair",
    "The canonical code hierarchy has passed validation and is now frozen. Do not return or modify it.",
    "Assess every requested architecture perspective against the immutable repository evidence.",
    `Requested lens ids: ${input.requestedLensIds.join(", ")}.`,
    "For each requested id, return exactly one of: (a) a grounded lens in lenses, or (b) an entry in omittedLenses with status not-applicable or uncertain, a concrete reason, and exact repository evidenceMembers.",
    "Technology names and deterministic candidate lists are discovery hints, not applicability gates. Inspect paths, symbols, imports, manifests, behavioral evidence, and source excerpts. A technology you do not recognize means uncertain, never not-applicable.",
    "Use not-applicable only when repository evidence affirmatively shows that the perspective does not exist. Do not use an omission to avoid repairing a malformed lens.",
    "Perspective-specific generation and validation contracts:",
    ...perspectiveContractLines(input.requestedLensIds.map(perspectiveKindForLens)).map((contract) => `- ${contract}`),
    input.acceptedLensIds.length ? `Already accepted and frozen lens ids: ${input.acceptedLensIds.join(", ")}.` : "",
    "Every non-context node must cite exact repository files or directory prefixes in evidenceMembers.",
    "Use concrete, directional verb phrases for relationships and keep every emitted canvas connected.",
    "Use node.parentId for at most one meaningful drill-down level. Keep the top canvas near seven subjects; place additional useful detail under a parent. A drill-down needs at least two children and a useful child-to-child relationship. Relationships may not cross canvases. Simple perspectives may remain flat.",
    "Product Capabilities describe user/business value, not folders or technical layers.",
    "User Journeys use ordered actor, trigger, journey-step, decision, and outcome roles.",
    "Runtime uses runtime-step, external-boundary, data-contract, and event roles and follows launch into an observed effect, recurring loop, contract, or destination.",
    "Data distinguishes data-owner, data-entity, data-state, data-store, data-transform, data-sync, and migration. Never invent durable storage.",
    "Infrastructure connects delivery-automation, build-artifact, deployable, hosting, managed-resource, and external-boundary subjects proven by repository evidence.",
    "Code uses module and component roles to explain selective peer collaboration without copying the canonical ownership tree.",
    "Do not create a lens merely to fill a category. If evidence is genuinely insufficient, return an evidence-backed uncertain omission.",
    input.failures.length ? `Previous targeted validation failures:\n${input.failures.slice(-8).map((failure) => `- ${failure}`).join("\n")}` : "",
    "Frozen hierarchy summary for orientation only:",
    JSON.stringify(input.hierarchy.architecture.map((node) => ({
      id: node.id,
      title: node.title,
      type: node.type,
      members: node.members
    }))),
    "Return ONLY this JSON shape:",
    JSON.stringify({
      archicodeImport: {
        lenses: input.requestedLensIds.map((id) => ({
          id,
          nodes: [{ id: "local-id", parentId: "optional-drilldown-parent-id", title: "Concrete title", type: "canonical-role", description: "Grounded responsibility", evidenceMembers: ["exact/repository/path"] }],
          edges: [{ source: "local-id", target: "another-local-id", label: "specific directional relationship" }]
        })),
        omittedLenses: []
      }
    }, null, 2)
  ].filter(Boolean).join("\n\n");
}

export async function requestImportAnnotations(input: MapperInput): Promise<MapperResult> {
  const boundedAntigravityStages = input.provider?.kind === "antigravity-local";
  const prompt = organizePrompt(input, boundedAntigravityStages);
  const evidenceContext = groundTruthContext(input);
  const stableContext = [
    "Immutable deterministic repository ground truth for architecture generation:",
    evidenceContext.json
  ].join("\n");
  input.onProgress?.(
    "Prepared model-aware repository evidence",
    evidenceContext.diagnostics.constrained
      ? `${evidenceContext.diagnostics.selectedEvidenceCharacters.toLocaleString()} of ${evidenceContext.diagnostics.fullEvidenceCharacters.toLocaleString()} evidence characters fit the selected model's ${evidenceContext.diagnostics.contextWindowTokens.toLocaleString()}-token context window. Retained evidence items: architectural core ${Math.round(evidenceContext.diagnostics.priorityCoverage.core * 100)}%, grounding detail ${Math.round(evidenceContext.diagnostics.priorityCoverage.grounding * 100)}%, supplemental material ${Math.round(evidenceContext.diagnostics.priorityCoverage.supplemental * 100)}%. This exact evidence set will be reused for every retry.`
      : `The complete ${evidenceContext.diagnostics.selectedEvidenceCharacters.toLocaleString()}-character evidence set fits the selected model's ${evidenceContext.diagnostics.contextWindowTokens.toLocaleString()}-token context window and will be reused for every retry.`
  );
  const providerLensIds: ArchitectureLensPlan["id"][] = [...PROVIDER_SEMANTIC_LENS_IDS];
  const acceptedLensPlans = new Map<ArchitectureLensPlan["id"], ArchitectureLensPlan>();
  const rejectedAttempts: NonNullable<ImportArchitectureValidationDiagnostics["rejectedAttempts"]> = [];
  const hierarchyFailures: string[] = [];
  const hierarchyCorrectionIssues: string[] = [];
  let hierarchyAttempts = 0;
  let hierarchyProviderCalls = 0;
  let hierarchyTransportFailure: string | null = null;
  let frozenSpec: ArchitectureSpec | null = null;
  let frozenTransform: ReturnType<typeof transformArchitecture> = null;
  let hierarchyDiagnostics: ImportArchitectureValidationDiagnostics | null = null;
  let canonicalRefinements: string[] = [];

  for (let attempt = 1; attempt <= ARCHITECTURE_CONTENT_ATTEMPTS; attempt += 1) {
    hierarchyAttempts = attempt;
    if (attempt > 1) {
      input.onProgress?.(
        `Correcting canonical hierarchy (${attempt}/2)`,
        `${hierarchyFailures.at(-1) ?? "The previous hierarchy response failed validation."} This is the final content correction attempt; accepted lenses remain frozen.`
      );
    }
    const attemptPrompt = hierarchyCorrectionIssues.length
      ? [
          prompt,
          "",
          "Only the canonical hierarchy failed validation. Valid lens sections from earlier attempts are retained independently.",
          "Correct these exact hierarchy failures:",
          ...hierarchyCorrectionIssues.slice(-6).map((failure) => `- ${failure}`),
          "Return a complete replacement only because the hierarchy itself was invalid; preserve the accepted lens intent summarized in the repository evidence."
        ].join("\n")
      : prompt;
    let raw: string;
    try {
      const providerResult = await callArchitectureProviderWithTransportRetry({
        callProvider: input.callProvider,
        prompt: attemptPrompt,
        stableContext,
        stage: "canonical hierarchy",
        onProgress: input.onProgress,
        options: {
          structuredOutputSchema: boundedAntigravityStages
            ? ARCHICODE_CANONICAL_IMPORT_OUTPUT_SCHEMA
            : ARCHICODE_IMPORT_OUTPUT_SCHEMA
        }
      });
      hierarchyProviderCalls += providerResult.attempts;
      raw = providerResult.raw;
    } catch (error) {
      const failure = `Provider call failed: ${error instanceof Error ? error.message : String(error)}`;
      hierarchyProviderCalls += error instanceof ArchitectureProviderTransportExhaustedError ? error.attempts : 1;
      hierarchyFailures.push(failure);
      rejectedAttempts.push({ stage: "hierarchy", attempt, issues: [failure] });
      hierarchyTransportFailure = failure;
      break;
    }

    const parsed = parseArchitectureResponse(raw);
    // Preserve every healthy semantic lens the provider happened to return.
    // The definitive required set is known only after the proposed hierarchy
    // has been projected back onto repository evidence.
    mergeAcceptedLensPlans(acceptedLensPlans, parsed.spec, providerLensIds);
    if (!parsed.spec) {
      const issues = parsed.diagnostics.issues.length ? parsed.diagnostics.issues : ["Response was not valid architecture JSON."];
      hierarchyFailures.push(issues.join(" "));
      hierarchyCorrectionIssues.push(issues.join(" "));
      rejectedAttempts.push({ stage: "hierarchy", attempt, issues });
      continue;
    }

    let hierarchySpec: ArchitectureSpec = { ...parsed.spec, lenses: [] };
    let attemptRefinements: string[] = [];
    if (hierarchySpec.architecture.length >= 2) {
      const refined = canonicalRuntimeBoundaryRefinement(hierarchySpec, input);
      hierarchySpec = { ...refined.spec, lenses: [] };
      attemptRefinements = refined.refinements;
    }
    // hierarchySpec is already schema-validated provider output. Re-check its
    // schema without serializing it through the lossy initial-response parser.
    const validatedResult = architectureSpecSchema.safeParse(hierarchySpec);
    const validated: ParsedArchitectureResponse = {
      spec: validatedResult.success ? validatedResult.data : null,
      diagnostics: {
        ...parsed.diagnostics,
        architectureNodesRetained: validatedResult.success ? validatedResult.data.architecture.length : 0,
        architectureNodesDropped: validatedResult.success ? 0 : hierarchySpec.architecture.length,
        // The initial response may contain both the canonical hierarchy and
        // perspective lenses. Lens validation is deliberately handled after
        // the hierarchy is frozen, so lens defects must not consume hierarchy
        // retries or reject an otherwise valid canonical structure.
        issues: validatedResult.success
          ? [
              ...(parsed.diagnostics.architectureNodesDropped
                ? [`Dropped ${parsed.diagnostics.architectureNodesDropped} invalid architecture node${parsed.diagnostics.architectureNodesDropped === 1 ? "" : "s"}.`]
                : [])
            ]
          : ["The hierarchy failed schema validation after normalization."]
      }
    };
    const validationIssues = [
      ...((validated.spec?.architecture.length ?? 0) < 2 ? ["No usable functional hierarchy was returned."] : []),
      ...validated.diagnostics.issues
    ];
    if (!validated.spec || validationIssues.length) {
      hierarchyFailures.push(validationIssues.join(" ") || "The response was not valid architecture JSON.");
      hierarchyCorrectionIssues.push(validationIssues.join(" ") || "The response was not valid architecture JSON.");
      rejectedAttempts.push({ stage: "hierarchy", attempt, issues: validationIssues });
      continue;
    }

    hierarchySpec = { ...validated.spec, lenses: [] };
    const transformed = transformArchitecture({
      spec: hierarchySpec,
      scan: input.scan,
      parsed: input.parsed,
      fileGraph: input.fileGraph,
      inventory: input.inventory,
      levels: input.levels,
      detail: input.detail,
      granularity: input.granularity,
      semanticLinks: input.moduleGraph.semanticLinks,
      baselineGraph: input.moduleGraph
    });
    if (!transformed) {
      const issues = ["The validated hierarchy could not be projected onto repository evidence."];
      hierarchyFailures.push(issues[0]);
      hierarchyCorrectionIssues.push(issues[0]);
      rejectedAttempts.push({ stage: "hierarchy", attempt, issues });
      continue;
    }

    frozenSpec = hierarchySpec;
    frozenTransform = transformed;
    hierarchyDiagnostics = validated.diagnostics;
    canonicalRefinements = [
      ...attemptRefinements,
      ...transformed.notes.filter((note) =>
        note.startsWith("Normalized colliding architecture node id")
        || note.startsWith("Compiled ")
        || note.startsWith("Ignored ") && note.includes("architecture member claim")
      )
    ];
    break;
  }

  if (!frozenSpec || !frozenTransform || !hierarchyDiagnostics) {
    throw new Error(
      hierarchyTransportFailure
        ? `Architecture generation stopped after transport retries were exhausted. ${hierarchyTransportFailure}`
        : `Architecture generation failed after ${ARCHITECTURE_CONTENT_ATTEMPTS} content attempts. Canonical hierarchy never passed validation. ${hierarchyFailures.map((failure, index) => `Attempt ${index + 1}: ${failure}`).join(" ")}`
    );
  }

  input.onProgress?.(
    "Canonical hierarchy validation complete",
    `${hierarchyDiagnostics.architectureNodesRetained} hierarchy nodes passed after ${hierarchyAttempts} attempt${hierarchyAttempts === 1 ? "" : "s"}. `
    + `${canonicalRefinements.find((item) => item.startsWith("Compiled ")) ?? "All repository files were bound directly by provider anchors."} `
    + "The hierarchy is frozen while remaining lenses are completed."
  );

  const acceptedOmissions = validatedLensOmissions(hierarchyDiagnostics.omittedLensIds, input.scan);
  const confirmedApplicableOmissionIds = new Set<ArchitectureLensPlan["id"]>();
  frozenTransform = {
    ...frozenTransform,
    moduleGraph: reconcileProviderLensApplicability({
      graph: frozenTransform.moduleGraph,
      plans: acceptedLensPlans,
      omissions: acceptedOmissions,
      confirmedApplicableOmissionIds
    })
  };
  const applicableLensIds = (): ArchitectureLensPlan["id"][] => {
    const applicable = new Set(
      frozenTransform?.moduleGraph.projections
        ?.filter((projection) => projection.applicability?.status === "applicable")
        .map((projection) => projection.id) ?? []
    );
    return providerLensIds.filter((id) => applicable.has(id));
  };
  let requiredLensIds = applicableLensIds();
  const lensAttempts: Partial<Record<ArchitectureLensPlan["id"], number>> = {};
  const lensFailures: string[] = [];
  let lensProviderCalls = 0;
  for (const id of requiredLensIds) lensAttempts[id] = boundedAntigravityStages ? 0 : 1;
  const initiallyMissingLensIds = requiredLensIds.filter((id) => !acceptedLensPlans.has(id));
  const lensBatches = boundedAntigravityStages
    ? initiallyMissingLensIds.map((id) => [id])
    : initiallyMissingLensIds.length ? [initiallyMissingLensIds] : [];
  for (const batch of lensBatches) {
    let pendingLensIds = batch.filter((id) => requiredLensIds.includes(id) && !acceptedLensPlans.has(id));
    const contentAttempts = boundedAntigravityStages ? ARCHITECTURE_CONTENT_ATTEMPTS : 1;
    for (let contentAttempt = 1; contentAttempt <= contentAttempts && pendingLensIds.length; contentAttempt += 1) {
      for (const id of pendingLensIds) lensAttempts[id] = (lensAttempts[id] ?? 0) + 1;
      input.onProgress?.(
        boundedAntigravityStages
          ? `${contentAttempt === 1 ? "Generating" : "Correcting"} ${pendingLensIds.join(", ")} architecture lens (${contentAttempt}/2)`
          : "Correcting architecture lenses (2/2)",
        boundedAntigravityStages
          ? "The validated hierarchy remains frozen while this bounded perspective response is generated."
          : `${pendingLensIds.join(", ")} did not pass their initial validation. The accepted hierarchy and healthy lenses remain unchanged while these lenses receive one focused content correction.`
      );
      const lensPrompt = architectureLensStagePrompt({
        requestedLensIds: pendingLensIds,
        acceptedLensIds: [...acceptedLensPlans.keys()],
        hierarchy: frozenSpec,
        failures: lensFailures
      });
      try {
        const providerResult = await callArchitectureProviderWithTransportRetry({
          callProvider: input.callProvider,
          prompt: lensPrompt,
          stableContext,
          stage: boundedAntigravityStages ? `${pendingLensIds.join(", ")} architecture lens` : "architecture lens correction",
          onProgress: input.onProgress,
          options: { structuredOutputSchema: architectureLensOutputSchema(pendingLensIds) }
        });
        lensProviderCalls += providerResult.attempts;
        const parsed = parseArchitectureResponse(providerResult.raw);
        mergeAcceptedLensPlans(acceptedLensPlans, parsed.spec, pendingLensIds);
        for (const [id, omission] of validatedLensOmissions(parsed.diagnostics.omittedLensIds, input.scan)) {
          if (pendingLensIds.includes(id) && !acceptedLensPlans.has(id)) {
            acceptedOmissions.set(id, omission);
            confirmedApplicableOmissionIds.add(id);
          }
        }
        frozenTransform = {
          ...frozenTransform,
          moduleGraph: reconcileProviderLensApplicability({
            graph: frozenTransform.moduleGraph,
            plans: acceptedLensPlans,
            omissions: acceptedOmissions,
            confirmedApplicableOmissionIds
          })
        };
        requiredLensIds = applicableLensIds();
        const stillMissing = pendingLensIds.filter((id) => requiredLensIds.includes(id) && !acceptedLensPlans.has(id));
        if (!stillMissing.length) break;
        const issues = lensValidationIssues(parsed, stillMissing);
        lensFailures.push(issues.join(" "));
        for (const id of stillMissing) {
          rejectedAttempts.push({
            stage: id,
            attempt: lensAttempts[id] ?? contentAttempt,
            issues: issues.filter((issue) => issue.startsWith(`${id}:`))
          });
        }
        pendingLensIds = stillMissing;
      } catch (error) {
        const issue = `Provider call failed: ${error instanceof Error ? error.message : String(error)}`;
        lensProviderCalls += error instanceof ArchitectureProviderTransportExhaustedError ? error.attempts : 1;
        lensFailures.push(issue);
        for (const id of pendingLensIds) {
          rejectedAttempts.push({ stage: id, attempt: lensAttempts[id] ?? contentAttempt, issues: [issue] });
        }
        break;
      }
    }
  }

  requiredLensIds = applicableLensIds();
  const missingLensIds = requiredLensIds.filter((id) => !acceptedLensPlans.has(id));
  if (missingLensIds.length) {
    throw new Error(
      `Applicable architecture-lens generation failed after ${ARCHITECTURE_CONTENT_ATTEMPTS} content attempts. Missing: ${missingLensIds.join(", ")}. `
      + `${lensFailures.join(" ")} The detected repository evidence still marks these lenses applicable, so they were not silently omitted.`
    );
  }

  const lensPlans = requiredLensIds.flatMap((id) => {
    const plan = acceptedLensPlans.get(id);
    return plan ? [plan] : [];
  });
  const diagnostics: ImportArchitectureValidationDiagnostics = {
    ...hierarchyDiagnostics,
    attempts: hierarchyProviderCalls + lensProviderCalls,
    stageAttempts: { hierarchy: hierarchyAttempts, lenses: lensAttempts },
    rejectedAttempts,
    lensIdsRetained: lensPlans.map((lens) => lens.id),
    missingLensIds: [],
    omittedLensIds: (frozenTransform.moduleGraph.projections ?? []).flatMap((projection) => {
      if (
        !PROVIDER_SEMANTIC_LENS_IDS.includes(projection.id as typeof PROVIDER_SEMANTIC_LENS_IDS[number])
        || projection.applicability?.status === "applicable"
        || !projection.applicability
      ) return [];
      return [{
        id: projection.id as ArchitectureLensPlan["id"],
        status: projection.applicability.status,
        reason: projection.applicability.reason,
        evidenceMembers: projection.applicability.evidence
      }];
    }),
    evidenceBudget: evidenceContext.diagnostics,
    ...(canonicalRefinements.length ? { canonicalRefinements } : {}),
    issues: [
      ...(hierarchyDiagnostics.providerConfidenceFieldsIgnored
        ? [`Ignored ${hierarchyDiagnostics.providerConfidenceFieldsIgnored} provider relationship confidence value(s); confidence was derived from evidence provenance.`]
        : [])
    ]
  };
  input.onProgress?.(
    "Architecture synthesis validation complete",
    `${diagnostics.architectureNodesRetained} hierarchy nodes and ${lensPlans.length}/${requiredLensIds.length} applicable lenses passed independently without replacing accepted components.`
  );
  return {
    annotations: sanitizeAnnotations(frozenTransform.annotations, frozenTransform.moduleGraph),
    analysis: frozenSpec.analysis,
    lensPlans,
    organizedGraph: frozenTransform.moduleGraph,
    allowHierarchicalRefinement: true,
    diagnostics,
    synthesisStatus: "complete"
  };
}

export type CompiledLensRepairResult = {
  lensPlans: ArchitectureLensPlan[];
  requestedLensIds: ArchitectureLensPlan["id"][];
  replacementLensIds: ArchitectureLensPlan["id"][];
  diagnostics: ImportArchitectureValidationDiagnostics;
};

/**
 * Request a complete replacement for lens plans that failed after evidence
 * resolution. The original plan was content attempt one; this focused replacement
 * is the second and final content attempt. Transport retries remain independent.
 */
export async function requestCompiledLensRepairs(input: MapperInput & {
  lensPlans: ArchitectureLensPlan[];
  failures: LensCompilationDiagnostics[];
}): Promise<CompiledLensRepairResult> {
  const requestedLensIds = [...new Set(input.failures.map((failure) => failure.lensId))];
  const currentById = new Map(input.lensPlans.map((plan) => [plan.id, plan]));
  const evidenceContext = groundTruthContext(input);
  const stableContext = [
    "Immutable deterministic repository evidence for a targeted compiled architecture-lens repair:",
    evidenceContext.json
  ].join("\n");
  const prompt = [
    "archicodeCompiledLensRepair",
    "You are repairing only the failed perspective lenses of a reverse-engineered architecture atlas.",
    "The canonical evidence hierarchy and every healthy lens are already accepted and MUST NOT be returned or changed.",
    "The prior plans passed JSON-level checks but failed after evidence paths were resolved, unsupported nodes were dropped, types were canonicalized, and generic relationships were filtered.",
    "Return truthful human-scale flows that a skilled engineer or architect would use. Do not invent repository implementation or deployment state.",
    "Perspective-specific generation and validation contracts:",
    ...perspectiveContractLines(requestedLensIds.map(perspectiveKindForLens)).map((contract) => `- ${contract}`),
    "Every non-context node needs at least one exact repository file or directory in evidenceMembers. Only a user-journey actor/context note may set contextOnly=true.",
    "Natural-language prompts and policies prove declared behavior only. Do not turn them into durable storage, a completed external action, or an embedded dataset unless the deterministic evidence contains a matching sink, channel, or catalog.",
    "Use these canonical semantic roles (synonyms will be normalized):",
    "- functional: capability",
    "- user-journey: actor, trigger, journey-step, decision, outcome",
    "- runtime: runtime-step, external-boundary, data-contract, event",
    "- data: data-owner, data-entity, data-state, data-store, data-transform, data-sync, migration (data-state is transient/in-memory; data-store requires a concrete durable sink)",
    "- infrastructure: delivery-automation, build-artifact, deployable, hosting, managed-resource, external-boundary",
    "- code: module, component",
    "Relationships must have specific directional verb phrases. Keep every canvas connected; do not submit isolated inventory items.",
    "Use node.parentId for at most one meaningful drill-down level. Keep the top canvas near seven subjects; place additional useful detail under a parent. A drill-down needs at least two children and a useful child-to-child relationship. Relationships may not cross canvases. Simple perspectives may remain flat.",
    "Exact post-compilation failures:",
    JSON.stringify(input.failures.map((failure) => ({
      lensId: failure.lensId,
      issues: failure.issues,
      proposedNodes: failure.proposedNodes,
      resolvedNodes: failure.resolvedNodes,
      proposedEdges: failure.proposedEdges,
      emittedEdges: failure.emittedEdges,
      droppedNodes: failure.droppedNodes,
      droppedEdges: failure.droppedEdges,
      normalizedTypes: failure.normalizedTypes,
      previousPlan: currentById.get(failure.lensId) ?? null
    }))),
    "Return ONLY an archicodeImport JSON object with a lenses array containing exactly the requested repaired lenses.",
    `Requested lens ids: ${requestedLensIds.join(", ")}.`,
    "Do not return projectNode, architecture, edgeLabels, analysis, summary, relationship confidence, or healthy lenses.",
    "If repository evidence cannot support a requested lens, omit it instead of fabricating one.",
    "Required envelope shape:",
    JSON.stringify({ archicodeImport: { lenses: [{ id: requestedLensIds[0] ?? "functional", nodes: [{ id: "stable-local-id", parentId: "optional-drilldown-parent-id", title: "Human title", type: "canonical-role", description: "Grounded responsibility", evidenceMembers: ["exact/repository/path"] }], edges: [{ source: "stable-local-id", target: "another-local-id", label: "specific directional relationship" }] }] } }, null, 2)
  ].join("\n\n");
  input.onProgress?.(
    "Repairing compiled architecture lenses",
    `${requestedLensIds.join(", ")} failed after evidence resolution. The hierarchy and healthy lenses remain unchanged.`
    + (evidenceContext.diagnostics.constrained
      ? ` The selected provider transport limited this correction to ${evidenceContext.diagnostics.selectedEvidenceCharacters.toLocaleString()} of ${evidenceContext.diagnostics.fullEvidenceCharacters.toLocaleString()} repository-evidence characters; the same deterministic evidence set is used for every transport retry.`
      : "")
  );
  const providerResult = await callArchitectureProviderWithTransportRetry({
    callProvider: input.callProvider,
    prompt,
    stableContext,
    stage: "compiled architecture lens correction",
    onProgress: input.onProgress,
    options: { structuredOutputSchema: architectureLensOutputSchema(requestedLensIds) }
  });
  const parsed = parseArchitectureResponse(providerResult.raw, requestedLensIds);
  const replacements = parsed.spec
    ? sanitizedLensPlans(parsed.spec).filter((plan) => requestedLensIds.includes(plan.id))
    : [];
  const replacementsById = new Map(replacements.map((plan) => [plan.id, plan]));
  const lensPlans = input.lensPlans
    .filter((plan) => !replacementsById.has(plan.id))
    .concat(replacements);
  const replacementLensIds = replacements.map((plan) => plan.id);
  const missingReplacementIds = requestedLensIds.filter((id) => !replacementsById.has(id));
  const relevantIssues = parsed.diagnostics.issues.filter((issue) =>
    requestedLensIds.some((id) => issue.startsWith(`${id} lens`))
  );
  if (missingReplacementIds.length) {
    const rejectionReasons = relevantIssues.length
      ? relevantIssues.join(" ")
      : "The response contained no usable requested lens plan.";
    throw new Error(
      `Compiled-lens repair returned ${replacementLensIds.length}/${requestedLensIds.length} applicable replacement lens plans. `
      + `Missing: ${missingReplacementIds.join(", ")}. ${rejectionReasons} Applicable lenses were not silently omitted.`
    );
  }
  return {
    lensPlans,
    requestedLensIds,
    replacementLensIds,
    diagnostics: {
      ...parsed.diagnostics,
      evidenceBudget: evidenceContext.diagnostics
    }
  };
}

/** Drop invalid optional annotation fields while preserving canonical graph evidence. */
function sanitizeAnnotations(annotations: ImportAnnotations, graph: ModuleGraph): ImportAnnotations {
  const clusterIds = new Set(graph.clusters.map((cluster) => cluster.id));
  const tierById = new Map(graph.clusters.map((cluster) => [cluster.id, cluster.tier]));
  const colorPattern = /^#[0-9a-fA-F]{6}$/;
  const seen = new Set<string>();
  const clusters = annotations.clusters.filter((cluster) => {
    if (!clusterIds.has(cluster.id) || seen.has(cluster.id)) return false;
    seen.add(cluster.id);
    return true;
  }).map((cluster) => ({
    ...cluster,
    mergeInto: cluster.mergeInto && clusterIds.has(cluster.mergeInto) && tierById.get(cluster.mergeInto) === tierById.get(cluster.id)
      ? cluster.mergeInto
      : undefined,
    visual: cluster.visual
      ? {
          backgroundColor: cluster.visual.backgroundColor && colorPattern.test(cluster.visual.backgroundColor) ? cluster.visual.backgroundColor : undefined,
          shape: cluster.visual.shape && nodeVisualShapeSchema.safeParse(cluster.visual.shape).success ? cluster.visual.shape : undefined
        }
      : undefined
  }));
  const groups = annotations.groups
    .map((group) => ({
      ...group,
      color: group.color && colorPattern.test(group.color) ? group.color : undefined,
      memberClusterIds: group.memberClusterIds.filter((memberId) => clusterIds.has(memberId))
    }))
    .filter((group) => group.name.trim() && group.memberClusterIds.length);
  const edgePairs = new Set(graph.edges.map((edge) => `${edge.source} ${edge.target}`));
  const edgeLabels = annotations.edgeLabels.filter((edgeLabel) => edgePairs.has(`${edgeLabel.source} ${edgeLabel.target}`));
  return { ...annotations, clusters, groups, edgeLabels };
}
