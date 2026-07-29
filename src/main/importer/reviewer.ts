import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  archicodeNodeSchema,
  codebaseReviewPartitionBudget,
  flowEdgeSchema,
  flowSchema,
  nodeVisualSchema,
  type ArchicodeNode,
  type Flow,
  type FlowEdge,
  type ResearchGraphOperation
} from "../../shared/schema";
import { projectStatePath, readJson, writeJson } from "../storage/persistence";
import {
  CodebaseImportCancelledError,
  type CodebaseImportProgress,
  type CodebaseImportProviderCallOptions,
  type CodebaseImportReviewEffort,
  type RepoScan
} from "./types";
import type { ContentInventory } from "./inventory";
import { isGenericEdgeLabel, meaningfulAcceptanceCriteria } from "./coherence";
import {
  allowedPerspectiveConceptTypes,
  PERSPECTIVE_CONTRACTS,
  perspectiveContractText
} from "./perspectiveContracts";
import { ARCHICODE_IMPORT_REVIEW_OUTPUT_SCHEMA } from "./structuredOutput";
import {
  isSemanticNodeType,
  semanticLensIdForPerspective,
  semanticRoleFamilies
} from "./semanticRoles";

const REVIEW_LEDGER_FILE = "import-review-latest.json";
const REVIEW_CHECKPOINT_FILE = "import-review-checkpoint.json";
const MAX_SOURCE_BYTES = 2_800;
const MAX_SOURCE_SLICES_PER_UNIT = 14;
const MAX_NODES_PER_UNIT = 14;
const MAX_PATCH_RETRIES = 1;
const REVIEW_PROVIDER_ATTEMPTS = 4;
const REVIEW_INACTIVITY_TIMEOUT_MS = 10 * 60_000;
const REVIEW_PARTITION_TIMEOUT_MS = REVIEW_PROVIDER_ATTEMPTS * REVIEW_INACTIVITY_TIMEOUT_MS;
const REVIEW_ACTIVE_GRACE_MS = 30_000;
const REVIEW_CANCELLATION_POLL_MS = 250;
const REVIEW_PREFLIGHT_CONCURRENCY = 2;

class ReviewProviderTimeoutError extends Error {
  attempts: number;

  constructor(message: string, attempts = 1) {
    super(message);
    this.name = "ReviewProviderTimeoutError";
    this.attempts = attempts;
  }
}

const reviewCitationSchema = z.object({
  path: z.string().trim().min(1),
  line: z.number().int().positive().optional(),
  fact: z.string().trim().min(1).optional()
});

const nodeContentPatchSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().min(1).max(8_000).optional(),
  type: z.string().trim().min(1).max(80).optional(),
  techStack: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(600)).max(8).optional(),
  visual: nodeVisualSchema.optional(),
  setProperties: z.record(z.string().max(2_000)).optional(),
  removeProperties: z.array(z.string().trim().min(1)).max(12).optional()
});

const includedSubjectPatchSchema = nodeContentPatchSchema.extend({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(8_000),
  type: z.string().trim().min(1).max(80)
});

const reviewEditSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("update-flow"),
    flowId: z.string(),
    patch: z.object({
      name: z.string().trim().min(1).max(140).optional(),
      description: z.string().trim().min(1).max(4_000).optional(),
      question: z.string().trim().min(1).max(600).optional(),
      confidence: z.enum(["high", "medium", "exploratory"]).optional(),
      addLimitations: z.array(z.string().trim().min(1).max(600)).max(6).optional()
    }),
    reason: z.string().trim().min(1),
    citations: z.array(reviewCitationSchema).max(12).default([])
  }),
  z.object({
    kind: z.literal("update-node"),
    flowId: z.string(),
    nodeId: z.string(),
    patch: nodeContentPatchSchema,
    reason: z.string().trim().min(1),
    citations: z.array(reviewCitationSchema).min(1).max(12)
  }),
  z.object({
    kind: z.literal("update-edge"),
    flowId: z.string(),
    edgeId: z.string(),
    patch: z.object({
      label: z.string().trim().min(1).max(160).optional(),
      lineStyle: z.enum(["solid", "dashed", "dotted"]).optional(),
      animated: z.boolean().optional(),
      bidirectional: z.boolean().optional()
    }),
    reason: z.string().trim().min(1),
    citations: z.array(reviewCitationSchema).min(1).max(12)
  }),
  z.object({
    kind: z.literal("exclude-perspective-node"),
    flowId: z.string(),
    nodeId: z.string(),
    reason: z.string().trim().min(1),
    citations: z.array(reviewCitationSchema).min(1).max(12)
  }),
  z.object({
    kind: z.literal("exclude-perspective-edge"),
    flowId: z.string(),
    edgeId: z.string(),
    reason: z.string().trim().min(1),
    citations: z.array(reviewCitationSchema).min(1).max(12)
  }),
  z.object({
    kind: z.literal("include-subject"),
    flowId: z.string(),
    subjectRefId: z.string(),
    patch: includedSubjectPatchSchema,
    reason: z.string().trim().min(1),
    citations: z.array(reviewCitationSchema).min(1).max(12)
  }),
  z.object({
    kind: z.literal("include-relationship"),
    flowId: z.string(),
    sourceSubjectRefId: z.string(),
    targetSubjectRefId: z.string(),
    label: z.string().trim().min(1).max(160),
    reason: z.string().trim().min(1),
    citations: z.array(reviewCitationSchema).min(1).max(12)
  }),
  z.object({
    kind: z.literal("create-lens-concept"),
    flowId: z.string(),
    nodeKey: z.string().trim().min(1).max(80).regex(/^[a-z0-9][a-z0-9-]*$/),
    title: z.string().trim().min(1).max(120),
    type: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(4_000),
    relationships: z.array(z.object({
      direction: z.enum(["from-concept", "to-concept"]),
      subjectRefId: z.string().trim().min(1),
      label: z.string().trim().min(1).max(160)
    })).max(6).default([]),
    reason: z.string().trim().min(1),
    citations: z.array(reviewCitationSchema).min(1).max(12)
  })
]);

const reviewResponseSchema = z.object({
  summary: z.string().default(""),
  findings: z.array(z.string()).max(20).default([]),
  edits: z.array(reviewEditSchema).max(30).default([]),
  unresolved: z.array(z.string()).max(20).default([])
});

export type ImportReviewLedger = {
  version: 1;
  runId: string;
  status: "running" | "complete" | "partial" | "failed";
  objective: string;
  startedAt: string;
  completedAt?: string;
  totalUnits: number;
  /** Total units the exhaustive legacy partitioner could have produced. */
  totalPlannedUnits: number;
  reviewedUnits: number;
  totalSubjects: number;
  reviewedSubjectIds: string[];
  totalSourceFiles: number;
  reviewedSourceFiles: string[];
  /** Repository files cited by edits that passed deterministic validation and were applied. */
  citedSourceFiles: string[];
  totalSourceSlices: number;
  reviewedSourceSlices: string[];
  proposedEdits: number;
  appliedEdits: number;
  rejectedBatches: number;
  rejectedBatchReasons: Array<{
    unitId: string;
    attempt: number;
    reasons: string[];
  }>;
  /** Provider invocations that threw or timed out before returning a review response. */
  failedProviderAttempts: number;
  /** Number of later invocations that resumed safely completed review units. */
  resumeCount: number;
  /** Separates work preserved from earlier invocations from work performed by the current resume. */
  invocations?: Array<{
    id: string;
    kind: "initial" | "resume";
    startedAt: string;
    completedAt?: string;
    startingCompletedUnits: number;
    completedUnits: number;
    providerAttempts: number;
    failedProviderAttempts: number;
    rejectedBatches: number;
    appliedEdits: number;
    status: "running" | "complete" | "partial";
  }>;
  findings: string[];
  unresolved: string[];
  limitations: string[];
  unitResults: Array<{
    unitId: string;
    flowId: string;
    kind: ReviewUnit["kind"];
    purpose: string;
    priority: number;
    anomalySignals: string[];
    startedAt: string;
    completedAt: string;
    durationMs: number;
    providerAttempts: number;
    failedProviderAttempts: number;
    proposedEdits: number;
    appliedEdits: number;
    appliedChanges: Array<z.infer<typeof reviewEditSchema>>;
    rejectedBatches: Array<{
      attempt: number;
      reasons: string[];
    }>;
    findings: string[];
    unresolved: string[];
  }>;
};

type ReviewFlow = Flow & { evidenceFlow: boolean };
type SourceSlice = { path: string; offset: number; length: number };
type ReviewUnit = {
  id: string;
  kind: "evidence" | "perspective" | "global";
  flowId: string;
  flowName: string;
  nodeIds: string[];
  sourceSlices: SourceSlice[];
  purpose: string;
  priority: number;
  anomalySignals: string[];
};

type PrefetchedReview = {
  raw?: string;
  error?: Error;
  providerAttempts: number;
  failedProviderAttempts: number;
  startedAt: string;
  startedAtMs: number;
  partitionDeadlineMs: number;
};

export type ImportReviewResult = {
  operations: ResearchGraphOperation[];
  ledger: ImportReviewLedger;
};

type ImportReviewCheckpoint = {
  version: 1;
  baselineFingerprint: string;
  unitPlanFingerprint: string;
  updatedAt: string;
  completedUnitIds: string[];
  operations: ResearchGraphOperation[];
  ledger: ImportReviewLedger;
};

function reviewFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function readReviewCheckpoint(projectRoot: string): Promise<ImportReviewCheckpoint | null> {
  try {
    const checkpoint = await readJson<ImportReviewCheckpoint | null>(
      projectStatePath(projectRoot, "runtime", REVIEW_CHECKPOINT_FILE),
      null
    );
    return checkpoint?.version === 1
      && typeof checkpoint.baselineFingerprint === "string"
      && typeof checkpoint.unitPlanFingerprint === "string"
      && Array.isArray(checkpoint.completedUnitIds)
      && Array.isArray(checkpoint.operations)
      ? checkpoint
      : null;
  } catch {
    return null;
  }
}

async function writeReviewCheckpoint(
  projectRoot: string,
  checkpoint: ImportReviewCheckpoint,
  persist: boolean
): Promise<void> {
  if (!persist) return;
  await writeJson(projectStatePath(projectRoot, "runtime", REVIEW_CHECKPOINT_FILE), checkpoint);
}

const PROTECTED_PROPERTIES = new Set([
  "Code role",
  "Evidence basis",
  "Dependency centrality",
  "Entrypoint reachable",
  "Dependency cycle",
  "Dependency community",
  "Repository boundary",
  "Routes",
  "Runtime interactions",
  "Included because",
  "Canonical code anchors",
  "Evidence paths",
  "Evidence status",
  "Claim basis",
  "Storage durability",
  "Declared behavior evidence",
  "Semantic safeguards",
  "Interpretation boundary"
]);

function cloneOperations(operations: ResearchGraphOperation[]): ResearchGraphOperation[] {
  return structuredClone(operations);
}

function nodeFromCreateOperation(operation: Extract<ResearchGraphOperation, { kind: "create-node" }>, index: number): ArchicodeNode {
  return archicodeNodeSchema.parse({
    ...operation.node,
    position: "position" in operation.node && operation.node.position && "x" in operation.node.position
      ? operation.node.position
      : { x: 120 + (index % 4) * 340, y: 120 + Math.floor(index / 4) * 230 },
    updatedAt: ""
  });
}

function materializeFlows(operations: ResearchGraphOperation[], baseFlowId: string): ReviewFlow[] {
  const update = operations.find((operation): operation is Extract<ResearchGraphOperation, { kind: "update-flow" }> => operation.kind === "update-flow" && operation.flowId === baseFlowId);
  const nodes = operations
    .filter((operation): operation is Extract<ResearchGraphOperation, { kind: "create-node" }> => operation.kind === "create-node" && operation.flowId === baseFlowId)
    .map(nodeFromCreateOperation);
  const evidence = flowSchema.parse({
    id: baseFlowId,
    name: update?.patch.name ?? "Codebase Structure (Evidence)",
    description: update?.patch.description ?? "Code-derived architecture evidence.",
    ignored: false,
    nodes,
    edges: operations.flatMap((operation) => operation.kind === "create-edge" && operation.flowId === baseFlowId ? [flowEdgeSchema.parse(operation.edge)] : []),
    subflows: operations.flatMap((operation) => operation.kind === "create-subflow" && operation.flowId === baseFlowId ? [operation.subflow] : []),
    groups: operations.flatMap((operation) => operation.kind === "create-group" && operation.flowId === baseFlowId ? [operation.group] : []),
    updatedAt: ""
  });
  return [
    { ...evidence, evidenceFlow: true },
    ...operations.flatMap((operation) => operation.kind === "create-flow" ? [{ ...flowSchema.parse(operation.flow), evidenceFlow: false }] : [])
  ];
}

function normalizedRepoPath(value: string): string | null {
  const normalized = value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || path.isAbsolute(normalized)) return normalized === "." ? "." : null;
  return normalized;
}

function nodeClaimsPath(node: ArchicodeNode, filePath: string): boolean {
  return (node.implementationScope?.claims ?? []).some((claim) => {
    const claimed = normalizedRepoPath(claim.path);
    if (!claimed) return false;
    return claim.kind === "directory"
      ? claimed === "." || filePath === claimed || filePath.startsWith(`${claimed}/`)
      : filePath === claimed;
  });
}

function bestNodeForFile(nodes: ArchicodeNode[], filePath: string): ArchicodeNode | undefined {
  return nodes
    .filter((node) => node.subjectRef?.kind === "code" && nodeClaimsPath(node, filePath))
    .sort((left, right) => {
      const specificity = (node: ArchicodeNode): number => Math.max(...(node.implementationScope?.claims ?? []).flatMap((claim) => {
        const claimed = normalizedRepoPath(claim.path);
        if (!claimed) return [];
        if (claim.kind !== "directory" && claimed === filePath) return [100_000 + claimed.length];
        if (claim.kind === "directory" && (claimed === "." || filePath === claimed || filePath.startsWith(`${claimed}/`))) return [claimed.length];
        return [];
      }), -1);
      return specificity(right) - specificity(left);
    })[0];
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

async function mapWithConcurrency<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let nextIndex = 0;
  const run = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      await worker(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => run()));
}

function sourceSliceKey(slice: SourceSlice): string {
  return `${slice.path}@${slice.offset}:${slice.length}`;
}

function slicesForFile(file: RepoScan["files"][number]): SourceSlice[] {
  if (file.sizeBytes <= 0) return [{ path: file.relPath, offset: 0, length: MAX_SOURCE_BYTES }];
  const slices: SourceSlice[] = [];
  for (let offset = 0; offset < file.sizeBytes; offset += MAX_SOURCE_BYTES) {
    slices.push({ path: file.relPath, offset, length: Math.min(MAX_SOURCE_BYTES, file.sizeBytes - offset) });
  }
  return slices;
}

function sourceReviewPriority(file: RepoScan["files"][number], hotspotCategories: string[] = []): number {
  const name = file.relPath.toLowerCase();
  let score = 0;
  if (/(^|\/)(readme|architecture|overview)(\.|$)/.test(name)) score += 100;
  if (/(^|\/)(package\.json|pubspec\.yaml|cargo\.toml|go\.mod|pyproject\.toml|pom\.xml|build\.gradle(?:\.kts)?|wrangler\.toml|dockerfile)$/.test(name)) score += 80;
  if (/(^|\/)(main|index|app|server|bootstrap|entrypoint)\.[^/]+$/.test(name)) score += 70;
  if (/(route|router|screen|page|database|storage|repository|schema|migration|deploy|infra|workflow)/.test(name)) score += 35;
  if (file.role === "production") score += 15;
  if (file.role === "config" || file.role === "migration") score += 10;
  if (hotspotCategories.includes("runtime-boundary")) score += 90;
  if (hotspotCategories.includes("runtime-contract") || hotspotCategories.includes("route")) score += 70;
  if (hotspotCategories.includes("business-rule") || hotspotCategories.includes("human-facing-contract")) score += 65;
  if (hotspotCategories.includes("application-state") || hotspotCategories.includes("user-interface")) score += 45;
  return score;
}

function nodeEvidencePaths(node: ArchicodeNode): string[] {
  return [...new Set([
    ...(node.implementationScope?.claims ?? []).map((claim) => normalizedRepoPath(claim.path)).filter((value): value is string => Boolean(value)),
    ...(node.customProperties["Evidence paths"] ?? "").split(",").map((value) => normalizedRepoPath(value.trim())).filter((value): value is string => Boolean(value))
  ])];
}

function pathCoveredByFlow(flow: ReviewFlow, evidencePath: string): boolean {
  return flow.nodes.some((node) => nodeEvidencePaths(node).some((claimed) => claimed === evidencePath || evidencePath.startsWith(`${claimed}/`) || claimed.startsWith(`${evidencePath}/`)));
}

function hotspotCategoriesForLens(kind: string | undefined): Set<string> {
  if (kind === "product-capabilities") return new Set(["business-rule", "human-facing-contract", "user-interface", "application-state", "behavior", "route"]);
  if (kind === "user-journeys") return new Set(["user-interface", "application-state", "behavior", "route", "runtime-contract"]);
  if (kind === "runtime-integrations") return new Set(["entrypoint", "runtime-boundary", "runtime-contract", "route"]);
  if (kind === "execution-traces") return new Set(["entrypoint", "runtime-boundary", "runtime-contract", "route"]);
  if (kind === "data-persistence") return new Set(["application-state", "business-rule", "runtime-contract"]);
  if (kind === "cloud-infrastructure") return new Set(["entrypoint", "runtime-boundary", "runtime-contract"]);
  if (kind === "system-context") return new Set(["entrypoint", "runtime-boundary"]);
  return new Set();
}

function hotspotCategoryOrder(kind: string | undefined): string[] {
  if (kind === "product-capabilities") return ["business-rule", "human-facing-contract", "user-interface", "application-state", "behavior", "route"];
  if (kind === "user-journeys") return ["user-interface", "application-state", "behavior", "route", "runtime-contract"];
  if (kind === "runtime-integrations") return ["runtime-boundary", "runtime-contract", "route", "entrypoint"];
  if (kind === "execution-traces") return ["entrypoint", "runtime-boundary", "runtime-contract", "route"];
  if (kind === "data-persistence") return ["application-state", "business-rule", "runtime-contract"];
  if (kind === "cloud-infrastructure") return ["runtime-boundary", "entrypoint", "runtime-contract"];
  if (kind === "system-context") return ["runtime-boundary", "entrypoint"];
  return [];
}

function bestHotspotForFlow(flow: ReviewFlow, hotspots: NonNullable<ContentInventory["evidenceHotspots"]>) {
  const order = hotspotCategoryOrder(flow.perspective?.kind);
  return [...hotspots].sort((left, right) => {
    const rank = (categories: string[]): number => {
      const indexes = categories.map((category) => order.indexOf(category)).filter((index) => index >= 0);
      return indexes.length ? Math.min(...indexes) : Number.MAX_SAFE_INTEGER;
    };
    return rank(left.categories) - rank(right.categories) || left.offset - right.offset;
  })[0];
}

function hotspotPathsForFlow(flow: ReviewFlow, inventory?: ContentInventory): string[] {
  const accepted = hotspotCategoriesForLens(flow.perspective?.kind);
  if (!accepted.size) return [];
  return [...new Set((inventory?.evidenceHotspots ?? [])
    .filter((hotspot) => hotspot.categories.some((category) => accepted.has(category)))
    .map((hotspot) => hotspot.file))];
}

function largestFlowComponentSize(flow: ReviewFlow, nodeIds: string[]): number {
  const allowed = new Set(nodeIds);
  const adjacency = new Map(nodeIds.map((id) => [id, new Set<string>()]));
  for (const edge of flow.edges) {
    if (!allowed.has(edge.source) || !allowed.has(edge.target)) continue;
    adjacency.get(edge.source)?.add(edge.target);
    adjacency.get(edge.target)?.add(edge.source);
  }
  const seen = new Set<string>();
  let largest = 0;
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
    largest = Math.max(largest, size);
  }
  return largest;
}

function perspectiveAnomalies(flow: ReviewFlow, inventory?: ContentInventory): { priority: number; signals: string[] } {
  const nodes = flow.nodes.filter((node) => node.id !== "node-project");
  const connected = new Set(flow.edges.flatMap((edge) => [edge.source, edge.target]));
  const isolated = nodes.filter((node) => !connected.has(node.id)).length;
  const signals: string[] = [];
  let priority = 10;
  if (!flow.edges.length && nodes.length > 1) {
    priority += 70;
    signals.push("multiple subjects but zero relationships");
  }
  const disconnectedRatio = nodes.length ? isolated / nodes.length : 0;
  const largestComponent = largestFlowComponentSize(flow, nodes.map((node) => node.id));
  const narrativeLens = !["product-capabilities", "modules-components", "dependency-health"].includes(flow.perspective?.kind ?? "");
  if (narrativeLens && nodes.length >= 4 && largestComponent / nodes.length < 0.7) {
    priority += 60;
    signals.push(`the largest connected story covers only ${largestComponent}/${nodes.length} subjects`);
  }
  if (nodes.length >= 4 && (flow.perspective?.kind === "system-context" ? disconnectedRatio >= 0.5 : disconnectedRatio > 0.5)) {
    priority += 45;
    signals.push(`${isolated}/${nodes.length} subjects are disconnected`);
  }
  if (nodes.length <= 2) {
    priority += 25;
    signals.push("very low subject coverage");
  }
  const kind = flow.perspective?.kind;
  const highValuePaths = hotspotPathsForFlow(flow, inventory);
  const uncoveredHighValuePaths = highValuePaths.filter((sourcePath) => !pathCoveredByFlow(flow, sourcePath));
  const genericRelationships = flow.edges.filter((edge) => /^(?:imports?|dependency|depends? on|uses?|connects? to)(?:\s*\(\d+\))?$/i.test(edge.label?.trim() ?? ""));
  if (flow.edges.length >= 4 && genericRelationships.length / flow.edges.length > 0.4) {
    priority += 40;
    signals.push(`${genericRelationships.length}/${flow.edges.length} relationships are generic plumbing labels`);
  }
  if (kind === "product-capabilities") {
    const capabilityNodes = nodes.filter((node) => /capability/i.test(node.type));
    if (nodes.length >= 3 && capabilityNodes.length / nodes.length < 0.6) {
      priority += 75;
      signals.push("product lens is dominated by technical modules rather than user/business capabilities");
    }
    if (uncoveredHighValuePaths.length) {
      priority += 65;
      signals.push(`product lens omits behavioral evidence from ${uncoveredHighValuePaths.slice(0, 6).join(", ")}`);
    }
    const productText = nodes.map((node) => `${node.title} ${node.description}`).join(" ").toLowerCase();
    const uncoveredContracts = (inventory?.behavioralContracts ?? []).filter((contract) => {
      const nodeTerms = new Set(productText.match(/[a-z][a-z0-9-]{2,}/g) ?? []);
      return contract.terms.filter((term) => nodeTerms.has(term)).length < Math.min(2, Math.max(1, contract.terms.length));
    });
    if (uncoveredContracts.length >= 2) {
      priority += 90;
      signals.push(`product lens collapses ${uncoveredContracts.length} distinct source-observed behaviors, including ${uncoveredContracts.slice(0, 4).map((contract) => contract.title).join("; ")}`);
    }
  }
  if (kind === "user-journeys") {
    const journeyNodes = nodes.filter((node) => /^(actor|trigger|journey-step|decision|outcome)$/.test(node.type));
    const orderedEdges = flow.edges.filter((edge) => edge.evidence?.relationKinds.includes("user-flow"));
    if (journeyNodes.length / Math.max(1, nodes.length) < 0.6 || orderedEdges.length < Math.max(1, journeyNodes.length - 1)) {
      priority += 80;
      signals.push("UX lens does not form an ordered actor/trigger/step/decision/outcome journey");
    }
    if (uncoveredHighValuePaths.length >= 2) {
      priority += 35;
      signals.push(`journey lens does not cover interaction evidence from ${uncoveredHighValuePaths.slice(0, 5).join(", ")}`);
    }
  }
  if (kind === "system-context") {
    const boundaryNodes = nodes.filter((node) => node.type === "external-system"
      || /(?:entrypoint|runtime|route|boundary|manifest|deployable|host|external)/i.test(`${node.title} ${node.description} ${node.customProperties["Included because"] ?? ""}`));
    const internalNodes = nodes.filter((node) => /^(?:assets?|components?|router|routes?|src|stores?|state|views?|widgets?)$/i.test(node.title.trim()));
    if ((nodes.length >= 3 && boundaryNodes.length < Math.min(2, nodes.length)) || internalNodes.length > Math.floor(nodes.length / 3)) {
      priority += 95;
      signals.push(`system context exposes ${internalNodes.length}/${nodes.length} obvious internal areas and only ${boundaryNodes.length} evidenced process/trust/entrypoint/external boundaries`);
    }
  }
  if (kind === "runtime-integrations") {
    const runtimeText = JSON.stringify({
      nodes: nodes.map((node) => ({ title: node.title, description: node.description, interactions: node.customProperties["Runtime interactions"] })),
      edges: flow.edges.map((edge) => edge.label)
    }).toLowerCase();
    const missingTargets = [...new Set((inventory?.interactions ?? [])
      .filter((interaction) => ["http-call", "http-url", "http-route", "ipc-handle", "ipc-send", "event-publish", "event-subscribe"].includes(interaction.kind))
      .map((interaction) => interaction.target)
      .filter((target) => target && !runtimeText.includes(target.toLowerCase())))];
    if (missingTargets.length) {
      priority += 70;
      signals.push(`runtime lens omits observed contracts: ${missingTargets.slice(0, 6).join(", ")}`);
    }
    const runtimeChannelKinds = new Set(["http-call", "ipc-send", "event-publish", "shared-write", "platform-host"]);
    const missingSourceChannels = (inventory?.interactions ?? []).filter((interaction) => runtimeChannelKinds.has(interaction.kind)
      && !flow.edges.some((edge) => edge.evidence?.locations.some((location) => location.path === interaction.file)));
    if (missingSourceChannels.length) {
      priority += 95;
      signals.push(`runtime lens lacks source-specific channels: ${missingSourceChannels.slice(0, 6).map((interaction) => `${interaction.file} → ${interaction.target}`).join(", ")}`);
    }
  }
  if (kind === "data-persistence") {
    const dataNodes = nodes.filter((node) => isSemanticNodeType("data", node.type));
    const roles = semanticRoleFamilies("data", dataNodes.map((node) => node.type));
    const requiredRoles = nodes.length >= 6 ? 3 : 2;
    if (dataNodes.length / Math.max(1, nodes.length) < 0.6 || roles.size < requiredRoles) {
      priority += 70;
      signals.push(`data lens does not preserve ${requiredRoles} distinct owner/entity/store/transform/movement roles`);
    }
    if (nodes.length >= 4 && isolated > Math.max(1, Math.floor(nodes.length * 0.2))) {
      priority += 55;
      signals.push(`${isolated}/${nodes.length} data subjects are isolated instead of forming lineage or ownership paths`);
    }
    if (uncoveredHighValuePaths.length >= 2) {
      priority += 30;
      signals.push(`data lens omits state/contract evidence from ${uncoveredHighValuePaths.slice(0, 5).join(", ")}`);
    }
  }
  if (kind === "cloud-infrastructure") {
    const infrastructureNodes = nodes.filter((node) => isSemanticNodeType("infrastructure", node.type));
    const deliveryEdges = flow.edges.filter((edge) => edge.evidence?.relationKinds.includes("delivery-flow"));
    const roles = semanticRoleFamilies("infrastructure", infrastructureNodes.map((node) => node.type));
    const requiredRoles = nodes.length >= 6 ? 3 : 2;
    if (infrastructureNodes.length / Math.max(1, nodes.length) < 0.6 || roles.size < requiredRoles || (nodes.length >= 3 && !deliveryEdges.length)) {
      priority += 75;
      signals.push(`infrastructure lens does not connect ${requiredRoles} distinct delivery/artifact/runtime/boundary roles`);
    }
    if (nodes.length >= 4 && isolated > Math.max(1, Math.floor(nodes.length * 0.2))) {
      priority += 55;
      signals.push(`${isolated}/${nodes.length} infrastructure subjects are isolated instead of forming deployment chains`);
    }
  }
  if (kind === "modules-components" && nodes.length >= 12 && !flow.subflows.length) {
    priority += 70;
    signals.push("module decomposition is flat instead of navigable through drill-down subflows");
  }
  if (["system-context", "product-capabilities", "user-journeys", "data-persistence"].includes(kind ?? "")) priority += 20;
  return { priority, signals };
}

function buildReviewUnits(flows: ReviewFlow[], scan: RepoScan, inventory?: ContentInventory): ReviewUnit[] {
  const evidence = flows.find((flow) => flow.evidenceFlow);
  if (!evidence) return [];
  const hotspotsByFile = new Map<string, NonNullable<ContentInventory["evidenceHotspots"]>>();
  for (const hotspot of inventory?.evidenceHotspots ?? []) {
    hotspotsByFile.set(hotspot.file, [...(hotspotsByFile.get(hotspot.file) ?? []), hotspot]);
  }
  const reviewableFiles = scan.files.filter((file) =>
    (Boolean(file.detectedLanguage ?? file.language) || file.role === "config" || file.role === "migration")
    && file.role !== "asset"
    && file.role !== "generated"
  ).sort((left, right) => sourceReviewPriority(right, (hotspotsByFile.get(right.relPath) ?? []).flatMap((item) => item.categories))
    - sourceReviewPriority(left, (hotspotsByFile.get(left.relPath) ?? []).flatMap((item) => item.categories))
    || left.relPath.localeCompare(right.relPath));
  const sourcePaths = reviewableFiles.map((file) => file.relPath);
  const byNode = new Map<string, SourceSlice[]>();
  for (const file of reviewableFiles) {
    const owner = bestNodeForFile(evidence.nodes, file.relPath) ?? evidence.nodes.find((node) => node.id === "node-project");
    if (!owner) continue;
    const hotspotSlices = (hotspotsByFile.get(file.relPath) ?? []).map((hotspot) => ({
      path: file.relPath,
      offset: Math.floor(hotspot.offset / MAX_SOURCE_BYTES) * MAX_SOURCE_BYTES,
      length: MAX_SOURCE_BYTES
    }));
    const orderedSlices = [...new Map([...hotspotSlices, ...slicesForFile(file)].map((slice) => [sourceSliceKey(slice), slice])).values()];
    byNode.set(owner.id, [...(byNode.get(owner.id) ?? []), ...orderedSlices]);
  }
  const evidenceUnits: ReviewUnit[] = [];
  let pendingNodes: string[] = [];
  let pendingSources: SourceSlice[] = [];
  const flush = (): void => {
    if (!pendingNodes.length && !pendingSources.length) return;
    evidenceUnits.push({
      id: `evidence-${evidenceUnits.length + 1}`,
      kind: "evidence",
      flowId: evidence.id,
      flowName: evidence.name,
      nodeIds: [...new Set(pendingNodes)],
      sourceSlices: [...new Map(pendingSources.map((slice) => [sourceSliceKey(slice), slice])).values()],
      purpose: "Verify canonical subjects, responsibilities, properties, and observed relationships against source.",
      priority: evidenceUnits.length ? 5 : 80,
      anomalySignals: evidenceUnits.length ? [] : ["high-value repository evidence"]
    });
    pendingNodes = [];
    pendingSources = [];
  };
  for (const [nodeId, ownedSources] of byNode) {
    for (const sourceBatch of chunks(ownedSources, MAX_SOURCE_SLICES_PER_UNIT)) {
      if (pendingSources.length + sourceBatch.length > MAX_SOURCE_SLICES_PER_UNIT || pendingNodes.length >= MAX_NODES_PER_UNIT) flush();
      pendingNodes.push(nodeId);
      pendingSources.push(...sourceBatch);
      if (sourceBatch.length === MAX_SOURCE_SLICES_PER_UNIT) flush();
    }
  }
  flush();

  const perspectiveUnits = flows.flatMap((flow) => flow.evidenceFlow ? [] : chunks(flow.nodes.filter((node) => node.id !== "node-project"), MAX_NODES_PER_UNIT).map((nodes, index): ReviewUnit => {
    const anomaly = perspectiveAnomalies(flow, inventory);
    const relevantPaths = [...new Set([...hotspotPathsForFlow(flow, inventory), ...nodes.flatMap((node) => {
      const lensEvidencePaths = (node.customProperties["Evidence paths"] ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter((value) => value && !value.startsWith("none"));
      const declaredPaths = [
        ...(node.implementationScope?.claims ?? []).map((claim) => ({ path: claim.path, directory: claim.kind === "directory" })),
        ...lensEvidencePaths.map((path) => ({ path, directory: false }))
      ];
      return declaredPaths.flatMap((claim) => {
      const claimed = normalizedRepoPath(claim.path);
      if (!claimed || claimed === ".") return [];
      if (!claim.directory) return [claimed];
      return sourcePaths.filter((sourcePath) => sourcePath === claimed || sourcePath.startsWith(`${claimed}/`)).slice(0, 2);
      });
    })])].slice(0, MAX_SOURCE_SLICES_PER_UNIT);
    const fileByPath = new Map(reviewableFiles.map((file) => [file.relPath, file]));
    return {
      id: `${flow.id}-part-${index + 1}`,
      kind: "perspective",
      flowId: flow.id,
      flowName: flow.name,
      nodeIds: nodes.map((node) => node.id),
      sourceSlices: relevantPaths.flatMap((sourcePath) => {
        const file = fileByPath.get(sourcePath);
        if (!file) return [];
        const availableHotspots = hotspotsByFile.get(sourcePath) ?? [];
        const hotspot = availableHotspots.length ? bestHotspotForFlow(flow, availableHotspots) : undefined;
        return hotspot
          ? [{ path: sourcePath, offset: Math.floor(hotspot.offset / MAX_SOURCE_BYTES) * MAX_SOURCE_BYTES, length: MAX_SOURCE_BYTES }]
          : slicesForFile(file).slice(0, 1);
      }),
      purpose: flow.perspective
        ? `${PERSPECTIVE_CONTRACTS[flow.perspective.kind].question} ${PERSPECTIVE_CONTRACTS[flow.perspective.kind].validation}`
        : "Judge whether this architecture flow is truthful, coherent, and useful as a human-authored engineering design view.",
      priority: anomaly.priority - index * 5,
      anomalySignals: anomaly.signals
    };
  }));
  const overviewSlices = reviewableFiles.slice(0, MAX_SOURCE_SLICES_PER_UNIT).flatMap((file) => {
    const hotspot = hotspotsByFile.get(file.relPath)?.[0];
    return hotspot
      ? [{ path: file.relPath, offset: Math.floor(hotspot.offset / MAX_SOURCE_BYTES) * MAX_SOURCE_BYTES, length: MAX_SOURCE_BYTES }]
      : slicesForFile(file).slice(0, 1);
  });
  const crossLensSignals = [...new Set(perspectiveUnits.flatMap((unit) => unit.anomalySignals.map((signal) => `${unit.flowName}: ${signal}`)))].slice(0, 24);
  return [...evidenceUnits, ...perspectiveUnits, {
    id: "global-consistency",
    kind: "global",
    flowId: evidence.id,
    flowName: "Architecture atlas",
    nodeIds: [],
    sourceSlices: overviewSlices,
    purpose: "Audit cross-flow subject identity, naming, confidence, coverage, omissions, and contradictions using high-value repository evidence.",
    priority: 100,
    anomalySignals: ["final cross-lens omission and contradiction audit", ...crossLensSignals]
  }];
}

function selectReviewUnits(allUnits: ReviewUnit[], budget: number, requiredFlowIds: Set<string>): ReviewUnit[] {
  const global = allUnits.find((unit) => unit.kind === "global");
  const evidence = allUnits.filter((unit) => unit.kind === "evidence").sort((left, right) => right.priority - left.priority);
  const perspectives = allUnits
    .filter((unit) => unit.kind === "perspective" && unit.anomalySignals.length > 0)
    .sort((left, right) => right.priority - left.priority);
  const required = [...requiredFlowIds].flatMap((flowId) => {
    const unit = allUnits.find((candidate) => candidate.kind === "perspective" && candidate.flowId === flowId);
    return unit ? [unit] : [];
  });
  if (budget === 1) return required.slice(0, 1).length
    ? required.slice(0, 1)
    : evidence.slice(0, 1).length
      ? evidence.slice(0, 1)
      : global
        ? [global]
        : [];
  const slots = Math.max(0, budget - (global ? 1 : 0));
  // The user's review choice is a hard ceiling even when several generated
  // perspectives have anomalies. Any unselected blocker still fails the final
  // publication check; it must not silently expand a six-unit review back into
  // the long, fragile ten-plus partition behavior this budget replaced.
  const selected: ReviewUnit[] = required.slice(0, slots);
  if (selected.length < slots && evidence.length) selected.push(evidence.shift() as ReviewUnit);
  // Spend the bounded budget on anomalous/high-value lenses first. Deterministic lens
  // contracts provide the floor; the LLM is reserved for exceptions and ambiguity.
  const perspectiveByFlow = new Map<string, ReviewUnit[]>();
  for (const unit of perspectives.filter((candidate) => !selected.includes(candidate))) {
    perspectiveByFlow.set(unit.flowId, [...(perspectiveByFlow.get(unit.flowId) ?? []), unit]);
  }
  const firstByPriority = [...perspectiveByFlow.values()].map((units) => units[0]).sort((left, right) => right.priority - left.priority);
  for (const first of firstByPriority) {
    if (selected.length >= slots) break;
    const units = perspectiveByFlow.get(first.flowId) as ReviewUnit[];
    units.shift();
    selected.push(first);
  }
  // One deeper partition per anomalous lens is normally more valuable than
  // spending most of a bounded run on one very large flow.
  const secondPass = [...perspectiveByFlow.values()].flatMap((units) => units.slice(0, 1)).sort((left, right) => right.priority - left.priority);
  while (selected.length < slots && secondPass.length) selected.push(secondPass.shift() as ReviewUnit);
  // Clean lenses do not consume budget. Relocate unused capacity to deeper
  // canonical source verification, which benefits every perspective.
  while (selected.length < slots && evidence.length) {
    selected.push(evidence.shift() as ReviewUnit);
  }
  const overflowPerspectives = [...perspectiveByFlow.values()].flat().filter((unit) => !selected.includes(unit)).sort((left, right) => right.priority - left.priority);
  while (selected.length < slots && overflowPerspectives.length) selected.push(overflowPerspectives.shift() as ReviewUnit);
  if (global && selected.length < budget) selected.push(global);
  return selected;
}

async function sourceExcerpt(projectRoot: string, slice: SourceSlice): Promise<string | null> {
  const normalized = normalizedRepoPath(slice.path);
  if (!normalized || normalized === ".") return null;
  const root = path.resolve(projectRoot);
  const absolute = path.resolve(root, normalized);
  if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) return null;
  try {
    const content = await readFile(absolute);
    if (slice.offset >= content.byteLength) return null;
    let start = slice.offset;
    while (start > 0 && content[start - 1] !== 0x0a) start -= 1;
    let end = Math.min(content.byteLength, slice.offset + slice.length);
    while (end < content.byteLength && content[end] !== 0x0a) end += 1;
    if (end < content.byteLength) end += 1;
    const startLine = content.subarray(0, start).toString("utf8").split(/\r?\n/).length;
    const lines = content.subarray(start, end).toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const numbered = lines.map((line, index) => `${String(startLine + index).padStart(6, " ")} | ${line}`).join("\n");
    const endLine = startLine + Math.max(0, lines.length - 1);
    return [
      `--- SOURCE FILE: ${normalized} | CITABLE LINES: ${startLine}-${endLine}`,
      numbered,
      end < content.byteLength ? "…[continues in another review partition]" : ""
    ].filter(Boolean).join("\n");
  } catch {
    return null;
  }
}

function compactNode(node: ArchicodeNode): Record<string, unknown> {
  return {
    id: node.id,
    subjectRef: node.subjectRef,
    type: node.type,
    title: node.title,
    description: node.description,
    techStack: node.techStack,
    acceptanceCriteria: node.acceptanceCriteria,
    customProperties: node.customProperties,
    implementationScope: node.implementationScope
  };
}

function stableReviewContext(flows: ReviewFlow[], source: string[]): string {
  const evidence = flows.find((flow) => flow.evidenceFlow);
  return [
    "Shared immutable baseline for this import-review session.",
    "This canonical snapshot and repository evidence are identical across review partitions. Later-unit graph context and the applied-change ledger supersede baseline presentation fields changed by an earlier safe patch; subjectRef and implementationScope remain immutable.",
    "Canonical evidence subjects:",
    "```json",
    JSON.stringify(evidence?.nodes.filter((node) => node.id !== "node-project").map(compactNode) ?? []),
    "```",
    "High-value repository evidence:",
    source.join("\n\n")
  ].join("\n");
}

function unitGraphContext(flows: ReviewFlow[], unit: ReviewUnit): Record<string, unknown> {
  if (unit.kind === "global") {
    const occurrences = new Map<string, Array<{ flowId: string; nodeId: string; title: string; type: string }>>();
    for (const flow of flows) for (const node of flow.nodes) {
      if (!node.subjectRef) continue;
      occurrences.set(node.subjectRef.id, [...(occurrences.get(node.subjectRef.id) ?? []), { flowId: flow.id, nodeId: node.id, title: node.title, type: node.type }]);
    }
    return {
      flows: flows.map((flow) => ({
        id: flow.id,
        name: flow.name,
        description: flow.description,
        perspective: flow.perspective,
        subjectCount: flow.nodes.length,
        relationCount: flow.edges.length,
        subjects: flow.nodes
          .filter((node) => node.id !== "node-project")
          .map((node) => ({ nodeId: node.id, subjectRef: node.subjectRef?.id, title: node.title, type: node.type })),
        relationships: flow.edges.map((edge) => ({
          source: edge.source,
          target: edge.target,
          label: edge.label,
          origin: edge.evidence?.origin,
          relationKinds: edge.evidence?.relationKinds ?? []
        }))
      })),
      repeatedSubjects: [...occurrences]
        .filter(([, items]) => items.length > 1)
        .slice(0, 120)
        .map(([subjectRefId, items]) => ({ subjectRefId, occurrences: items }))
    };
  }
  const flow = flows.find((candidate) => candidate.id === unit.flowId);
  if (!flow) return {};
  const selected = new Set(unit.nodeIds);
  const relevantEdges = flow.edges.filter((edge) => selected.has(edge.source) || selected.has(edge.target));
  const neighborIds = new Set(relevantEdges.flatMap((edge) => [edge.source, edge.target]));
  const currentSubjectIds = new Set(flow.nodes.flatMap((node) => node.subjectRef ? [node.subjectRef.id] : []));
  const reusableBySubject = new Map<string, ArchicodeNode>();
  // Prefer canonical evidence-flow nodes, then add evidence-backed external
  // boundaries that only exist in another perspective flow.
  for (const candidateFlow of [...flows].sort((left, right) => Number(right.evidenceFlow) - Number(left.evidenceFlow))) {
    for (const node of candidateFlow.nodes) {
      if (!node.subjectRef || !["code", "external-system"].includes(node.subjectRef.kind) || reusableBySubject.has(node.subjectRef.id)) continue;
      reusableBySubject.set(node.subjectRef.id, node);
    }
  }
  return {
    flow: { id: flow.id, name: flow.name, description: flow.description, perspective: flow.perspective },
    detectedAnomalies: unit.anomalySignals,
    nodes: flow.nodes.filter((node) => selected.has(node.id) || neighborIds.has(node.id)).map(compactNode),
    edges: relevantEdges,
    reviewTargets: unit.nodeIds,
    completeFlowOverview: {
      subjects: flow.nodes.filter((node) => node.id !== "node-project").map((node) => ({ nodeId: node.id, subjectRefId: node.subjectRef?.id, title: node.title, type: node.type })),
      relationships: flow.edges.map((edge) => ({ source: edge.source, target: edge.target, label: edge.label, origin: edge.evidence?.origin }))
    },
    availableReusableSubjects: [...reusableBySubject.values()]
      .filter((node) => !currentSubjectIds.has(node.subjectRef?.id ?? ""))
      .slice(0, 80)
      .map((node) => ({
        subjectRefId: node.subjectRef?.id,
        subjectKind: node.subjectRef?.kind,
        nodeId: node.id,
        title: node.title,
        type: node.type,
        description: node.description,
        implementationScope: node.implementationScope
      }))
  };
}

const BASE_REVIEW_EDIT_SHAPES = [
  { kind: "update-flow", flowId: "flow-id", patch: { description: "Grounded description" }, reason: "Why", citations: [{ path: "src/file.ts", line: 1 }] },
  { kind: "update-node", flowId: "flow-id", nodeId: "node-id", patch: { title: "Grounded title", description: "Grounded responsibility" }, reason: "Why", citations: [{ path: "src/file.ts", line: 1 }] },
  { kind: "update-edge", flowId: "flow-id", edgeId: "edge-id", patch: { label: "specific directional verb phrase" }, reason: "Why", citations: [{ path: "src/file.ts", line: 1 }] },
  { kind: "include-subject", flowId: "perspective-flow-id", subjectRefId: "exact id from availableReusableSubjects", patch: { title: "Lens-specific human-facing title", description: "What this subject means in this perspective", type: "exact allowed role for this perspective" }, reason: "Why this canonical subject belongs in this lens role", citations: [{ path: "src/file.ts", line: 1 }] },
  { kind: "exclude-perspective-node", flowId: "perspective-flow-id", nodeId: "node-id", reason: "Why this subject is irrelevant or misleading in this lens", citations: [{ path: "src/file.ts", line: 1 }] },
  { kind: "include-relationship", flowId: "perspective-flow-id", sourceSubjectRefId: "source subjectRef id", targetSubjectRefId: "target subjectRef id", label: "specific directional verb phrase", reason: "Why this inferred lens relationship is useful", citations: [{ path: "src/file.ts", line: 1 }] },
  { kind: "exclude-perspective-edge", flowId: "perspective-flow-id", edgeId: "edge-id", reason: "Why this relationship is irrelevant or misleading in this lens", citations: [{ path: "src/file.ts", line: 1 }] }
];

function conceptTypeContract(flows: ReviewFlow[], unit: ReviewUnit): Record<string, string[]> {
  const selectedFlows = unit.kind === "global"
    ? flows
    : flows.filter((flow) => flow.id === unit.flowId);
  const contract: Record<string, string[]> = {};
  for (const flow of selectedFlows) {
    const kind = flow.perspective?.kind;
    const allowed = kind ? allowedPerspectiveConceptTypes(kind) : undefined;
    if (kind && allowed?.size) contract[kind] = [...allowed];
  }
  return contract;
}

function reviewEditShapes(conceptTypes: Record<string, string[]>): unknown[] {
  const conceptExamples = Object.entries(conceptTypes).map(([kind, types]) => ({
    kind: "create-lens-concept",
    flowId: `${kind}-flow-id`,
    nodeKey: "stable-local-key",
    title: "Missing lens concept",
    type: types[0],
    description: "Evidence-bounded interpretation",
    relationships: [{ direction: "to-concept", subjectRefId: "existing subjectRef id", label: "produces" }],
    reason: `Why the ${kind} lens needs this concept`,
    citations: [{ path: "src/file.ts", line: 1 }]
  }));
  return [...BASE_REVIEW_EDIT_SHAPES, ...conceptExamples];
}

function reviewPrompt(input: {
  flows: ReviewFlow[];
  unit: ReviewUnit;
  source: string[];
  ledger: ImportReviewLedger;
  validationErrors?: string[];
}): string {
  if (input.unit.kind === "global") {
    return [
      "You are performing the final cross-flow consistency audit of an imported architecture atlas.",
      "The full emitted atlas is supplied below. Audit whether its flows are distinct, coherent, mutually consistent, and useful to a human exploring the project. Pay particular attention to duplicated perspectives, contradictory names, missing explanations, and subjects that change identity across flows.",
      "Return at most 4 material findings that meaningfully damage a human's understanding of the atlas. Prioritize contradictory runtime paths, identity changes across flows, duplicated perspectives, disconnected narratives, and broken finding-to-subject links.",
      "Omit naming polish, minor wording issues, expected differences between architectural lenses, and uncertainties that do not create a plausible user-facing contradiction.",
      "This unit is audit-only. Do not propose edits and do not cite repository files: targeted source-backed review units already handled local factual corrections. Return findings and unresolved concerns only, with edits as an empty array.",
      input.ledger.unitResults.some((result) => result.appliedChanges.length)
        ? `Earlier validated changes in this review session:\n${JSON.stringify(input.ledger.unitResults.flatMap((result) => result.appliedChanges))}`
        : "No earlier reviewer changes modified the atlas.",
      "",
      "Complete atlas:",
      "```json",
      JSON.stringify(unitGraphContext(input.flows, input.unit)),
      "```",
      "",
      "Return ONLY this JSON envelope:",
      "```json",
      JSON.stringify({
        archicodeImportReview: {
          summary: "What was checked across the complete atlas",
          findings: ["Cross-flow finding"],
          edits: [],
          unresolved: ["Concern that cannot be settled from the emitted atlas"]
        }
      }, null, 2),
      "```"
    ].join("\n");
  }
  const conceptTypes = conceptTypeContract(input.flows, input.unit);
  const contractKinds = input.flows.flatMap((flow) =>
    flow.id === input.unit.flowId && flow.perspective ? [flow.perspective.kind] : []);
  const perspectiveContracts = [...new Set(contractKinds)].map(perspectiveContractText);
  return [
    "You are the final architecture reviewer for an imported existing codebase.",
    "Mission: reverse-engineer the implementation into truthful, useful graph flows resembling the design model a skilled engineer or architect would have authored to explain—and potentially generate—the same system.",
    "Represent the system as actually built, including debt and inconsistencies. Never beautify unsupported intent. Distinguish observed behavior from inference.",
    "The evidence flow is the implementation backbone. Perspective flows are separate human mental lenses over shared stable subjectRef identities; they are not competing sources of truth.",
    perspectiveContracts.length
      ? `Perspective-specific generation and validation contract${perspectiveContracts.length === 1 ? "" : "s"}:\n${perspectiveContracts.map((contract) => `- ${contract}`).join("\n")}`
      : "",
    "Review the complete deliverable: flow metadata, node titles/descriptions/types/tech/properties/criteria, relationship direction/meaning, lens membership, confidence, limitations, and cross-flow consistency.",
    "Only propose a factual edit when citations in the supplied repository source support it. An edit without sufficient evidence is worse than no edit.",
    "For citation.line, copy the printed line number to the left of `|` in a supplied SOURCE FILE excerpt. Never use byte offsets, slice positions, or character counts as line numbers, and never cite a path that has no SOURCE FILE excerpt in this review unit.",
    "Natural-language prompts, policies, and workflow prose prove declared or intended behavior only. They do not prove durable persistence, submitted orders, registered ratings, completed payments, embedded catalogs, deployed resources, or other external effects. Those claims require a matching observed sink, write, channel, or catalog in the supplied evidence.",
    "A generic application store/state module is transient unless concrete database, repository, schema, migration, shared-write, or equivalent durable evidence proves otherwise.",
    "Never edit IDs, subjectRef, implementationScope, edge evidence, or evidence-derived protected properties. Never remove a node or edge from the evidence flow.",
    "For perspective membership, you may include an existing subjectRef, exclude a lens-irrelevant subject/edge, add a clearly inferred relationship, or create one evidence-bounded lens concept using an exact type from the contract below. Never invent a synonym for a concept type. An inferred relationship is always stored at confidence 0.6; do not provide confidence. Only deterministic analyzers may promote a specific semantic relationship to observed truth.",
    "Structural perspective repair IS supported. Never claim that the edit envelope cannot add/remove perspective subjects or relationships. Use include-subject, create-lens-concept, exclude-perspective-node, include-relationship, and exclude-perspective-edge when grounded evidence supports the change.",
    "For a genuinely missing subject, copy its exact subjectRef.id from availableReusableSubjects. include-subject must always patch title and description to explain the subject in this perspective, plus type to one exact allowed role when the perspective has an allowed concept-type contract; do not leak a canonical implementation title or generic module/system type into a capability, journey, runtime, data, or infrastructure story. Every included subject must have a specific relationship in the same edits array that connects it directly to a subject already present in completeFlowOverview—not only to another node added by this response. Place include-subject before include-relationship; edits are validated and applied in order.",
    "A create-lens-concept is an inferred explanation anchored by supplied citations; it never claims code ownership or creates a second implementation identity. Use it only when no canonical code/external subject can express a missing mental-model role.",
    Object.keys(conceptTypes).length
      ? `Allowed create-lens-concept types by perspective kind (copy these exact strings):\n${JSON.stringify(conceptTypes, null, 2)}`
      : "This review unit does not permit create-lens-concept edits.",
    "Return no edits when the draft is already accurate and useful. Keep edits surgical.",
    "Allowed edit shapes (choose only the operations needed):",
    "```json",
    JSON.stringify(reviewEditShapes(conceptTypes), null, 2),
    "```",
    "",
    `Review unit: ${input.unit.id} (${input.unit.kind})`,
    `Purpose: ${input.unit.purpose}`,
    input.unit.anomalySignals.length ? `Deterministic anomaly signals: ${input.unit.anomalySignals.join("; ")}` : "",
    `Progress: ${input.ledger.reviewedUnits}/${input.ledger.totalUnits} units; ${input.ledger.reviewedSourceFiles.length}/${input.ledger.totalSourceFiles} source files inspected.`,
    "The displayed total is the complete selected budget for this run. Do not defer a visible omission on the assumption that a later unseen partition will fix it. Make any grounded safe correction now.",
    input.ledger.unitResults.some((result) => result.appliedChanges.length)
      ? `Earlier validated changes in this same review session (these supersede matching baseline presentation fields):\n${JSON.stringify(input.ledger.unitResults.flatMap((result) => result.appliedChanges))}`
      : "No earlier reviewer changes have modified the baseline presentation fields.",
    input.validationErrors?.length ? `Previous patch was rejected by deterministic validation:\n${input.validationErrors.map((error) => `- ${error}`).join("\n")}\nReturn a corrected complete response.` : "",
    "",
    "Graph section:",
    "```json",
    JSON.stringify(unitGraphContext(input.flows, input.unit)),
    "```",
    "",
    "Repository source excerpts:",
    input.source.length ? input.source.join("\n\n") : "No new raw source excerpt is needed for this global consistency unit; use the cited graph evidence and review ledger.",
    "",
    "Return ONLY this JSON envelope:",
    "```json",
    JSON.stringify({
      archicodeImportReview: {
        summary: "What was checked",
        findings: ["Grounded finding"],
        edits: [{ kind: "update-node", flowId: input.unit.flowId, nodeId: "node-id", patch: { title: "Grounded title", description: "Grounded responsibility" }, reason: "Why this improves truth/usefulness", citations: [{ path: "src/file.ts", line: 1, fact: "supporting fact" }] }],
        unresolved: ["Anything source evidence could not settle"]
      }
    }, null, 2),
    "```"
  ].filter(Boolean).join("\n");
}

function extractReviewResponse(raw: string): z.infer<typeof reviewResponseSchema> | null {
  const candidates: string[] = [];
  for (const block of raw.match(/```(?:json)?\s*([\s\S]*?)```/g) ?? []) candidates.push(block.replace(/```(?:json)?\s*/, "").replace(/```\s*$/, ""));
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (!parsed.archicodeImportReview || typeof parsed.archicodeImportReview !== "object") continue;
      const envelope = parsed.archicodeImportReview;
      const result = reviewResponseSchema.safeParse(envelope);
      if (result.success) return result.data;
    } catch {
      continue;
    }
  }
  return null;
}

function reviewCapabilityErrors(response: z.infer<typeof reviewResponseSchema>): string[] {
  const falseConstraintClaims = response.unresolved.filter((item) =>
    /(?:cannot|unable to|not possible to).{0,100}(?:add|include|remove|exclude|connect|relationship).{0,120}(?:operation constraints?|edit envelope|unsupported|not supported)/i.test(item)
    || /(?:operation constraints?|edit envelope).{0,120}(?:cannot|unable to|not possible)/i.test(item)
  );
  return falseConstraintClaims.length ? [
    "The response incorrectly claimed that structural perspective repair is unsupported. Use include-subject/exclude-perspective-node and include-relationship/exclude-perspective-edge with exact IDs from the supplied graph context, or state the actual missing source evidence instead."
  ] : [];
}

function updateNodeContent(node: ArchicodeNode, patch: z.infer<typeof nodeContentPatchSchema>): ArchicodeNode {
  const customProperties = { ...node.customProperties };
  for (const [key, value] of Object.entries(patch.setProperties ?? {})) {
    if (!PROTECTED_PROPERTIES.has(key)) customProperties[key] = value;
  }
  for (const key of (patch.removeProperties ?? []) as string[]) if (!PROTECTED_PROPERTIES.has(key)) delete customProperties[key];
  return archicodeNodeSchema.parse({
    ...node,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.type !== undefined ? { type: patch.type } : {}),
    ...(patch.techStack !== undefined ? { techStack: patch.techStack } : {}),
    ...(patch.acceptanceCriteria !== undefined ? { acceptanceCriteria: meaningfulAcceptanceCriteria(patch.acceptanceCriteria) } : {}),
    ...(patch.visual !== undefined ? { visual: { ...node.visual, ...patch.visual } } : {}),
    customProperties
  });
}

function citationErrors(citations: Array<z.infer<typeof reviewCitationSchema>>, knownPaths: Set<string>, suppliedPaths?: Set<string>): string[] {
  return citations.flatMap((citation) => {
    const normalized = normalizedRepoPath(citation.path);
    if (!normalized || normalized === "." || !knownPaths.has(normalized)) return [`Citation path does not exist in the scanned repository: ${citation.path}`];
    if (suppliedPaths && !suppliedPaths.has(normalized)) return [`Citation path was not included in raw source supplied to this review partition: ${citation.path}`];
    return [];
  });
}

async function validateCitationLocations(projectRoot: string, edits: Array<z.infer<typeof reviewEditSchema>>, knownPaths: Set<string>, suppliedPaths: Set<string>): Promise<void> {
  const citations = edits.flatMap((edit) => edit.citations);
  const pathErrors = citationErrors(citations, knownPaths, suppliedPaths);
  if (pathErrors.length) throw new Error(pathErrors.join(" "));
  const lineCountByPath = new Map<string, number>();
  for (const citation of citations) {
    if (!citation.line) continue;
    const normalized = normalizedRepoPath(citation.path) as string;
    let lineCount = lineCountByPath.get(normalized);
    if (lineCount === undefined) {
      try {
        lineCount = (await readFile(path.resolve(projectRoot, normalized), "utf8")).split(/\r?\n/).length;
      } catch {
        throw new Error(`Citation source could not be read: ${normalized}`);
      }
      lineCountByPath.set(normalized, lineCount);
    }
    if (citation.line > lineCount) throw new Error(`Citation line ${citation.line} is outside ${normalized} (${lineCount} lines).`);
  }
}

function applyNodeToOperations(operations: ResearchGraphOperation[], baseFlowId: string, flowId: string, node: ArchicodeNode): void {
  if (flowId === baseFlowId) {
    const operation = operations.find((candidate): candidate is Extract<ResearchGraphOperation, { kind: "create-node" }> => candidate.kind === "create-node" && candidate.flowId === flowId && candidate.node.id === node.id);
    if (!operation) throw new Error(`Node ${node.id} was not found in ${flowId}.`);
    operation.node = {
      ...operation.node,
      type: node.type,
      title: node.title,
      description: node.description,
      visual: node.visual,
      techStack: node.techStack,
      acceptanceCriteria: node.acceptanceCriteria,
      customProperties: node.customProperties
    };
    return;
  }
  const operation = operations.find((candidate): candidate is Extract<ResearchGraphOperation, { kind: "create-flow" }> => candidate.kind === "create-flow" && candidate.flow.id === flowId);
  if (!operation) throw new Error(`Flow ${flowId} was not found.`);
  operation.flow.nodes = operation.flow.nodes.map((candidate) => candidate.id === node.id ? node : candidate);
}

function applyEdgeToOperations(operations: ResearchGraphOperation[], baseFlowId: string, flowId: string, edge: FlowEdge): void {
  if (flowId === baseFlowId) {
    const operation = operations.find((candidate): candidate is Extract<ResearchGraphOperation, { kind: "create-edge" }> => candidate.kind === "create-edge" && candidate.flowId === flowId && candidate.edge.id === edge.id);
    if (!operation) throw new Error(`Edge ${edge.id} was not found in ${flowId}.`);
    operation.edge = { ...operation.edge, label: edge.label, lineStyle: edge.lineStyle, animated: edge.animated, bidirectional: edge.bidirectional };
    return;
  }
  const operation = operations.find((candidate): candidate is Extract<ResearchGraphOperation, { kind: "create-flow" }> => candidate.kind === "create-flow" && candidate.flow.id === flowId);
  if (!operation) throw new Error(`Flow ${flowId} was not found.`);
  operation.flow.edges = operation.flow.edges.map((candidate) => candidate.id === edge.id ? edge : candidate);
}

function flowOperation(operations: ResearchGraphOperation[], flowId: string): Extract<ResearchGraphOperation, { kind: "create-flow" }> | undefined {
  return operations.find((operation): operation is Extract<ResearchGraphOperation, { kind: "create-flow" }> => operation.kind === "create-flow" && operation.flow.id === flowId);
}

function inferredReviewEdge(input: {
  flowId: string;
  source: string;
  target: string;
  label: string;
  citations: Array<z.infer<typeof reviewCitationSchema>>;
  salt: string;
}): FlowEdge {
  const digest = createHash("sha1").update(`${input.flowId}:${input.source}:${input.target}:${input.salt}`).digest("hex").slice(0, 12);
  return flowEdgeSchema.parse({
    id: `edge-review-${digest}`,
    source: input.source,
    target: input.target,
    label: input.label,
    lineStyle: "dashed",
    evidence: {
      origin: "inferred",
      confidence: 0.6,
      relationKinds: ["architecture-review"],
      locations: input.citations,
      analyzerVersion: 1,
      checkedAt: new Date().toISOString(),
      verification: "ambiguous",
      freshness: "current"
    }
  });
}

function applyReviewEdits(input: {
  operations: ResearchGraphOperation[];
  baseFlowId: string;
  edits: Array<z.infer<typeof reviewEditSchema>>;
  knownPaths: Set<string>;
  suppliedCitationPaths: Set<string>;
}): ResearchGraphOperation[] {
  const existingSubjectsByFlow = new Map(materializeFlows(input.operations, input.baseFlowId).map((flow) => [
    flow.id,
    new Set(flow.nodes.map((node) => node.subjectRef?.id).filter((subjectRefId): subjectRefId is string => Boolean(subjectRefId)))
  ]));
  const next = cloneOperations(input.operations);
  for (const edit of input.edits) {
    const citations = citationErrors(edit.citations, input.knownPaths, input.suppliedCitationPaths);
    if (citations.length) throw new Error(citations.join(" "));
    const flow = materializeFlows(next, input.baseFlowId).find((candidate) => candidate.id === edit.flowId);
    if (!flow) throw new Error(`Flow ${edit.flowId} was not found.`);
    if (edit.kind === "update-flow") {
      if ((edit.patch.name || edit.patch.description || edit.patch.question) && !edit.citations.length) throw new Error(`Flow naming, description, or question edits require repository citations.`);
      if (edit.flowId === input.baseFlowId) {
        const operation = next.find((candidate): candidate is Extract<ResearchGraphOperation, { kind: "update-flow" }> => candidate.kind === "update-flow" && candidate.flowId === edit.flowId);
        if (!operation) throw new Error(`Evidence flow update operation was not found.`);
        operation.patch = { ...operation.patch, ...(edit.patch.name ? { name: edit.patch.name } : {}), ...(edit.patch.description ? { description: edit.patch.description } : {}) };
      } else {
        const operation = flowOperation(next, edit.flowId);
        if (!operation) throw new Error(`Perspective flow ${edit.flowId} was not found.`);
        if (edit.patch.name) operation.flow.name = edit.patch.name;
        if (edit.patch.description) operation.flow.description = edit.patch.description;
        if (operation.flow.perspective) {
          const currentConfidence = operation.flow.perspective.confidence;
          const rank = { exploratory: 0, medium: 1, high: 2 } as const;
          if (edit.patch.confidence && rank[edit.patch.confidence] > rank[currentConfidence]) throw new Error(`Review cannot increase confidence for ${edit.flowId}; new evidence must come from deterministic analysis.`);
          operation.flow.perspective = {
            ...operation.flow.perspective,
            ...(edit.patch.question ? { question: edit.patch.question } : {}),
            ...(edit.patch.confidence ? { confidence: edit.patch.confidence } : {}),
            limitations: [...new Set([...operation.flow.perspective.limitations, ...(edit.patch.addLimitations ?? [])])].slice(0, 12)
          };
        }
      }
      continue;
    }
    if (edit.kind === "update-node") {
      const node = flow.nodes.find((candidate) => candidate.id === edit.nodeId);
      if (!node) throw new Error(`Node ${edit.nodeId} was not found in ${edit.flowId}.`);
      const protectedKeys = [...Object.keys(edit.patch.setProperties ?? {}), ...(edit.patch.removeProperties ?? [])].filter((key) => PROTECTED_PROPERTIES.has(key));
      if (protectedKeys.length) throw new Error(`Review cannot rewrite evidence-derived node properties: ${[...new Set(protectedKeys)].join(", ")}.`);
      applyNodeToOperations(next, input.baseFlowId, edit.flowId, updateNodeContent(node, edit.patch));
      continue;
    }
    if (edit.kind === "update-edge") {
      const edge = flow.edges.find((candidate) => candidate.id === edit.edgeId);
      if (!edge) throw new Error(`Edge ${edit.edgeId} was not found in ${edit.flowId}.`);
      if (edit.patch.label !== undefined && isGenericEdgeLabel(edit.patch.label)) {
        throw new Error(`Relationship labels must explain the concrete direction or contract; "${edit.patch.label}" is generic plumbing.`);
      }
      applyEdgeToOperations(next, input.baseFlowId, edit.flowId, flowEdgeSchema.parse({ ...edge, ...edit.patch }));
      continue;
    }
    if (edit.flowId === input.baseFlowId) throw new Error(`${edit.kind} is not allowed on the evidence flow.`);
    const operation = flowOperation(next, edit.flowId);
    if (!operation) throw new Error(`Perspective flow ${edit.flowId} was not found.`);
    if (edit.kind === "create-lens-concept") {
      const allowed = operation.flow.perspective ? allowedPerspectiveConceptTypes(operation.flow.perspective.kind) : undefined;
      if (!allowed?.has(edit.type)) {
        const perspective = operation.flow.perspective?.kind ?? edit.flowId;
        const alternatives = allowed?.size ? [...allowed].join(", ") : "none";
        throw new Error(`${edit.type} is not an allowed inferred concept role for ${perspective}. Allowed types: ${alternatives}. Copy one exactly; do not invent a synonym.`);
      }
      const evidencePaths = [...new Set(edit.citations.map((citation) => normalizedRepoPath(citation.path)).filter((value): value is string => Boolean(value)))];
      const fingerprint = createHash("sha1").update(`${edit.flowId}:${edit.nodeKey}:${evidencePaths.join("\0")}`).digest("hex").slice(0, 20);
      const subjectRefId = `concept:review:${fingerprint}`;
      if (operation.flow.nodes.some((node) => node.subjectRef?.id === subjectRefId || node.id === `node-lens-review-${fingerprint}`)) {
        throw new Error(`Lens concept ${edit.nodeKey} already exists in ${edit.flowId}.`);
      }
      const concept = archicodeNodeSchema.parse({
        id: `node-lens-review-${fingerprint}`,
        type: edit.type,
        title: edit.title,
        description: edit.description,
        stage: "draft-approved-production",
        ignored: false,
        flags: [],
        locked: false,
        visual: { backgroundColor: "#5f88a8", shape: edit.type === "context-note" ? "note" : "rounded" },
        position: { x: 120 + (operation.flow.nodes.length % 4) * 340, y: 120 + Math.floor(operation.flow.nodes.length / 4) * 230 },
        techStack: [],
        acceptanceCriteria: [],
        acceptanceChecks: [],
        subjectRef: { id: subjectRefId, kind: edit.type === "context-note" ? "context-note" : "concept", evidenceStatus: edit.type === "context-note" ? "context" : "inferred", scopeFingerprint: fingerprint },
        customProperties: {
          "Lens role": edit.type,
          "Evidence paths": evidencePaths.join(", "),
          "Evidence status": "Architectural interpretation grounded in cited repository evidence",
          "Interpretation boundary": "This lens concept explains an evidenced behavior without claiming canonical code ownership"
        },
        attachments: [],
        todos: []
      });
      operation.flow.nodes.push(concept);
      for (const [index, relationship] of edit.relationships.entries()) {
        if (isGenericEdgeLabel(relationship.label)) {
          throw new Error(`Relationship labels must explain the concrete direction or contract; "${relationship.label}" is generic plumbing.`);
        }
        const target = operation.flow.nodes.find((node) => node.subjectRef?.id === relationship.subjectRefId);
        if (!target || target.id === concept.id) throw new Error(`Relationship subject ${relationship.subjectRefId} was not found in ${edit.flowId}.`);
        const sourceId = relationship.direction === "from-concept" ? concept.id : target.id;
        const targetId = relationship.direction === "from-concept" ? target.id : concept.id;
        if (operation.flow.edges.some((edge) => edge.source === sourceId && edge.target === targetId)) throw new Error(`Relationship ${sourceId} -> ${targetId} already exists in ${edit.flowId}.`);
        operation.flow.edges.push(inferredReviewEdge({ flowId: edit.flowId, source: sourceId, target: targetId, label: relationship.label, citations: edit.citations, salt: `${edit.nodeKey}:${index}` }));
      }
      continue;
    }
    if (edit.kind === "exclude-perspective-node") {
      const node = operation.flow.nodes.find((candidate) => candidate.id === edit.nodeId);
      if (!node || node.id === "node-project") throw new Error(`Perspective node ${edit.nodeId} cannot be excluded.`);
      operation.flow.nodes = operation.flow.nodes.filter((candidate) => candidate.id !== edit.nodeId);
      operation.flow.edges = operation.flow.edges.filter((edge) => edge.source !== edit.nodeId && edge.target !== edit.nodeId);
      continue;
    }
    if (edit.kind === "exclude-perspective-edge") {
      if (!operation.flow.edges.some((edge) => edge.id === edit.edgeId)) throw new Error(`Perspective edge ${edit.edgeId} was not found.`);
      operation.flow.edges = operation.flow.edges.filter((edge) => edge.id !== edit.edgeId);
      continue;
    }
    if (edit.kind === "include-subject") {
      if (operation.flow.nodes.some((node) => node.subjectRef?.id === edit.subjectRefId)) throw new Error(`Subject ${edit.subjectRefId} already exists in ${edit.flowId}.`);
      const existingSubjects = existingSubjectsByFlow.get(edit.flowId) ?? new Set<string>();
      const connectsToExistingSubject = input.edits.some((candidate) => {
        if (candidate.kind !== "include-relationship" || candidate.flowId !== edit.flowId) return false;
        if (candidate.sourceSubjectRefId === edit.subjectRefId) return existingSubjects.has(candidate.targetSubjectRefId);
        if (candidate.targetSubjectRefId === edit.subjectRefId) return existingSubjects.has(candidate.sourceSubjectRefId);
        return false;
      });
      if (!connectsToExistingSubject) {
        throw new Error(`Added subject ${edit.subjectRefId} must connect directly to a subject that already exists in ${edit.flowId}, not only to nodes added by the same review response.`);
      }
      const source = materializeFlows(next, input.baseFlowId).flatMap((candidate) => candidate.nodes).find((node) => node.subjectRef?.id === edit.subjectRefId);
      if (!source || source.subjectRef?.kind === "concept") throw new Error(`Reusable subject ${edit.subjectRefId} was not found.`);
      const sourceIdUsedByAnotherSubject = operation.flow.nodes.some((node) => node.id === source.id && node.subjectRef?.id !== edit.subjectRefId);
      const reusableNodeId = sourceIdUsedByAnotherSubject
        ? `node-review-${createHash("sha1").update(`${edit.flowId}:${edit.subjectRefId}`).digest("hex").slice(0, 12)}`
        : source.id;
      const cloned = updateNodeContent(archicodeNodeSchema.parse({
        ...source,
        id: reusableNodeId,
        subflowId: undefined,
        groupId: undefined,
        position: { x: 120 + (operation.flow.nodes.length % 4) * 340, y: 120 + Math.floor(operation.flow.nodes.length / 4) * 230 }
      }), edit.patch);
      const allowed = operation.flow.perspective ? allowedPerspectiveConceptTypes(operation.flow.perspective.kind) : undefined;
      if (allowed?.size && !allowed.has(cloned.type)) {
        throw new Error(`Added subject ${edit.subjectRefId} must use a ${operation.flow.perspective?.kind} role. Allowed types: ${[...allowed].join(", ")}.`);
      }
      operation.flow.nodes.push(cloned);
      continue;
    }
    if (edit.kind === "include-relationship") {
      const source = operation.flow.nodes.find((node) => node.subjectRef?.id === edit.sourceSubjectRefId);
      const target = operation.flow.nodes.find((node) => node.subjectRef?.id === edit.targetSubjectRefId);
      if (!source || !target || source.id === target.id) throw new Error(`Relationship subjects must already exist as distinct nodes in ${edit.flowId}.`);
      if (isGenericEdgeLabel(edit.label)) throw new Error(`Relationship labels must explain the concrete direction or contract; "${edit.label}" is generic plumbing.`);
      if (operation.flow.edges.some((edge) => edge.source === source.id && edge.target === target.id)) throw new Error(`Relationship ${source.id} -> ${target.id} already exists in ${edit.flowId}.`);
      operation.flow.edges.push(inferredReviewEdge({
        flowId: edit.flowId,
        source: source.id,
        target: target.id,
        label: edit.label,
        citations: edit.citations,
        salt: `${edit.sourceSubjectRefId}:${edit.targetSubjectRefId}`
      }));
    }
  }
  validateReviewedOperations(next, input.operations, input.baseFlowId, input.knownPaths);
  if (JSON.stringify(next) === JSON.stringify(input.operations)) throw new Error("Review patch made no effective graph change.");
  return next;
}

function updatePerspectiveCoverage(flow: Flow): Flow {
  if (!flow.perspective) return flow;
  const observedRelations = flow.edges.filter((edge) => edge.evidence?.origin === "extracted" || edge.evidence?.origin === "resolved").length;
  return {
    ...flow,
    perspective: {
      ...flow.perspective,
      coverage: {
        subjects: Math.max(0, flow.nodes.filter((node) => node.id !== "node-project").length),
        relations: flow.edges.length,
        observedRelations,
        inferredRelations: Math.max(0, flow.edges.length - observedRelations)
      }
    }
  };
}

function newlyIntroducedUserJourneyCycleWithoutDecision(flow: Flow, baselineFlow: Flow | undefined): string[] | null {
  if (flow.perspective?.kind !== "user-journeys") return null;
  const eligible = new Set(flow.nodes.filter((node) => node.type !== "decision").map((node) => node.id));
  const adjacency = new Map<string, Array<{ target: string; edgeId: string }>>();
  for (const nodeId of eligible) adjacency.set(nodeId, []);
  for (const edge of flow.edges) {
    if (!eligible.has(edge.source) || !eligible.has(edge.target)) continue;
    adjacency.get(edge.source)?.push({ target: edge.target, edgeId: edge.id });
  }
  const baselineEdges = new Map((baselineFlow?.edges ?? []).map((edge) => [edge.id, edge]));
  const introducedEdges = flow.edges.filter((edge) => {
    const original = baselineEdges.get(edge.id);
    return eligible.has(edge.source)
      && eligible.has(edge.target)
      && (!original || original.source !== edge.source || original.target !== edge.target);
  });
  for (const introduced of introducedEdges) {
    const pending: Array<{ nodeId: string; path: string[] }> = [{ nodeId: introduced.target, path: [introduced.target] }];
    const visited = new Set<string>();
    while (pending.length) {
      const current = pending.pop() as { nodeId: string; path: string[] };
      if (current.nodeId === introduced.source) return [introduced.source, ...current.path];
      if (visited.has(current.nodeId)) continue;
      visited.add(current.nodeId);
      for (const next of adjacency.get(current.nodeId) ?? []) {
        if (next.edgeId === introduced.id) continue;
        pending.push({ nodeId: next.target, path: [...current.path, next.target] });
      }
    }
  }
  return null;
}

export function validateReviewedOperations(
  operations: ResearchGraphOperation[],
  baselineOperations: ResearchGraphOperation[],
  baseFlowId: string,
  knownPaths: Set<string>
): void {
  const flows = materializeFlows(operations, baseFlowId);
  const baseline = materializeFlows(baselineOperations, baseFlowId);
  const baselineNodes = new Map(baseline.flatMap((flow) => flow.nodes.map((node) => [`${flow.id}\0${node.id}`, node] as const)));
  const baselineEdges = new Map(baseline.flatMap((flow) => flow.edges.map((edge) => [`${flow.id}\0${edge.id}`, edge] as const)));
  for (const flow of flows) {
    const originalFlow = baseline.find((candidate) => candidate.id === flow.id);
    if (!flow.nodes.some((node) => node.id === "node-project")) throw new Error(`${flow.id} lost its project/context node.`);
    const nodeIds = new Set<string>();
    const subjectIds = new Set<string>();
    for (const node of flow.nodes) {
      if (nodeIds.has(node.id)) throw new Error(`${flow.id} contains duplicate node ID ${node.id}.`);
      nodeIds.add(node.id);
      if (!node.subjectRef) throw new Error(`${flow.id}/${node.id} is missing subjectRef.`);
      if (subjectIds.has(node.subjectRef.id)) throw new Error(`${flow.id} depicts subject ${node.subjectRef.id} more than once.`);
      subjectIds.add(node.subjectRef.id);
      const original = baselineNodes.get(`${flow.id}\0${node.id}`);
      if (original && JSON.stringify(node.subjectRef) !== JSON.stringify(original.subjectRef)) throw new Error(`${flow.id}/${node.id} changed immutable subject identity.`);
      if (original) for (const property of PROTECTED_PROPERTIES) {
        if (node.customProperties[property] !== original.customProperties[property]) throw new Error(`${flow.id}/${node.id} changed protected evidence property ${property}.`);
      }
      const semanticLensId = semanticLensIdForPerspective(flow.perspective?.kind);
      if (
        semanticLensId
        && node.id !== "node-project"
        && original
        && node.type !== original.type
        && !isSemanticNodeType(semanticLensId, node.type)
      ) {
        throw new Error(`${flow.id}/${node.id} uses ${node.type}, which is not a canonical ${flow.perspective?.kind} role.`);
      }
      for (const claim of node.implementationScope?.claims ?? []) {
        const normalized = normalizedRepoPath(claim.path);
        const knownDirectory = normalized === "." || (normalized !== null && [...knownPaths].some((knownPath) => knownPath === normalized || knownPath.startsWith(`${normalized}/`)));
        if (!normalized
          || (claim.kind === "directory" ? !knownDirectory : !knownPaths.has(normalized))) {
          throw new Error(`${flow.id}/${node.id} contains an invalid implementation-scope path: ${claim.path}`);
        }
      }
    }
    const edgeIds = new Set<string>();
    for (const edge of flow.edges) {
      if (edgeIds.has(edge.id)) throw new Error(`${flow.id} contains duplicate edge ID ${edge.id}.`);
      edgeIds.add(edge.id);
      if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) throw new Error(`${flow.id}/${edge.id} has a dangling endpoint.`);
      if (edge.source === edge.target) throw new Error(`${flow.id}/${edge.id} is a self-edge.`);
      for (const location of edge.evidence?.locations ?? []) if (!knownPaths.has(location.path)) throw new Error(`${flow.id}/${edge.id} cites a missing path: ${location.path}`);
      const original = baselineEdges.get(`${flow.id}\0${edge.id}`);
      if (original && JSON.stringify(edge.evidence) !== JSON.stringify(original.evidence)) throw new Error(`${flow.id}/${edge.id} changed immutable extracted evidence.`);
    }
    const originalNodeIds = new Set(originalFlow?.nodes.map((node) => node.id) ?? []);
    const addedNodes = flow.nodes.filter((node) => node.id !== "node-project" && !originalNodeIds.has(node.id));
    const allowedAddedTypes = flow.perspective ? allowedPerspectiveConceptTypes(flow.perspective.kind) : undefined;
    for (const node of addedNodes) {
      if (allowedAddedTypes?.size && !allowedAddedTypes.has(node.type)) {
        throw new Error(`${flow.id}/${node.id} uses ${node.type}, which does not fit the ${flow.perspective?.kind} perspective. Allowed roles: ${[...allowedAddedTypes].join(", ")}.`);
      }
      if (!flow.edges.some((edge) => edge.source === node.id || edge.target === node.id)) {
        throw new Error(`${flow.id}/${node.id} was added without a meaningful relationship to the existing perspective.`);
      }
    }
    if (flow.perspective?.kind === "user-journeys") {
      const actorIds = new Set(flow.nodes.filter((node) => node.type === "actor").map((node) => node.id));
      const originalActorIds = new Set(originalFlow?.nodes.filter((node) => node.type === "actor").map((node) => node.id) ?? []);
      const originalEdges = new Map((originalFlow?.edges ?? []).map((edge) => [edge.id, edge]));
      const actorIncomingEdge = flow.edges.find((edge) => {
        if (!actorIds.has(edge.target)) return false;
        const original = originalEdges.get(edge.id);
        return !originalActorIds.has(edge.target) || !original || original.source !== edge.source || original.target !== edge.target;
      });
      if (actorIncomingEdge) {
        const actor = flow.nodes.find((node) => node.id === actorIncomingEdge.target);
        throw new Error(`${flow.id}/${actorIncomingEdge.id} creates an incoming relationship to journey actor ${actor?.title ?? actorIncomingEdge.target}; actors must initiate the journey.`);
      }
      const cycle = newlyIntroducedUserJourneyCycleWithoutDecision(flow, originalFlow);
      if (cycle) {
        const titleById = new Map(flow.nodes.map((node) => [node.id, node.title]));
        throw new Error(`${flow.id} contains a directed journey cycle without a decision node: ${cycle.map((nodeId) => titleById.get(nodeId) ?? nodeId).join(" -> ")}.`);
      }
    }
    const subflowIds = new Set(flow.subflows.map((subflow) => subflow.id));
    const groupIds = new Set(flow.groups.map((group) => group.id));
    for (const node of flow.nodes) {
      if (node.subflowId && !subflowIds.has(node.subflowId)) throw new Error(`${flow.id}/${node.id} references missing subflow ${node.subflowId}.`);
      if (node.groupId && !groupIds.has(node.groupId)) throw new Error(`${flow.id}/${node.id} references missing group ${node.groupId}.`);
    }
    flowSchema.parse(updatePerspectiveCoverage(flow));
    if (!flow.evidenceFlow && originalFlow) {
      const currentSubjects = flow.nodes.filter((node) => node.id !== "node-project").length;
      const originalSubjects = originalFlow.nodes.filter((node) => node.id !== "node-project").length;
      if (currentSubjects < 1) throw new Error(`${flow.id} cannot be reduced to an empty perspective.`);
      if (originalSubjects >= 4 && currentSubjects < Math.ceil(originalSubjects * 0.65)) throw new Error(`${flow.id} review removed more than 35% of its subjects in one atomic patch.`);
    }
  }
  const evidenceBaseline = baseline.find((flow) => flow.id === baseFlowId);
  const evidenceCurrent = flows.find((flow) => flow.id === baseFlowId);
  if (!evidenceBaseline || !evidenceCurrent || evidenceCurrent.nodes.length !== evidenceBaseline.nodes.length || evidenceCurrent.edges.length !== evidenceBaseline.edges.length) {
    throw new Error("The canonical evidence flow cannot lose or gain subjects or relationships during LLM review.");
  }
}

function persistCoverage(operations: ResearchGraphOperation[], baseFlowId: string): ResearchGraphOperation[] {
  const next = cloneOperations(operations);
  for (const operation of next) {
    if (operation.kind === "create-flow") operation.flow = updatePerspectiveCoverage(operation.flow);
  }
  return next;
}

async function writeLedger(projectRoot: string, ledger: ImportReviewLedger, persist: boolean): Promise<void> {
  if (!persist) return;
  await writeJson(projectStatePath(projectRoot, "runtime", REVIEW_LEDGER_FILE), ledger);
}

function callReviewProviderAttempt(input: {
  prompt: string;
  callProvider: (prompt: string, options?: CodebaseImportProviderCallOptions) => Promise<string>;
  shouldCancel?: () => boolean;
  inactivityTimeoutMs: number;
  partitionDeadlineMs: number;
  activeGraceMs: number;
  stableContext: string;
}): Promise<string> {
  if (input.shouldCancel?.()) return Promise.reject(new CodebaseImportCancelledError());
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    let lastActivityAt: number | undefined;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let cancellationTimer: ReturnType<typeof setInterval> | undefined;

    const cleanup = (): void => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (cancellationTimer) clearInterval(cancellationTimer);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      controller.abort();
      cleanup();
      reject(error);
    };
    const succeed = (value: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const scheduleInactivityTimeout = (): void => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        fail(new ReviewProviderTimeoutError(`Reviewer produced no activity for ${Math.round(input.inactivityTimeoutMs / 60_000)} minutes.`));
      }, input.inactivityTimeoutMs);
    };
    const effectiveDeadline = (): number => {
      if (lastActivityAt === undefined) return input.partitionDeadlineMs;
      const recentlyActiveAtDeadline = input.partitionDeadlineMs - lastActivityAt <= input.activeGraceMs;
      if (!recentlyActiveAtDeadline) return input.partitionDeadlineMs;
      return Math.min(input.partitionDeadlineMs + input.activeGraceMs, lastActivityAt + input.activeGraceMs);
    };
    const schedulePartitionDeadline = (): void => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      const deadline = effectiveDeadline();
      deadlineTimer = setTimeout(() => {
        const extendedDeadline = effectiveDeadline();
        if (extendedDeadline > Date.now()) {
          schedulePartitionDeadline();
          return;
        }
        fail(new ReviewProviderTimeoutError("Reviewer exceeded the six-minute partition limit."));
      }, Math.max(1, deadline - Date.now()));
    };
    const onActivity = (): void => {
      if (settled) return;
      lastActivityAt = Date.now();
      scheduleInactivityTimeout();
      schedulePartitionDeadline();
    };

    scheduleInactivityTimeout();
    schedulePartitionDeadline();
    cancellationTimer = setInterval(() => {
      if (input.shouldCancel?.()) fail(new CodebaseImportCancelledError());
    }, REVIEW_CANCELLATION_POLL_MS);

    Promise.resolve()
      .then(() => input.callProvider(input.prompt, {
        signal: controller.signal,
        onActivity,
        stableContext: input.stableContext,
        structuredOutputSchema: ARCHICODE_IMPORT_REVIEW_OUTPUT_SCHEMA
      }))
      .then(succeed, (error) => {
        if (input.shouldCancel?.()) {
          fail(new CodebaseImportCancelledError());
          return;
        }
        fail(error instanceof Error ? error : new Error(String(error)));
      });
  });
}

async function callReviewProviderWithRetry(input: {
  prompt: string;
  callProvider: (prompt: string, options?: CodebaseImportProviderCallOptions) => Promise<string>;
  shouldCancel?: () => boolean;
  inactivityTimeoutMs: number;
  partitionDeadlineMs: number;
  activeGraceMs: number;
  maxAttempts?: number;
  onRetry?: (retry: number) => void;
  onAttemptFailure?: () => void;
  stableContext: string;
}): Promise<string> {
  let lastError: Error | undefined;
  const maxAttempts = Math.max(1, Math.min(REVIEW_PROVIDER_ATTEMPTS, input.maxAttempts ?? REVIEW_PROVIDER_ATTEMPTS));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await callReviewProviderAttempt(input);
    } catch (error) {
      if (error instanceof CodebaseImportCancelledError || input.shouldCancel?.()) throw new CodebaseImportCancelledError();
      input.onAttemptFailure?.();
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt >= maxAttempts || Date.now() >= input.partitionDeadlineMs) break;
      input.onRetry?.(attempt);
    }
  }
  if (lastError instanceof ReviewProviderTimeoutError) {
    throw new ReviewProviderTimeoutError(lastError.message, maxAttempts);
  }
  throw lastError ?? new Error(`Reviewer failed after ${maxAttempts} full-quality attempts.`);
}

export async function reviewArchitectureAtlasOperations(input: {
  projectRoot: string;
  baseFlowId: string;
  operations: ResearchGraphOperation[];
  scan: RepoScan;
  inventory?: ContentInventory;
  effort: CodebaseImportReviewEffort;
  callProvider: (prompt: string, options?: CodebaseImportProviderCallOptions) => Promise<string>;
  onProgress?: (progress: CodebaseImportProgress) => void;
  shouldCancel?: () => boolean;
  persistLedger?: boolean;
  maxUnits?: number;
  /** Test/diagnostic override; production allows ten minutes without provider token activity. */
  inactivityTimeoutMs?: number;
  /** Test/diagnostic override; production allows the initial call plus three full ten-minute attempts. */
  partitionTimeoutMs?: number;
  /** Test/diagnostic override for the small grace period granted to a response active at the deadline. */
  activeGraceMs?: number;
  /** Objectively failed perspective flows that must receive a surgical repair opportunity even when otherwise outside the optional review budget. */
  requiredFlowIssues?: Array<{ flowId: string; issues: string[] }>;
  /** Final deterministic publication contracts and normalization for the touched flow. */
  validateCandidateOperations?: (
    operations: ResearchGraphOperation[],
    context: { unitId: string; flowId: string; kind: ReviewUnit["kind"]; attempt: number }
  ) => void
    | { operations?: ResearchGraphOperation[]; acceptPatch?: boolean; reason?: string }
    | Promise<void | { operations?: ResearchGraphOperation[]; acceptPatch?: boolean; reason?: string }>;
}): Promise<ImportReviewResult> {
  const baseline = cloneOperations(input.operations);
  let operations = cloneOperations(input.operations);
  const sourceFiles = new Set(input.scan.files.map((file) => file.relPath));
  // A malformed generated atlas is not an LLM-review problem. Reject it before
  // building prompts or spending a single provider call.
  validateReviewedOperations(baseline, baseline, input.baseFlowId, sourceFiles);
  let flows = materializeFlows(operations, input.baseFlowId);
  const requiredFlowIssues = new Map((input.requiredFlowIssues ?? []).map((item) => [item.flowId, item.issues]));
  const allUnits = buildReviewUnits(flows, input.scan, input.inventory).map((unit) => {
    const contractIssues = requiredFlowIssues.get(unit.flowId);
    return contractIssues?.length
      ? { ...unit, priority: unit.priority + 1_000, anomalySignals: [...new Set([...unit.anomalySignals, ...contractIssues.map((issue) => `publication contract failed: ${issue}`)])] }
      : unit;
  });
  const defaultBudget = codebaseReviewPartitionBudget[input.effort];
  const budget = Math.max(1, input.maxUnits ?? defaultBudget);
  const units = selectReviewUnits(allUnits, budget, new Set(requiredFlowIssues.keys()));
  const baselineFingerprint = reviewFingerprint(baseline);
  const unitPlanFingerprint = reviewFingerprint(units.map((unit) => ({
    id: unit.id,
    kind: unit.kind,
    flowId: unit.flowId,
    nodeIds: unit.nodeIds,
    sourceSlices: unit.sourceSlices,
    purpose: unit.purpose,
    priority: unit.priority,
    anomalySignals: unit.anomalySignals
  })));
  const savedCheckpoint = input.persistLedger === false ? null : await readReviewCheckpoint(input.projectRoot);
  let restoredCheckpoint = savedCheckpoint
    && savedCheckpoint.baselineFingerprint === baselineFingerprint
    && savedCheckpoint.unitPlanFingerprint === unitPlanFingerprint
    ? savedCheckpoint
    : null;
  let discardedCheckpointReason: string | undefined;
  if (restoredCheckpoint) {
    try {
      validateReviewedOperations(restoredCheckpoint.operations, baseline, input.baseFlowId, sourceFiles);
    } catch (error) {
      discardedCheckpointReason = error instanceof Error ? error.message : String(error);
      restoredCheckpoint = null;
      input.onProgress?.({
        phase: "review",
        label: "Restarting generated architecture review from its safe baseline",
        detail: `The saved review checkpoint was incompatible with protected graph evidence and was ignored: ${discardedCheckpointReason}`,
        itemsDone: 0,
        itemsTotal: units.length
      });
    }
  }
  const completedUnitIds = new Set(restoredCheckpoint?.completedUnitIds ?? []);
  if (restoredCheckpoint) {
    operations = cloneOperations(restoredCheckpoint.operations);
    input.onProgress?.({
      phase: "review",
      label: `Resuming generated architecture review (${completedUnitIds.size}/${units.length})`,
      detail: `${completedUnitIds.size}/${units.length} selected partitions were already completed in the prior attempt. This resume will run only the unfinished work; prior provider calls and accepted edits remain visible in the audit history.`,
      itemsDone: completedUnitIds.size,
      itemsTotal: units.length
    });
  }
  const stableUnit = allUnits.find((unit) => unit.kind === "global");
  const stableSlices = stableUnit?.sourceSlices ?? [];
  const excerptPromises = new Map<string, Promise<string | null>>();
  const readSlice = (slice: SourceSlice): Promise<string | null> => {
    const key = sourceSliceKey(slice);
    const current = excerptPromises.get(key);
    if (current) return current;
    const pending = sourceExcerpt(input.projectRoot, slice);
    excerptPromises.set(key, pending);
    return pending;
  };
  const stableEntries = await Promise.all(stableSlices.map(async (slice) => ({ slice, excerpt: await readSlice(slice) })));
  const stableSliceKeys = new Set(stableEntries.filter((entry) => entry.excerpt).map((entry) => sourceSliceKey(entry.slice)));
  const stableSuppliedPaths = new Set(stableEntries.filter((entry) => entry.excerpt).map((entry) => entry.slice.path));
  const stableSource = stableEntries.flatMap((entry) => entry.excerpt ? [entry.excerpt] : []);
  const sharedStableContext = stableReviewContext(flows, stableSource);
  const reviewSlices = [...new Map(allUnits.flatMap((unit) => unit.sourceSlices).map((slice) => [sourceSliceKey(slice), slice])).values()];
  const reviewableSourceFiles = new Set(reviewSlices.map((slice) => slice.path));
  const plannedSliceKeysByFile = new Map<string, Set<string>>();
  for (const slice of reviewSlices) plannedSliceKeysByFile.set(slice.path, new Set([...(plannedSliceKeysByFile.get(slice.path) ?? []), sourceSliceKey(slice)]));
  const initiallyReviewedSliceKeys = units.length ? [...stableSliceKeys] : [];
  const initiallyReviewedSourceFiles = [...reviewableSourceFiles].filter((sourcePath) => {
    const required = plannedSliceKeysByFile.get(sourcePath) ?? new Set<string>();
    return [...required].every((key) => initiallyReviewedSliceKeys.includes(key));
  });
  const totalSubjects = new Set(flows.flatMap((flow) => flow.nodes.flatMap((node) => node.subjectRef && (node.subjectRef.kind === "code" || node.subjectRef.kind === "external-system") ? [node.subjectRef.id] : []))).size;
  let ledger: ImportReviewLedger = restoredCheckpoint ? {
    ...restoredCheckpoint.ledger,
    status: "running",
    completedAt: undefined,
    totalUnits: units.length,
    totalPlannedUnits: allUnits.length,
    reviewedUnits: completedUnitIds.size,
    resumeCount: (restoredCheckpoint.ledger.resumeCount ?? 0) + 1,
    limitations: restoredCheckpoint.ledger.limitations.filter((item) => !/review questions? remain unresolved/i.test(item))
  } : {
    version: 1,
    runId: `import-review-${Date.now().toString(36)}`,
    status: "running",
    objective: "Reverse-engineer the implemented codebase into truthful, useful, human-quality architecture flows without replacing code-derived evidence.",
    startedAt: new Date().toISOString(),
    totalUnits: units.length,
    totalPlannedUnits: allUnits.length,
    reviewedUnits: 0,
    totalSubjects,
    reviewedSubjectIds: [],
    totalSourceFiles: reviewableSourceFiles.size,
    reviewedSourceFiles: initiallyReviewedSourceFiles,
    citedSourceFiles: [],
    totalSourceSlices: reviewSlices.length,
    reviewedSourceSlices: initiallyReviewedSliceKeys,
    proposedEdits: 0,
    appliedEdits: 0,
    rejectedBatches: 0,
    rejectedBatchReasons: [],
    failedProviderAttempts: 0,
    resumeCount: 0,
    findings: [],
    unresolved: [],
    limitations: [
      ...(allUnits.length > units.length ? [`Anomaly-driven review selected ${units.length}/${allUnits.length} possible partitions; deterministic architecture contracts protect unselected areas.`] : []),
      ...(requiredFlowIssues.size ? [`Publication checks required targeted full-quality repair of ${requiredFlowIssues.size} perspective flow${requiredFlowIssues.size === 1 ? "" : "s"}; accepted perspectives were preserved.`] : []),
      ...(discardedCheckpointReason ? [`A saved review checkpoint was discarded because it violated protected graph evidence: ${discardedCheckpointReason}`] : [])
    ],
    unitResults: []
  };
  const currentInvocation: NonNullable<ImportReviewLedger["invocations"]>[number] = {
    id: `review-invocation-${Date.now().toString(36)}`,
    kind: restoredCheckpoint ? "resume" : "initial",
    startedAt: new Date().toISOString(),
    startingCompletedUnits: completedUnitIds.size,
    completedUnits: 0,
    providerAttempts: 0,
    failedProviderAttempts: 0,
    rejectedBatches: 0,
    appliedEdits: 0,
    status: "running"
  };
  ledger.invocations = [
    ...(ledger.invocations ?? []).map((invocation) =>
      invocation.status === "running" ? { ...invocation, status: "partial" as const } : invocation
    ),
    currentInvocation
  ].slice(-20);
  await writeLedger(input.projectRoot, ledger, input.persistLedger ?? false);
  await writeReviewCheckpoint(input.projectRoot, {
    version: 1,
    baselineFingerprint,
    unitPlanFingerprint,
    updatedAt: new Date().toISOString(),
    completedUnitIds: [...completedUnitIds],
    operations,
    ledger
  }, input.persistLedger ?? false);

  if (completedUnitIds.size === units.length && ledger.status === "running") {
    ledger.status = "complete";
    ledger.completedAt = new Date().toISOString();
    currentInvocation.status = "complete";
    currentInvocation.completedAt = ledger.completedAt;
    await writeLedger(input.projectRoot, ledger, input.persistLedger ?? false);
    await writeReviewCheckpoint(input.projectRoot, {
      version: 1,
      baselineFingerprint,
      unitPlanFingerprint,
      updatedAt: ledger.completedAt,
      completedUnitIds: [...completedUnitIds],
      operations,
      ledger
    }, input.persistLedger ?? false);
    return { operations, ledger };
  }

  const sourceForUnit = async (unit: ReviewUnit): Promise<{ excerpts: string[]; suppliedPaths: Set<string>; suppliedSliceKeys: string[] }> => {
    const dynamicSlices = unit.sourceSlices.filter((slice) => !stableSliceKeys.has(sourceSliceKey(slice)));
    const entries = await Promise.all(dynamicSlices.map(async (slice) => ({ slice, excerpt: await readSlice(slice) })));
    return {
      excerpts: entries.flatMap((entry) => entry.excerpt ? [entry.excerpt] : []),
      suppliedPaths: new Set(entries.filter((entry) => entry.excerpt).map((entry) => entry.slice.path)),
      suppliedSliceKeys: entries.filter((entry) => entry.excerpt).map((entry) => sourceSliceKey(entry.slice))
    };
  };
  const prefetched = new Map<string, PrefetchedReview>();
  const seenPerspectiveFlows = new Set<string>();
  const independentReviewUnits = units.filter((unit) => {
    if (completedUnitIds.has(unit.id)) return false;
    if (unit.kind === "evidence") return unit.id === "evidence-1";
    if (unit.kind !== "perspective" || seenPerspectiveFlows.has(unit.flowId)) return false;
    seenPerspectiveFlows.add(unit.flowId);
    return true;
  });
  if (independentReviewUnits.length > 1) {
    input.onProgress?.({
      phase: "review",
      label: `Reviewing ${independentReviewUnits.length} independent architecture areas`,
      detail: `Running up to ${REVIEW_PREFLIGHT_CONCURRENCY} non-overlapping evidence and lens reviews concurrently; patches will still be validated and applied in order.`,
      itemsDone: completedUnitIds.size,
      itemsTotal: units.length
    });
    await mapWithConcurrency(independentReviewUnits, REVIEW_PREFLIGHT_CONCURRENCY, async (unit) => {
      if (input.shouldCancel?.()) throw new CodebaseImportCancelledError();
      const startedAtMs = Date.now();
      const result: PrefetchedReview = {
        providerAttempts: 0,
        failedProviderAttempts: 0,
        startedAt: new Date(startedAtMs).toISOString(),
        startedAtMs,
        partitionDeadlineMs: startedAtMs + Math.max(input.inactivityTimeoutMs ?? REVIEW_INACTIVITY_TIMEOUT_MS, input.partitionTimeoutMs ?? REVIEW_PARTITION_TIMEOUT_MS)
      };
      try {
        const source = await sourceForUnit(unit);
        result.raw = await callReviewProviderWithRetry({
          prompt: reviewPrompt({ flows, unit, source: source.excerpts, ledger }),
          callProvider: async (prompt, options) => {
            result.providerAttempts += 1;
            return input.callProvider(prompt, options);
          },
          shouldCancel: input.shouldCancel,
          inactivityTimeoutMs: Math.max(1, input.inactivityTimeoutMs ?? REVIEW_INACTIVITY_TIMEOUT_MS),
          partitionDeadlineMs: result.partitionDeadlineMs,
          activeGraceMs: Math.max(0, input.activeGraceMs ?? REVIEW_ACTIVE_GRACE_MS),
          onAttemptFailure: () => {
            result.failedProviderAttempts += 1;
          },
          stableContext: sharedStableContext
        });
      } catch (error) {
        if (error instanceof CodebaseImportCancelledError || input.shouldCancel?.()) throw new CodebaseImportCancelledError();
        result.error = error instanceof Error ? error : new Error(String(error));
      }
      prefetched.set(unit.id, result);
    });
  }

  for (let unitIndex = 0; unitIndex < units.length; unitIndex += 1) {
    if (input.shouldCancel?.()) throw new CodebaseImportCancelledError();
    const unit = units[unitIndex];
    if (completedUnitIds.has(unit.id)) continue;
    const prefetchedReview = prefetched.get(unit.id);
    const unitStartedAt = prefetchedReview?.startedAt ?? new Date().toISOString();
    const unitStartedAtMs = prefetchedReview?.startedAtMs ?? Date.now();
    let providerAttempts = prefetchedReview?.providerAttempts ?? 0;
    let failedProviderAttempts = prefetchedReview?.failedProviderAttempts ?? 0;
    let appliedChanges: Array<z.infer<typeof reviewEditSchema>> = [];
    const unitRejectedBatches: Array<{ attempt: number; reasons: string[] }> = [];
    const recordRejectedBatch = (attempt: number, reasons: string[]): void => {
      const rejection = { attempt, reasons: [...reasons] };
      unitRejectedBatches.push(rejection);
      ledger.rejectedBatches += 1;
      ledger.rejectedBatchReasons.push({ unitId: unit.id, ...rejection });
      ledger.rejectedBatchReasons = ledger.rejectedBatchReasons.slice(-200);
    };
    input.onProgress?.({
      phase: "review",
      label: `Reviewing generated architecture (${unitIndex + 1}/${units.length})`,
      detail: `${restoredCheckpoint ? `${completedUnitIds.size} prior partition${completedUnitIds.size === 1 ? "" : "s"} preserved · ` : ""}${unit.flowName} · ${unit.purpose}`,
      itemsDone: unitIndex,
      itemsTotal: units.length
    });
    const source = await sourceForUnit(unit);
    const suppliedCitationPaths = new Set([...stableSuppliedPaths, ...source.suppliedPaths]);
    const inactivityTimeoutMs = Math.max(1, input.inactivityTimeoutMs ?? REVIEW_INACTIVITY_TIMEOUT_MS);
    const partitionTimeoutMs = Math.max(inactivityTimeoutMs, input.partitionTimeoutMs ?? REVIEW_PARTITION_TIMEOUT_MS);
    const activeGraceMs = Math.max(0, input.activeGraceMs ?? REVIEW_ACTIVE_GRACE_MS);
    // A prefetched response already satisfied its own deadline. If deterministic
    // validation asks for a repair, grant that repair the normal fresh ceiling.
    const partitionDeadlineMs = Date.now() + partitionTimeoutMs;
    let response: z.infer<typeof reviewResponseSchema> | null = null;
    let validationErrors: string[] | undefined;
    const rejectedFingerprints = new Set<string>();
    for (let attempt = 0; attempt <= MAX_PATCH_RETRIES; attempt += 1) {
      const currentFlows = materializeFlows(operations, input.baseFlowId);
      let raw: string;
      if (attempt === 0 && prefetchedReview) {
        if (prefetchedReview.error) {
          validationErrors = [`Provider call failed: ${prefetchedReview.error.message}`];
          if (prefetchedReview.error instanceof ReviewProviderTimeoutError) break;
          continue;
        }
        raw = prefetchedReview.raw ?? "";
      } else {
        if (providerAttempts >= REVIEW_PROVIDER_ATTEMPTS) {
          validationErrors = [`Provider review exhausted ${REVIEW_PROVIDER_ATTEMPTS} full-quality attempts.`];
          break;
        }
        try {
          raw = await callReviewProviderWithRetry({
          prompt: reviewPrompt({ flows: currentFlows, unit, source: source.excerpts, ledger, validationErrors }),
          callProvider: async (prompt, options) => {
            providerAttempts += 1;
            return input.callProvider(prompt, options);
          },
          shouldCancel: input.shouldCancel,
          inactivityTimeoutMs,
          partitionDeadlineMs,
          activeGraceMs,
          maxAttempts: REVIEW_PROVIDER_ATTEMPTS - providerAttempts,
          onAttemptFailure: () => {
            failedProviderAttempts += 1;
          },
          stableContext: sharedStableContext,
          onRetry: (retry) => input.onProgress?.({
            phase: "review",
            label: `Retrying generated architecture review (${unitIndex + 1}/${units.length})`,
            detail: `${unit.flowName} · The provider attempt failed; retrying the full-quality review (${retry}/3).`,
            itemsDone: unitIndex,
            itemsTotal: units.length
          })
          });
        } catch (error) {
          if (error instanceof CodebaseImportCancelledError || input.shouldCancel?.()) throw new CodebaseImportCancelledError();
          validationErrors = [`Provider call failed: ${error instanceof Error ? error.message : String(error)}`];
          if (error instanceof ReviewProviderTimeoutError) break;
          continue;
        }
      }
      response = extractReviewResponse(raw);
      if (!response) {
        validationErrors = ["Response was not valid archicodeImportReview JSON."];
        recordRejectedBatch(attempt + 1, validationErrors);
        continue;
      }
      if (unit.kind === "global" && response.edits.length) {
        response = {
          ...response,
          findings: [...response.findings, `Ignored ${response.edits.length} proposed edit${response.edits.length === 1 ? "" : "s"} because the global consistency unit is audit-only.`],
          edits: []
        };
      }
      const capabilityErrors = reviewCapabilityErrors(response);
      if (capabilityErrors.length) {
        validationErrors = capabilityErrors;
        recordRejectedBatch(attempt + 1, validationErrors);
        response = null;
        continue;
      }
      ledger.proposedEdits += response.edits.length;
      try {
        let candidateOperations = operations;
        if (response.edits.length) {
          await validateCitationLocations(input.projectRoot, response.edits, sourceFiles, suppliedCitationPaths);
          candidateOperations = applyReviewEdits({ operations, baseFlowId: input.baseFlowId, edits: response.edits, knownPaths: sourceFiles, suppliedCitationPaths });
          candidateOperations = persistCoverage(candidateOperations, input.baseFlowId);
        }
        const validation = await input.validateCandidateOperations?.(candidateOperations, {
          unitId: unit.id,
          flowId: unit.flowId,
          kind: unit.kind,
          attempt: attempt + 1
        });
        if (validation?.acceptPatch === false) {
          const reason = validation.reason ?? "The proposed patch would regress a deterministic publication invariant.";
          recordRejectedBatch(attempt + 1, [reason]);
          appliedChanges = [];
          validationErrors = [reason];
          response = null;
          continue;
        } else {
          const validatedOperations = validation?.operations ?? candidateOperations;
          try {
            // Deterministic normalization runs after the provider patch and may
            // itself rewrite evidence-derived metadata. Validate its returned
            // graph against the immutable pre-review baseline before accepting
            // or checkpointing it. If normalization is unsafe, preserve the
            // current valid graph instead of failing the whole review at the
            // final verification boundary.
            validateReviewedOperations(validatedOperations, baseline, input.baseFlowId, sourceFiles);
            operations = validatedOperations;
            appliedChanges = structuredClone(response.edits);
            ledger.appliedEdits += response.edits.length;
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            recordRejectedBatch(attempt + 1, [
              `Deterministic post-processing rejected the review patch: ${reason} The pre-review graph was preserved.`
            ]);
            appliedChanges = [];
            validationErrors = [`Deterministic post-processing rejected the review patch: ${reason}`];
            response = null;
            continue;
          }
        }
        validationErrors = undefined;
        break;
      } catch (error) {
        validationErrors = [error instanceof Error ? error.message : String(error)];
        recordRejectedBatch(attempt + 1, validationErrors);
        const fingerprint = createHash("sha256").update(JSON.stringify(response?.edits ?? [])).digest("hex");
        if (rejectedFingerprints.has(fingerprint)) {
          validationErrors = [`Provider repeated an already rejected edit set. ${validationErrors[0]}`];
          response = null;
          break;
        }
        rejectedFingerprints.add(fingerprint);
        response = null;
      }
    }
    if (response) {
      const reviewedFlow = materializeFlows(operations, input.baseFlowId).find((flow) => flow.id === unit.flowId);
      for (const nodeId of unit.nodeIds) {
        const subjectRef = reviewedFlow?.nodes.find((node) => node.id === nodeId)?.subjectRef;
        if (subjectRef && (subjectRef.kind === "code" || subjectRef.kind === "external-system") && !ledger.reviewedSubjectIds.includes(subjectRef.id)) ledger.reviewedSubjectIds.push(subjectRef.id);
      }
      for (const key of source.suppliedSliceKeys) {
        if (!ledger.reviewedSourceSlices.includes(key)) ledger.reviewedSourceSlices.push(key);
      }
      for (const sourcePath of new Set(unit.sourceSlices.map((slice) => slice.path))) {
        const required = plannedSliceKeysByFile.get(sourcePath) ?? new Set<string>();
        if ([...required].every((key) => ledger.reviewedSourceSlices.includes(key)) && !ledger.reviewedSourceFiles.includes(sourcePath)) ledger.reviewedSourceFiles.push(sourcePath);
      }
      for (const sourcePath of appliedChanges.flatMap((change) => change.citations.map((citation) => normalizedRepoPath(citation.path))).filter((value): value is string => Boolean(value))) {
        if (!ledger.citedSourceFiles.includes(sourcePath)) ledger.citedSourceFiles.push(sourcePath);
      }
      completedUnitIds.add(unit.id);
    }
    ledger.reviewedUnits = completedUnitIds.size;
    ledger.failedProviderAttempts += failedProviderAttempts;
    currentInvocation.providerAttempts += providerAttempts;
    currentInvocation.failedProviderAttempts += failedProviderAttempts;
    currentInvocation.rejectedBatches += unitRejectedBatches.length;
    currentInvocation.appliedEdits += appliedChanges.length;
    if (response) currentInvocation.completedUnits += 1;
    if (response) {
      ledger.unresolved = ledger.unresolved.filter((finding) => !finding.startsWith(`${unit.id}: provider review could not produce a valid safe patch`));
      ledger.findings.push(...response.findings.map((finding) => `${unit.id}: ${finding}`));
      ledger.unresolved.push(...response.unresolved.map((finding) => `${unit.id}: ${finding}`));
    } else if (validationErrors?.length) {
      ledger.unresolved.push(`${unit.id}: provider review could not produce a valid safe patch (${validationErrors.join(" ")})`);
    }
    ledger.findings = ledger.findings.slice(-200);
    ledger.unresolved = ledger.unresolved.slice(-200);
    const unitFindings = response?.findings ?? [];
    const unitUnresolved = response?.unresolved ?? (validationErrors?.length ? [`Provider review could not produce a valid safe patch (${validationErrors.join(" ")})`] : []);
    const completedAt = new Date().toISOString();
    ledger.unitResults.push({
      unitId: unit.id,
      flowId: unit.flowId,
      kind: unit.kind,
      purpose: unit.purpose,
      priority: unit.priority,
      anomalySignals: [...unit.anomalySignals],
      startedAt: unitStartedAt,
      completedAt,
      durationMs: Date.now() - unitStartedAtMs,
      providerAttempts,
      failedProviderAttempts,
      proposedEdits: response?.edits.length ?? 0,
      appliedEdits: appliedChanges.length,
      appliedChanges,
      rejectedBatches: unitRejectedBatches,
      findings: unitFindings,
      unresolved: unitUnresolved
    });
    await writeLedger(input.projectRoot, ledger, input.persistLedger ?? false);
    await writeReviewCheckpoint(input.projectRoot, {
      version: 1,
      baselineFingerprint,
      unitPlanFingerprint,
      updatedAt: completedAt,
      completedUnitIds: [...completedUnitIds],
      operations,
      ledger
    }, input.persistLedger ?? false);
  }

  input.onProgress?.({ phase: "verify", label: "Verifying reviewed graph flows", detail: "Checking schema, evidence, subject identity, references, and perspective coverage." });
  const failedReviewUnit = ledger.unresolved.some((item) => item.includes("provider review could not produce a valid safe patch"));
  // "Complete" means every partition selected by the user's review budget
  // completed safely. Unselected partitions are transparent budget scope, not
  // a failed or degraded review.
  ledger.status = ledger.reviewedUnits === units.length && !failedReviewUnit ? "complete" : "partial";
  currentInvocation.status = ledger.status === "complete" ? "complete" : "partial";
  operations = persistCoverage(operations, input.baseFlowId);
  validateReviewedOperations(operations, baseline, input.baseFlowId, sourceFiles);
  ledger.completedAt = new Date().toISOString();
  currentInvocation.completedAt = ledger.completedAt;
  await writeLedger(input.projectRoot, ledger, input.persistLedger ?? false);
  await writeReviewCheckpoint(input.projectRoot, {
    version: 1,
    baselineFingerprint,
    unitPlanFingerprint,
    updatedAt: ledger.completedAt,
    completedUnitIds: [...completedUnitIds],
    operations,
    ledger
  }, input.persistLedger ?? false);
  return { operations, ledger };
}
