import JSZip from "jszip";
import type { ProjectBriefing, ProjectBriefingSlide, ProjectBriefingVisualItem } from "../shared/projectBriefing";

// A .pptx is an Open Packaging Conventions zip of PresentationML parts. Every part below is
// written here rather than by a generator library: the deck is a single fixed layout, and
// owning the bytes is what lets us validate the package instead of patching someone's output.

const emuPerInch = 914400;
const slideWidth = 13.333;
const slideHeight = 7.5;
// XML 1.0 forbids these control characters and noncharacters outright; model text can carry them.
const illegalXmlCharacters = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

const tones: Record<ProjectBriefingVisualItem["tone"], { fill: string; line: string }> = {
  cyan: { fill: "173C46", line: "22D3EE" },
  violet: { fill: "302C49", line: "A78BFA" },
  green: { fill: "203D31", line: "4ADE80" },
  amber: { fill: "41391D", line: "FBBF24" },
  rose: { fill: "45252D", line: "FB7185" },
  neutral: { fill: "263239", line: "8F9AA2" }
};

type Box = { x: number; y: number; w: number; h: number };

type TextStyle = {
  fontFace: string;
  fontSize: number;
  color: string;
  bold?: boolean;
  align?: "l" | "ctr" | "r";
  anchor?: "t" | "ctr" | "b";
  charSpacing?: number;
  lineSpacing?: number;
  spaceAfter?: number;
  inset?: number;
  shrink?: boolean;
};

function emu(inches: number): number {
  return Math.round(inches * emuPerInch);
}

function escapeXml(value: string): string {
  return value
    .replace(illegalXmlCharacters, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

// PowerPoint expresses opacity as an alpha percentage in thousandths.
function alpha(transparency: number): string {
  return `<a:alpha val="${Math.round((100 - transparency) * 1000)}"/>`;
}

function solidFill(color: string, transparency = 0): string {
  return transparency > 0
    ? `<a:solidFill><a:srgbClr val="${color}">${alpha(transparency)}</a:srgbClr></a:solidFill>`
    : `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`;
}

function transform(box: Box): string {
  return `<a:xfrm><a:off x="${emu(box.x)}" y="${emu(box.y)}"/><a:ext cx="${emu(box.w)}" cy="${emu(box.h)}"/></a:xfrm>`;
}

// CT_TextCharacterProperties fixes the order of its children: fill, then the typeface list.
function runProperties(style: TextStyle): string {
  const attributes = [
    'lang="en-US"',
    `sz="${Math.round(style.fontSize * 100)}"`,
    style.bold ? 'b="1"' : "",
    style.charSpacing ? `spc="${Math.round(style.charSpacing * 100)}"` : "",
    'dirty="0"'
  ].filter(Boolean).join(" ");
  return `<a:rPr ${attributes}>${solidFill(style.color)}`
    + `<a:latin typeface="${escapeXml(style.fontFace)}"/>`
    + `<a:cs typeface="${escapeXml(style.fontFace)}"/></a:rPr>`;
}

// CT_TextParagraphProperties likewise: line spacing, then space-after, then bullet.
function paragraphProperties(style: TextStyle): string {
  const spacing = [
    style.lineSpacing ? `<a:lnSpc><a:spcPct val="${style.lineSpacing * 1000}"/></a:lnSpc>` : "",
    style.spaceAfter ? `<a:spcAft><a:spcPts val="${style.spaceAfter * 100}"/></a:spcAft>` : ""
  ].join("");
  return `<a:pPr${style.align ? ` algn="${style.align}"` : ""} marL="0" indent="0">${spacing}<a:buNone/></a:pPr>`;
}

function textBody(text: string, style: TextStyle): string {
  const inset = emu(style.inset ?? 0);
  const bodyProperties = `<a:bodyPr wrap="square" lIns="${inset}" tIns="${inset}" rIns="${inset}" bIns="${inset}"`
    + ` rtlCol="0" anchor="${style.anchor ?? "t"}">${style.shrink ? "<a:normAutofit/>" : ""}</a:bodyPr>`;
  const paragraphs = text.split("\n").map((line) => line.length === 0
    ? `<a:p>${paragraphProperties(style)}<a:endParaRPr lang="en-US" sz="${Math.round(style.fontSize * 100)}" dirty="0"/></a:p>`
    : `<a:p>${paragraphProperties(style)}<a:r>${runProperties(style)}<a:t>${escapeXml(line)}</a:t></a:r></a:p>`);
  return `<p:txBody>${bodyProperties}<a:lstStyle/>${paragraphs.join("")}</p:txBody>`;
}

const emptyTextBody = '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody>';

function nonVisualProperties(id: number, name: string): string {
  return `<p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`;
}

// CT_ShapeProperties order: transform, geometry, fill, line, effects.
function shape(id: number, name: string, box: Box, geometry: string, fill: string, line: string, effects = "", body = emptyTextBody): string {
  return `<p:sp>${nonVisualProperties(id, name)}<p:spPr>${transform(box)}${geometry}${fill}${line}${effects}</p:spPr>${body}</p:sp>`;
}

function textShape(id: number, box: Box, text: string, style: TextStyle): string {
  return shape(id, `Text ${id}`, box, '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>', "<a:noFill/>", "", "", textBody(text, style));
}

function itemPositions(count: number): Box[] {
  const columns = Math.min(count, count <= 4 ? count : Math.ceil(count / 2));
  const rows = Math.ceil(count / columns);
  const frame = { x: 0.55, y: 2.25, w: 7.2, h: 3.65 };
  const gapX = 0.18;
  const gapY = 0.18;
  const width = (frame.w - gapX * (columns - 1)) / columns;
  const height = Math.min(1.65, (frame.h - gapY * (rows - 1)) / rows);
  const usedHeight = height * rows + gapY * (rows - 1);
  const startY = frame.y + (frame.h - usedHeight) / 2;
  return Array.from({ length: count }, (_, index) => ({
    x: frame.x + (index % columns) * (width + gapX),
    y: startY + Math.floor(index / columns) * (height + gapY),
    w: width,
    h: height
  }));
}

function slidePart(briefing: ProjectBriefing, briefingSlide: ProjectBriefingSlide, slideIndex: number): string {
  const shapes: string[] = [];
  let id = 1;
  const nextId = (): number => (id += 1);

  shapes.push(shape(nextId(), "Glow 1", { x: 0, y: 0, w: 3.85, h: 3.15 },
    '<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>', solidFill("14333B", 38), "<a:ln><a:noFill/></a:ln>"));
  shapes.push(shape(nextId(), "Glow 2", { x: 10.58, y: 5.08, w: 2.75, h: 2.42 },
    '<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>', solidFill("2D2744", 36), "<a:ln><a:noFill/></a:ln>"));

  shapes.push(textShape(nextId(), { x: 0.58, y: 0.35, w: 5.8, h: 0.22 }, briefingSlide.kicker.toUpperCase(),
    { fontFace: "Aptos", fontSize: 10, color: "83DBEA", bold: true, charSpacing: 1.2, anchor: "ctr" }));
  shapes.push(textShape(nextId(), { x: 11.75, y: 0.35, w: 0.95, h: 0.22 }, `${slideIndex + 1} / ${briefing.slides.length}`,
    { fontFace: "Aptos", fontSize: 10, color: "96A3AA", align: "r", anchor: "ctr" }));
  shapes.push(textShape(nextId(), { x: 0.58, y: 0.7, w: 7.05, h: 1.05 }, briefingSlide.title,
    { fontFace: "Aptos Display", fontSize: 35, color: "F4F7F8", bold: true, anchor: "ctr", shrink: true }));
  shapes.push(textShape(nextId(), { x: 8.25, y: 1.25, w: 4.42, h: 2.25 }, briefingSlide.body,
    { fontFace: "Aptos", fontSize: 20, color: "B9C3C9", inset: 0.02, lineSpacing: 105, spaceAfter: 8, shrink: true }));

  const positions = itemPositions(briefingSlide.visual.items.length);
  const positionsById = new Map(briefingSlide.visual.items.map((item, index) => [item.id, positions[index]]));
  for (const connection of briefingSlide.visual.connections) {
    const from = positionsById.get(connection.from);
    const to = positionsById.get(connection.to);
    if (!from || !to) continue;
    const startX = from.x + from.w / 2;
    const startY = from.y + from.h / 2;
    const endX = to.x + to.w / 2;
    const endY = to.y + to.h / 2;
    // A negative extent is invalid, so mirror the shape instead of inverting the box.
    const flipH = endX < startX;
    const flipV = endY < startY;
    const box = { x: Math.min(startX, endX), y: Math.min(startY, endY), w: Math.abs(endX - startX), h: Math.abs(endY - startY) };
    const mirror = `${flipH ? ' flipH="1"' : ""}${flipV ? ' flipV="1"' : ""}`;
    shapes.push(`<p:sp>${nonVisualProperties(nextId(), `Connector ${connection.from}-${connection.to}`)}<p:spPr>`
      + `<a:xfrm${mirror}><a:off x="${emu(box.x)}" y="${emu(box.y)}"/><a:ext cx="${emu(box.w)}" cy="${emu(box.h)}"/></a:xfrm>`
      + '<a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:noFill/>'
      + `<a:ln w="20320">${solidFill("5C9EAA", 18)}<a:prstDash val="solid"/><a:tailEnd type="triangle"/></a:ln>`
      + `</p:spPr>${emptyTextBody}</p:sp>`);
  }

  for (const [itemIndex, item] of briefingSlide.visual.items.entries()) {
    const position = positions[itemIndex];
    const tone = tones[item.tone];
    shapes.push(shape(nextId(), `Card ${itemIndex + 1}`, position,
      '<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 4848"/></a:avLst></a:prstGeom>',
      solidFill(tone.fill, 4),
      `<a:ln w="15240">${solidFill(tone.line, 12)}<a:prstDash val="solid"/></a:ln>`,
      '<a:effectLst><a:outerShdw blurRad="25400" dist="12700" dir="2700000" algn="bl" rotWithShape="0">'
        + `<a:srgbClr val="000000">${alpha(82)}</a:srgbClr></a:outerShdw></a:effectLst>`));
    shapes.push(textShape(nextId(), { x: position.x + 0.15, y: position.y + 0.14, w: position.w - 0.3, h: 0.17 },
      item.kind.toUpperCase(), { fontFace: "Aptos", fontSize: 8, color: tone.line, bold: true, charSpacing: 0.8, anchor: "ctr" }));
    shapes.push(textShape(nextId(), { x: position.x + 0.15, y: position.y + 0.42, w: position.w - 0.3, h: 0.46 },
      item.label, { fontFace: "Aptos Display", fontSize: 17, color: "F4F7F8", bold: true, anchor: "ctr", shrink: true }));
    if (item.detail) {
      shapes.push(textShape(nextId(), { x: position.x + 0.15, y: position.y + 0.95, w: position.w - 0.3, h: Math.max(0.28, position.h - 1.08) },
        item.detail, { fontFace: "Aptos", fontSize: 10, color: "B9C3C9", shrink: true }));
    }
  }

  shapes.push(shape(nextId(), "Evidence rule", { x: 8.25, y: 4.06, w: 4.42, h: 0 },
    '<a:prstGeom prst="line"><a:avLst/></a:prstGeom>', "<a:noFill/>",
    `<a:ln w="12700">${solidFill("34434B")}<a:prstDash val="solid"/></a:ln>`));
  shapes.push(textShape(nextId(), { x: 8.25, y: 4.23, w: 1.2, h: 0.18 }, "EVIDENCE",
    { fontFace: "Aptos", fontSize: 9, color: "83DBEA", bold: true, charSpacing: 1, anchor: "ctr" }));
  const evidenceText = briefingSlide.evidence.slice(0, 3).map((item) => `• ${item.label}: ${item.excerpt}`).join("\n");
  shapes.push(textShape(nextId(), { x: 8.25, y: 4.55, w: 4.42, h: 1.35 }, evidenceText,
    { fontFace: "Aptos", fontSize: 10, color: "96A3AA", shrink: true }));
  shapes.push(textShape(nextId(), { x: 0.58, y: 7.08, w: 5.2, h: 0.16 }, briefing.title,
    { fontFace: "Aptos", fontSize: 8, color: "69777E" }));
  shapes.push(textShape(nextId(), { x: 10.5, y: 7.08, w: 2.17, h: 0.16 }, "Generated by ArchiCode",
    { fontFace: "Aptos", fontSize: 8, color: "69777E", align: "r" }));

  return xmlDeclaration
    + '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    + `<p:cSld><p:bg><p:bgPr>${solidFill("0D1519")}<a:effectLst/></p:bgPr></p:bg>`
    + `<p:spTree>${groupShapeHeader}${shapes.join("")}</p:spTree></p:cSld>`
    + "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>";
}

function notesSlidePart(briefingSlide: ProjectBriefingSlide, slideIndex: number): string {
  const notes = [
    briefingSlide.narration,
    "",
    "[Sources]",
    ...briefingSlide.evidence.map((item) => `- ${item.reference} — ${item.label}: ${item.excerpt}`),
    "[/Sources]"
  ].join("\n");
  const paragraphs = notes.split("\n").map((line) => line.length === 0
    ? '<a:p><a:endParaRPr lang="en-US" dirty="0"/></a:p>'
    : `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${escapeXml(line)}</a:t></a:r></a:p>`);
  return xmlDeclaration
    + '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    + `<p:cSld><p:spTree>${groupShapeHeader}`
    + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/>'
    + '<p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr>'
    + '<p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>'
    + '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/>'
    + '<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>'
    + '<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>'
    + `<p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs.join("")}</p:txBody></p:sp>`
    + '<p:sp><p:nvSpPr><p:cNvPr id="4" name="Slide Number Placeholder 3"/>'
    + '<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>'
    + '<p:nvPr><p:ph type="sldNum" sz="quarter" idx="10"/></p:nvPr></p:nvSpPr><p:spPr/>'
    + `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:fld id="{B7E5A9C1-4F2D-4A8B-9C3E-${String(slideIndex + 1).padStart(12, "0")}}" type="slidenum">`
    + `<a:rPr lang="en-US"/><a:t>${slideIndex + 1}</a:t></a:fld><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp>`
    + "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>";
}

const xmlDeclaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const groupShapeHeader = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
  + '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const colorMap = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2"'
  + ' accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"';

// CT_StyleMatrix requires exactly three entries in each of its four lists.
function themePart(name: string): string {
  const phFill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const phLine = '<a:ln w="6350" cap="flat" cmpd="sng" algn="ctr">'
    + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>';
  return xmlDeclaration
    + `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${escapeXml(name)}">`
    + "<a:themeElements>"
    + '<a:clrScheme name="ArchiCode">'
    + '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>'
    + '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>'
    + '<a:dk2><a:srgbClr val="0D1519"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>'
    + '<a:accent1><a:srgbClr val="22D3EE"/></a:accent1><a:accent2><a:srgbClr val="A78BFA"/></a:accent2>'
    + '<a:accent3><a:srgbClr val="4ADE80"/></a:accent3><a:accent4><a:srgbClr val="FBBF24"/></a:accent4>'
    + '<a:accent5><a:srgbClr val="FB7185"/></a:accent5><a:accent6><a:srgbClr val="8F9AA2"/></a:accent6>'
    + '<a:hlink><a:srgbClr val="83DBEA"/></a:hlink><a:folHlink><a:srgbClr val="A78BFA"/></a:folHlink>'
    + "</a:clrScheme>"
    + '<a:fontScheme name="ArchiCode">'
    + '<a:majorFont><a:latin typeface="Aptos Display"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>'
    + '<a:minorFont><a:latin typeface="Aptos"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>'
    + "</a:fontScheme>"
    + '<a:fmtScheme name="ArchiCode">'
    + `<a:fillStyleLst>${phFill.repeat(3)}</a:fillStyleLst>`
    + `<a:lnStyleLst>${phLine.repeat(3)}</a:lnStyleLst>`
    + `<a:effectStyleLst>${"<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3)}</a:effectStyleLst>`
    + `<a:bgFillStyleLst>${phFill.repeat(3)}</a:bgFillStyleLst>`
    + "</a:fmtScheme></a:themeElements></a:theme>";
}

function relationships(entries: Array<{ id: string; type: string; target: string }>): string {
  const items = entries.map((entry) =>
    `<Relationship Id="${entry.id}" Type="http://schemas.openxmlformats.org/${entry.type}" Target="${entry.target}"/>`);
  return `${xmlDeclaration}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join("")}</Relationships>`;
}

export async function buildProjectBriefingPptx(briefing: ProjectBriefing): Promise<Buffer> {
  const slideCount = briefing.slides.length;
  const slideIndices = Array.from({ length: slideCount }, (_, index) => index + 1);
  const parts = new Map<string, string>();

  // Slide relationship ids start after the slide master (rId1) and notes master (rId2).
  const slideRelId = (number: number): string => `rId${number + 2}`;
  const trailingRelId = (offset: number): string => `rId${slideCount + 2 + offset}`;

  parts.set("[Content_Types].xml", `${xmlDeclaration}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
    + '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>'
    + '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>'
    + '<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>'
    + slideIndices.map((number) =>
      `<Override PartName="/ppt/slides/slide${number}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join("")
    + slideIndices.map((number) =>
      `<Override PartName="/ppt/notesSlides/notesSlide${number}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`).join("")
    + '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>'
    + '<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>'
    + '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>'
    + '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
    + '<Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    + '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
    + "</Types>");

  parts.set("_rels/.rels", relationships([
    { id: "rId1", type: "officeDocument/2006/relationships/officeDocument", target: "ppt/presentation.xml" },
    { id: "rId2", type: "package/2006/relationships/metadata/core-properties", target: "docProps/core.xml" },
    { id: "rId3", type: "officeDocument/2006/relationships/extended-properties", target: "docProps/app.xml" }
  ]));

  parts.set("docProps/core.xml", `${xmlDeclaration}<cp:coreProperties`
    + ' xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"'
    + ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"'
    + ' xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + `<dc:title>${escapeXml(briefing.title)}</dc:title>`
    + `<dc:subject>${escapeXml(briefing.subtitle)}</dc:subject>`
    + "<dc:creator>ArchiCode</dc:creator><cp:lastModifiedBy>ArchiCode</cp:lastModifiedBy><cp:revision>1</cp:revision>"
    + `<dcterms:created xsi:type="dcterms:W3CDTF">${briefing.generatedAt}</dcterms:created>`
    + `<dcterms:modified xsi:type="dcterms:W3CDTF">${briefing.generatedAt}</dcterms:modified>`
    + "</cp:coreProperties>");

  // HeadingPairs must agree with the entry count in TitlesOfParts or PowerPoint rewrites both.
  parts.set("docProps/app.xml", `${xmlDeclaration}<Properties`
    + ' xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"'
    + ' xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
    + "<Application>ArchiCode</Application><PresentationFormat>Widescreen</PresentationFormat>"
    + `<Slides>${slideCount}</Slides><Notes>${slideCount}</Notes><HiddenSlides>0</HiddenSlides><MMClips>0</MMClips>`
    + "<ScaleCrop>false</ScaleCrop>"
    + '<HeadingPairs><vt:vector size="2" baseType="variant">'
    + "<vt:variant><vt:lpstr>Slide Titles</vt:lpstr></vt:variant>"
    + `<vt:variant><vt:i4>${slideCount}</vt:i4></vt:variant></vt:vector></HeadingPairs>`
    + `<TitlesOfParts><vt:vector size="${slideCount}" baseType="lpstr">`
    + briefing.slides.map((slide) => `<vt:lpstr>${escapeXml(slide.title)}</vt:lpstr>`).join("")
    + "</vt:vector></TitlesOfParts>"
    + "<Company>ArchiCode</Company><LinksUpToDate>false</LinksUpToDate><SharedDoc>false</SharedDoc>"
    + "<HyperlinksChanged>false</HyperlinksChanged><AppVersion>16.0000</AppVersion></Properties>");

  // CT_Presentation fixes this order: masters, then the slide list, then the sizes.
  parts.set("ppt/presentation.xml", `${xmlDeclaration}<p:presentation`
    + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" saveSubsetFonts="1" autoCompressPictures="0">'
    + '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
    + '<p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst>'
    + `<p:sldIdLst>${slideIndices.map((number) =>
      `<p:sldId id="${255 + number}" r:id="${slideRelId(number)}"/>`).join("")}</p:sldIdLst>`
    + `<p:sldSz cx="${emu(slideWidth)}" cy="${emu(slideHeight)}"/>`
    + `<p:notesSz cx="${emu(slideHeight)}" cy="${emu(slideWidth)}"/>`
    + "</p:presentation>");

  parts.set("ppt/_rels/presentation.xml.rels", relationships([
    { id: "rId1", type: "officeDocument/2006/relationships/slideMaster", target: "slideMasters/slideMaster1.xml" },
    { id: "rId2", type: "officeDocument/2006/relationships/notesMaster", target: "notesMasters/notesMaster1.xml" },
    ...slideIndices.map((number) => ({
      id: slideRelId(number),
      type: "officeDocument/2006/relationships/slide",
      target: `slides/slide${number}.xml`
    })),
    { id: trailingRelId(1), type: "officeDocument/2006/relationships/presProps", target: "presProps.xml" },
    { id: trailingRelId(2), type: "officeDocument/2006/relationships/viewProps", target: "viewProps.xml" },
    { id: trailingRelId(3), type: "officeDocument/2006/relationships/theme", target: "theme/theme1.xml" },
    { id: trailingRelId(4), type: "officeDocument/2006/relationships/tableStyles", target: "tableStyles.xml" }
  ]));

  parts.set("ppt/presProps.xml", `${xmlDeclaration}<p:presentationPr`
    + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>');
  parts.set("ppt/viewProps.xml", `${xmlDeclaration}<p:viewPr`
    + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>');
  parts.set("ppt/tableStyles.xml", `${xmlDeclaration}<a:tblStyleLst`
    + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    + ' def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>');

  parts.set("ppt/theme/theme1.xml", themePart("ArchiCode"));
  parts.set("ppt/theme/theme2.xml", themePart("ArchiCode Notes"));

  parts.set("ppt/slideMasters/slideMaster1.xml", `${xmlDeclaration}<p:sldMaster`
    + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    + `<p:cSld><p:bg><p:bgPr>${solidFill("0D1519")}<a:effectLst/></p:bgPr></p:bg>`
    + `<p:spTree>${groupShapeHeader}</p:spTree></p:cSld>`
    + `<p:clrMap ${colorMap}/>`
    + '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>'
    + "</p:sldMaster>");
  parts.set("ppt/slideMasters/_rels/slideMaster1.xml.rels", relationships([
    { id: "rId1", type: "officeDocument/2006/relationships/slideLayout", target: "../slideLayouts/slideLayout1.xml" },
    { id: "rId2", type: "officeDocument/2006/relationships/theme", target: "../theme/theme1.xml" }
  ]));

  parts.set("ppt/slideLayouts/slideLayout1.xml", `${xmlDeclaration}<p:sldLayout`
    + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">'
    + '<p:cSld name="Blank">'
    + `<p:spTree>${groupShapeHeader}</p:spTree></p:cSld>`
    + "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>");
  parts.set("ppt/slideLayouts/_rels/slideLayout1.xml.rels", relationships([
    { id: "rId1", type: "officeDocument/2006/relationships/slideMaster", target: "../slideMasters/slideMaster1.xml" }
  ]));

  parts.set("ppt/notesMasters/notesMaster1.xml", `${xmlDeclaration}<p:notesMaster`
    + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    + '<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>'
    + `<p:spTree>${groupShapeHeader}</p:spTree></p:cSld>`
    + `<p:clrMap ${colorMap}/></p:notesMaster>`);
  parts.set("ppt/notesMasters/_rels/notesMaster1.xml.rels", relationships([
    { id: "rId1", type: "officeDocument/2006/relationships/theme", target: "../theme/theme2.xml" }
  ]));

  for (const [slideIndex, briefingSlide] of briefing.slides.entries()) {
    const number = slideIndex + 1;
    parts.set(`ppt/slides/slide${number}.xml`, slidePart(briefing, briefingSlide, slideIndex));
    parts.set(`ppt/slides/_rels/slide${number}.xml.rels`, relationships([
      { id: "rId1", type: "officeDocument/2006/relationships/slideLayout", target: "../slideLayouts/slideLayout1.xml" },
      { id: "rId2", type: "officeDocument/2006/relationships/notesSlide", target: `../notesSlides/notesSlide${number}.xml` }
    ]));
    parts.set(`ppt/notesSlides/notesSlide${number}.xml`, notesSlidePart(briefingSlide, slideIndex));
    parts.set(`ppt/notesSlides/_rels/notesSlide${number}.xml.rels`, relationships([
      { id: "rId1", type: "officeDocument/2006/relationships/notesMaster", target: "../notesMasters/notesMaster1.xml" },
      { id: "rId2", type: "officeDocument/2006/relationships/slide", target: `../slides/slide${number}.xml` }
    ]));
  }

  // PowerPoint stores the manifest first, then the package relationships, and never stores
  // folder entries. Match that layout exactly.
  const leading = ["[Content_Types].xml", "_rels/.rels"];
  const orderedNames = [
    ...leading,
    ...[...parts.keys()].filter((partName) => !leading.includes(partName)).sort()
  ];
  const archive = new JSZip();
  for (const partName of orderedNames) {
    archive.file(partName, parts.get(partName)!, { createFolders: false });
  }
  return archive.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
}
