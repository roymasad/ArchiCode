import path from "node:path";
import os from "node:os";
import { cp, mkdtemp, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { scanRepository } from "../src/main/importer/scanner";
import { parseFiles } from "../src/main/importer/parsers";
import { buildFileDependencyGraph } from "../src/main/importer/fileGraph";
import { buildContentInventory } from "../src/main/importer/inventory";
import { buildModuleGraph } from "../src/main/importer/aggregate";
import { architectureLensPlanSchema, architectureSpecSchema, lensPlanQualityIssues, sanitizedLensPlans, transformArchitecture } from "../src/main/importer/organize";
import { runCodebaseImport } from "../src/main/importer";
import { readImportResumeCandidate } from "../src/main/importer/importCheckpoint";
import { computeImportEvidenceBudget, fitImportEvidenceToBudget, hierarchyTitleCollisions, parseArchitectureResponse, requestCompiledLensRepairs, requestDerivedEdgeLabels, requestHierarchicalAnnotations, requestImportAnnotations } from "../src/main/importer/mapper";
import { prepareModuleGraphForEmission } from "../src/main/importer/emit";
import {
  ARCHICODE_CANONICAL_IMPORT_OUTPUT_SCHEMA,
  ARCHICODE_HIERARCHY_OUTPUT_SCHEMA,
  ARCHICODE_IMPORT_OUTPUT_SCHEMA,
  ARCHICODE_LENS_OUTPUT_SCHEMA,
  architectureLensOutputSchema
} from "../src/main/importer/structuredOutput";
import type { ContentInventory } from "../src/main/importer/inventory";
import type { FileDependencyGraph, ModuleGraph, ParsedFile, RepoScan, SupportedLanguage } from "../src/main/importer/types";

const FLAT_APP = path.resolve(process.cwd(), "fixtures", "importer", "flat-app");
const CLOJURE_STATE = path.resolve(process.cwd(), "fixtures", "importer", "clojure-state");

describe("native importer output contracts", () => {
  it("constrains the nested architecture format instead of only its outer envelope", () => {
    const importRoot = (ARCHICODE_IMPORT_OUTPUT_SCHEMA.properties as Record<string, any>).archicodeImport;
    const architectureNode = importRoot.properties.architecture.items;
    const lensPlan = importRoot.properties.lenses.items;

    expect(importRoot.required).toEqual([
      "analysis",
      "projectNode",
      "architecture",
      "lenses",
      "omittedLenses",
      "edgeLabels",
      "summary"
    ]);
    expect(architectureNode.required).toEqual(expect.arrayContaining([
      "id",
      "title",
      "type",
      "description",
      "members"
    ]));
    expect(architectureNode.properties.type.enum).toBeUndefined();
    expect(architectureNode.additionalProperties).toBe(false);
    expect(lensPlan.properties.id.enum).toEqual([
      "functional",
      "user-journey",
      "runtime",
      "data",
      "infrastructure",
      "code"
    ]);
    expect(lensPlan.properties.nodes.items.required).toEqual(expect.arrayContaining([
      "id",
      "title",
      "type",
      "description",
      "evidenceMembers"
    ]));
    expect(lensPlan.properties.nodes.items.properties.type.enum).toEqual(expect.arrayContaining([
      "capability",
      "journey-step",
      "runtime-step",
      "data-owner",
      "delivery-automation",
      "component"
    ]));
    expect(lensPlan.additionalProperties).toBe(false);
  });

  it("bounds Antigravity's canonical hierarchy independently from perspective lenses", () => {
    const importRoot = (ARCHICODE_CANONICAL_IMPORT_OUTPUT_SCHEMA.properties as Record<string, any>).archicodeImport;
    expect(importRoot.required).toEqual(["analysis", "projectNode", "architecture", "edgeLabels", "summary"]);
    expect(importRoot.properties).not.toHaveProperty("lenses");
    expect(importRoot.properties).not.toHaveProperty("omittedLenses");
    expect(importRoot.properties.architecture).toMatchObject({ minItems: 2, maxItems: 16 });
    expect(importRoot.properties.architecture.items.properties.members.maxItems).toBe(10);
  });

  it("uses focused native contracts for hierarchy and lens correction stages", () => {
    expect(ARCHICODE_HIERARCHY_OUTPUT_SCHEMA).toEqual(
      expect.objectContaining({ required: ["archicodeHierarchy"] })
    );
    expect(ARCHICODE_LENS_OUTPUT_SCHEMA).toEqual(
      expect.objectContaining({ required: ["archicodeImport"] })
    );
    const lensRoot = (ARCHICODE_LENS_OUTPUT_SCHEMA.properties as Record<string, any>).archicodeImport;
    expect(lensRoot.required).toEqual(["lenses", "omittedLenses"]);
    expect(lensRoot.additionalProperties).toBe(false);
    expect(lensRoot.properties.omittedLenses.items).toMatchObject({
      required: ["id", "status", "reason", "evidenceMembers"],
      additionalProperties: false
    });
  });

  it("constrains a compiled-lens repair to the exact requested perspectives and minimum roles", () => {
    const schema = architectureLensOutputSchema(["user-journey", "runtime"]);
    const lensArray = ((schema.properties as Record<string, any>).archicodeImport.properties as Record<string, any>).lenses;
    const journeySchema = architectureLensOutputSchema(["user-journey"]);
    const runtimeSchema = architectureLensOutputSchema(["runtime"]);
    const journeyArray = ((journeySchema.properties as Record<string, any>).archicodeImport.properties as Record<string, any>).lenses;
    const runtimeArray = ((runtimeSchema.properties as Record<string, any>).archicodeImport.properties as Record<string, any>).lenses;
    const journey = journeyArray.items;
    const runtime = runtimeArray.items;

    expect(lensArray).toMatchObject({ minItems: 0, maxItems: 2 });
    expect(lensArray.items.properties.id.enum).toEqual(["user-journey", "runtime"]);
    expect(journey.properties.id.enum).toEqual(["user-journey"]);
    expect(journey.properties.nodes.prefixItems.map((node: any) => node.properties.type.enum)).toEqual([
      ["actor"],
      ["trigger", "journey-step", "decision"],
      ["outcome"]
    ]);
    expect(runtime.properties.id.enum).toEqual(["runtime"]);
    expect(runtime.properties.nodes.prefixItems.map((node: any) => node.properties.type.enum)).toEqual([
      ["runtime-step"],
      ["runtime-step", "external-boundary", "data-contract", "event"]
    ]);
  });
});

describe("model-aware import evidence budgeting", () => {
  it("uses the selected model context instead of the former fixed 180k-character ceiling", () => {
    const budget = computeImportEvidenceBudget({
      id: "codex",
      kind: "codex-local",
      model: "gpt-5.6-sol",
      contextWindowTokens: 250_000,
      contextWindowSource: "detected-model",
      effectiveMaxOutputTokens: 48_000
    });
    expect(budget).toMatchObject({
      contextWindowTokens: 250_000,
      contextWindowSource: "detected-model",
      maxOutputTokens: 48_000,
      promptReserveTokens: 12_500,
      evidenceCharacterBudget: 511_650
    });
  });

  it("selects one deterministic evidence payload within the calculated allowance", () => {
    const evidence = {
      files: Array.from({ length: 2_000 }, (_, index) => ({
        p: `src/domain-${index}/feature-${index}.ts`,
        loc: index + 1,
        role: "production",
        sym: [`executeDomainFeature${index}`, `validateDomainFeature${index}`]
      })),
      directoryImportEdges: Array.from({ length: 500 }, (_, index) => ({
        from: `src/domain-${index}`,
        to: `src/domain-${index + 1}`,
        imports: index + 1
      })),
      entrypoints: ["src/main.ts"]
    };
    const provider = {
      id: "test",
      kind: "openai-compatible",
      contextWindowTokens: 128_000,
      contextWindowSource: "configured" as const,
      effectiveMaxOutputTokens: 48_000
    };
    const first = fitImportEvidenceToBudget(evidence, provider);
    const second = fitImportEvidenceToBudget(evidence, provider);
    expect(first.diagnostics.constrained).toBe(true);
    expect(first.json.length).toBeLessThanOrEqual(first.diagnostics.evidenceCharacterBudget);
    expect(first.json).toBe(second.json);
    expect(first.diagnostics).toEqual(second.diagnostics);
    expect(first.diagnostics.selectionStrategy).toBe("architecture-value-tiers-v1");
    expect(first.diagnostics.priorityItems.core.selected).toBeLessThan(first.diagnostics.priorityItems.core.total);
  });

  it("uses Antigravity model context without a provider-specific evidence ceiling", () => {
    const evidence = {
      files: Array.from({ length: 400 }, (_, index) => ({
        p: `src/domain-${index}/feature-${index}.ts`,
        role: "production",
        sym: [`execute${index}`, "x".repeat(800)]
      })),
      entrypoints: ["src/main.ts"]
    };
    const result = fitImportEvidenceToBudget(evidence, {
      id: "antigravity",
      kind: "antigravity-local",
      contextWindowTokens: 1_000_000,
      contextWindowSource: "known-model",
      effectiveMaxOutputTokens: 48_000
    });

    expect(result.diagnostics).toMatchObject({
      contextWindowTokens: 1_000_000,
      evidenceCharacterBudget: 2_435_400,
      constrained: false
    });
    expect(result.json.length).toBeGreaterThan(160_000);
    expect(result.json.length).toBeLessThanOrEqual(2_435_400);
  });

  it("removes supplemental evidence before architectural core and grounding evidence", () => {
    const evidence = {
      files: Array.from({ length: 120 }, (_, index) => ({
        p: `src/capability-${index}.ts`,
        role: "production",
        sym: [`executeCapability${index}`]
      })),
      directoryImportEdges: Array.from({ length: 80 }, (_, index) => ({
        from: `src/capability-${index}.ts`,
        to: `src/capability-${(index + 1) % 80}.ts`,
        imports: 1
      })),
      routes: [{ file: "src/server.ts", route: "/work", method: "POST" }],
      entrypoints: ["src/server.ts"],
      behavioralContracts: Array.from({ length: 20 }, (_, index) => ({
        file: `src/capability-${index}.ts`,
        description: `Capability contract ${index}`
      })),
      architectureDocuments: Array.from({ length: 100 }, (_, index) => ({
        file: `docs/design-${index}.md`,
        content: `Supplemental architecture prose ${index} ${"x".repeat(5_000)}`
      }))
    };
    const result = fitImportEvidenceToBudget(evidence, {
      id: "small",
      kind: "openai-compatible",
      contextWindowTokens: 80_000,
      contextWindowSource: "configured",
      effectiveMaxOutputTokens: 20_000
    });
    const selected = JSON.parse(result.json) as typeof evidence & {
      evidenceSelection: { priorityCoverage: { core: number; grounding: number; supplemental: number } };
    };
    expect(result.diagnostics.constrained).toBe(true);
    expect(result.diagnostics.priorityCoverage).toMatchObject({ core: 1, grounding: 1 });
    expect(result.diagnostics.priorityCoverage.supplemental).toBeLessThan(1);
    expect(selected.files).toHaveLength(evidence.files.length);
    expect(selected.directoryImportEdges).toHaveLength(evidence.directoryImportEdges.length);
    expect(selected.behavioralContracts).toHaveLength(evidence.behavioralContracts.length);
    expect(selected.architectureDocuments.length).toBeLessThan(evidence.architectureDocuments.length);
  });

  it("removes exact duplicate evidence before sacrificing unique evidence", () => {
    const duplicateRoute = { file: "src/server.ts", route: "/work", method: "POST" };
    const result = fitImportEvidenceToBudget({
      files: [{ p: "src/server.ts", sym: ["start"] }],
      routes: [duplicateRoute, duplicateRoute, { file: "src/server.ts", route: "/health", method: "GET" }]
    }, {
      id: "large",
      kind: "openai-compatible",
      contextWindowTokens: 250_000,
      contextWindowSource: "configured",
      effectiveMaxOutputTokens: 48_000
    });
    const selected = JSON.parse(result.json) as { routes: unknown[] };
    expect(selected.routes).toHaveLength(2);
    expect(result.diagnostics.redundantItemsRemoved).toBe(1);
    expect(result.diagnostics.constrained).toBe(false);
  });

  it("blocks before the provider call when even the minimum evidence cannot fit", () => {
    expect(() => fitImportEvidenceToBudget(
      { files: Array.from({ length: 100 }, (_, index) => ({ p: `src/${index}.ts`, sym: ["run"] })) },
      {
        id: "tiny",
        kind: "openai-compatible",
        contextWindowTokens: 60_000,
        contextWindowSource: "configured",
        effectiveMaxOutputTokens: 48_000
      }
    )).toThrow("cannot fit the minimum architecture evidence set");
  });
});

async function flatAppInputs() {
  const scan = await scanRepository(FLAT_APP);
  const parsed = await parseFiles(FLAT_APP, scan.files);
  const fileGraph = await buildFileDependencyGraph(FLAT_APP, scan, parsed);
  const inventory = await buildContentInventory(FLAT_APP, scan);
  return { scan, parsed, fileGraph, inventory };
}

function flatArchitectureEnvelope() {
  return {
    archicodeImport: {
      analysis: "A scene viewer with a UI shell and a catalog-backed rendering engine.",
      projectNode: { title: "FlatApp", description: "FlatApp lets people choose and render catalogued scenes.", techStack: ["TypeScript"] },
      architecture: [
        { id: "frontend", parentId: null, title: "Interactive Scene Viewer", type: "system", description: "Owns the user-facing scene selection and display surface.", members: ["src/ui/"] },
        { id: "scene-engine", parentId: null, title: "Scene Catalog & Rendering", type: "system", description: "Owns registered scene definitions, palettes, and rendering behavior.", members: ["src/scenes/", "src/engine/"] }
      ],
      lenses: [
        {
          id: "functional",
          nodes: [
            { id: "choose", title: "Choose a Scene", type: "capability", description: "People choose a registered scene.", evidenceMembers: ["src/scenes/registry.ts"] },
            { id: "render", title: "Render the Scene", type: "capability", description: "The engine renders the selected scene.", evidenceMembers: ["src/engine/draw.ts"] },
            { id: "view", title: "View the Result", type: "capability", description: "The UI presents the rendered scene.", evidenceMembers: ["src/ui/App.ts"] }
          ],
          edges: [
            { source: "choose", target: "render", label: "selects content to render" },
            { source: "render", target: "view", label: "presents the rendered output" }
          ]
        },
        {
          id: "user-journey",
          nodes: [
            { id: "viewer", title: "Viewer", type: "actor", description: "The person using the scene viewer.", evidenceMembers: [], contextOnly: true },
            { id: "choose", title: "Chooses a Scene", type: "journey-step", description: "The viewer selects registered content.", evidenceMembers: ["src/scenes/registry.ts"] },
            { id: "outcome", title: "Sees the Scene", type: "outcome", description: "The canvas presents the rendered result.", evidenceMembers: ["src/ui/App.ts", "src/engine/draw.ts"] }
          ],
          edges: [
            { source: "viewer", target: "choose", label: "starts by choosing" },
            { source: "choose", target: "outcome", label: "renders the selection as" }
          ]
        },
        {
          id: "runtime",
          nodes: [
            { id: "launch", title: "Launch Scene Viewer", type: "runtime-step", description: "The application starts the visible scene viewer.", evidenceMembers: ["src/ui/App.ts"] },
            { id: "resolve-scene", title: "Resolve Selected Scene", type: "data-contract", description: "The registry resolves the selected scene definition.", evidenceMembers: ["src/scenes/registry.ts"] },
            { id: "draw-scene", title: "Draw Scene Output", type: "runtime-step", description: "The engine renders the resolved scene.", evidenceMembers: ["src/engine/draw.ts"] }
          ],
          edges: [
            { source: "launch", target: "resolve-scene", label: "requests the selected scene from" },
            { source: "resolve-scene", target: "draw-scene", label: "supplies scene data to" }
          ]
        },
        {
          id: "code",
          nodes: [
            { id: "viewer-shell", title: "Viewer Shell", type: "component", description: "Presents scene selection and output.", evidenceMembers: ["src/ui/App.ts"] },
            { id: "scene-catalog", title: "Scene Catalog", type: "module", description: "Owns registered scene definitions.", evidenceMembers: ["src/scenes/registry.ts"] },
            { id: "render-engine", title: "Rendering Engine", type: "module", description: "Turns selected scenes into visible output.", evidenceMembers: ["src/engine/draw.ts"] }
          ],
          edges: [
            { source: "viewer-shell", target: "scene-catalog", label: "selects registered scenes through" },
            { source: "scene-catalog", target: "render-engine", label: "provides scene definitions to" }
          ]
        }
      ],
      edgeLabels: [],
      summary: "Functional map of FlatApp."
    }
  };
}

function syntheticInputs(
  files: Array<{ path: string; role?: RepoScan["files"][number]["role"]; language?: SupportedLanguage }>,
  edges: Array<[string, string]> = []
) {
  const scan: RepoScan = {
    files: files.map((file) => ({
      relPath: file.path,
      ext: path.extname(file.path),
      sizeBytes: 100,
      language: file.language ?? (file.path.endsWith(".dart") ? "dart" : "typescript"),
      role: file.role ?? "production"
    })),
    truncated: false,
    stats: { totalFiles: files.length, byLanguage: {} }
  };
  const parsed: ParsedFile[] = scan.files.map((file) => ({ relPath: file.relPath, language: file.language ?? "typescript", imports: [], declaredNamespaces: [], symbols: [], exportCount: 0, loc: 10 }));
  const fileGraph: FileDependencyGraph = {
    edges: edges.map(([from, to]) => ({ from, to, occurrences: 1, relationKinds: ["dependency"] })),
    externalsByFile: new Map(), unresolved: [], resolutionRate: 1
  };
  const inventory: ContentInventory = { catalogs: [], routes: [], interactions: [], entrypoints: [] };
  return { scan, parsed, fileGraph, inventory };
}

describe("symbol and catalog extraction", () => {
  it("extracts exported symbols per file", async () => {
    const { parsed } = await flatAppInputs();
    const bySymbolFile = new Map(parsed.map((file) => [file.relPath, file.symbols]));
    expect(bySymbolFile.get("src/engine/draw.ts")).toContain("createDrawApi");
    expect(bySymbolFile.get("src/engine/palette.ts")).toEqual(expect.arrayContaining(["palette", "paletteColor"]));
    expect(bySymbolFile.get("src/scenes/registry.ts")).toContain("scenes");
    expect(bySymbolFile.get("src/ui/App.ts")).toContain("App");
    expect(parsed.find((file) => file.relPath === "src/engine/draw.ts")?.symbolRefs).toContainEqual({ name: "createDrawApi", kind: "function" });
  });

  it("detects call-pattern catalogs with keys, titles, and notes", async () => {
    const { inventory } = await flatAppInputs();
    expect(inventory.catalogs).toHaveLength(1);
    const catalog = inventory.catalogs[0];
    expect(catalog.file).toBe("src/scenes/registry.ts");
    expect(catalog.items.map((item) => item.key)).toEqual(["alpha", "cyber", "delta", "omega"]);
    expect(catalog.items[0].title).toBe("Alpha Beams");
    expect(catalog.items[0].note).toContain("Radial alpha beam");
  });
});

describe("flat-directory component fallback", () => {
  it("splits flat directories into per-file components at component granularity", async () => {
    const inputs = await flatAppInputs();
    const graph = buildModuleGraph({ ...inputs, levels: "3", detail: "balanced", granularity: "component" });
    // Multi-file flat dirs split into per-file components; single-file dirs stay whole.
    const tierTwoPaths = graph.clusters.filter((cluster) => cluster.tier === 2 && !cluster.catalogItem && !cluster.catalogRef).map((cluster) => cluster.path);
    expect(tierTwoPaths).toEqual(expect.arrayContaining(["src/engine/draw.ts", "src/engine/palette.ts"]));
    // Catalog items land on the deepest tier under the registry component.
    const items = graph.clusters.filter((cluster) => cluster.catalogItem);
    expect(items.map((item) => item.title)).toEqual(["Alpha Beams", "Cyber Storm", "Delta Waves", "Omega Drift"]);
    expect(items.every((item) => item.tier === 3)).toBe(true);
    // Per-file components produce real file-level edges at tier 2.
    const tierTwoEdges = graph.edges.filter((edge) => graph.clusters.find((cluster) => cluster.id === edge.source)?.tier === 2);
    expect(tierTwoEdges.some((edge) => edge.source.includes("draw") && edge.target.includes("palette"))).toBe(true);
  });
});

describe("LLM-organized architecture transform", () => {
  it("detects exact parent and sibling title collisions without assuming a human language", () => {
    const inputs = syntheticInputs([
      { path: "src/a.ts" },
      { path: "src/b.ts" },
      { path: "src/c.ts" }
    ]);
    const graph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module"
    });
    graph.clusters = [
      { ...graph.clusters[0], id: "cluster-parent", title: "تشغيل", tier: 1, parentClusterId: undefined },
      { ...graph.clusters[0], id: "cluster-a", title: "A", tier: 2, parentClusterId: "cluster-parent" },
      { ...graph.clusters[0], id: "cluster-b", title: "B", tier: 2, parentClusterId: "cluster-parent" }
    ];
    const annotations = {
      projectNode: { title: "Fixture", description: "Fixture.", techStack: [], acceptanceCriteria: [] },
      clusters: [
        { id: "cluster-parent", title: "تشغيل", type: "area", description: "Parent.", techStack: [], acceptanceCriteria: [] },
        { id: "cluster-a", title: "تشغيل!", type: "component", description: "First.", techStack: [], acceptanceCriteria: [] },
        { id: "cluster-b", title: "تشغيل", type: "component", description: "Second.", techStack: [], acceptanceCriteria: [] }
      ],
      groups: [],
      edgeLabels: [],
      subflowNames: [],
      summary: ""
    };

    const collisions = hierarchyTitleCollisions(graph, annotations);
    expect(collisions.some((collision) => collision.message.includes("repeats its parent title"))).toBe(true);
    expect(collisions.some((collision) => collision.nodeIds.includes("cluster-a") && collision.nodeIds.includes("cluster-b"))).toBe(true);
  });

  it("deepens production structure before mirrored tests and preserves backend hub edges", () => {
    const mobileFiles = [
      ...["a", "b"].map((name) => ({ path: `lib/helpers/${name}.dart` })),
      ...["a", "b"].map((name) => ({ path: `lib/model/${name}.dart` })),
      ...["a", "b"].map((name) => ({ path: `lib/screens/${name}.dart` })),
      { path: "test/helpers/a_test.dart", role: "test" as const },
      { path: "test/screens/a_test.dart", role: "test" as const }
    ];
    const backendFiles = ["config", "db", "prompt", "report-notifications", "revenuecat", "server"].map((name) => ({ path: `backend/src/${name}.ts` }));
    const inputs = syntheticInputs(
      [...mobileFiles, ...backendFiles, { path: "backend/test/server.test.ts", role: "test" }],
      backendFiles.filter((file) => !file.path.endsWith("server.ts")).map((file) => ["backend/src/server.ts", file.path] as [string, string])
    );
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "Product", description: "Product." },
      architecture: [
        { id: "mobile", title: "Mobile Product", members: ["lib/", "test/"] },
        { id: "backend", title: "Backend Service", members: ["backend/"] }
      ]
    });
    const result = transformArchitecture({ ...inputs, spec, levels: "3", detail: "balanced", granularity: "component" });
    expect(result).not.toBeNull();
    const graph = result!.moduleGraph;
    const mobileChildren = graph.clusters.filter((cluster) => cluster.parentClusterId === "cluster-mobile");
    expect(mobileChildren.map((cluster) => cluster.title)).toEqual(expect.arrayContaining(["Helpers", "Model", "Screens", "Verification Support"]));
    expect(mobileChildren.map((cluster) => cluster.title)).not.toEqual(expect.arrayContaining(["Lib", "Test"]));

    const prepared = prepareModuleGraphForEmission(graph, result!.annotations);
    const backendChildren = prepared.clusters.filter((cluster) => cluster.parentClusterId === "cluster-backend");
    expect(backendChildren).toHaveLength(0);
    expect(prepared.clusters.find((cluster) => cluster.id === "cluster-backend")?.files).toHaveLength(7);
  });

  it("keeps grounded drill-downs when sibling responsibilities are intentionally decoupled", () => {
    const child = (id: string, file: string): ModuleGraph["clusters"][number] => ({
      id,
      path: path.posix.dirname(file),
      title: id.replace(/^cluster-/, ""),
      unit: "component",
      tier: 2,
      parentClusterId: "cluster-platforms",
      files: [file],
      ownedFiles: [file],
      loc: 20,
      languages: ["c"],
      topFiles: [file],
      externalDeps: [],
      docTitles: [],
      symbols: []
    });
    const children = [
      child("cluster-linux", "platform/linux/adapter.c"),
      child("cluster-darwin", "platform/darwin/adapter.c"),
      child("cluster-bsd", "platform/bsd/adapter.c")
    ];
    const graph: ModuleGraph = {
      levels: "2",
      granularity: "component",
      entrypoints: [],
      clusters: [{
        id: "cluster-platforms",
        path: "platform",
        title: "Operating-System Integration",
        unit: "area",
        tier: 1,
        files: children.flatMap((item) => item.files),
        ownedFiles: [],
        loc: 60,
        languages: ["c"],
        topFiles: children.flatMap((item) => item.files),
        externalDeps: [],
        docTitles: [],
        symbols: []
      }, ...children],
      edges: []
    };

    const prepared = prepareModuleGraphForEmission(graph, null);
    expect(prepared.clusters.filter((cluster) => cluster.parentClusterId === "cluster-platforms").map((cluster) => cluster.id))
      .toEqual(["cluster-linux", "cluster-darwin", "cluster-bsd"]);
  });

  it("caps generated vendored detail below the primary application budget", () => {
    const files = ["lib", "packages/vendor_plugin"].flatMap((root) =>
      Array.from({ length: 36 }, (_, index) => ({ path: `${root}/feature-${index % 6}/file-${index}.ts` }))
    );
    const inputs = syntheticInputs(files);
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "Product", description: "Product." },
      architecture: [
        { id: "app", title: "Primary Application", members: ["lib/"] },
        { id: "vendor", title: "Vendored Plugin", members: ["packages/vendor_plugin/"] }
      ]
    });
    const result = transformArchitecture({ ...inputs, spec, levels: "3", detail: "balanced", granularity: "component" });
    expect(result).not.toBeNull();
    const graph = result!.moduleGraph;
    const descendants = (rootId: string) => {
      const ids = new Set([rootId]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const cluster of graph.clusters) if (cluster.parentClusterId && ids.has(cluster.parentClusterId) && !ids.has(cluster.id)) {
          ids.add(cluster.id);
          changed = true;
        }
      }
      return ids.size - 1;
    };
    expect(descendants("cluster-app")).toBeGreaterThanOrEqual(descendants("cluster-vendor"));
    expect(descendants("cluster-vendor")).toBeLessThanOrEqual(18);
  });

  it("does not merge an evidenced runtime boundary away when enforcing a light scope budget", () => {
    const files = ["server.js", ...Array.from({ length: 11 }, (_, index) => `src/area-${index}.ts`)];
    const inputs = syntheticInputs(files.map((file) => ({ path: file })));
    inputs.inventory.entrypoints = ["server.js"];
    inputs.inventory.interactions = [{ file: "server.js", kind: "http-route", target: "/session", method: "POST", confidence: 0.99 }];
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "Budget Fixture" },
      architecture: files.map((file, index) => ({
        id: index === 0 ? "server-boundary" : `area-${index}`,
        title: index === 0 ? "Server Boundary" : `Area ${index}`,
        type: "system",
        description: `Owns ${file}.`,
        members: [file]
      }))
    });
    const transformed = transformArchitecture({ ...inputs, spec, levels: "1", detail: "light", granularity: "system" });
    expect(transformed?.moduleGraph.clusters.filter((cluster) => cluster.tier === 1).length).toBeLessThanOrEqual(10);
    expect(transformed?.moduleGraph.clusters.some((cluster) => cluster.title === "Server Boundary" && cluster.ownedFiles?.includes("server.js"))).toBe(true);
  });

  it("derives tiers, coverage, and edges from a functional hierarchy", async () => {
    const inputs = await flatAppInputs();
    const spec = architectureSpecSchema.parse({
      analysis: "A tiny scene engine.",
      projectNode: { title: "FlatApp", description: "FlatApp renders catalogued scenes.", techStack: ["TypeScript"], acceptanceCriteria: ["Scenes render"] },
      architecture: [
        { id: "presentation", parentId: null, title: "Presentation", type: "system", description: "Presentation owns the UI shell.", members: ["src/ui/"], groupName: "Frontend" },
        { id: "content", parentId: null, title: "Scene Content", type: "system", description: "Scene Content owns the scene registry and its entries.", members: ["src/scenes/"], catalogItems: ["src/scenes/registry.ts::*"] },
        { id: "engine", parentId: null, title: "Engine", type: "system", description: "Engine owns drawing primitives.", members: ["src/engine/"] },
        { id: "palette", parentId: "engine", title: "Palette", type: "component", description: "Palette owns the color tables.", members: ["src/engine/palette.ts"] }
      ],
      edgeLabels: [
        { source: "content", target: "engine", label: "draws with" },
        { source: "engine", target: "presentation", label: "made up dependency" }
      ],
      subflowNames: ["Components", "Details"],
      summary: "Functional map."
    });
    const result = transformArchitecture({ ...inputs, spec, levels: "3", detail: "balanced", granularity: "component" });
    expect(result).not.toBeNull();
    const graph = result!.moduleGraph;

    // Functional grouping honored: palette nested under engine despite flat folders.
    const palette = graph.clusters.find((cluster) => cluster.id === "cluster-palette");
    expect(palette?.tier).toBe(2);
    expect(palette?.parentClusterId).toBe("cluster-engine");
    // Exact file claim beats the engine/ prefix claim.
    expect(palette?.files).toEqual(["src/engine/palette.ts"]);

    // Coverage: every code file owned somewhere.
    const tierOneFiles = graph.clusters.filter((cluster) => cluster.tier === 1).flatMap((cluster) => cluster.files);
    for (const file of ["src/ui/App.ts", "src/scenes/registry.ts", "src/engine/draw.ts", "src/engine/palette.ts"]) {
      expect(tierOneFiles).toContain(file);
    }

    // Catalog items claimed into Scene Content as child nodes.
    const items = graph.clusters.filter((cluster) => cluster.catalogItem);
    expect(items).toHaveLength(4);
    expect(items.every((item) => item.parentClusterId === "cluster-content")).toBe(true);

    // Edges derived from real imports only: content -> engine exists, engine -> presentation does not.
    const pairs = new Set(graph.edges.map((edge) => `${edge.source} ${edge.target}`));
    expect(pairs).toContain("cluster-content cluster-engine");
    expect(pairs).not.toContain("cluster-engine cluster-presentation");
    // The invented edge label was dropped; the real one survived.
    expect(result!.annotations.edgeLabels).toEqual([{ source: "cluster-content", target: "cluster-engine", label: "draws with" }]);
  });

  it("preserves ownership when distinct provider ids normalize to the same graph id", async () => {
    const inputs = await flatAppInputs();
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "FlatApp", description: "FlatApp." },
      architecture: [
        { id: "scene-system", title: "Scene Catalog", members: ["src/scenes/"] },
        { id: "scene_system", title: "Scene Renderer", members: ["src/engine/"] },
        { id: "frontend", title: "Frontend", members: ["src/ui/"] }
      ],
      edgeLabels: []
    });

    const result = transformArchitecture({ ...inputs, spec, levels: "2", detail: "balanced", granularity: "module" });

    expect(result).not.toBeNull();
    expect(Object.values(result!.placementBasis).every((basis) => basis === "anchor")).toBe(true);
    expect(result!.moduleGraph.clusters.map((cluster) => cluster.id)).toEqual(expect.arrayContaining([
      "cluster-scene-system",
      "cluster-scene-system-2",
      "cluster-frontend"
    ]));
    expect(result!.moduleGraph.clusters.find((cluster) => cluster.id === "cluster-scene-system-2")?.files)
      .toContain("src/engine/draw.ts");
    expect(result!.notes).toContain('Normalized colliding architecture node id "scene_system" to "scene-system-2".');
  });

  it("grounds, deduplicates, and supports repository-root membership claims", () => {
    const inputs = syntheticInputs([
      { path: "Action.c" },
      { path: "Debug.h" },
      { path: "src/engine.c" }
    ]);
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "Flat C Project" },
      architecture: [
        { id: "project-support", title: "Project Support", members: [".", "./", "missing.file"] },
        { id: "runtime", title: "Runtime", members: ["src/", "src/", "Debug.h"] }
      ]
    });

    const result = transformArchitecture({ ...inputs, spec, levels: "2", detail: "balanced", granularity: "module" });

    expect(Object.values(result?.placementBasis ?? {}).every((basis) => basis === "anchor")).toBe(true);
    expect(result?.moduleGraph.clusters.find((cluster) => cluster.id === "cluster-runtime")?.files)
      .toEqual(expect.arrayContaining(["Debug.h", "src/engine.c"]));
    expect(result?.notes).toContain("Ignored 1 architecture member claim that did not match the scanned repository.");
  });

  it("keeps root source files in drill-down partitions when a cluster also owns directories", () => {
    const rootFiles = ["Action.c", "Action.h", "ProcessList.c", "ProcessList.h"];
    const inputs = syntheticInputs([
      ...rootFiles.map((path) => ({ path })),
      { path: "linux/Platform.c" },
      { path: "linux/Platform.h" },
      { path: "pcp/Platform.c" },
      { path: "pcp/Platform.h" },
      { path: "scripts/check.ts", role: "tooling" }
    ]);
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "Mixed Root Project" },
      architecture: [
        { id: "application", title: "Application", members: ["."] },
        { id: "tooling", title: "Project Tooling", members: ["scripts/"] }
      ]
    });

    const result = transformArchitecture({ ...inputs, spec, levels: "2", detail: "balanced", granularity: "module" });
    const application = result?.moduleGraph.clusters.find((cluster) => cluster.id === "cluster-application");
    const children = result?.moduleGraph.clusters.filter((cluster) => cluster.parentClusterId === application?.id) ?? [];
    const childFiles = new Set(children.flatMap((cluster) => cluster.files));

    expect(children.length).toBeGreaterThanOrEqual(2);
    expect(rootFiles.every((file) => childFiles.has(file))).toBe(true);
    expect(children.length).toBeLessThan(application?.files.length ?? 0);
  });

  it("rebalances a collapsed broad root against the hierarchy-independent baseline without adding depth", () => {
    const inputs = syntheticInputs([
      { path: "Core.c" },
      { path: "Core.h" },
      { path: "Runtime.c" },
      { path: "Runtime.h" },
      ...["alpha", "beta", "gamma", "delta"].flatMap((area) => [
        { path: `${area}/Feature.c` },
        { path: `${area}/Feature.h` }
      ]),
      { path: "tools/check.ts", role: "tooling" }
    ]);
    const baselineGraph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module"
    });
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "Broad Project" },
      architecture: [
        { id: "everything", title: "Whole Application", members: ["."] },
        { id: "tools", title: "Project Tooling", members: ["tools/"] }
      ]
    });

    const result = transformArchitecture({
      ...inputs,
      spec,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      baselineGraph
    });
    const graph = result?.moduleGraph;
    const parentIds = new Set(graph?.clusters.flatMap((cluster) => cluster.parentClusterId ? [cluster.parentClusterId] : []) ?? []);
    const productionFiles = new Set(inputs.scan.files.filter((file) => file.role === "production").map((file) => file.relPath));
    const reachableAtLeaf = new Set((graph?.clusters ?? [])
      .filter((cluster) => !parentIds.has(cluster.id))
      .flatMap((cluster) => cluster.files)
      .filter((file) => productionFiles.has(file)));

    expect(result?.notes.join(" ")).not.toContain("Rebalanced collapsed provider hierarchy");
    expect(Math.max(...(graph?.clusters.map((cluster) => cluster.tier) ?? [0]))).toBeLessThanOrEqual(2);
    expect(graph?.clusters.filter((cluster) => cluster.tier === 1).length).toBe(2);
    expect(reachableAtLeaf.size).toBe(productionFiles.size);
  });

  it("assigns non-anchor files by repository affinity and rejects specs with too few usable nodes", async () => {
    const inputs = await flatAppInputs();
    const spec = architectureSpecSchema.parse({
      analysis: "",
      projectNode: { title: "X", description: "X." },
      architecture: [
        { id: "only-ui", parentId: null, title: "UI", type: "system", description: "UI.", members: ["src/ui/"] },
        { id: "rest", parentId: null, title: "Everything Else", type: "system", description: "Rest.", members: ["src/engine/"] }
      ],
      subflowNames: ["Components", "Details"]
    });
    const result = transformArchitecture({ ...inputs, spec, levels: "3", detail: "balanced", granularity: "component" });
    expect(result).not.toBeNull();
    const allFiles = result!.moduleGraph.clusters.flatMap((cluster) => cluster.files);
    expect(allFiles).toContain("src/scenes/registry.ts");
    expect(result!.placementBasis["src/scenes/registry.ts"]).not.toBe("anchor");
    expect(result!.notes.join(" ")).toContain("Compiled 1 non-anchor file");
    // Unclaimed catalog still placed deterministically — no blindspots.
    expect(result!.moduleGraph.clusters.some((cluster) => cluster.catalogItem)).toBe(true);

    const tooFew = architectureSpecSchema.parse({
      analysis: "",
      projectNode: { title: "X", description: "X." },
      architecture: [{ id: "solo", parentId: null, title: "Solo", type: "system", description: "Solo.", members: ["src/"] }],
      subflowNames: []
    });
    expect(transformArchitecture({ ...inputs, spec: tooFew, levels: "1", detail: "balanced", granularity: "system" })).toBeNull();
  });
});

describe("organize mode end-to-end with a mock provider", () => {
  it("keeps full Antigravity evidence while generating bounded structured stages", async () => {
    const inputs = await flatAppInputs();
    const moduleGraph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      semanticLinks: []
    });
    const healthy = flatArchitectureEnvelope();
    const prompts: string[] = [];
    const schemas: Array<Record<string, any>> = [];

    const result = await requestImportAnnotations({
      projectRoot: FLAT_APP,
      ...inputs,
      moduleGraph,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      provider: {
        id: "antigravity",
        kind: "antigravity-local",
        model: "gemini-3.7-flash-medium",
        contextWindowTokens: 1_000_000,
        contextWindowSource: "known-model",
        effectiveMaxOutputTokens: 48_000
      },
      callProvider: async (prompt, options) => {
        prompts.push(prompt);
        schemas.push(options?.structuredOutputSchema as Record<string, any>);
        if (prompts.length === 1) {
          const { lenses: _lenses, ...canonical } = healthy.archicodeImport;
          return JSON.stringify({ archicodeImport: canonical });
        }
        const requested = prompt.match(/Requested lens ids: ([^.]+)\./)?.[1]?.split(", ") ?? [];
        return JSON.stringify({
          archicodeImport: {
            lenses: healthy.archicodeImport.lenses.filter((lens) => requested.includes(lens.id)),
            omittedLenses: []
          }
        });
      }
    });

    const canonicalRoot = schemas[0].properties.archicodeImport;
    expect(canonicalRoot.properties).not.toHaveProperty("lenses");
    expect(prompts[0]).toContain("Do not return lenses or omittedLenses");
    expect(schemas.slice(1).every((schema) => schema.properties.archicodeImport.properties.lenses.maxItems === 1)).toBe(true);
    expect(result.lensPlans?.map((lens) => lens.id)).toEqual(["functional", "user-journey", "runtime", "code"]);
    expect(result.diagnostics?.stageAttempts?.lenses).toEqual({ functional: 1, "user-journey": 1, runtime: 1, code: 1 });
  });

  it("does not spend canonical hierarchy retries on invalid perspective lenses", async () => {
    const inputs = await flatAppInputs();
    const moduleGraph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      semanticLinks: []
    });
    const healthy = flatArchitectureEnvelope();
    const invalidLenses = healthy.archicodeImport.lenses.map((lens) => ({ ...lens, edges: [] }));
    const prompts: string[] = [];

    const result = await requestImportAnnotations({
      projectRoot: FLAT_APP,
      ...inputs,
      moduleGraph,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      callProvider: async (prompt) => {
        prompts.push(prompt);
        return JSON.stringify({
          archicodeImport: prompts.length === 1
            ? { ...healthy.archicodeImport, lenses: invalidLenses }
            : { lenses: healthy.archicodeImport.lenses }
        });
      }
    });

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("archicodeLensRepair");
    expect(prompts[1]).not.toContain("Only the canonical hierarchy failed validation");
    expect(result.diagnostics?.stageAttempts?.hierarchy).toBe(1);
    expect(result.diagnostics?.missingLensIds).toEqual([]);
  });

  it("compiles exact post-normalization ownership gaps without another provider call", async () => {
    const inputs = await flatAppInputs();
    const moduleGraph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      semanticLinks: []
    });
    const initial = flatArchitectureEnvelope();
    initial.archicodeImport.architecture[1].members = ["src/engine/"];
    const prompts: string[] = [];

    const result = await requestImportAnnotations({
      projectRoot: FLAT_APP,
      ...inputs,
      moduleGraph,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      callProvider: async (prompt) => {
        prompts.push(prompt);
        return JSON.stringify(initial);
      }
    });

    expect(prompts).toHaveLength(1);
    expect(result.organizedGraph?.clusters.flatMap((cluster) => cluster.files)).toContain("src/scenes/registry.ts");
    expect(result.diagnostics?.attempts).toBe(1);
  });

  it("retries full architecture generation with complete repository evidence", async () => {
    const prompts: string[] = [];
    const stableContexts: string[] = [];
    const structuredSchemas: Array<Record<string, unknown> | undefined> = [];
    const outcome = await runCodebaseImport({
      projectRoot: FLAT_APP,
      flowId: "flow-retried-generation",
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      reviewEnabled: false,
      callProvider: async (prompt, options) => {
        prompts.push(prompt);
        stableContexts.push(options?.stableContext ?? "");
        structuredSchemas.push(options?.structuredOutputSchema);
        if (prompts.length === 1) throw new Error("temporary connection failure");
        if (prompts.length === 2) return JSON.stringify(flatArchitectureEnvelope());
        if (prompt.includes("archicodeHierarchy")) return JSON.stringify({ archicodeHierarchy: { clusters: [] } });
        return JSON.stringify({ archicodeEdgeLabels: { edgeLabels: [
          { source: "cluster-frontend", target: "cluster-scene-engine", label: "requests rendered scenes from" },
          { source: "cluster-scene-engine", target: "cluster-frontend", label: "supplies rendered scenes to" }
        ] } });
      }
    });

    expect(prompts[1]).toBe(prompts[0]);
    expect(stableContexts[1]).toBe(stableContexts[0]);
    expect(structuredSchemas.slice(0, 2)).toEqual([
      expect.objectContaining({ required: ["archicodeImport"] }),
      expect.objectContaining({ required: ["archicodeImport"] })
    ]);
    expect(structuredSchemas).toContainEqual(
      expect.objectContaining({ required: ["archicodeEdgeLabels"] })
    );
    expect(outcome.stats.architectureProvider?.synthesisStatus).toBe("complete");
    expect(outcome.stats.architectureProvider?.calls.slice(0, 2)).toEqual([
      expect.objectContaining({ purpose: "architecture-generation", status: "failed" }),
      expect.objectContaining({
        purpose: "architecture-generation",
        status: "succeeded",
        responsePreview: expect.stringContaining("archicodeImport"),
        responsePreviewTruncated: false
      })
    ]);
    expect(outcome.stats.architectureProvider?.validation?.attempts).toBe(2);
    expect(outcome.stats.degraded.join(" ")).not.toContain("reduced repository-evidence budget");
  });

  it("retries an identical hierarchy request three times for transport failures", async () => {
    const prompts: string[] = [];
    await expect(runCodebaseImport({
      projectRoot: FLAT_APP,
      flowId: "flow-failed-generation",
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      reviewEnabled: false,
      callProvider: async (prompt) => {
        prompts.push(prompt);
        throw new Error("full architecture timed out");
      }
    })).rejects.toThrow("transport retries were exhausted");
    expect(prompts).toHaveLength(4);
    expect(prompts.every((prompt) => prompt === prompts[0])).toBe(true);
  });

  it("limits invalid hierarchy content to two attempts without consuming extra transport retries", async () => {
    const prompts: string[] = [];
    await expect(runCodebaseImport({
      projectRoot: FLAT_APP,
      flowId: "flow-invalid-generation-content",
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      reviewEnabled: false,
      callProvider: async (prompt) => {
        prompts.push(prompt);
        return JSON.stringify({ archicodeImport: { architecture: [] } });
      }
    })).rejects.toThrow("failed after 2 content attempts");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Correct these exact hierarchy failures");
  });

  it("writes a resumable checkpoint before the first architecture provider call", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "archicode-import-pre-synthesis-checkpoint-"));
    await cp(FLAT_APP, projectRoot, { recursive: true });
    const progress: Array<{ label: string; resumable?: boolean }> = [];

    await expect(runCodebaseImport({
      projectRoot,
      flowId: "flow-pre-synthesis-checkpoint",
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      reviewEnabled: false,
      persistKnowledgeSnapshot: true,
      onProgress: (item) => progress.push(item),
      callProvider: async () => {
        throw new Error("provider unavailable");
      }
    })).rejects.toThrow("transport retries were exhausted");

    const checkpoint = JSON.parse(await readFile(path.join(projectRoot, ".archicode", "runtime", "import-checkpoint.json"), "utf8")) as {
      stage: string;
      architectureProviderCalls: Array<{ status: string }>;
      lastFailure?: { phase?: string; message?: string };
      analysisArtifacts?: { fileGraph?: { externalsByFile?: unknown } };
      resumeSettings?: unknown;
    };
    expect(checkpoint.stage).toBe("analysis-ready");
    expect(checkpoint.architectureProviderCalls).toHaveLength(4);
    expect(checkpoint.architectureProviderCalls.every((call) => call.status === "failed")).toBe(true);
    expect(checkpoint.lastFailure).toMatchObject({
      phase: "architecture-synthesis",
      message: expect.stringContaining("transport retries were exhausted")
    });
    expect(checkpoint.analysisArtifacts).toBeTruthy();
    expect(checkpoint.analysisArtifacts?.fileGraph?.externalsByFile).toBeInstanceOf(Array);
    expect(checkpoint.resumeSettings).toBeTruthy();
    expect(await readImportResumeCandidate(projectRoot)).toMatchObject({
      stage: "analysis-ready",
      hasDirectAnalysisResume: true,
      settings: {
        levels: "2",
        detail: "balanced",
        granularity: "module",
        reviewEffort: "balanced"
      }
    });
    expect(progress).toContainEqual(expect.objectContaining({
      label: "Prepared resumable architecture synthesis",
      resumable: true
    }));
  });

  it("publishes the safe compiled architecture when an optional global review partition fails", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "archicode-import-pipeline-resume-"));
    await cp(FLAT_APP, projectRoot, { recursive: true });
    let firstArchitectureCalls = 0;
    let firstReviewCalls = 0;
    const providerResponse = (prompt: string, reviewMode: "fail-after-first" | "succeed"): string => {
      if (prompt.includes("archicodeImportReview")) {
        firstReviewCalls += 1;
        if (reviewMode === "fail-after-first" && firstReviewCalls > 1) return "invalid review response";
        return JSON.stringify({ archicodeImportReview: { summary: "Reviewed.", findings: [], edits: [], unresolved: [] } });
      }
      firstArchitectureCalls += 1;
      if (prompt.includes("archicodeHierarchy")) return JSON.stringify({ archicodeHierarchy: { clusters: [] } });
      if (prompt.includes("archicodeEdgeLabels")) return JSON.stringify({ archicodeEdgeLabels: { edgeLabels: [
        { source: "cluster-frontend", target: "cluster-scene-engine", label: "requests rendered scenes from" },
        { source: "cluster-scene-engine", target: "cluster-frontend", label: "supplies rendered scenes to" }
      ] } });
      return JSON.stringify(flatArchitectureEnvelope());
    };
    const common = {
      projectRoot,
      flowId: "flow-pipeline-resume",
      levels: "2" as const,
      detail: "balanced" as const,
      granularity: "module" as const,
      codebaseHints: [] as string[],
      semanticEnabled: false,
      persistKnowledgeSnapshot: true,
      reviewEffort: "light" as const,
      reviewMaxUnits: 2
    };

    const outcome = await runCodebaseImport({
      ...common,
      callProvider: async (prompt) => providerResponse(prompt, "fail-after-first")
    });
    expect(firstArchitectureCalls).toBeGreaterThan(0);
    expect(firstReviewCalls).toBe(3);
    expect(outcome.stats.review?.status).toBe("partial");
    expect(outcome.stats.degraded.join(" ")).toContain("Safe accepted edits were retained");
    expect(outcome.operations.length).toBeGreaterThan(0);
  });

  it("does not publish code topology when every architecture attempt fails", async () => {
    const prompts: string[] = [];
    await expect(runCodebaseImport({
      projectRoot: FLAT_APP,
      flowId: "flow-no-fallback",
      levels: "2",
      detail: "balanced",
      granularity: "module",
      reviewEffort: "deep",
      codebaseHints: [],
      callProvider: async (prompt) => {
        prompts.push(prompt);
        throw new Error("provider remained unavailable");
      }
    })).rejects.toThrow("provider remained unavailable");
    expect(prompts).toHaveLength(4);
    expect(prompts.some((prompt) => prompt.includes("final architecture reviewer"))).toBe(false);
  });

  it("salvages valid architecture and lens sections while ignoring provider-authored confidence", () => {
    const parsed = parseArchitectureResponse(JSON.stringify({ archicodeImport: {
      projectNode: { title: "Product", description: "Grounded product." },
      architecture: [
        { id: "app", title: "Application", members: ["src/"], techStack: "TypeScript" },
        { id: "content", title: "Content", members: ["content/"] },
        { id: 42, title: "Invalid", members: ["src/invalid"] }
      ],
      lenses: [{
        id: "functional",
        nodes: [
          { id: "create", title: "Create Work", type: "capability", description: "Creates work.", evidenceMembers: ["src/create.ts"] },
          { id: "share", title: "Share Work", type: "capability", description: "Shares work.", evidenceMembers: ["src/share.ts"] },
          { id: "track", title: "Track Progress", type: "capability", description: "Tracks progress.", evidenceMembers: ["src/track.ts"] }
        ],
        edges: [
          { source: "create", target: "share", label: "makes work available", confidence: 0.99 },
          { source: "share", target: "track", label: "feeds shared work into progress tracking" },
          { source: "share", target: "track", label: 42 }
        ]
      }]
    } }), ["functional"]);

    expect(parsed.spec?.architecture.map((node) => node.id)).toEqual(["app", "content"]);
    expect(parsed.diagnostics.architectureNodesDropped).toBe(1);
    expect(parsed.diagnostics.invalidOptionalFieldsIgnored).toBe(1);
    expect(parsed.diagnostics.lensEdgesDropped).toBe(1);
    expect(parsed.diagnostics.providerConfidenceFieldsIgnored).toBe(1);
    expect(parsed.diagnostics.lensIdsRetained).toEqual(["functional"]);
    expect((parsed.spec?.lenses[0].edges[0] as Record<string, unknown>).confidence).toBeUndefined();
  });

  it("retains every provider membership in flat repositories beyond the former 120-path cap", () => {
    const members = Array.from({ length: 137 }, (_, index) => `File${index}.c`);
    const parsed = parseArchitectureResponse(JSON.stringify({
      archicodeImport: {
        projectNode: { title: "Flat C Project" },
        architecture: [
          { id: "runtime", title: "Runtime", members },
          { id: "tooling", title: "Tooling", members: ["configure.ac"] }
        ]
      }
    }));

    expect(parsed.spec?.architecture[0].members).toHaveLength(137);
    expect(parsed.spec?.architecture[0].members.at(-1)).toBe("File136.c");
    expect(parsed.diagnostics.invalidOptionalFieldsIgnored).toBe(0);
  });

  it("recovers complete canonical nodes when Antigravity cuts off the final JSON node", () => {
    const envelope = flatArchitectureEnvelope();
    envelope.archicodeImport.architecture.push({
      id: "unfinished-audio",
      parentId: null,
      title: "Audio Runtime",
      type: "system",
      description: "This final node is deliberately truncated by the provider.",
      members: ["src/audio/"]
    });
    const raw = JSON.stringify(envelope);
    const cutoff = raw.indexOf("deliberately truncated") + "deliberately".length;
    const parsed = parseArchitectureResponse(raw.slice(0, cutoff));

    expect(parsed.spec).not.toBeNull();
    expect(parsed.spec?.architecture.map((node) => node.id)).toEqual(["frontend", "scene-engine"]);
    expect(parsed.diagnostics.architectureNodesDropped).toBe(0);
  });

  it("rejects plumbing-shaped lenses with technology-neutral semantic gates", () => {
    const technical = architectureSpecSchema.parse({
      projectNode: { title: "Product" },
      architecture: [],
      lenses: [{
        id: "functional",
        nodes: [
          { id: "screen", title: "Screen", type: "widget", description: "Screen.", evidenceMembers: ["src/screen.ts"] },
          { id: "provider", title: "Provider", type: "service", description: "Provider.", evidenceMembers: ["src/provider.ts"] },
          { id: "model", title: "Model", type: "module", description: "Model.", evidenceMembers: ["src/model.ts"] }
        ],
        edges: [{ source: "screen", target: "provider", label: "uses" }, { source: "provider", target: "model", label: "loads" }]
      }]
    });
    expect(lensPlanQualityIssues(technical.lenses[0])).toContain("is dominated by technical layers instead of product capabilities");
    expect(sanitizedLensPlans(technical)).toEqual([]);
  });

  it("rejects a user journey that stops at a decision without an outcome", () => {
    const journey = architectureLensPlanSchema.parse({
      id: "user-journey",
      nodes: [
        { id: "operator", title: "System Operator", type: "actor", description: "Inspects and manages the system.", evidenceMembers: [], contextOnly: true },
        { id: "launch", title: "Launch Monitor", type: "trigger", description: "Starts the monitoring experience.", evidenceMembers: ["src/main.c"] },
        { id: "inspect", title: "Inspect State", type: "journey-step", description: "Reviews the current system state.", evidenceMembers: ["src/view.c"] },
        { id: "choose", title: "Choose an Action", type: "decision", description: "Chooses how to act on the state.", evidenceMembers: ["src/actions.c"] }
      ],
      edges: [
        { source: "operator", target: "launch", label: "starts by" },
        { source: "launch", target: "inspect", label: "continues to" },
        { source: "inspect", target: "choose", label: "decides from" }
      ]
    });
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "System Monitor" },
      architecture: [],
      lenses: [journey]
    });

    expect(lensPlanQualityIssues(journey)).toContain("has no outcome");
    expect(sanitizedLensPlans(spec)).toEqual([]);
  });

  it("normalizes clear provider role aliases before lens quality validation", () => {
    const parsed = parseArchitectureResponse(JSON.stringify({
      archicodeImport: {
        projectNode: { title: "System" },
        architecture: [],
        lenses: [
          {
            id: "functional",
            nodes: [
              { id: "monitor", title: "Monitor Processes", type: "feature", description: "Lets a person monitor active processes.", evidenceMembers: ["Process.c"] },
              { id: "inspect", title: "Inspect Process Details", type: "product-feature", description: "Lets a person inspect process details.", evidenceMembers: ["OpenFilesScreen.c"] }
            ],
            edges: [{ source: "monitor", target: "inspect", label: "opens details for" }]
          },
          {
            id: "data",
            nodes: [
              { id: "sampler", title: "Operating-system Sampler", type: "data-source", description: "Reads process records from the operating system.", evidenceMembers: ["linux/Platform.c"] },
              { id: "snapshot", title: "Process Snapshot", type: "runtime-cache", description: "Keeps the current process state in memory.", evidenceMembers: ["ProcessTable.c"] }
            ],
            edges: [{ source: "sampler", target: "snapshot", label: "refreshes current state in" }]
          },
          {
            id: "infrastructure",
            nodes: [
              { id: "build", title: "Autotools Build Tooling", type: "infrastructure-component", description: "Configures and compiles the executable.", evidenceMembers: ["configure.ac"] },
              { id: "terminal", title: "NCurses Terminal Boundary", type: "infrastructure-component", description: "Runs against the external terminal interface.", evidenceMembers: ["CRT.c"] }
            ],
            edges: [{ source: "build", target: "terminal", label: "produces the program used through" }]
          }
        ]
      }
    }));

    expect(parsed.spec?.lenses.map((lens) => ({
      id: lens.id,
      types: lens.nodes.map((node) => node.type)
    }))).toEqual([
      { id: "functional", types: ["capability", "capability"] },
      { id: "data", types: ["data-owner", "data-state"] },
      { id: "infrastructure", types: ["delivery-automation", "external-boundary"] }
    ]);
    expect(parsed.spec!.lenses.map((lens) => ({
      id: lens.id,
      issues: lensPlanQualityIssues(lens)
    }))).toEqual([
      { id: "functional", issues: [] },
      { id: "data", issues: [] },
      { id: "infrastructure", issues: [] }
    ]);
    expect(sanitizedLensPlans(parsed.spec!)).toHaveLength(3);
  });

  it("does not count one canonical infrastructure role as role diversity", () => {
    const collapsed = architectureLensPlanSchema.parse({
      id: "infrastructure",
      nodes: [
        { id: "app", title: "Application", type: "deployable", description: "Runs the application.", evidenceMembers: ["src/app.ts"] },
        { id: "worker", title: "Worker", type: "deployable", description: "Runs background work.", evidenceMembers: ["src/worker.ts"] }
      ],
      edges: [{ source: "app", target: "worker", label: "dispatches background work to" }]
    });

    expect(lensPlanQualityIssues(collapsed)).toContain("does not connect delivery, artifacts, runtimes, or external boundaries");
  });

  it("allows a perspective drill-down when its local children have a useful relationship", () => {
    const thin = architectureLensPlanSchema.parse({
      id: "runtime",
      nodes: [
        { id: "launch", title: "Launch", type: "runtime-step", description: "Starts execution.", evidenceMembers: ["src/main.ts"] },
        { id: "effect", title: "Effect", type: "external-boundary", description: "Receives the effect.", evidenceMembers: ["src/effect.ts"] },
        { id: "read", parentId: "launch", title: "Read State", type: "runtime-step", description: "Reads state.", evidenceMembers: ["src/read.ts"] },
        { id: "update", parentId: "launch", title: "Update State", type: "runtime-step", description: "Updates state.", evidenceMembers: ["src/update.ts"] },
        { id: "render", parentId: "launch", title: "Render State", type: "runtime-step", description: "Renders state.", evidenceMembers: ["src/render.ts"] }
      ],
      edges: [
        { source: "launch", target: "effect", label: "delivers execution to" },
        { source: "read", target: "update", label: "provides current state to" }
      ]
    });
    expect(lensPlanQualityIssues(thin)).not.toContain("drill-down launch does not form a coherent relationship path");
  });

  it("freezes a valid hierarchy and retries only the missing lenses", async () => {
    const inputs = await flatAppInputs();
    const moduleGraph = buildModuleGraph({
      ...inputs,
      levels: "3",
      detail: "balanced",
      granularity: "component",
      semanticLinks: []
    });
    const hierarchy = {
      analysis: "A scene demo app.",
      projectNode: { title: "FlatApp", description: "FlatApp renders catalogued scenes." },
      architecture: [
        { id: "frontend", title: "Frontend Shell", type: "system", description: "Owns the visible application shell.", members: ["src/ui/"] },
        { id: "scene-system", title: "Scene System", type: "system", description: "Owns scene selection and rendering.", members: ["src/scenes/", "src/engine/"] }
      ]
    };
    const lenses = [
      {
        id: "functional",
        nodes: [
          { id: "choose", title: "Choose a Scene", type: "capability", description: "Chooses registered content.", evidenceMembers: ["src/scenes/registry.ts"] },
          { id: "render", title: "Render a Scene", type: "capability", description: "Renders selected content.", evidenceMembers: ["src/engine/draw.ts"] },
          { id: "view", title: "View the Result", type: "capability", description: "Displays rendered output.", evidenceMembers: ["src/ui/App.ts"] }
        ],
        edges: [{ source: "choose", target: "render", label: "selects content for" }, { source: "render", target: "view", label: "presents output as" }]
      },
      {
        id: "user-journey",
        nodes: [
          { id: "viewer", title: "Viewer", type: "actor", description: "Person using the app.", evidenceMembers: [], contextOnly: true },
          { id: "choose", title: "Chooses a Scene", type: "journey-step", description: "Chooses registered content.", evidenceMembers: ["src/scenes/registry.ts"] },
          { id: "view", title: "Sees the Scene", type: "outcome", description: "Views the rendered output.", evidenceMembers: ["src/ui/App.ts"] }
        ],
        edges: [{ source: "viewer", target: "choose", label: "starts by" }, { source: "choose", target: "view", label: "continues to" }]
      },
      {
        id: "data",
        nodes: [
          { id: "catalog", title: "Scene Catalog", type: "entity", description: "Owns scene records.", evidenceMembers: ["src/scenes/registry.ts"] },
          { id: "registry", title: "Registry Store", type: "store", description: "Stores registered scenes.", evidenceMembers: ["src/scenes/registry.ts"] },
          { id: "renderer", title: "Scene Projection", type: "transform", description: "Transforms a scene into output.", evidenceMembers: ["src/engine/draw.ts"] }
        ],
        edges: [{ source: "catalog", target: "registry", label: "is stored in" }, { source: "registry", target: "renderer", label: "feeds" }]
      },
      {
        id: "infrastructure",
        nodes: [
          { id: "build", title: "Application Build", type: "build", description: "Builds the app.", evidenceMembers: ["src/ui/App.ts"] },
          { id: "bundle", title: "Application Bundle", type: "artifact", description: "Contains the application.", evidenceMembers: ["src/ui/App.ts"] },
          { id: "runtime", title: "Browser Runtime", type: "runtime", description: "Runs the application.", evidenceMembers: ["src/ui/App.ts"] }
        ],
        edges: [{ source: "build", target: "bundle", label: "produces" }, { source: "bundle", target: "runtime", label: "runs in" }]
      },
      ...flatArchitectureEnvelope().archicodeImport.lenses.filter((lens) => lens.id === "runtime" || lens.id === "code")
    ];
    const prompts: string[] = [];
    const stableContexts: string[] = [];
    const result = await requestImportAnnotations({
      projectRoot: FLAT_APP,
      ...inputs,
      moduleGraph,
      levels: "3",
      detail: "balanced",
      granularity: "component",
      codebaseHints: [],
      callProvider: async (prompt, options) => {
        prompts.push(prompt);
        stableContexts.push(options?.stableContext ?? "");
        return JSON.stringify({
          archicodeImport: prompts.length === 1
            ? hierarchy
            : { lenses }
        });
      }
    });

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("archicodeLensRepair");
    expect(prompts[1]).toContain("canonical code hierarchy has passed validation and is now frozen");
    expect(prompts[1]).toContain("Requested lens ids:");
    expect(prompts[1]).not.toContain("Design an ENGINEERING ARCHITECTURE ATLAS");
    expect(stableContexts.every((context) => context.includes("Immutable deterministic repository ground truth"))).toBe(true);
    expect(stableContexts[0]).toBe(stableContexts[1]);
    expect(result.diagnostics).toMatchObject({ attempts: 2, architectureNodesRetained: 2, missingLensIds: [] });
    expect(result.diagnostics?.stageAttempts?.hierarchy).toBe(1);
    expect(Object.values(result.diagnostics?.stageAttempts?.lenses ?? {}).every((attempts) => attempts === 2)).toBe(true);
    const expectedLensIds = (result.organizedGraph?.projections ?? [])
      .filter((projection) =>
        projection.clusterIds.length > 0
        && projection.applicability?.status !== "not-applicable"
        && projection.applicability?.status !== "uncertain"
      )
      .map((projection) => projection.id)
      .filter((id) => ["functional", "user-journey", "runtime", "data", "infrastructure", "code"].includes(id));
    expect(result.lensPlans?.map((lens) => lens.id)).toEqual(expectedLensIds);
    expect(result.diagnostics?.evidenceBudget).toMatchObject({
      contextWindowTokens: 128_000,
      contextWindowSource: "default",
      maxOutputTokens: 48_000,
      constrained: false
    });
    expect(result.organizedGraph?.clusters.map((cluster) => cluster.title)).toEqual(expect.arrayContaining(["Frontend Shell", "Scene System"]));
  });

  it("does not turn a detected UI journey into an omission when focused generation still fails", async () => {
    const inputs = await flatAppInputs();
    const moduleGraph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      semanticLinks: []
    });
    const envelope = flatArchitectureEnvelope();
    const withoutJourney = {
      ...envelope.archicodeImport,
      lenses: envelope.archicodeImport.lenses.filter((lens) => lens.id !== "user-journey")
    };
    let calls = 0;

    await expect(requestImportAnnotations({
      projectRoot: FLAT_APP,
      ...inputs,
      moduleGraph,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      callProvider: async () => {
        calls += 1;
        return JSON.stringify({
          archicodeImport: calls === 1 ? withoutJourney : { lenses: [] }
        });
      }
    })).rejects.toThrow(/Missing: user-journey.*not silently omitted/);
    expect(calls).toBe(2);
  });

  it("requests lenses detected only after the hierarchy is reorganized", async () => {
    const inputs = await flatAppInputs();
    const originalGraph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      semanticLinks: []
    });
    expect(originalGraph.projections?.some((projection) => projection.id === "user-journey")).toBe(true);
    const graphBeforeOrganization = {
      ...originalGraph,
      projections: originalGraph.projections?.filter((projection) => projection.id !== "user-journey")
    };
    const initial = flatArchitectureEnvelope().archicodeImport;
    const journey = initial.lenses.find((lens) => lens.id === "user-journey");
    expect(journey).toBeDefined();
    const prompts: string[] = [];
    const result = await requestImportAnnotations({
      projectRoot: FLAT_APP,
      ...inputs,
      moduleGraph: graphBeforeOrganization,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      callProvider: async (prompt) => {
        prompts.push(prompt);
        return JSON.stringify({
          archicodeImport: prompts.length === 1
            ? { ...initial, lenses: initial.lenses.filter((lens) => lens.id !== "user-journey") }
            : { lenses: [journey] }
        });
      }
    });

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("archicodeLensRepair");
    expect(prompts[1]).toContain("Requested lens ids: user-journey.");
    expect(result.organizedGraph?.projections?.some((projection) => projection.id === "user-journey")).toBe(true);
    expect(result.lensPlans?.map((lens) => lens.id)).toEqual(expect.arrayContaining(["functional", "user-journey"]));
    expect(result.diagnostics?.stageAttempts).toMatchObject({
      hierarchy: 1,
      lenses: { functional: 1, "user-journey": 2, runtime: 1, code: 1 }
    });
  });

  it("promotes a provider-grounded lens that deterministic technology hints missed", async () => {
    const inputs = await flatAppInputs();
    const moduleGraph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      semanticLinks: []
    });
    const initial = flatArchitectureEnvelope();
    initial.archicodeImport.lenses.push({
      id: "data",
      nodes: [
        { id: "owner", title: "Scene Definition Owner", type: "data-owner", description: "The registry owns selectable scene definitions.", evidenceMembers: ["src/scenes/registry.ts"] },
        { id: "entity", title: "Scene Definition", type: "data-entity", description: "A scene definition is selected for rendering.", evidenceMembers: ["src/scenes/registry.ts"] },
        { id: "transform", title: "Scene Rendering", type: "data-transform", description: "The engine transforms a selected definition into output.", evidenceMembers: ["src/engine/draw.ts"] }
      ],
      edges: [
        { source: "owner", target: "entity", label: "provides selectable definitions as" },
        { source: "entity", target: "transform", label: "supplies rendering input to" }
      ]
    });

    const result = await requestImportAnnotations({
      projectRoot: FLAT_APP,
      ...inputs,
      moduleGraph,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      callProvider: async () => JSON.stringify(initial)
    });

    expect(result.lensPlans?.map((lens) => lens.id)).toContain("data");
    expect(result.organizedGraph?.projections?.find((projection) => projection.id === "data")).toMatchObject({
      applicability: { status: "applicable" }
    });
    expect(result.organizedGraph?.projections?.find((projection) => projection.id === "data")?.clusterIds.length).toBeGreaterThan(0);
  });

  it("uses evidence paths rather than a known technology list when promoting a missed lens", async () => {
    const scan = await scanRepository(CLOJURE_STATE);
    const parsed = await parseFiles(CLOJURE_STATE, scan.files);
    const fileGraph = await buildFileDependencyGraph(CLOJURE_STATE, scan, parsed);
    const inventory = await buildContentInventory(CLOJURE_STATE, scan);
    const moduleGraph = buildModuleGraph({
      scan,
      parsed,
      fileGraph,
      inventory,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      semanticLinks: []
    });
    expect(moduleGraph.projections?.find((projection) => projection.id === "data")?.clusterIds).toEqual([]);

    const response = {
      archicodeImport: {
        analysis: "A small Clojure process owns and mutates an in-memory preference model.",
        projectNode: { title: "Memory Service", description: "Stores process-local preferences.", techStack: ["Clojure"], acceptanceCriteria: [] },
        architecture: [
          { id: "process", parentId: null, title: "Process Lifecycle", type: "system", description: "Starts the process.", techStack: ["Clojure"], acceptanceCriteria: [], members: ["src/memory_service/core.clj"], catalogItems: [] },
          { id: "preference-memory", parentId: null, title: "Preference Memory", type: "system", description: "Owns preference mutation and lookup.", techStack: ["Clojure"], acceptanceCriteria: [], members: ["src/memory_service/memory.clj"], catalogItems: [] }
        ],
        lenses: [
          {
            id: "functional",
            nodes: [
              { id: "remember", title: "Remember a Preference", type: "capability", description: "Records a preference for the running process.", evidenceMembers: ["src/memory_service/memory.clj"] },
              { id: "recall", title: "Recall a Preference", type: "capability", description: "Retrieves a recorded preference.", evidenceMembers: ["src/memory_service/memory.clj"] }
            ],
            edges: [{ source: "remember", target: "recall", label: "makes preferences available to" }]
          },
          {
            id: "data",
            nodes: [
              { id: "owner", title: "Preference Owner", type: "data-owner", description: "The memory namespace owns process-local preferences.", evidenceMembers: ["src/memory_service/memory.clj"] },
              { id: "state", title: "Current Preferences", type: "data-state", description: "The atom holds transient preference state.", evidenceMembers: ["src/memory_service/memory.clj"] },
              { id: "transform", title: "Preference Mutation", type: "data-transform", description: "Mutation associates a key and value into current state.", evidenceMembers: ["src/memory_service/memory.clj"] }
            ],
            edges: [
              { source: "owner", target: "state", label: "owns process-local state in" },
              { source: "state", target: "transform", label: "is updated through" }
            ]
          },
          {
            id: "code",
            nodes: [
              { id: "core", title: "Process Entry", type: "component", description: "Starts the service.", evidenceMembers: ["src/memory_service/core.clj"] },
              { id: "memory", title: "Preference Memory", type: "module", description: "Owns preference operations.", evidenceMembers: ["src/memory_service/memory.clj"] }
            ],
            edges: [
              { source: "core", target: "memory", label: "invokes preference operations in" },
              { source: "memory", target: "core", label: "returns preference values to" }
            ]
          }
        ],
        omittedLenses: [
          { id: "user-journey", status: "not-applicable", reason: "No human-facing interaction surface is present.", evidenceMembers: ["project.clj"] },
          { id: "runtime", status: "uncertain", reason: "The bounded evidence does not establish a useful multi-step runtime perspective.", evidenceMembers: ["src/memory_service/core.clj"] },
          { id: "infrastructure", status: "not-applicable", reason: "No delivery or hosting chain is declared.", evidenceMembers: ["project.clj"] }
        ],
        edgeLabels: [],
        summary: "A Clojure process with transient preference state."
      }
    };

    const result = await requestImportAnnotations({
      projectRoot: CLOJURE_STATE,
      scan,
      parsed,
      fileGraph,
      inventory,
      moduleGraph,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      callProvider: async () => JSON.stringify(response)
    });

    expect(result.lensPlans?.map((lens) => lens.id)).toContain("data");
    expect(result.organizedGraph?.projections?.find((projection) => projection.id === "data")).toMatchObject({
      applicability: {
        status: "applicable",
        reason: expect.stringContaining("provider-identified repository evidence")
      }
    });
  });

  it("keeps an unassessed detector miss explicit as uncertain instead of not-applicable", async () => {
    const inputs = await flatAppInputs();
    const moduleGraph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      semanticLinks: []
    });

    const result = await requestImportAnnotations({
      projectRoot: FLAT_APP,
      ...inputs,
      moduleGraph,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      // Legacy/non-conforming providers may omit the required assessment list.
      // That absence must not be interpreted as proof that a perspective is absent.
      callProvider: async () => JSON.stringify(flatArchitectureEnvelope())
    });

    const infrastructure = result.organizedGraph?.projections?.find((projection) => projection.id === "infrastructure");
    expect(infrastructure?.applicability).toMatchObject({
      status: "uncertain",
      reason: expect.stringContaining("neither a grounded lens nor an evidence-backed not-applicable decision")
    });
    expect(result.diagnostics?.omittedLensIds).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "infrastructure", status: "uncertain" })
    ]));
  });

  it("reports why a compiled-lens repair response was unusable", async () => {
    const inputs = await flatAppInputs();
    const moduleGraph = buildModuleGraph({
      ...inputs,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      semanticLinks: []
    });
    const priorJourney = architectureLensPlanSchema.parse(
      flatArchitectureEnvelope().archicodeImport.lenses.find((lens) => lens.id === "user-journey")
    );

    await expect(requestCompiledLensRepairs({
      projectRoot: FLAT_APP,
      ...inputs,
      moduleGraph,
      levels: "2",
      detail: "balanced",
      granularity: "module",
      codebaseHints: [],
      lensPlans: [priorJourney],
      failures: [{
        lensId: "user-journey",
        status: "rejected",
        planProvided: true,
        proposedNodes: 3,
        resolvedNodes: 1,
        emittedNodes: 1,
        proposedEdges: 2,
        emittedEdges: 0,
        droppedNodes: [],
        droppedEdges: [],
        normalizedTypes: [],
        issues: ["only one evidence-resolved node remained"],
        publicationBlocked: true
      }],
      callProvider: async () => JSON.stringify({
        archicodeImport: {
          lenses: [{
            id: "user-journey",
            nodes: [{
              id: "viewer",
              title: "Viewer",
              type: "actor",
              description: "Uses the application.",
              evidenceMembers: [],
              contextOnly: true
            }],
            edges: []
          }]
        }
      })
    })).rejects.toThrow(/Missing: user-journey.*fewer than two useful nodes.*not silently omitted/);
  });

  it("splits a proven server/trust boundary from client application state before lenses compile", async () => {
    const inputs = syntheticInputs([
      { path: "server.js" },
      { path: "src/stores/session.ts" },
      { path: "src/ui/App.ts" },
      { path: "src/services/transport.ts" }
    ], [["src/ui/App.ts", "src/stores/session.ts"], ["src/stores/session.ts", "src/services/transport.ts"]]);
    inputs.inventory.entrypoints = ["server.js", "src/ui/App.ts"];
    inputs.inventory.routes = [{ file: "server.js", route: "/session", method: "POST", line: 4 }];
    inputs.inventory.interactions = [
      { file: "server.js", kind: "http-route", target: "/session", method: "POST", line: 4, confidence: 0.99 },
      { file: "src/services/transport.ts", kind: "http-call", target: "/session", method: "POST", line: 8, confidence: 0.98 }
    ];
    const moduleGraph = buildModuleGraph({ ...inputs, levels: "2", detail: "light", granularity: "system" });
    const response = JSON.stringify({ archicodeImport: {
      projectNode: { title: "Session Product", description: "A client and request boundary." },
      architecture: [
        { id: "client-and-server", title: "Session Coordination", type: "system", description: "Coordinates client state and requests.", members: ["server.js", "src/stores/session.ts"] },
        { id: "client-interface", title: "Client Interface", type: "system", description: "Owns the user interface and transport.", members: ["src/ui/", "src/services/"] }
      ],
      lenses: [
        {
          id: "functional",
          nodes: [
            { id: "start-session", title: "Start a Session", type: "capability", description: "Starts an application session.", evidenceMembers: ["src/ui/App.ts"] },
            { id: "coordinate-session", title: "Coordinate the Session", type: "capability", description: "Coordinates session requests.", evidenceMembers: ["server.js"] }
          ],
          edges: [{ source: "start-session", target: "coordinate-session", label: "starts session coordination through" }]
        },
        {
          id: "user-journey",
          nodes: [
            { id: "person", title: "Person", type: "actor", description: "Uses the client.", evidenceMembers: [], contextOnly: true },
            { id: "start", title: "Starts a Session", type: "journey-step", description: "Starts through the client.", evidenceMembers: ["src/ui/App.ts"] },
            { id: "complete", title: "Receives a Session", type: "outcome", description: "Receives the coordinated result.", evidenceMembers: ["server.js"] }
          ],
          edges: [
            { source: "person", target: "start", label: "starts by" },
            { source: "start", target: "complete", label: "receives the result from" }
          ]
        },
        {
          id: "data",
          nodes: [
            { id: "session-state", title: "Session State", type: "data-state", description: "Owns transient session state.", evidenceMembers: ["src/stores/session.ts"] },
            { id: "transport", title: "Session Transport", type: "data-transform", description: "Transforms session requests for transport.", evidenceMembers: ["src/services/transport.ts"] }
          ],
          edges: [{ source: "session-state", target: "transport", label: "provides session state to" }]
        },
        {
          id: "runtime",
          nodes: [
            { id: "client-start", title: "Start Client Session", type: "runtime-step", description: "The client starts a session request.", evidenceMembers: ["src/ui/App.ts"] },
            { id: "transport-session", title: "Transport Session Request", type: "data-contract", description: "The transport sends the session contract.", evidenceMembers: ["src/services/transport.ts"] },
            { id: "server-session", title: "Handle Session Request", type: "external-boundary", description: "The server boundary handles the session request.", evidenceMembers: ["server.js"] }
          ],
          edges: [
            { source: "client-start", target: "transport-session", label: "submits session state through" },
            { source: "transport-session", target: "server-session", label: "delivers the session request to" }
          ]
        },
        {
          id: "code",
          nodes: [
            { id: "client-ui", title: "Client Interface", type: "component", description: "Owns the client-facing session interaction.", evidenceMembers: ["src/ui/App.ts"] },
            { id: "session-state-owner", title: "Session State Owner", type: "module", description: "Owns transient client session state.", evidenceMembers: ["src/stores/session.ts"] },
            { id: "request-boundary", title: "Request Boundary", type: "module", description: "Coordinates client transport with the server.", evidenceMembers: ["src/services/transport.ts", "server.js"] }
          ],
          edges: [
            { source: "client-ui", target: "session-state-owner", label: "updates session state through" },
            { source: "session-state-owner", target: "request-boundary", label: "provides session state to" }
          ]
        }
      ]
    } });
    const result = await requestImportAnnotations({
      projectRoot: "/tmp/synthetic-runtime-boundary",
      ...inputs,
      moduleGraph: { ...moduleGraph, projections: [] },
      levels: "2",
      detail: "light",
      granularity: "system",
      codebaseHints: [],
      callProvider: async () => response
    });

    const owners = result.organizedGraph?.clusters.filter((cluster) => (cluster.ownedFiles ?? []).length) ?? [];
    const serverOwner = owners.find((cluster) => cluster.ownedFiles?.includes("server.js"));
    const stateOwner = owners.find((cluster) => cluster.ownedFiles?.includes("src/stores/session.ts"));
    expect(serverOwner?.id).not.toBe(stateOwner?.id);
    expect(serverOwner?.title).toBe("Server Runtime Boundary");
    expect(result.diagnostics?.canonicalRefinements?.join(" ")).toContain("runtime/trust boundaries cannot share one canonical subject");
  });

  it("uses the provider's functional hierarchy for emitted operations", async () => {
    const canned = JSON.stringify({
      archicodeImport: {
        analysis: "A scene demo app.",
        projectNode: { title: "FlatApp", description: "FlatApp renders catalogued scenes on a canvas.", techStack: ["TypeScript"], acceptanceCriteria: ["Scenes render"], visual: { shape: "hexagon" } },
        architecture: [
          { id: "frontend", parentId: null, title: "Frontend Shell", type: "system", description: "Frontend Shell owns the app entry UI.", techStack: ["TypeScript"], acceptanceCriteria: ["App mounts"], members: ["src/ui/"], visual: { backgroundColor: "#4f83cc", shape: "rounded" } },
          { id: "scene-system", parentId: null, title: "Scene System", type: "system", description: "Scene System owns the registry and rendering engine.", techStack: ["TypeScript"], acceptanceCriteria: ["Scenes registered"], members: ["src/scenes/", "src/engine/"], catalogItems: ["src/scenes/registry.ts::*"] }
        ],
        lenses: [
          {
            id: "functional",
            nodes: [
              { id: "browse-scenes", title: "Browse Scenes", type: "capability", description: "People choose from the registered scene catalog.", evidenceMembers: ["src/scenes/registry.ts"] },
              { id: "render-scenes", title: "Render Scenes", type: "capability", description: "The product renders the selected visual scene.", evidenceMembers: ["src/engine/draw.ts", "src/engine/palette.ts"] },
              { id: "view-canvas", title: "View Canvas", type: "capability", description: "People view the rendered scene in the application canvas.", evidenceMembers: ["src/ui/App.ts"] }
            ],
            edges: [
              { source: "browse-scenes", target: "render-scenes", label: "selects content to render" },
              { source: "render-scenes", target: "view-canvas", label: "presents the rendered output" }
            ]
          },
          {
            id: "user-journey",
            nodes: [
              { id: "viewer", title: "Viewer", type: "actor", description: "The person viewing a scene.", evidenceMembers: [], contextOnly: true },
              { id: "choose-scene", title: "Chooses Scene", type: "journey-step", description: "The viewer selects a registered scene.", evidenceMembers: ["src/scenes/registry.ts"] },
              { id: "see-scene", title: "Sees Rendered Scene", type: "outcome", description: "The canvas presents the rendered result.", evidenceMembers: ["src/ui/App.ts", "src/engine/draw.ts"] }
            ],
            edges: [
              { source: "viewer", target: "choose-scene", label: "starts by choosing" },
              { source: "choose-scene", target: "see-scene", label: "renders the selected scene as" }
            ]
          },
          ...flatArchitectureEnvelope().archicodeImport.lenses.filter((lens) => lens.id === "runtime" || lens.id === "code")
        ],
        edgeLabels: [{ source: "frontend", target: "scene-system", label: "loads registered scenes" }],
        subflowNames: ["Components", "Details"],
        summary: "Functional map of FlatApp."
      }
    });
    const prompts: string[] = [];
    const outcome = await runCodebaseImport({
      projectRoot: FLAT_APP,
      flowId: "flow-x",
      levels: "3",
      detail: "balanced",
      granularity: "component",
      codebaseHints: [],
      reviewEnabled: false,
      callProvider: async (prompt) => {
        prompts.push(prompt);
        if (prompt.includes("archicodeHierarchy")) return JSON.stringify({ archicodeHierarchy: { clusters: [] } });
        if (prompt.includes("archicodeEdgeLabels")) {
          return JSON.stringify({ archicodeEdgeLabels: { edgeLabels: [{ source: "cluster-frontend", target: "cluster-scene-system", label: "renders registered scenes" }] } });
        }
        return canned;
      }
    });
    const nodeOps = outcome.operations.filter((operation) => operation.kind === "create-node");
    const titles = nodeOps.map((operation) => (operation.kind === "create-node" ? operation.node.title : ""));
    expect(titles).toContain("Frontend Shell");
    expect(titles).toContain("Scene System");
    expect(titles).toEqual(expect.arrayContaining(["Alpha Beams", "Cyber Storm", "Delta Waves", "Omega Drift"]));
    const edgeOps = outcome.operations.filter((operation) => operation.kind === "create-edge");
    expect(edgeOps.some((operation) => operation.kind === "create-edge" && operation.edge.label === "loads registered scenes")).toBe(true);
    expect(prompts.some((prompt) => prompt.includes("Finalized edges:"))).toBe(false);
    const product = outcome.operations.find((operation) => operation.kind === "create-flow" && operation.flow.perspective?.kind === "product-capabilities");
    expect(product?.kind === "create-flow" ? product.flow.nodes.filter((node) => node.type === "capability").map((node) => node.title) : [])
      .toEqual(["Browse Scenes", "Render Scenes", "View Canvas"]);
    if (product?.kind === "create-flow") {
      expect(product.flow.edges.filter((edge) => edge.id.startsWith("edge-lens-")).every((edge) => edge.evidence?.verification === "ambiguous")).toBe(true);
      expect(product.flow.edges.filter((edge) => edge.id.startsWith("edge-observed-")).every((edge) => edge.evidence?.verification === "verified")).toBe(true);
    }
    const providerPurposes = outcome.stats.architectureProvider?.calls.map((call) => call.purpose) ?? [];
    expect(providerPurposes).toEqual(expect.arrayContaining(["architecture-generation"]));
    expect(providerPurposes).not.toContain("final-edge-labeling");
    expect(providerPurposes).not.toContain("architecture-repair");
    expect(providerPurposes).not.toContain("lens-repair");
    expect(outcome.stats.architectureProvider?.validation).toMatchObject({ attempts: 1, missingLensIds: [] });
  });

  it("repairs only a lens that fails after evidence compilation and leaves healthy lenses unchanged", async () => {
    const initial = {
      analysis: "A scene demo app.",
      projectNode: { title: "FlatApp", description: "FlatApp renders catalogued scenes.", techStack: ["TypeScript"] },
      architecture: [
        { id: "frontend", title: "Frontend Shell", type: "system", description: "Owns the application display surface.", members: ["src/ui/"] },
        { id: "scene-system", title: "Scene System", type: "system", description: "Owns scene registration and rendering.", members: ["src/scenes/", "src/engine/"] }
      ],
      lenses: [
        {
          id: "functional",
          nodes: [
            { id: "choose", title: "Choose a Scene", type: "capability", description: "People choose registered content.", evidenceMembers: ["src/scenes/registry.ts"] },
            { id: "render", title: "Render a Scene", type: "capability", description: "The product renders selected content.", evidenceMembers: ["src/engine/draw.ts"] },
            { id: "view", title: "View the Result", type: "capability", description: "People view the rendered result.", evidenceMembers: ["src/ui/App.ts"] }
          ],
          edges: [
            { source: "choose", target: "render", label: "selects content for rendering" },
            { source: "render", target: "view", label: "presents the rendered result" }
          ]
        },
        {
          id: "user-journey",
          nodes: [
            { id: "viewer", title: "Viewer", type: "actor", description: "Person using the app.", evidenceMembers: [], contextOnly: true },
            { id: "choose", title: "Chooses a Scene", type: "journey-step", description: "Chooses registered content.", evidenceMembers: ["src/scenes/registry.ts"] },
            { id: "outcome", title: "Sees the Scene", type: "outcome", description: "Views the rendered scene.", evidenceMembers: ["src/does-not-exist.ts"] }
          ],
          edges: [
            { source: "viewer", target: "choose", label: "starts by choosing" },
            { source: "choose", target: "outcome", label: "continues to the result" }
          ]
        },
        ...flatArchitectureEnvelope().archicodeImport.lenses.filter((lens) => lens.id === "runtime" || lens.id === "code")
      ],
      edgeLabels: [],
      summary: "Functional map."
    };
    const repairedJourney = {
      id: "user-journey",
      nodes: [
        { id: "viewer", title: "Viewer", type: "actor", description: "Person using the app.", evidenceMembers: [], contextOnly: true },
        { id: "choose", title: "Chooses a Scene", type: "journey-step", description: "Chooses registered content.", evidenceMembers: ["src/scenes/registry.ts"] },
        { id: "outcome", title: "Sees the Scene", type: "outcome", description: "Views the rendered scene.", evidenceMembers: ["src/ui/App.ts", "src/engine/draw.ts"] }
      ],
      edges: [
        { source: "viewer", target: "choose", label: "starts by choosing" },
        { source: "choose", target: "outcome", label: "renders the selected scene as" }
      ]
    };
    const prompts: string[] = [];
    const outcome = await runCodebaseImport({
      projectRoot: FLAT_APP,
      flowId: "flow-compiled-repair",
      levels: "3",
      detail: "balanced",
      granularity: "component",
      codebaseHints: [],
      reviewEnabled: false,
      callProvider: async (prompt) => {
        prompts.push(prompt);
        if (prompt.includes("archicodeCompiledLensRepair")) return JSON.stringify({ archicodeImport: { lenses: [repairedJourney] } });
        if (prompt.includes("archicodeHierarchy")) return JSON.stringify({ archicodeHierarchy: { clusters: [] } });
        if (prompt.includes("Finalized edges:")) return JSON.stringify({ archicodeEdgeLabels: { edgeLabels: [{ source: "cluster-frontend", target: "cluster-scene-system", label: "supplies scenes for rendering" }] } });
        return JSON.stringify({ archicodeImport: initial });
      }
    });

    expect(prompts.filter((prompt) => prompt.includes("archicodeCompiledLensRepair"))).toHaveLength(1);
    expect(outcome.stats.architectureProvider?.calls.filter((call) => call.purpose === "lens-repair")).toHaveLength(1);
    expect(outcome.stats.architectureProvider?.compiledLensRepair).toMatchObject({ requestedLensIds: ["user-journey"], replacementLensIds: ["user-journey"] });
    expect(outcome.stats.architectureProvider?.lensCompilation).toEqual(expect.arrayContaining([
      expect.objectContaining({ lensId: "functional", status: "compiled", repairAttempted: false, publicationBlocked: false }),
      expect.objectContaining({ lensId: "user-journey", status: "compiled", repairAttempted: true, publicationBlocked: false })
    ]));
    const journey = outcome.operations.find((operation) => operation.kind === "create-flow" && operation.flow.perspective?.kind === "user-journeys");
    expect(journey?.kind === "create-flow" ? journey.flow.nodes.map((node) => node.type) : []).toEqual(expect.arrayContaining(["actor", "journey-step", "outcome"]));
    expect(outcome.stats.degraded.some((note) => note.includes("user-journey lens used an explicit deterministic fallback"))).toBe(false);
  });

  it("accepts only exact finalized edge pairs from the labeling pass", async () => {
    const moduleGraph = {
      levels: "1" as const,
      granularity: "system" as const,
      entrypoints: [],
      clusters: [
        { id: "cluster-a", path: "a", title: "Client", unit: "area" as const, tier: 1, files: ["a.ts"], loc: 1, languages: ["typescript"], topFiles: ["a.ts"], externalDeps: [], docTitles: [], symbols: [] },
        { id: "cluster-b", path: "b", title: "API", unit: "area" as const, tier: 1, files: ["b.ts"], loc: 1, languages: ["typescript"], topFiles: ["b.ts"], externalDeps: [], docTitles: [], symbols: [] }
      ],
      edges: [{ source: "cluster-a", target: "cluster-b", importCount: 1, sampleImports: ["a.ts → b.ts"], importedNames: ["fetchReport"] }]
    };
    let stableContext = "";
    const result = await requestDerivedEdgeLabels({
      moduleGraph,
      callProvider: async (_prompt, options) => {
        stableContext = options?.stableContext ?? "";
        return JSON.stringify({ archicodeEdgeLabels: { edgeLabels: [
        { source: "cluster-a", target: "cluster-b", label: "fetches reports from" },
        { source: "cluster-b", target: "cluster-a", label: "invented reverse" }
        ] } });
      }
    });
    expect(result.edgeLabels).toEqual([{ source: "cluster-a", target: "cluster-b", label: "fetches reports from" }]);
    expect(stableContext).toContain("fetchReport");
  });

  it("skips finalized-edge provider work when every visible edge already has a useful label", async () => {
    const moduleGraph = {
      levels: "1" as const,
      granularity: "system" as const,
      entrypoints: [],
      clusters: [
        { id: "cluster-a", path: "a", title: "Client", unit: "area" as const, tier: 1, files: ["a.ts"], loc: 1, languages: ["typescript"], topFiles: ["a.ts"], externalDeps: [], docTitles: [], symbols: [] },
        { id: "cluster-b", path: "b", title: "API", unit: "area" as const, tier: 1, files: ["b.ts"], loc: 1, languages: ["typescript"], topFiles: ["b.ts"], externalDeps: [], docTitles: [], symbols: [] }
      ],
      edges: [{ source: "cluster-a", target: "cluster-b", importCount: 1, sampleImports: ["a.ts → b.ts"] }]
    };
    let called = false;
    const result = await requestDerivedEdgeLabels({
      moduleGraph,
      existingLabels: [{ source: "cluster-a", target: "cluster-b", label: "fetches session metadata" }],
      callProvider: async () => {
        called = true;
        return "";
      }
    });
    expect(called).toBe(false);
    expect(result.edgeLabels).toEqual([]);
  });

  it("refreshes a useful edge label when hierarchical refinement renamed an endpoint", async () => {
    const moduleGraph = {
      levels: "1" as const,
      granularity: "system" as const,
      entrypoints: [],
      clusters: [
        { id: "cluster-a", path: "a", title: "Renamed Client", unit: "area" as const, tier: 1, files: ["a.ts"], loc: 1, languages: ["typescript"], topFiles: ["a.ts"], externalDeps: [], docTitles: [], symbols: [] },
        { id: "cluster-b", path: "b", title: "API", unit: "area" as const, tier: 1, files: ["b.ts"], loc: 1, languages: ["typescript"], topFiles: ["b.ts"], externalDeps: [], docTitles: [], symbols: [] }
      ],
      edges: [{ source: "cluster-a", target: "cluster-b", importCount: 1, sampleImports: ["a.ts → b.ts"] }]
    };
    let calls = 0;
    const result = await requestDerivedEdgeLabels({
      moduleGraph,
      existingLabels: [{ source: "cluster-a", target: "cluster-b", label: "fetches session metadata" }],
      changedClusterIds: ["cluster-a"],
      callProvider: async () => {
        calls += 1;
        return JSON.stringify({ archicodeEdgeLabels: { edgeLabels: [{ source: "cluster-a", target: "cluster-b", label: "loads renamed account sessions" }] } });
      }
    });
    expect(calls).toBe(1);
    expect(result.edgeLabels).toEqual([{ source: "cluster-a", target: "cluster-b", label: "loads renamed account sessions" }]);
  });

  it("refines only visible unannotated deep nodes within each top-level area", async () => {
    const children = ["helpers", "model", "screens"].map((name) => ({
      id: `cluster-app-${name}`,
      path: `lib/${name}`,
      title: name,
      unit: "component" as const,
      tier: 2,
      parentClusterId: "cluster-app",
      files: [`lib/${name}/main.dart`],
      loc: 10,
      languages: ["dart"],
      topFiles: [`lib/${name}/main.dart`],
      externalDeps: [],
      docTitles: [],
      symbols: [`${name}Symbol`]
    }));
    const moduleGraph = {
      levels: "2" as const,
      granularity: "component" as const,
      entrypoints: [],
      clusters: [
        { id: "cluster-app", path: "lib", title: "App", unit: "area" as const, tier: 1, files: children.flatMap((child) => child.files), loc: 30, languages: ["dart"], topFiles: ["lib/main.dart"], externalDeps: [], docTitles: [], symbols: [] },
        ...children
      ],
      edges: [{ source: "cluster-app-screens", target: "cluster-app-helpers", importCount: 1, sampleImports: ["screen → helper"] }]
    };
    const annotations = {
      projectNode: { title: "Demo", description: "Demo product.", techStack: ["Dart"], acceptanceCriteria: [] },
      clusters: [{ id: "cluster-app", title: "Mobile Product", type: "system", description: "Mobile Product owns the application.", techStack: ["Dart"], acceptanceCriteria: [] }],
      groups: [], edgeLabels: [], subflowNames: [], summary: "Demo"
    };
    const prompts: string[] = [];
    const result = await requestHierarchicalAnnotations({
      moduleGraph,
      annotations,
      callProvider: async (prompt) => {
        prompts.push(prompt);
        return JSON.stringify({ archicodeHierarchy: { clusters: [
          { id: "cluster-app-helpers", title: "Habit Rules", type: "service", description: "Habit Rules coordinates concrete domain calculations from the helper source and exposes them to application screens.", techStack: ["Dart"], acceptanceCriteria: ["Rules remain callable from screens"] },
          { id: "cluster-invented", title: "Invented", description: "This invented node must never be accepted by exact identifier validation." }
        ] } });
      }
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("cluster-app-helpers");
    expect(result.clusters).toHaveLength(1);
    expect(result.clusters[0].title).toBe("Habit Rules");
  });

  it("refines independent top-level areas concurrently and merges results in deterministic area order", async () => {
    const roots = ["app", "backend"];
    const clusters = roots.flatMap((root) => [
      { id: `cluster-${root}`, path: root, title: root, unit: "area" as const, tier: 1, files: [1, 2, 3].map((index) => `${root}/${index}.ts`), loc: 3, languages: ["typescript"], topFiles: [`${root}/1.ts`], externalDeps: [], docTitles: [], symbols: [] },
      ...[1, 2, 3].map((index) => ({ id: `cluster-${root}-${index}`, path: `${root}/${index}.ts`, title: `${root} ${index}`, unit: "component" as const, tier: 2, parentClusterId: `cluster-${root}`, files: [`${root}/${index}.ts`], loc: 1, languages: ["typescript"], topFiles: [`${root}/${index}.ts`], externalDeps: [], docTitles: [], symbols: [`${root}${index}`] }))
    ]);
    let active = 0;
    let maxActive = 0;
    const result = await requestHierarchicalAnnotations({
      moduleGraph: { levels: "2", granularity: "component", entrypoints: [], clusters, edges: [] },
      annotations: {
        projectNode: { title: "Demo", description: "Demo.", techStack: [], acceptanceCriteria: [] },
        clusters: roots.map((root) => ({ id: `cluster-${root}`, title: root, type: "system", description: `${root} root`, techStack: [], acceptanceCriteria: [] })),
        groups: [], edgeLabels: [], subflowNames: [], summary: ""
      },
      callProvider: async (prompt) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const root = prompt.includes("Subsystem: app") ? "app" : "backend";
        await new Promise((resolve) => setTimeout(resolve, root === "app" ? 35 : 5));
        active -= 1;
        return JSON.stringify({ archicodeHierarchy: { clusters: [{
          id: `cluster-${root}-1`, title: `${root} responsibility`, type: "component",
          description: `${root} responsibility owns a grounded implementation concern with enough concrete detail to pass validation.`,
          techStack: ["TypeScript"], acceptanceCriteria: []
        }] } });
      }
    });

    expect(maxActive).toBe(2);
    expect(result.clusters.map((cluster) => cluster.id)).toEqual(["cluster-app-1", "cluster-backend-1"]);
  });
});

describe("zoom coherence deepening rules", () => {
  it("never explodes config/docs-only clusters into per-file children", () => {
    const configFiles = [".gitignore", ".gitattributes", "analysis_options.yaml", "netlify.toml", "shorebird.yaml", "devtools_options.yaml"]
      .map((name) => ({ path: name, role: "config" as const, language: "typescript" as const }));
    const productFiles = ["a", "b", "c", "d", "e"].map((name) => ({ path: `src/app/${name}.ts` }));
    const inputs = syntheticInputs([...configFiles, ...productFiles]);
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "Product", description: "Product." },
      architecture: [
        { id: "app", title: "Application", members: ["src/"] },
        { id: "repo-config", title: "Repository Configuration", members: configFiles.map((file) => file.path) }
      ]
    });
    const result = transformArchitecture({ ...inputs, spec, levels: "3", detail: "balanced", granularity: "component" });
    expect(result).not.toBeNull();
    const configChildren = result!.moduleGraph.clusters.filter((cluster) => cluster.parentClusterId === "cluster-repo-config");
    expect(configChildren).toEqual([]);
  });

  it("guarantees a minimal split for substantial product features even after the root budget is spent", () => {
    // Many sibling features so greedy expansion exhausts the per-root generated budget.
    const featureNames = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
    const files = featureNames.flatMap((feature) =>
      ["one", "two", "three", "four", "five", "six"].map((name) => ({ path: `lib/${feature}/screens/${name}.dart` }))
    ).concat(featureNames.flatMap((feature) =>
      ["m1", "m2", "m3"].map((name) => ({ path: `lib/${feature}/models/${name}.dart` }))
    ));
    const inputs = syntheticInputs(files);
    const spec = architectureSpecSchema.parse({
      projectNode: { title: "Product", description: "Product." },
      architecture: [
        { id: "root-app", title: "Mobile App", members: ["lib/"] },
        ...featureNames.map((feature) => ({ id: `feat-${feature}`, parentId: "root-app", title: `Feature ${feature}`, members: [`lib/${feature}/`] }))
      ]
    });
    const result = transformArchitecture({ ...inputs, spec, levels: "3", detail: "balanced", granularity: "component" });
    expect(result).not.toBeNull();
    const flatFeatures = featureNames.filter((feature) =>
      !result!.moduleGraph.clusters.some((cluster) => cluster.parentClusterId === `cluster-feat-${feature}`)
    );
    expect(flatFeatures).toEqual([]);
  });
});
