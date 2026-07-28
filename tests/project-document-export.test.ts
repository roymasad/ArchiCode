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
    expect(html).toContain("This report turns the selected ArchiCode canvas graphs");
    expect(html).toContain(seed.flow.name);
    expect(html).not.toContain("Secondary flow");
    expect(html).toContain("<svg");
    expect(html).toContain("Node index");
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
