const stringArray = {
  type: "array",
  items: { type: "string" }
};

const lensNodeTypes = [
  "capability",
  "outcome",
  "actor",
  "trigger",
  "journey-step",
  "decision",
  "runtime-step",
  "external-boundary",
  "data-contract",
  "event",
  "data-owner",
  "data-state",
  "data-store",
  "data-entity",
  "data-transform",
  "data-sync",
  "migration",
  "delivery-automation",
  "build-artifact",
  "deployable",
  "hosting",
  "managed-resource",
  "module",
  "component"
];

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

type StructuredLensId = "functional" | "user-journey" | "runtime" | "data" | "infrastructure" | "code";

const lensRoles: Record<StructuredLensId, string[]> = {
  functional: ["capability", "outcome"],
  "user-journey": ["actor", "trigger", "journey-step", "decision", "outcome"],
  runtime: ["runtime-step", "external-boundary", "data-contract", "event"],
  data: ["data-owner", "data-state", "data-store", "data-entity", "data-transform", "data-sync", "migration"],
  infrastructure: ["delivery-automation", "build-artifact", "deployable", "hosting", "managed-resource", "external-boundary"],
  code: ["module", "component"]
};

function typedLensNode(types: string[]): Record<string, unknown> {
  return {
    ...lensNode,
    properties: {
      ...lensNode.properties,
      type: { type: "string", enum: types }
    }
  };
}

function focusedLensPlan(id: StructuredLensId): Record<string, unknown> {
  const nodeArray: Record<string, unknown> = {
    type: "array",
    items: typedLensNode(lensRoles[id]),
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
      typedLensNode(["external-boundary", "data-contract", "event"])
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
export function architectureLensOutputSchema(requestedLensIds: StructuredLensId[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      archicodeImport: {
        type: "object",
        properties: {
          lenses: {
            type: "array",
            items: lensPlan,
            prefixItems: requestedLensIds.map(focusedLensPlan),
            minItems: requestedLensIds.length,
            maxItems: requestedLensIds.length
          }
        },
        required: ["lenses"],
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
      required: ["analysis", "projectNode", "architecture", "lenses", "edgeLabels", "summary"],
      additionalProperties: false
    }
  },
  required: ["archicodeImport"],
  additionalProperties: false
};

export const ARCHICODE_LENS_OUTPUT_SCHEMA: Record<string, unknown> = architectureLensOutputSchema([
  "functional",
  "user-journey",
  "runtime",
  "data",
  "infrastructure",
  "code"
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
