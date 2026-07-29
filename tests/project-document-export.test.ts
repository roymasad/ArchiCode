import { describe, expect, it } from "vitest";
import { projectBundleSchema } from "../src/shared/schema";
import { createSeedProject } from "../src/shared/fixtures";
import { createProjectExportHtml, createProjectExportPdfFooter } from "../src/main/storage/projectDocumentExport";

describe("project document export", () => {
  it("creates a standalone HTML architecture document for only the selected flows", () => {
    const seed = createSeedProject("/tmp/project");
    const graphVersion = `sha256:${"a".repeat(64)}`;
    const secondFlow = {
      ...seed.flow,
      id: "flow-secondary",
      name: "Secondary flow",
      nodes: seed.flow.nodes.map((node) => ({ ...node, id: `secondary-${node.id}` })),
      edges: []
    };
    const bundle = projectBundleSchema.parse({
      rootPath: "/tmp/project",
      project: { ...seed.project, name: "Project <One>", graphVersion },
      flows: [seed.flow, secondFlow],
      notes: [],
      incidents: [],
      runs: [],
      artifacts: [],
      summaries: [],
      graphChanges: [],
      validationErrors: []
    });

    const html = createProjectExportHtml(bundle, [seed.flow.id], "v0.3.8");

    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Project &lt;One&gt;");
    expect(html).toContain("Architecture graph report");
    expect(html).toContain("About this document");
    expect(html).toContain('<nav class="contents" aria-label="Table of contents">');
    expect(html).toContain("<h1>Contents</h1>");
    expect(html).toContain(`href="#diagram-${seed.flow.id}"`);
    expect(html).toContain(`href="#explainers-${seed.flow.id}"`);
    expect(html).toContain("This report turns the selected ArchiCode canvas graphs");
    expect(html).toContain(seed.flow.name);
    expect(html).not.toContain("Secondary flow");
    expect(html).toContain("<svg");
    expect(html).toContain("Node index");
    expect(html).toContain('<table class="node-index-table">');
    expect(html).not.toContain("columns: 2 340px");
    expect(html).toContain("@media screen and (max-width: 760px)");
    expect(html).toContain('role="region" aria-label="Scrollable diagram:');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain(".node-index-table td:empty { display: none; }");
    expect(html).toContain(`${seed.flow.nodes.length} nodes`);
    expect(html).toContain(`<code>${graphVersion}</code>`);
    expect(html).toContain("<strong>ArchiCode v0.3.8</strong>");
    expect(html).toContain('<footer class="archicode-attribution">Created with ArchiCode v0.3.8</footer>');

    const pdfFooter = createProjectExportPdfFooter(bundle, "v0.3.8");
    expect(pdfFooter).toContain("Created with ArchiCode v0.3.8");
    expect(pdfFooter).toContain(`Graph ${"a".repeat(12)}`);
    expect(pdfFooter).toContain('class="pageNumber"');
    expect(pdfFooter).toContain('class="totalPages"');
  });

  it("derives a graph version for older project metadata", () => {
    const seed = createSeedProject("/tmp/project");
    const bundle = projectBundleSchema.parse({
      rootPath: "/tmp/project",
      project: seed.project,
      flows: [seed.flow],
      notes: [],
      incidents: [],
      runs: [],
      artifacts: [],
      summaries: [],
      graphChanges: [],
      validationErrors: []
    });

    const html = createProjectExportHtml(bundle, [seed.flow.id], "0.3.8");

    expect(html).toMatch(/<code>sha256:[0-9a-f]{64}<\/code>/);
  });

  it("exports root and detail-flow canvases separately when their coordinates overlap", () => {
    const seed = createSeedProject("/tmp/project");
    const rootNode = { ...seed.flow.nodes[0]!, id: "root-node", title: "Root canvas node", position: { x: 40, y: 40 } };
    const detailNode = {
      ...seed.flow.nodes[1]!,
      id: "detail-node",
      title: "Detail canvas node",
      subflowId: "subflow-detail",
      position: { x: 40, y: 40 }
    };
    const flow = {
      ...seed.flow,
      subflows: [{ id: "subflow-detail", name: "Component details", ignored: false, parentNodeId: rootNode.id }],
      nodes: [rootNode, detailNode],
      edges: []
    };
    const bundle = projectBundleSchema.parse({
      rootPath: "/tmp/project",
      project: seed.project,
      flows: [flow],
      notes: [],
      incidents: [],
      runs: [],
      artifacts: [],
      summaries: [],
      graphChanges: [],
      validationErrors: []
    });

    const html = createProjectExportHtml(bundle, [flow.id], "0.3.8");
    const diagrams = html.match(/<div class="diagram"[^>]*>[\s\S]*?<\/svg><\/div>/g) ?? [];

    expect(diagrams).toHaveLength(2);
    expect(diagrams[0]).toContain("Root canvas node");
    expect(diagrams[0]).not.toContain("Detail canvas node");
    expect(diagrams[1]).toContain("Detail canvas node");
    expect(diagrams[1]).not.toContain("Root canvas node");
    expect(html).toContain("ArchiCode MVP Harness · Detail flow");
    expect(html).toContain("Detail flow for Root canvas node.");
  });

  it("orders top-level canvases by value and keeps each node index directly after its diagram", () => {
    const seed = createSeedProject("/tmp/project");
    const rootNode = { ...seed.flow.nodes[0]!, id: "structure-root", title: "Structure root", subflowId: undefined };
    const detailNode = { ...seed.flow.nodes[1]!, id: "structure-detail", title: "Structure detail", subflowId: "detail-structure" };
    const evidenceFlow = {
      ...seed.flow,
      id: "flow-evidence",
      name: "Codebase Structure (Evidence)",
      evidenceBackbone: true,
      perspective: undefined,
      nodes: [rootNode, detailNode],
      edges: [],
      subflows: [{ id: "detail-structure", name: "Evidence detail", ignored: false, parentNodeId: rootNode.id }]
    };
    const perspective = (kind: "user-journeys" | "cloud-infrastructure") => ({
      kind,
      source: "codebase-importer" as const,
      generated: true,
      question: `Question for ${kind}`,
      confidence: "medium" as const,
      evidenceBasis: [],
      limitations: []
    });
    const journeyFlow = {
      ...seed.flow,
      id: "flow-journey",
      name: "User Journeys & UX",
      evidenceBackbone: undefined,
      perspective: perspective("user-journeys"),
      subflows: []
    };
    const cloudFlow = {
      ...seed.flow,
      id: "flow-cloud",
      name: "Cloud & Infrastructure",
      evidenceBackbone: undefined,
      perspective: perspective("cloud-infrastructure"),
      subflows: []
    };
    const bundle = projectBundleSchema.parse({
      rootPath: "/tmp/project",
      project: seed.project,
      flows: [cloudFlow, journeyFlow, evidenceFlow],
      notes: [],
      incidents: [],
      runs: [],
      artifacts: [],
      summaries: [],
      graphChanges: [],
      validationErrors: []
    });

    const html = createProjectExportHtml(bundle, [cloudFlow.id, evidenceFlow.id, journeyFlow.id], "0.3.9");
    const contentsIndex = html.indexOf("<h1>Contents</h1>");
    const structureIndex = html.indexOf(`<h1>${evidenceFlow.name}</h1>`);
    const structureExplainerIndex = html.indexOf(`<h2>Node index · ${evidenceFlow.name}</h2>`);
    const journeyIndex = html.indexOf("<h1>User Journeys &amp; UX</h1>");
    const journeyExplainerIndex = html.indexOf("<h2>Node index · User Journeys &amp; UX</h2>");
    const cloudIndex = html.indexOf("<h1>Cloud &amp; Infrastructure</h1>");
    const cloudExplainerIndex = html.indexOf("<h2>Node index · Cloud &amp; Infrastructure</h2>");
    const detailIndex = html.indexOf("<h1>Evidence detail</h1>");
    const detailExplainerIndex = html.indexOf("<h2>Node index · Evidence detail</h2>");

    expect(contentsIndex).toBeGreaterThan(-1);
    expect(contentsIndex).toBeLessThan(structureIndex);
    expect(structureIndex).toBeLessThan(structureExplainerIndex);
    expect(structureExplainerIndex).toBeLessThan(journeyIndex);
    expect(journeyIndex).toBeLessThan(journeyExplainerIndex);
    expect(journeyExplainerIndex).toBeLessThan(cloudIndex);
    expect(cloudIndex).toBeLessThan(cloudExplainerIndex);
    expect(cloudExplainerIndex).toBeLessThan(detailIndex);
    expect(detailIndex).toBeLessThan(detailExplainerIndex);
  });

  it("preserves canvas groups, routed arrows, bidirectionality, edge styles, and node shapes", () => {
    const seed = createSeedProject("/tmp/project");
    const source = {
      ...seed.flow.nodes[0]!,
      id: "group-source",
      title: "Grouped source",
      groupId: "group-runtime",
      visual: { backgroundColor: "#3f6fb5" as const, shape: "hexagon" as const },
      position: { x: 80, y: 80 }
    };
    const target = {
      ...seed.flow.nodes[1]!,
      id: "group-target",
      title: "Grouped target",
      groupId: "group-runtime",
      visual: { backgroundColor: "#9b78c8" as const, shape: "database" as const },
      position: { x: 470, y: 480 }
    };
    const flow = {
      ...seed.flow,
      nodes: [source, target],
      edges: [{
        id: "edge-both-ways",
        source: source.id,
        target: target.id,
        sourceHandle: "bottom" as const,
        targetHandle: "top" as const,
        lineStyle: "dotted" as const,
        bidirectional: true,
        color: "#336699" as const,
        label: "synchronizes"
      }],
      groups: [{ id: "group-runtime", name: "Runtime core", color: "#7bc6d5" as const }],
      subflows: []
    };
    const bundle = projectBundleSchema.parse({
      rootPath: "/tmp/project",
      project: {
        ...seed.project,
        settings: { ...seed.project.settings, canvasEdgeStyle: "current" }
      },
      flows: [flow],
      notes: [],
      incidents: [],
      runs: [],
      artifacts: [],
      summaries: [],
      graphChanges: [],
      validationErrors: []
    });

    const html = createProjectExportHtml(bundle, [flow.id], "0.3.9");

    expect(html).toContain('<g class="group">');
    expect(html).toContain("Runtime core");
    expect(html).toContain('class="group-count"');
    expect(html).toContain('marker-start="url(#');
    expect(html).toContain('marker-end="url(#');
    expect(html).toContain('stroke-dasharray="2 8"');
    expect(html).toContain('<g class="edge"><path d="M ');
    expect(html).toContain(" Q ");
    expect(html).toContain("<polygon points=");
    expect(html).toContain("<ellipse cx=");
    expect(html).not.toContain('<g class="edge"><line');
  });

  it("requires at least one valid flow", () => {
    const seed = createSeedProject("/tmp/project");
    const bundle = projectBundleSchema.parse({
      rootPath: "/tmp/project",
      project: seed.project,
      flows: [seed.flow],
      notes: [],
      incidents: [],
      runs: [],
      artifacts: [],
      summaries: [],
      graphChanges: [],
      validationErrors: []
    });

    expect(() => createProjectExportHtml(bundle, [], "0.3.8")).toThrow("Choose at least one flow");
  });
});
