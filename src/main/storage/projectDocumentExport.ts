import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BrowserWindow } from "electron";
import type { Flow, ProjectBundle } from "../../shared/schema";
import { computeGraphVersion } from "./graphVersion";

export type ProjectDocumentExportFormat = "html" | "pdf";

const DEFAULT_NODE_WIDTH = 248;
const DEFAULT_NODE_HEIGHT = 154;

function normalizedAppVersion(appVersion: string): string {
  return appVersion.trim().replace(/^v/i, "") || "unknown";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function safeColor(value: string | undefined, fallback: string): string {
  return value && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

function readableText(background: string): string {
  const hex = background.slice(1);
  const red = Number.parseInt(hex.slice(0, 2), 16);
  const green = Number.parseInt(hex.slice(2, 4), 16);
  const blue = Number.parseInt(hex.slice(4, 6), 16);
  return (red * 299 + green * 587 + blue * 114) / 1000 > 150 ? "#17202a" : "#ffffff";
}

function wrapText(value: string, maximumCharacters: number, maximumLines: number): string[] {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maximumCharacters || !current) {
      current = candidate;
      continue;
    }
    lines.push(current);
    current = word;
    if (lines.length === maximumLines) break;
  }
  if (lines.length < maximumLines && current) lines.push(current);
  if (lines.length === maximumLines && words.join(" ").length > lines.join(" ").length) {
    lines[maximumLines - 1] = `${lines[maximumLines - 1].slice(0, Math.max(1, maximumCharacters - 1)).trimEnd()}…`;
  }
  return lines;
}

function svgText(lines: string[], x: number, y: number, options?: { className?: string; lineHeight?: number; fill?: string }): string {
  const lineHeight = options?.lineHeight ?? 19;
  return `<text class="${options?.className ?? ""}" x="${x}" y="${y}"${options?.fill ? ` style="fill:${options.fill}"` : ""}>${lines.map((line, index) =>
    `<tspan x="${x}" dy="${index ? lineHeight : 0}">${escapeHtml(line)}</tspan>`
  ).join("")}</text>`;
}

function rectangleBoundaryPoint(
  center: { x: number; y: number },
  size: { width: number; height: number },
  toward: { x: number; y: number }
): { x: number; y: number } {
  const deltaX = toward.x - center.x;
  const deltaY = toward.y - center.y;
  if (!deltaX && !deltaY) return center;
  const scale = 1 / Math.max(Math.abs(deltaX) / (size.width / 2), Math.abs(deltaY) / (size.height / 2));
  return { x: center.x + deltaX * scale, y: center.y + deltaY * scale };
}

function flowDiagram(flow: Flow): string {
  if (!flow.nodes.length) return '<div class="empty-flow">This flow has no nodes.</div>';
  const bounds = flow.nodes.reduce((result, node) => {
    const width = node.size?.width ?? DEFAULT_NODE_WIDTH;
    const height = node.size?.height ?? DEFAULT_NODE_HEIGHT;
    return {
      minX: Math.min(result.minX, node.position.x),
      minY: Math.min(result.minY, node.position.y),
      maxX: Math.max(result.maxX, node.position.x + width),
      maxY: Math.max(result.maxY, node.position.y + height)
    };
  }, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  const padding = 56;
  const viewBox = [
    bounds.minX - padding,
    bounds.minY - padding,
    Math.max(320, bounds.maxX - bounds.minX + padding * 2),
    Math.max(220, bounds.maxY - bounds.minY + padding * 2)
  ];
  const nodesById = new Map(flow.nodes.map((node) => [node.id, node]));
  const markerId = `arrow-${flow.id.replace(/[^a-z0-9_-]/gi, "-")}`;
  const edges = flow.edges.map((edge) => {
    const source = nodesById.get(edge.source);
    const target = nodesById.get(edge.target);
    if (!source || !target) return "";
    const sourceWidth = source.size?.width ?? DEFAULT_NODE_WIDTH;
    const sourceHeight = source.size?.height ?? DEFAULT_NODE_HEIGHT;
    const targetWidth = target.size?.width ?? DEFAULT_NODE_WIDTH;
    const targetHeight = target.size?.height ?? DEFAULT_NODE_HEIGHT;
    const sourceCenter = { x: source.position.x + sourceWidth / 2, y: source.position.y + sourceHeight / 2 };
    const targetCenter = { x: target.position.x + targetWidth / 2, y: target.position.y + targetHeight / 2 };
    const sourceBoundary = rectangleBoundaryPoint(sourceCenter, { width: sourceWidth, height: sourceHeight }, targetCenter);
    const targetBoundary = rectangleBoundaryPoint(targetCenter, { width: targetWidth, height: targetHeight }, sourceCenter);
    const { x: x1, y: y1 } = sourceBoundary;
    const { x: x2, y: y2 } = targetBoundary;
    const color = safeColor(edge.color, "#77839a");
    const dash = edge.lineStyle === "dashed" ? ' stroke-dasharray="10 7"' : edge.lineStyle === "dotted" ? ' stroke-dasharray="3 6"' : "";
    const labelX = (x1 + x2) / 2;
    const labelY = (y1 + y2) / 2 - 8;
    return `<g class="edge"><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="${edge.width ?? 2}"${dash} marker-end="url(#${markerId})" />${edge.label ? `<text x="${labelX}" y="${labelY}" text-anchor="middle">${escapeHtml(edge.label)}</text>` : ""}</g>`;
  }).join("");
  const nodes = flow.nodes.map((node) => {
    const width = node.size?.width ?? DEFAULT_NODE_WIDTH;
    const height = node.size?.height ?? DEFAULT_NODE_HEIGHT;
    const background = safeColor(node.visual.backgroundColor, "#f7f8fb");
    const foreground = readableText(background);
    const titleLines = wrapText(node.title || node.id, Math.max(14, Math.floor(width / 10)), 2);
    const descriptionLines = wrapText(node.description, Math.max(18, Math.floor(width / 8)), 3);
    const radius = node.visual.shape === "rectangle" ? 2 : node.visual.shape === "capsule" ? height / 2 : 16;
    return `<g class="node"><rect x="${node.position.x}" y="${node.position.y}" width="${width}" height="${height}" rx="${radius}" fill="${background}" stroke="#9aa4b5" stroke-width="2" />${svgText(titleLines, node.position.x + 18, node.position.y + 34, { className: "node-title", lineHeight: 22, fill: foreground })}${svgText(descriptionLines, node.position.x + 18, node.position.y + 82, { className: "node-description", lineHeight: 18, fill: foreground })}</g>`;
  }).join("");

  return `<div class="diagram"><svg role="img" aria-label="${escapeHtml(flow.name)} diagram" viewBox="${viewBox.join(" ")}" preserveAspectRatio="xMidYMid meet"><defs><marker id="${markerId}" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto"><path d="M0,0 L10,4 L0,8 Z" fill="#77839a" /></marker></defs>${edges}${nodes}</svg></div>`;
}

function nodeIndex(flow: Flow): string {
  if (!flow.nodes.length) return "";
  return `<div class="node-index"><h2>Node index</h2>${flow.nodes.map((node) => {
    const metadata = [node.type, node.stage, node.subflowId ? flow.subflows.find((item) => item.id === node.subflowId)?.name : null]
      .filter(Boolean)
      .map((item) => escapeHtml(String(item)))
      .join(" · ");
    return `<article class="node-detail"><h3>${escapeHtml(node.title || node.id)}</h3><p class="metadata">${metadata}</p>${node.description ? `<p>${escapeHtml(node.description)}</p>` : ""}${node.techStack.length ? `<p><strong>Tech:</strong> ${node.techStack.map(escapeHtml).join(", ")}</p>` : ""}${node.acceptanceCriteria.length ? `<ul>${node.acceptanceCriteria.map((criterion) => `<li>${escapeHtml(criterion)}</li>`).join("")}</ul>` : ""}</article>`;
  }).join("")}</div>`;
}

type ProjectExportScope = {
  flow: Flow;
  context: string | null;
  description: string;
};

function subflowPath(flow: Flow, subflowId: string): string[] {
  const subflowsById = new Map(flow.subflows.map((subflow) => [subflow.id, subflow]));
  const names: string[] = [];
  const seen = new Set<string>();
  let current = subflowsById.get(subflowId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.name);
    current = current.parentSubflowId ? subflowsById.get(current.parentSubflowId) : undefined;
  }
  return names;
}

function projectExportScopes(flow: Flow): ProjectExportScope[] {
  const createScope = (subflowId: string | null, name: string, description: string, context: string | null): ProjectExportScope => {
    const nodes = flow.nodes.filter((node) => (node.subflowId ?? null) === subflowId);
    const nodeIds = new Set(nodes.map((node) => node.id));
    return {
      context,
      description,
      flow: {
        ...flow,
        id: subflowId ? `${flow.id}--export--${subflowId}` : flow.id,
        name,
        nodes,
        edges: flow.edges.filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target))
      }
    };
  };

  const scopes = [createScope(null, flow.name, flow.description, null)];
  for (const subflow of flow.subflows) {
    if (!flow.nodes.some((node) => node.subflowId === subflow.id)) continue;
    const parentNode = subflow.parentNodeId ? flow.nodes.find((node) => node.id === subflow.parentNodeId) : undefined;
    const path = subflowPath(flow, subflow.id);
    const context = [flow.name, ...path.slice(0, -1), "Detail flow"].join(" · ");
    const description = parentNode
      ? `Detail flow for ${parentNode.title}.`
      : `Detail flow within ${flow.name}.`;
    scopes.push(createScope(subflow.id, subflow.name, description, context));
  }
  return scopes;
}

export function createProjectExportHtml(bundle: ProjectBundle, flowIds: string[], appVersion: string): string {
  const requestedIds = new Set(flowIds);
  const flows = bundle.flows.filter((flow) => requestedIds.has(flow.id));
  if (!flows.length) throw new Error("Choose at least one flow to export.");
  const exportScopes = flows.flatMap(projectExportScopes);
  const generatedAt = new Date().toISOString();
  const graphVersion = bundle.project.graphVersion ?? computeGraphVersion(bundle.flows);
  const normalizedVersion = normalizedAppVersion(appVersion);
  const totalNodes = flows.reduce((count, flow) => count + flow.nodes.length, 0);
  const totalConnections = flows.reduce((count, flow) => count + flow.edges.length, 0);
  const projectDescription = bundle.project.description.trim() ||
    "A visual architecture project documented through connected flows, components, and responsibilities.";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(bundle.project.name)} architecture export</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #17202a; background: #eef1f6; }
    * { box-sizing: border-box; }
    body { margin: 0; }
    .cover { display: grid; grid-template-rows: auto 1fr auto; width: min(1180px, calc(100% - 40px)); min-height: 650px; margin: 28px auto; padding: 46px 50px 38px; overflow: hidden; border-radius: 22px; color: white; background: radial-gradient(circle at 88% 12%, rgba(255, 255, 255, .20), transparent 29%), linear-gradient(135deg, #2f1b69 0%, #5b3fd0 55%, #7967e8 100%); box-shadow: 0 18px 48px rgba(42, 29, 100, .20); }
    .cover-brand { display: flex; align-items: center; justify-content: space-between; gap: 24px; font-size: 12px; letter-spacing: .08em; text-transform: uppercase; }
    .archicode-wordmark { display: inline-flex; align-items: center; gap: 10px; font-size: 14px; font-weight: 800; letter-spacing: .04em; text-transform: none; }
    .archicode-mark { display: inline-grid; width: 28px; height: 28px; place-items: center; border: 1px solid rgba(255, 255, 255, .42); border-radius: 8px; background: rgba(255, 255, 255, .12); font-size: 10px; letter-spacing: 0; }
    .cover-body { align-self: center; padding: 24px 0; }
    .cover-eyebrow { margin: 0 0 10px; color: #dcd5ff; font-size: 12px; font-weight: 750; letter-spacing: .14em; text-transform: uppercase; }
    .cover h1 { max-width: 920px; margin: 0; font-size: 48px; line-height: 1.05; letter-spacing: -.035em; }
    .cover-lede { max-width: 980px; margin: 18px 0 0; color: #eeeaff; font-size: 19px; line-height: 1.45; }
    .cover-panels { display: grid; grid-template-columns: minmax(0, 1.45fr) minmax(300px, .75fr); gap: 18px; margin-top: 34px; }
    .cover-panel { padding: 20px 22px; border: 1px solid rgba(255, 255, 255, .22); border-radius: 15px; background: rgba(16, 8, 54, .22); }
    .cover-panel h2 { margin: 0 0 8px; font-size: 13px; letter-spacing: .02em; }
    .cover-panel p { margin: 0; color: #e8e3ff; font-size: 13px; line-height: 1.55; }
    .cover-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; height: 100%; }
    .cover-stat { display: flex; flex-direction: column; justify-content: center; padding-left: 15px; border-left: 1px solid rgba(255, 255, 255, .24); }
    .cover-stat strong { font-size: 25px; line-height: 1; }
    .cover-stat span { margin-top: 7px; color: #dcd5ff; font-size: 10px; letter-spacing: .08em; text-transform: uppercase; }
    .cover-meta { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(180px, .8fr) minmax(150px, .6fr); gap: 22px; padding-top: 19px; border-top: 1px solid rgba(255, 255, 255, .24); }
    .cover-meta div { min-width: 0; }
    .cover-meta span { display: block; margin-bottom: 5px; color: #d2caff; font-size: 9px; letter-spacing: .1em; text-transform: uppercase; }
    .cover-meta code, .cover-meta time, .cover-meta strong { display: block; overflow-wrap: anywhere; color: white; font-family: inherit; font-size: 10px; font-weight: 600; line-height: 1.35; }
    main { width: min(1180px, calc(100% - 40px)); margin: 28px auto 60px; }
    .flow { margin: 0 0 28px; padding: 28px; break-before: page; border: 1px solid #d9dee8; border-radius: 18px; background: white; box-shadow: 0 12px 36px rgba(30, 40, 70, .08); }
    .flow-header { display: flex; align-items: baseline; justify-content: space-between; gap: 18px; margin-bottom: 18px; }
    .flow-context { margin: 0 0 6px; color: #6750d8; font-size: 10px; font-weight: 750; letter-spacing: .08em; text-transform: uppercase; }
    .flow h1 { margin: 0; font-size: 25px; }
    .flow-description { margin: 7px 0 0; color: #5c6678; }
    .flow-stats { white-space: nowrap; color: #667085; font-size: 12px; }
    .diagram { width: 100%; height: min(62vh, 620px); min-height: 380px; overflow: hidden; border: 1px solid #dfe3eb; border-radius: 13px; background: #f7f8fb; }
    .diagram svg { display: block; width: 100%; height: 100%; }
    .edge text { paint-order: stroke; stroke: #f7f8fb; stroke-width: 5px; fill: #4d5768; font-size: 13px; }
    .node text { pointer-events: none; }
    .node-title { fill: #17202a; font-size: 17px; font-weight: 700; }
    .node-description { fill: #465164; font-size: 13px; }
    .empty-flow { padding: 80px 24px; border: 1px dashed #c7ceda; border-radius: 13px; text-align: center; color: #667085; background: #f7f8fb; }
    .node-index { margin-top: 26px; columns: 2 340px; column-gap: 22px; }
    .node-index > h2 { column-span: all; margin: 0 0 14px; }
    .node-detail { display: inline-block; width: 100%; margin: 0 0 14px; padding: 15px; break-inside: avoid; border: 1px solid #e1e5ed; border-radius: 10px; }
    .node-detail h3 { margin: 0; font-size: 15px; }
    .node-detail p, .node-detail li { font-size: 12px; line-height: 1.45; }
    .node-detail ul { margin: 8px 0 0; padding-left: 18px; }
    .metadata { margin: 4px 0 8px !important; color: #667085; }
    .archicode-attribution { width: min(1180px, calc(100% - 40px)); margin: 0 auto 18px; color: #7a8495; font-size: 10px; line-height: 1; text-align: right; }
    @media print {
      @page { size: A4 landscape; margin: 10mm 10mm 15mm; }
      * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      :root, body { background: white !important; }
      .cover { width: auto; min-height: 176mm; margin: 0; padding: 12mm 13mm 10mm; break-after: page; border-radius: 0; box-shadow: none; }
      .cover h1 { font-size: 38px; }
      .cover-lede { font-size: 16px; }
      .cover-panels { margin-top: 9mm; }
      .cover-panel { padding: 5mm; }
      .cover-meta { gap: 6mm; padding-top: 5mm; }
      main { width: auto; margin: 0; }
      .flow { padding: 0; border: 0; border-radius: 0; box-shadow: none; }
      .diagram { height: 145mm; min-height: 0; }
      .node-index { break-before: page; }
      .archicode-attribution { display: none; }
    }
  </style>
</head>
<body>
  <section class="cover">
    <div class="cover-brand"><span class="archicode-wordmark"><span class="archicode-mark">AC</span>ArchiCode</span><span>Architecture graph report</span></div>
    <div class="cover-body">
      <p class="cover-eyebrow">Project architecture</p>
      <h1>${escapeHtml(bundle.project.name)}</h1>
      <p class="cover-lede">${escapeHtml(projectDescription)}</p>
      <div class="cover-panels">
        <div class="cover-panel"><h2>About this document</h2><p>This report turns the selected ArchiCode canvas graphs into a shareable architecture document. Each flow and linked detail flow is presented in its own visual diagram, followed by a node index covering responsibilities, technology, and acceptance criteria where available.</p></div>
        <div class="cover-panel cover-stats"><div class="cover-stat"><strong>${flows.length}</strong><span>flow${flows.length === 1 ? "" : "s"}</span></div><div class="cover-stat"><strong>${totalNodes}</strong><span>nodes</span></div><div class="cover-stat"><strong>${totalConnections}</strong><span>connections</span></div></div>
      </div>
    </div>
    <div class="cover-meta"><div><span>Graph version</span><code>${escapeHtml(graphVersion)}</code></div><div><span>Exported</span><time>${escapeHtml(generatedAt)}</time></div><div><span>Generated with</span><strong>ArchiCode v${escapeHtml(normalizedVersion)}</strong></div></div>
  </section>
  <main>${exportScopes.map((scope) => `<section class="flow"><div class="flow-header"><div>${scope.context ? `<p class="flow-context">${escapeHtml(scope.context)}</p>` : ""}<h1>${escapeHtml(scope.flow.name)}</h1>${scope.description ? `<p class="flow-description">${escapeHtml(scope.description)}</p>` : ""}</div><span class="flow-stats">${scope.flow.nodes.length} nodes · ${scope.flow.edges.length} connections</span></div>${flowDiagram(scope.flow)}</section>${nodeIndex(scope.flow)}`).join("")}</main>
  <footer class="archicode-attribution">Created with ArchiCode v${escapeHtml(normalizedVersion)}</footer>
</body>
</html>`;
}

export function createProjectExportPdfFooter(bundle: ProjectBundle, appVersion: string): string {
  const graphVersion = bundle.project.graphVersion ?? computeGraphVersion(bundle.flows);
  const shortGraphVersion = graphVersion.replace(/^sha256:/, "").slice(0, 12);
  return `<div style="box-sizing:border-box;width:100%;padding:0 10mm;color:#7a8495;font-family:Arial,sans-serif;font-size:8px;display:flex;align-items:center;justify-content:space-between;"><span>Created with ArchiCode v${escapeHtml(normalizedAppVersion(appVersion))}</span><span>Graph ${escapeHtml(shortGraphVersion)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
}

export async function exportProjectDocument(bundle: ProjectBundle, flowIds: string[], format: ProjectDocumentExportFormat, targetFilePath: string, appVersion: string): Promise<void> {
  const html = createProjectExportHtml(bundle, flowIds, appVersion);
  if (format === "html") {
    await writeFile(targetFilePath, html, "utf8");
    return;
  }

  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "archicode-export-"));
  const htmlPath = path.join(temporaryDirectory, "project.html");
  const printWindow = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, javascript: false }
  });
  try {
    await writeFile(htmlPath, html, "utf8");
    await printWindow.loadFile(htmlPath);
    const pdf = await printWindow.webContents.printToPDF({
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: createProjectExportPdfFooter(bundle, appVersion),
      printBackground: true,
      landscape: true,
      pageSize: "A4",
      margins: { marginType: "custom", top: 0.4, bottom: 0.58, left: 0.4, right: 0.4 },
      preferCSSPageSize: true
    });
    await writeFile(targetFilePath, pdf);
  } finally {
    if (!printWindow.isDestroyed()) printWindow.destroy();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
