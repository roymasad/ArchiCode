import {
  PROVIDER_SEMANTIC_LENS_IDS,
  semanticNodeTypes,
  type ProviderSemanticLensId
} from "./semanticRoles";

const stringArray = {
  type: "array",
  items: { type: "string" }
};

const lensNodeTypes = [...new Set(PROVIDER_SEMANTIC_LENS_IDS.flatMap((id) => semanticNodeTypes(id)))];

const visual = {
  type: "object",
  properties: {
    backgroundColor: { type: "string" },
    shape: { type: "string" }
  },
  additionalProperties: false
};

const projectNode = {
  type: "object",
  properties: {
    title: { type: "string" },
    description: { type: "string" },
    techStack: stringArray,
    acceptanceCriteria: stringArray,
    visual
  },
  required: ["title", "description", "techStack", "acceptanceCriteria"],
  additionalProperties: false
};

const architectureNode = {
  type: "object",
  properties: {
    id: { type: "string" },
    parentId: { type: ["string", "null"] },
    title: { type: "string" },
    type: { type: "string" },
    description: { type: "string" },
    techStack: stringArray,
    acceptanceCriteria: stringArray,
    visual,
    groupName: { type: "string" },
    members: stringArray,
    catalogItems: stringArray
  },
  required: ["id", "title", "type", "description", "techStack", "acceptanceCriteria", "members", "catalogItems"],
  additionalProperties: false
};

const lensNode = {
  type: "object",
  properties: {
    id: { type: "string" },
    parentId: { type: "string" },
    title: { type: "string" },
    type: { type: "string", enum: lensNodeTypes },
    description: { type: "string" },
    evidenceMembers: stringArray,
    groupName: { type: "string" },
    contextOnly: { type: "boolean" }
  },
  required: ["id", "title", "type", "description", "evidenceMembers"],
  additionalProperties: false
};

const directionalEdge = {
  type: "object",
  properties: {
    source: { type: "string" },
    target: { type: "string" },
    label: { type: "string" }
  },
  required: ["source", "target", "label"],
  additionalProperties: false
};

const lensPlan = {
  type: "object",
  properties: {
    id: {
      type: "string",
      enum: ["functional", "user-journey", "runtime", "data", "infrastructure", "code"]
    },
    nodes: { type: "array", items: lensNode },
    edges: { type: "array", items: directionalEdge }
  },
  required: ["id", "nodes", "edges"],
  additionalProperties: false
};

function omittedLensDecision(ids: ProviderSemanticLensId[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      id: { type: "string", enum: ids },
      status: { type: "string", enum: ["not-applicable", "uncertain"] },
      reason: { type: "string" },
      evidenceMembers: stringArray
    },
    required: ["id", "status", "reason", "evidenceMembers"],
    additionalProperties: false
  };
}

function typedLensNode(types: string[]): Record<string, unknown> {
  return {
    ...lensNode,
    properties: {
      ...lensNode.properties,
      type: { type: "string", enum: types }
    }
  };
}

function focusedLensPlan(id: ProviderSemanticLensId): Record<string, unknown> {
  const nodeArray: Record<string, unknown> = {
    type: "array",
    items: typedLensNode([...semanticNodeTypes(id)]),
    minItems: 2,
    maxItems: 16
  };
  if (id === "functional") {
    nodeArray.prefixItems = [typedLensNode(["capability"]), typedLensNode(["capability"])];
  } else if (id === "user-journey") {
    nodeArray.minItems = 3;
    nodeArray.prefixItems = [
      typedLensNode(["actor"]),
      typedLensNode(["trigger", "journey-step", "decision"]),
      typedLensNode(["outcome"])
    ];
  } else if (id === "runtime") {
    nodeArray.prefixItems = [
      typedLensNode(["runtime-step"]),
      typedLensNode([...semanticNodeTypes("runtime")])
    ];
  }
  return {
    ...lensPlan,
    properties: {
      ...lensPlan.properties,
      id: { type: "string", enum: [id] },
      nodes: nodeArray,
      edges: {
        ...lensPlan.properties.edges,
        minItems: id === "code" ? 2 : 1
      }
    }
  };
}

/**
 * Focused lens calls use an ordered tuple so native structured output cannot
 * replace requested lenses with healthy or duplicate perspectives. The
 * user-journey and runtime tuples also encode their minimum semantic roles.
 */
export function architectureLensOutputSchema(requestedLensIds: ProviderSemanticLensId[]): Record<string, unknown> {
  const requestedPlans = requestedLensIds.map(focusedLensPlan);
  const requestedPlan = requestedLensIds.length === 1
    ? requestedPlans[0]
    : {
        ...lensPlan,
        properties: {
          ...lensPlan.properties,
          id: { type: "string", enum: requestedLensIds }
        }
      };
  return {
    type: "object",
    properties: {
      archicodeImport: {
        type: "object",
        properties: {
          lenses: {
            type: "array",
            items: requestedPlan,
            minItems: 0,
            maxItems: requestedLensIds.length
          },
          omittedLenses: {
            type: "array",
            items: omittedLensDecision(requestedLensIds),
            minItems: 0,
            maxItems: requestedLensIds.length
          }
        },
        required: ["lenses", "omittedLenses"],
        additionalProperties: false
      }
    },
    required: ["archicodeImport"],
    additionalProperties: false
  };
}

const importProperties = {
  analysis: { type: "string" },
  projectNode,
  architecture: { type: "array", items: architectureNode },
  lenses: { type: "array", items: lensPlan },
  omittedLenses: {
    type: "array",
    items: omittedLensDecision([...PROVIDER_SEMANTIC_LENS_IDS]),
    maxItems: PROVIDER_SEMANTIC_LENS_IDS.length
  },
  edgeLabels: { type: "array", items: directionalEdge },
  subflowNames: stringArray,
  summary: { type: "string" }
};

/**
 * Native provider schemas enforce the actual transport contract. Repository
 * evidence, hierarchy quality, and perspective usefulness remain deterministic
 * importer validations rather than provider-authored claims.
 */
export const ARCHICODE_IMPORT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    archicodeImport: {
      type: "object",
      properties: importProperties,
      required: ["analysis", "projectNode", "architecture", "lenses", "omittedLenses", "edgeLabels", "summary"],
      additionalProperties: false
    }
  },
  required: ["archicodeImport"],
  additionalProperties: false
};

/**
 * Antigravity's headless structured-output path can end otherwise valid large
 * responses before the JSON envelope closes. Keep repository evidence intact,
 * but request the canonical hierarchy separately from perspective lenses so
 * each response remains independently parseable.
 */
export const ARCHICODE_CANONICAL_IMPORT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    archicodeImport: {
      type: "object",
      properties: {
        analysis: { type: "string", maxLength: 1_200 },
        projectNode,
        architecture: {
          type: "array",
          minItems: 2,
          maxItems: 16,
          items: {
            ...architectureNode,
            properties: {
              ...architectureNode.properties,
              description: { type: "string", maxLength: 1_200 },
              techStack: { ...stringArray, maxItems: 12 },
              acceptanceCriteria: { ...stringArray, maxItems: 6 },
              members: { ...stringArray, minItems: 1, maxItems: 10 },
              catalogItems: { ...stringArray, maxItems: 24 }
            }
          }
        },
        edgeLabels: { type: "array", items: directionalEdge, maxItems: 80 },
        subflowNames: { ...stringArray, maxItems: 8 },
        summary: { type: "string", maxLength: 600 }
      },
      required: ["analysis", "projectNode", "architecture", "edgeLabels", "summary"],
      additionalProperties: false
    }
  },
  required: ["archicodeImport"],
  additionalProperties: false
};

export const ARCHICODE_LENS_OUTPUT_SCHEMA: Record<string, unknown> = architectureLensOutputSchema([
  ...PROVIDER_SEMANTIC_LENS_IDS
]);

export const ARCHICODE_HIERARCHY_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    archicodeHierarchy: {
      type: "object",
      properties: {
        clusters: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              type: { type: "string" },
              description: { type: "string" },
              techStack: stringArray,
              acceptanceCriteria: stringArray
            },
            required: ["id", "title", "type", "description", "techStack", "acceptanceCriteria"],
            additionalProperties: false
          }
        }
      },
      required: ["clusters"],
      additionalProperties: false
    }
  },
  required: ["archicodeHierarchy"],
  additionalProperties: false
};

export const ARCHICODE_EDGE_LABELS_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    archicodeEdgeLabels: {
      type: "object",
      properties: {
        edgeLabels: { type: "array", items: directionalEdge }
      },
      required: ["edgeLabels"],
      additionalProperties: false
    }
  },
  required: ["archicodeEdgeLabels"],
  additionalProperties: false
};

export const ARCHICODE_IMPORT_REVIEW_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    archicodeImportReview: {
      type: "object",
      properties: {
        summary: { type: "string" },
        findings: stringArray,
        edits: { type: "array", items: { type: "object" } },
        unresolved: stringArray
      },
      required: ["summary", "findings", "edits", "unresolved"]
    }
  },
  required: ["archicodeImportReview"]
};
