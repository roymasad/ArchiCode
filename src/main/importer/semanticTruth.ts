import type { ArchitectureLensPlan, GraphProjection, ModuleCluster, ModuleGraph } from "./types";

const CONCRETE_DURABLE_TECH_PATTERN = /\b(sqlite|postgres(?:ql)?|mysql|mariadb|mongodb?|redis|prisma|sequelize|typeorm|drizzle|coredata|firestore|dynamodb|realm|sharedpreferences|userdefaults|localstorage|indexeddb)\b/i;
const STRONG_DURABLE_PATH_PATTERN = /(?:^|[\/_\-.])(db|database|persistence|schemas?|migrations?)(?:[\/_\-.]|$)/i;
const GENERIC_DURABLE_PATH_PATTERN = /(?:^|[\/_\-.])(storage|repositories?)(?:[\/_\-.]|$)/i;
const DURABLE_OPERATION_PATTERN = /\b(insert|upsert|commit|transaction|migrate|persist|writefile|appendfile|setitem|savewidgetdata|save|store|database|repository)\w*\b/i;
const EXTERNAL_EFFECT_KINDS = new Set(["http-call", "ipc-send", "event-publish", "message-publish", "shared-write"]);
const EFFECT_SYMBOL_PATTERN = /\b(?:submit|publish|send|dispatch|register|persist|save|charge|refund|deploy|book|finali[sz]|signal|terminate|kill|renice|setpriority)\w*\b/i;
const EFFECT_TERM_PATTERN = /^(?:submit|publish|send|dispatch|register|persist|save|charg|refund|deploy|book|final|complet|write|commit|signal|terminate|kill|renice|priorit)$/i;
const TERM_STOPWORDS = new Set([
  "about", "after", "again", "against", "also", "before", "being", "between", "complete", "concept", "could", "current", "data", "does", "during", "each", "every", "from", "have", "into", "itself", "more", "only", "other", "process", "repository", "source", "step", "system", "that", "their", "there", "these", "they", "this", "through", "under", "using", "when", "where", "which", "while", "with", "without"
]);

function semanticText(cluster: ModuleCluster): string {
  return [
    cluster.path,
    cluster.title,
    cluster.role ?? "",
    cluster.boundary?.manifest ?? "",
    ...cluster.files,
    ...cluster.symbols,
    ...cluster.externalDeps,
    ...(cluster.routes ?? []),
    ...(cluster.interactions ?? []).flatMap((interaction) => [interaction.kind, interaction.target, interaction.reference ?? ""])
  ].join(" ").toLowerCase();
}

export function clusterHasDurablePersistenceEvidence(cluster: ModuleCluster): boolean {
  if (cluster.role === "migration") return true;
  if ((cluster.interactions ?? []).some((interaction) => interaction.kind === "shared-write")) return true;
  const text = semanticText(cluster);
  if (CONCRETE_DURABLE_TECH_PATTERN.test(text) || STRONG_DURABLE_PATH_PATTERN.test(text)) return true;
  // Generic "storage" and "repository" labels need a read/write operation so
  // UI state stores are not silently promoted to durable databases.
  return GENERIC_DURABLE_PATH_PATTERN.test(text) && DURABLE_OPERATION_PATTERN.test(text);
}

export function graphHasDurablePersistenceEvidence(graph: ModuleGraph, clusterIds?: Iterable<string>): boolean {
  const selected = clusterIds ? new Set(clusterIds) : null;
  return graph.clusters.some((cluster) => (!selected || selected.has(cluster.id)) && clusterHasDurablePersistenceEvidence(cluster));
}

function stem(value: string): string {
  return value
    .toLowerCase()
    .replace(/['’]s$/, "")
    .replace(/(?:ations?|ments?|ness|ingly|edly|ing|ied|ies|ed|es|s)$/i, "")
    .replace(/([b-df-hj-np-tv-z])\1$/i, "$1")
    .slice(0, 24);
}

export function semanticTerms(value: string): Set<string> {
  const separated = value.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return new Set((separated.toLowerCase().match(/[a-z][a-z0-9'’-]{2,}/g) ?? [])
    .filter((term) => !TERM_STOPWORDS.has(term.replace(/['’]s$/, "")))
    .map(stem)
    .filter((term) => term.length >= 3 && !TERM_STOPWORDS.has(term)));
}

function overlapCount(left: Set<string>, right: Set<string>): number {
  return [...left].filter((term) => right.has(term)).length;
}

export function relevantBehavioralContracts(input: {
  projection: GraphProjection;
  sourcePaths: string[];
  title: string;
  description: string;
}): NonNullable<GraphProjection["behavioralContracts"]> {
  const paths = new Set(input.sourcePaths);
  const candidateTerms = semanticTerms(`${input.title} ${input.description}`);
  return [...(input.projection.behavioralContracts ?? [])]
    .filter((contract) => paths.has(contract.file))
    .map((contract) => ({ contract, score: overlapCount(candidateTerms, new Set(contract.terms.map(stem))) }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score || left.contract.sequence - right.contract.sequence)
    .slice(0, 3)
    .map((item) => item.contract);
}

function hasRelevantExternalEffect(clusters: ModuleCluster[], value: string): boolean {
  const claimTerms = new Set([...semanticTerms(value)].filter((term) => !EFFECT_TERM_PATTERN.test(term)));
  if (!claimTerms.size) return false;
  return clusters.some((cluster) => {
    // Keep the effect verb and its subject in the same evidence unit. Joining a
    // whole cluster would let `submitPayment` plus `orderSummary` incorrectly
    // prove that an order is submitted.
    const codeUnits = [...cluster.symbols, ...(cluster.routes ?? [])];
    if (codeUnits.some((unit) => EFFECT_SYMBOL_PATTERN.test(unit) && overlapCount(claimTerms, semanticTerms(unit)) > 0)) return true;
    return (cluster.interactions ?? []).some((interaction) => {
      if (!EXTERNAL_EFFECT_KINDS.has(interaction.kind)) return false;
      const unit = `${interaction.kind} ${interaction.target} ${interaction.reference ?? ""}`;
      return overlapCount(claimTerms, semanticTerms(unit)) > 0;
    });
  });
}

export type SemanticClaimNormalization = {
  title: string;
  description: string;
  status: "implemented-durable" | "implemented-effect" | "prompt-defined" | "transient-or-conceptual" | "evidence-bounded";
  corrections: string[];
  relevantContracts: NonNullable<GraphProjection["behavioralContracts"]>;
};

/**
 * Enforce the difference between source text that *describes* desired behavior
 * and code that proves a durable write or externally completed effect. This is
 * intentionally language-neutral: concrete parser facts improve the evidence,
 * but unsupported stacks still receive the same conservative truth boundary.
 */
export function normalizeSemanticLensClaim(input: {
  lensId: ArchitectureLensPlan["id"];
  projection: GraphProjection;
  title: string;
  description: string;
  type: string;
  sourcePaths: string[];
  anchorClusters: ModuleCluster[];
}): SemanticClaimNormalization {
  const relevantContracts = relevantBehavioralContracts(input);
  const hasDurableAnchor = input.anchorClusters.some(clusterHasDurablePersistenceEvidence);
  const matchingEffect = hasRelevantExternalEffect(input.anchorClusters, `${input.title} ${input.description}`);
  // A database somewhere in the same cluster does not prove every product or
  // journey outcome. Broad durable evidence is sufficient only for a data-store
  // concept; every other persisted/completed claim needs a matching operation.
  const durableClaim = input.lensId === "data"
    && hasDurableAnchor
    && (input.type === "data-store" || matchingEffect);
  const promptDefined = relevantContracts.length > 0;
  const title = input.title.trim();
  const description = input.description.trim();

  const status: SemanticClaimNormalization["status"] = durableClaim
    ? "implemented-durable"
    : matchingEffect
      ? "implemented-effect"
      : promptDefined
        ? "prompt-defined"
        : input.lensId === "data"
          ? "transient-or-conceptual"
          : "evidence-bounded";
  // Keep truth boundaries as structured evidence. Rewriting user-visible prose
  // from keyword matches is language-dependent and can corrupt accurate text.
  return { title, description, status, corrections: [], relevantContracts };
}

export function normalizeProjectionSemanticScope(projection: GraphProjection, graph: ModuleGraph): GraphProjection {
  if (projection.id !== "data" || graphHasDurablePersistenceEvidence(graph, projection.clusterIds)) return projection;
  return {
    ...projection,
    title: "Data Ownership & Runtime State",
    question: "Where is runtime data owned, transformed, and passed through the system?",
    description: "Evidence-backed transient state, data concepts, transformations, and movement. No durable persistence sink was observed in this repository.",
    evidenceBasis: [...new Set([...projection.evidenceBasis.filter((item) => !/persistence|migration|schema/i.test(item)), "application-state signals", "prompt-defined data contracts", "no durable persistence sink observed"])],
    confidence: projection.confidence === "high" ? "medium" : projection.confidence
  };
}
