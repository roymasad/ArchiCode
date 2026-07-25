import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BrowserWindow } from "electron";
import JSZip from "jszip";
import type { ProjectBriefing } from "../shared/projectBriefing";
import { buildProjectBriefingPptx } from "./projectBriefingPptx";

export type ProjectBriefingExportFormat = "pdf" | "pptx";

const contentTypeOverridePattern = /<Override\b[^>]*\bPartName="\/([^"]+)"[^>]*\/>/g;
const notesMasterIdListPattern = /<p:notesMasterIdLst>[\s\S]*?<\/p:notesMasterIdLst>/;
const slideIdListPattern = /<p:sldIdLst[\s/>]/;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function briefingExportHtml(briefing: ProjectBriefing): string {
  const slides = briefing.slides.map((slide, slideIndex) => {
    const connections = slide.visual.connections.map((connection) => {
      const from = slide.visual.items.find((item) => item.id === connection.from)?.label ?? connection.from;
      const to = slide.visual.items.find((item) => item.id === connection.to)?.label ?? connection.to;
      return `<span>${escapeHtml(from)} <b>→</b> ${connection.label ? `<em>${escapeHtml(connection.label)}</em> ` : ""}${escapeHtml(to)}</span>`;
    }).join("");
    const items = slide.visual.items.map((item) => `
      <article class="visual-item tone-${item.tone}">
        <small>${escapeHtml(item.kind)}</small>
        <h3>${escapeHtml(item.label)}</h3>
        ${item.detail ? `<p>${escapeHtml(item.detail)}</p>` : ""}
      </article>
    `).join("");
    const evidence = slide.evidence.map((item) => `
      <li><strong>${escapeHtml(item.label)}</strong> — ${escapeHtml(item.excerpt)} <code>${escapeHtml(item.reference)}</code></li>
    `).join("");
    return `
      <section class="slide">
        <header>
          <div><span>${escapeHtml(slide.kicker)}</span><small>${slideIndex + 1} / ${briefing.slides.length}</small></div>
          <h1>${escapeHtml(slide.title)}</h1>
          <p>${escapeHtml(slide.body)}</p>
        </header>
        <main>
          <div class="visual visual-${slide.visual.kind}">${items}</div>
          ${connections ? `<div class="connections">${connections}</div>` : ""}
        </main>
        <footer>
          <b>Evidence</b>
          <ul>${evidence}</ul>
        </footer>
      </section>
    `;
  }).join("");
  return `<!doctype html>
  <html><head><meta charset="utf-8"><title>${escapeHtml(briefing.title)}</title>
  <style>
    @page { size: 13.333in 7.5in; margin: 0; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: #0d1519; color: #f4f7f8; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .slide { position: relative; display: grid; grid-template-rows: auto 1fr auto; gap: 22px; width: 13.333in; height: 7.5in; overflow: hidden; padding: .46in .58in .34in; page-break-after: always; background: radial-gradient(circle at 12% 10%, #14333b, transparent 38%), radial-gradient(circle at 90% 82%, #2d2744, transparent 34%), #0d1519; }
    .slide:last-child { page-break-after: auto; }
    header > div { display: flex; justify-content: space-between; color: #83dbea; font-size: 12px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; }
    header h1 { max-width: 10.8in; margin: 11px 0 6px; font-size: 34px; line-height: 1.05; letter-spacing: -.035em; }
    header > p { max-width: 10.5in; margin: 0; color: #b9c3c9; font-size: 16px; line-height: 1.45; }
    main { display: grid; align-content: center; gap: 14px; min-height: 0; }
    .visual { display: flex; flex-wrap: wrap; gap: 16px; align-items: stretch; justify-content: center; }
    .visual-item { width: 2.35in; min-height: 1.35in; padding: 16px; border: 1.5px solid #516069; border-radius: 18px; background: #172126; }
    .visual-item small { color: #8f9aa2; font-size: 9px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; }
    .visual-item h3 { margin: 9px 0 5px; font-size: 18px; line-height: 1.1; }
    .visual-item p { margin: 0; color: #b9c3c9; font-size: 11px; line-height: 1.35; }
    .tone-cyan { border-color: #22d3ee; background: #173c46; } .tone-violet { border-color: #a78bfa; background: #302c49; }
    .tone-green { border-color: #4ade80; background: #203d31; } .tone-amber { border-color: #fbbf24; background: #41391d; }
    .tone-rose { border-color: #fb7185; background: #45252d; }
    .connections { display: flex; flex-wrap: wrap; gap: 7px; justify-content: center; }
    .connections span { padding: 5px 9px; border: 1px solid #34434b; border-radius: 99px; color: #b9c3c9; background: #111b20; font-size: 9px; }
    .connections b, .connections em { color: #83dbea; font-style: normal; }
    footer { padding-top: 8px; border-top: 1px solid #34434b; color: #96a3aa; font-size: 8px; }
    footer > b { color: #83dbea; text-transform: uppercase; letter-spacing: .08em; }
    footer ul { display: flex; gap: 14px; margin: 5px 0 0; padding: 0; list-style: none; }
    footer li { flex: 1; line-height: 1.28; } footer code { display: block; margin-top: 2px; color: #69777e; font-size: 7px; }
  </style></head><body>${slides}</body></html>`;
}

async function exportPdf(briefing: ProjectBriefing, targetFilePath: string): Promise<void> {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "archicode-briefing-export-"));
  const htmlPath = path.join(temporaryDirectory, "briefing.html");
  const printWindow = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, javascript: false }
  });
  try {
    await writeFile(htmlPath, briefingExportHtml(briefing), "utf8");
    await printWindow.loadFile(htmlPath);
    const pdf = await printWindow.webContents.printToPDF({
      printBackground: true,
      landscape: true,
      preferCSSPageSize: true
    });
    await writeFile(targetFilePath, pdf);
  } finally {
    if (!printWindow.isDestroyed()) printWindow.destroy();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function exportPptx(briefing: ProjectBriefing, targetFilePath: string): Promise<void> {
  await writeFile(targetFilePath, await buildProjectBriefingPptx(briefing));
}

async function validatePptxPackage(targetFilePath: string): Promise<void> {
  const archive = await JSZip.loadAsync(await readFile(targetFilePath));
  const requiredParts = [
    "[Content_Types].xml",
    "_rels/.rels",
    "ppt/presentation.xml",
    "ppt/_rels/presentation.xml.rels"
  ];
  const missingRequiredParts = requiredParts.filter((part) => !archive.file(part));
  if (missingRequiredParts.length > 0) {
    throw new Error(`The generated PowerPoint package is missing required parts: ${missingRequiredParts.join(", ")}.`);
  }

  const contentTypes = await archive.file("[Content_Types].xml")!.async("text");
  const declaredParts = Array.from(contentTypes.matchAll(contentTypeOverridePattern), (match) => match[1]);
  const danglingParts = declaredParts.filter((part) => !archive.file(part));
  if (danglingParts.length > 0) {
    throw new Error(`The generated PowerPoint package references missing parts: ${danglingParts.join(", ")}.`);
  }

  const presentation = await archive.file("ppt/presentation.xml")!.async("text");
  const notesMasterIdListIndex = presentation.search(notesMasterIdListPattern);
  const slideIdListIndex = presentation.search(slideIdListPattern);
  if (notesMasterIdListIndex >= 0 && slideIdListIndex >= 0 && notesMasterIdListIndex > slideIdListIndex) {
    throw new Error("The generated PowerPoint presentation part lists the notes master after the slides, which Microsoft PowerPoint rejects.");
  }

  // The container layout matters as much as the XML: PowerPoint expects the manifest first
  // and never stores folder entries.
  const entryNames = Object.keys(archive.files);
  const folderEntries = entryNames.filter((name) => archive.files[name].dir);
  if (folderEntries.length > 0) {
    throw new Error(`The generated PowerPoint package stores folder entries: ${folderEntries.join(", ")}.`);
  }
  if (entryNames[0] !== "[Content_Types].xml") {
    throw new Error(`The generated PowerPoint package starts with ${entryNames[0]} instead of its content-type manifest.`);
  }
}

async function validateExport(targetFilePath: string, format: ProjectBriefingExportFormat): Promise<void> {
  const file = await stat(targetFilePath);
  if (file.size < 2_000) throw new Error(`The generated ${format.toUpperCase()} file is unexpectedly small.`);
  const prefix = (await readFile(targetFilePath)).subarray(0, 4);
  if (format === "pdf" && prefix.toString("ascii") !== "%PDF") throw new Error("The generated file is not a valid PDF.");
  if (format === "pptx") {
    if (prefix.subarray(0, 2).toString("ascii") !== "PK") throw new Error("The generated file is not a valid PowerPoint package.");
    await validatePptxPackage(targetFilePath);
  }
}

export async function exportProjectBriefing(
  briefing: ProjectBriefing,
  format: ProjectBriefingExportFormat,
  targetFilePath: string
): Promise<void> {
  if (format === "pdf") await exportPdf(briefing, targetFilePath);
  else await exportPptx(briefing, targetFilePath);
  await validateExport(targetFilePath, format);
}

export { briefingExportHtml };
