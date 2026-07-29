import type { ArchitecturePerspectiveKind } from "../../shared/schema";
import type { ArchitectureLensId } from "./types";

export type PerspectiveContract = {
  question: string;
  generation: string;
  validation: string;
  conceptTypes: readonly string[];
};

/**
 * One human-purpose contract per generated perspective. These contracts are
 * technology-neutral: they describe the story a flow must tell, while source
 * evidence decides whether the corresponding actors, stores, boundaries, or
 * deployment targets actually exist.
 */
export const PERSPECTIVE_CONTRACTS: Record<ArchitecturePerspectiveKind, PerspectiveContract> = {
  "system-context": {
    question: "What are the major systems and boundaries?",
    generation: "Show the product/system boundary, independently executing or trusted boundaries, observed entrypoints, actors, and external systems. Keep internal implementation decomposition in Modules & Components.",
    validation: "A useful result distinguishes major boundaries and connects them with evidence-backed relationships; it must not be a list of internal folders.",
    conceptTypes: ["system-boundary", "external-boundary", "actor", "context-note"]
  },
  "product-capabilities": {
    question: "What does the product let a person or integrating system accomplish?",
    generation: "Describe user/business capabilities and outcomes, then connect them to adjacent capabilities or implementing responsibilities. Do not rename screens, folders, providers, or technical layers as capabilities.",
    validation: "A useful result is predominantly capability/outcome concepts and reads as a product mental model rather than an implementation inventory.",
    conceptTypes: ["capability", "outcome"]
  },
  "user-journeys": {
    question: "How does an observed user-facing journey unfold?",
    generation: "Build ordered actor or initiating context → trigger/action/decision steps → outcome paths. Generate this perspective only when interaction evidence supports a journey.",
    validation: "A useful result has initiating context, ordered steps, an outcome, and a connected direction of travel.",
    conceptTypes: ["actor", "trigger", "journey-step", "decision", "outcome"]
  },
  "runtime-integrations": {
    question: "What executes, communicates, or crosses a runtime boundary?",
    generation: "Trace observed entrypoints through runtime steps, data contracts, events, and external boundaries to an effect or destination. Preserve distinct entrypoint-to-destination lanes: never merge separate entrypoints into one shared step that then fans out to mutually exclusive backends; converge them only where the implementation genuinely shares runtime behavior. A local program may legitimately have a short runtime path.",
    validation: "A useful result contains a visible execution/integration path and does not invent channels or external systems absent from source.",
    conceptTypes: ["runtime-step", "external-boundary", "data-contract", "event"]
  },
  "execution-traces": {
    question: "Where does observed execution travel after entering the system?",
    generation: "Follow bounded, source-observed call/runtime paths from entrypoints or routes. Exclude import-only reachability and unsupported dynamic dispatch.",
    validation: "A useful result has an observed start and a directional execution path whose relationships retain source evidence.",
    conceptTypes: ["runtime-step", "external-boundary", "data-contract", "event", "context-note"]
  },
  "data-persistence": {
    question: "Where is data owned, transformed, moved, and—when proven—stored?",
    generation: "Distinguish owners/entities, transient state, transformations, movement/synchronization, and concrete durable stores. Describe runtime state honestly when no durable sink exists.",
    validation: "A useful result preserves at least two evidenced data roles and connects them as ownership, lineage, transformation, or movement rather than listing data-related files.",
    conceptTypes: ["data-owner", "data-state", "data-store", "data-entity", "data-transform", "data-sync", "migration"]
  },
  "cloud-infrastructure": {
    question: "How does source become a delivered or runnable system?",
    generation: "Connect repository-proven build/delivery automation, artifacts, deployables, hosting/runtime targets, managed resources, and external boundaries. Never claim live deployment state from declarations alone.",
    validation: "A useful result preserves at least two evidenced delivery roles and connects them into a build, delivery, hosting, or runtime chain.",
    conceptTypes: ["delivery-automation", "build-artifact", "deployable", "hosting", "managed-resource", "external-boundary"]
  },
  "modules-components": {
    question: "Which implementation responsibilities collaborate to deliver the system?",
    generation: "Present a concise peer map of the most important modules and components, prioritizing entrypoints, central responsibilities, runtime boundaries, and observed collaborators. Do not reproduce the parent/child ownership hierarchy already shown by Codebase Structure.",
    validation: "A useful result explains collaboration between responsibilities, stays materially more selective than the exhaustive evidence hierarchy, and does not reuse the same top-level organization.",
    conceptTypes: []
  },
  "dependency-health": {
    question: "Where can coupling make change risky?",
    generation: "Explain evidence-backed dependency cycles, high-coupling hubs, boundary crossings, and the implementation subjects they affect. Do not present ordinary imports as health findings.",
    validation: "A useful result connects each reported finding to affected implementation subjects with specific cycle, coupling, or boundary evidence.",
    conceptTypes: []
  },
  "analysis-notes": {
    question: "What bounded analysis notes help explain the graph?",
    generation: "Keep notes explicitly interpretive and tied to cited evidence.",
    validation: "A useful result distinguishes observation from interpretation.",
    conceptTypes: []
  },
  custom: {
    question: "What user-defined engineering question does this perspective answer?",
    generation: "Follow the perspective's stated question and preserve evidence boundaries.",
    validation: "A useful result answers its stated question coherently without unsupported claims.",
    conceptTypes: []
  }
};

const LENS_TO_PERSPECTIVE: Partial<Record<ArchitectureLensId, ArchitecturePerspectiveKind>> = {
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

export function perspectiveKindForLens(id: ArchitectureLensId): ArchitecturePerspectiveKind {
  return LENS_TO_PERSPECTIVE[id] ?? "custom";
}

export function perspectiveContractText(kind: ArchitecturePerspectiveKind): string {
  const contract = PERSPECTIVE_CONTRACTS[kind];
  return `${kind}: ${contract.generation} Validation target: ${contract.validation}`;
}

export function perspectiveContractLines(kinds: ArchitecturePerspectiveKind[]): string[] {
  return [...new Set(kinds)].map(perspectiveContractText);
}

export function allowedPerspectiveConceptTypes(kind: ArchitecturePerspectiveKind): Set<string> | undefined {
  const types = PERSPECTIVE_CONTRACTS[kind].conceptTypes;
  return types.length ? new Set(types) : undefined;
}
