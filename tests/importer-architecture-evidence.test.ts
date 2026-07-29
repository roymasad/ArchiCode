import { describe, expect, it } from "vitest";
import { buildObservedArchitectureEvidence } from "../src/main/importer/architectureEvidence";
import { emitArchitectureAtlasOperations } from "../src/main/importer/atlas";
import { enrichModuleGraph } from "../src/main/importer/insights";
import type { ContentInventory } from "../src/main/importer/inventory";
import type { FileDependencyGraph, ModuleGraph, ParsedFile, RepoScan } from "../src/main/importer/types";

const SCAN: RepoScan = {
  files: [
    { relPath: "app/main.ts", ext: ".ts", sizeBytes: 100, language: "typescript", role: "production" },
    { relPath: "services/orders.ts", ext: ".ts", sizeBytes: 100, language: "typescript", role: "production" },
    { relPath: "storage/orders.ts", ext: ".ts", sizeBytes: 100, language: "typescript", role: "production" }
  ],
  truncated: false,
  stats: { totalFiles: 3, byLanguage: { typescript: 3 } }
};

function cluster(id: string, file: string, title: string): ModuleGraph["clusters"][number] {
  return {
    id,
    path: file.split("/")[0],
    title,
    unit: "area",
    tier: 1,
    files: [file],
    ownedFiles: [file],
    loc: 20,
    languages: ["typescript"],
    topFiles: [file],
    externalDeps: [],
    docTitles: [],
    symbols: []
  };
}

describe("normalized architecture evidence", () => {
  it("turns used external SDKs, routes, and data entities into shared source-cited subjects", () => {
    const graph: ModuleGraph = {
      levels: "1",
      granularity: "system",
      entrypoints: ["app/main.ts"],
      clusters: [
        cluster("cluster-app", "app/main.ts", "Application"),
        cluster("cluster-orders", "services/orders.ts", "Order Service"),
        cluster("cluster-storage", "storage/orders.ts", "Order Storage")
      ],
      edges: []
    };
    const parsed: ParsedFile[] = SCAN.files.map((file) => ({
      relPath: file.relPath,
      language: "typescript",
      imports: [],
      declaredNamespaces: [],
      symbols: [],
      exportCount: 0,
      loc: 20
    }));
    const fileGraph: FileDependencyGraph = {
      edges: [],
      externalsByFile: new Map([
        ["services/orders.ts", ["stripe"]],
        ["storage/orders.ts", ["pg"]]
      ]),
      externalImports: [
        { file: "services/orders.ts", packageName: "stripe", specifier: "stripe", line: 3, kind: "static" },
        { file: "storage/orders.ts", packageName: "pg", specifier: "pg", line: 2, kind: "static" }
      ],
      unresolved: [],
      resolutionRate: 1
    };
    const inventory: ContentInventory = {
      catalogs: [],
      routes: [{ file: "services/orders.ts", route: "/orders", method: "POST", line: 8 }],
      interactions: [{ file: "storage/orders.ts", kind: "data-entity", target: "orders", line: 12, confidence: 0.92 }],
      entrypoints: ["app/main.ts"]
    };
    const evidence = buildObservedArchitectureEvidence({ graph, parsed, fileGraph, inventory, scan: SCAN });
    expect(evidence.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "external-system", title: "Stripe API" }),
      expect.objectContaining({ kind: "data-store", title: "PostgreSQL datastore" }),
      expect.objectContaining({ kind: "data-store", title: "orders" }),
      expect.objectContaining({ kind: "public-interface", title: "POST /orders" }),
      expect.objectContaining({ kind: "actor", title: "API Client" }),
      expect.objectContaining({ kind: "runtime-entrypoint", title: "Entrypoint: main.ts" })
    ]));
    expect(evidence.relationships.every((relationship) => relationship.evidence.length > 0)).toBe(true);

    graph.architectureEvidence = evidence;
    const enriched = enrichModuleGraph(graph, SCAN);
    const atlas = emitArchitectureAtlasOperations({
      baseFlowId: "flow-main",
      moduleGraph: enriched,
      annotations: {
        projectNode: { title: "Orders", description: "Orders fixture.", techStack: [], acceptanceCriteria: [] },
        clusters: enriched.clusters.map((item) => ({
          id: item.id,
          title: item.id === "cluster-orders" ? "Purchase Coordination" : item.title,
          type: item.unit,
          description: `${item.title} fixture.`,
          techStack: [],
          acceptanceCriteria: []
        })),
        groups: [],
        edgeLabels: [],
        subflowNames: [],
        summary: ""
      },
      projectName: "orders",
      codebaseHints: ["TypeScript"],
      checkedAt: "2026-07-27T00:00:00.000Z"
    });
    const productFlow = atlas.operations.find((operation) => operation.kind === "create-flow" && operation.flow.perspective?.kind === "product-capabilities");
    expect(productFlow?.kind === "create-flow"
      ? productFlow.flow.nodes.filter((node) => node.type === "capability")
      : []).toEqual([]);
  });

  it("emits named dependency findings and bounded call traces as distinct human views", () => {
    const graph: ModuleGraph = {
      levels: "1",
      granularity: "system",
      entrypoints: ["app/main.ts"],
      clusters: [
        cluster("cluster-app", "app/main.ts", "Application"),
        cluster("cluster-orders", "services/orders.ts", "Order Service"),
        cluster("cluster-storage", "storage/orders.ts", "Order Storage")
      ],
      edges: [
        { source: "cluster-app", target: "cluster-orders", importCount: 2, occurrences: 2, sampleImports: ["orders"], relationKinds: ["calls"], evidence: [{ from: "app/main.ts", to: "services/orders.ts", line: 5, specifier: "createOrder" }] },
        { source: "cluster-orders", target: "cluster-storage", importCount: 2, occurrences: 2, sampleImports: ["storage"], relationKinds: ["calls"], evidence: [{ from: "services/orders.ts", to: "storage/orders.ts", line: 9, specifier: "saveOrder" }] },
        { source: "cluster-storage", target: "cluster-orders", importCount: 1, occurrences: 1, sampleImports: ["orders"], relationKinds: ["dependency"], evidence: [{ from: "storage/orders.ts", to: "services/orders.ts", line: 2, specifier: "Order" }] }
      ],
      architectureEvidence: {
        subjects: [{
          id: "architecture:runtime-entrypoint:app-main",
          kind: "runtime-entrypoint",
          title: "Entrypoint: main.ts",
          description: "Application entrypoint.",
          evidence: [{ path: "app/main.ts" }],
          relatedClusterIds: ["cluster-app"],
          confidence: 1
        }],
        relationships: [{
          id: "entrypoint-to-app",
          source: "architecture:runtime-entrypoint:app-main",
          target: "cluster-app",
          label: "starts execution in",
          relationKinds: ["entrypoint"],
          evidence: [{ path: "app/main.ts" }],
          confidence: 1,
          origin: "extracted"
        }]
      }
    };
    const enriched = enrichModuleGraph(graph, SCAN);
    const traces = enriched.projections?.find((projection) => projection.id === "execution-traces");
    const health = enriched.projections?.find((projection) => projection.id === "dependency-health");
    expect(traces?.edgePairs).toEqual(expect.arrayContaining([
      { source: "cluster-app", target: "cluster-orders" },
      { source: "cluster-orders", target: "cluster-storage" }
    ]));
    expect(health?.evidenceSubjectIds?.length).toBeGreaterThan(0);

    const atlas = emitArchitectureAtlasOperations({
      baseFlowId: "flow-main",
      moduleGraph: enriched,
      annotations: {
        projectNode: { title: "Orders", description: "Orders fixture.", techStack: [], acceptanceCriteria: [] },
        clusters: enriched.clusters.map((item) => ({
          id: item.id,
          title: item.id === "cluster-orders" ? "Purchase Coordination" : item.title,
          type: item.unit,
          description: `${item.title} fixture.`,
          techStack: [],
          acceptanceCriteria: []
        })),
        groups: [],
        edgeLabels: [],
        subflowNames: [],
        summary: ""
      },
      projectName: "orders",
      codebaseHints: ["TypeScript"],
      checkedAt: "2026-07-27T00:00:00.000Z"
    });
    const healthFlow = atlas.operations.find((operation) => operation.kind === "create-flow" && operation.flow.perspective?.kind === "dependency-health");
    const traceFlow = atlas.operations.find((operation) => operation.kind === "create-flow" && operation.flow.perspective?.kind === "execution-traces");
    expect(healthFlow?.kind === "create-flow" ? healthFlow.flow.nodes.some((node) => node.type === "architecture-finding" && /Dependency cycle/.test(node.title)) : false).toBe(true);
    expect(healthFlow?.kind === "create-flow"
      ? healthFlow.flow.nodes.some((node) => node.type === "architecture-finding" && node.title.includes("Purchase Coordination"))
      : false).toBe(true);
    expect(traceFlow?.kind === "create-flow" ? traceFlow.flow.edges.some((edge) => edge.label === "calls into Purchase Coordination (2)") : false).toBe(true);
  });
});
