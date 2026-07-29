import type { ArchitectureLensPlan, ArchitectureLensId } from "./types";

export const PROVIDER_SEMANTIC_LENS_IDS = [
  "functional",
  "user-journey",
  "runtime",
  "data",
  "infrastructure",
  "code"
] as const satisfies readonly ArchitectureLensPlan["id"][];

export type ProviderSemanticLensId = typeof PROVIDER_SEMANTIC_LENS_IDS[number];

export const DETERMINISTIC_SEMANTIC_FALLBACK_LIMITATION =
  "Deterministic applicability map: repository subjects are retained, but actor/outcome and other semantic narrative roles require provider refinement.";

export type SemanticRoleFamily =
  | "capability"
  | "outcome"
  | "actor"
  | "initiation"
  | "journey"
  | "execution"
  | "boundary"
  | "contract"
  | "event"
  | "owner"
  | "entity"
  | "state"
  | "store"
  | "transform"
  | "movement"
  | "delivery"
  | "artifact"
  | "runtime"
  | "module"
  | "component";

type SemanticLensRoleContract = {
  nodeTypes: readonly string[];
  roleFamilies: Readonly<Record<string, SemanticRoleFamily>>;
};

/**
 * The canonical semantic protocol shared by provider schemas, normalization,
 * compilation, review, and final publication checks. Repository-specific prose
 * never decides whether a structured role satisfies a perspective contract.
 */
export const SEMANTIC_LENS_ROLE_CONTRACTS: Readonly<Record<ProviderSemanticLensId, SemanticLensRoleContract>> = {
  functional: {
    nodeTypes: ["capability", "outcome"],
    roleFamilies: {
      capability: "capability",
      outcome: "outcome"
    }
  },
  "user-journey": {
    nodeTypes: ["actor", "trigger", "journey-step", "decision", "outcome"],
    roleFamilies: {
      actor: "actor",
      trigger: "initiation",
      "journey-step": "journey",
      decision: "journey",
      outcome: "outcome"
    }
  },
  runtime: {
    nodeTypes: ["runtime-step", "external-boundary", "data-contract", "event"],
    roleFamilies: {
      "runtime-step": "execution",
      "external-boundary": "boundary",
      "data-contract": "contract",
      event: "event"
    }
  },
  data: {
    nodeTypes: ["data-owner", "data-state", "data-store", "data-entity", "data-transform", "data-sync", "migration"],
    roleFamilies: {
      "data-owner": "owner",
      "data-state": "state",
      "data-store": "store",
      "data-entity": "entity",
      "data-transform": "transform",
      "data-sync": "movement",
      migration: "movement"
    }
  },
  infrastructure: {
    nodeTypes: ["delivery-automation", "build-artifact", "deployable", "hosting", "managed-resource", "external-boundary"],
    roleFamilies: {
      "delivery-automation": "delivery",
      "build-artifact": "artifact",
      deployable: "runtime",
      hosting: "runtime",
      "managed-resource": "runtime",
      "external-boundary": "boundary"
    }
  },
  code: {
    nodeTypes: ["module", "component"],
    roleFamilies: {
      module: "module",
      component: "component"
    }
  }
};

const PERSPECTIVE_TO_LENS: Partial<Record<string, ProviderSemanticLensId>> = {
  "product-capabilities": "functional",
  "user-journeys": "user-journey",
  "runtime-integrations": "runtime",
  "data-persistence": "data",
  "cloud-infrastructure": "infrastructure",
  "modules-components": "code"
};

export function semanticLensIdForPerspective(kind: string | undefined): ProviderSemanticLensId | undefined {
  return kind ? PERSPECTIVE_TO_LENS[kind] : undefined;
}

export function semanticNodeTypes(lensId: ProviderSemanticLensId): readonly string[] {
  return SEMANTIC_LENS_ROLE_CONTRACTS[lensId].nodeTypes;
}

export function semanticRoleFamily(lensId: ProviderSemanticLensId, nodeType: string): SemanticRoleFamily | undefined {
  return SEMANTIC_LENS_ROLE_CONTRACTS[lensId].roleFamilies[nodeType];
}

export function semanticRoleFamilies(lensId: ProviderSemanticLensId, nodeTypes: Iterable<string>): Set<SemanticRoleFamily> {
  return new Set([...nodeTypes].flatMap((nodeType) => {
    const family = semanticRoleFamily(lensId, nodeType);
    return family ? [family] : [];
  }));
}

export function isSemanticNodeType(lensId: ProviderSemanticLensId, nodeType: string): boolean {
  return semanticRoleFamily(lensId, nodeType) !== undefined;
}

export function semanticLensId(value: ArchitectureLensId): ProviderSemanticLensId | undefined {
  return (PROVIDER_SEMANTIC_LENS_IDS as readonly ArchitectureLensId[]).includes(value)
    ? value as ProviderSemanticLensId
    : undefined;
}

export function hasDirectedRolePath(input: {
  lensId: ProviderSemanticLensId;
  nodes: Array<{ id: string; type: string }>;
  edges: Array<{ source: string; target: string; bidirectional?: boolean }>;
  sourceFamilies: ReadonlySet<SemanticRoleFamily>;
  targetFamilies: ReadonlySet<SemanticRoleFamily>;
}): boolean {
  const familyByNode = new Map(input.nodes.map((node) => [node.id, semanticRoleFamily(input.lensId, node.type)]));
  const targets = new Set([...familyByNode].flatMap(([nodeId, family]) =>
    family && input.targetFamilies.has(family) ? [nodeId] : []
  ));
  const adjacency = new Map<string, string[]>();
  for (const edge of input.edges) {
    const next = adjacency.get(edge.source) ?? [];
    next.push(edge.target);
    adjacency.set(edge.source, next);
    if (edge.bidirectional) {
      const reverse = adjacency.get(edge.target) ?? [];
      reverse.push(edge.source);
      adjacency.set(edge.target, reverse);
    }
  }
  const pending = [...familyByNode].flatMap(([nodeId, family]) =>
    family && input.sourceFamilies.has(family) ? [{ nodeId, depth: 0 }] : []
  );
  const seen = new Set(pending.map((item) => item.nodeId));
  while (pending.length) {
    const current = pending.shift() as { nodeId: string; depth: number };
    if (current.depth > 0 && targets.has(current.nodeId)) return true;
    for (const next of adjacency.get(current.nodeId) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push({ nodeId: next, depth: current.depth + 1 });
    }
  }
  return false;
}
