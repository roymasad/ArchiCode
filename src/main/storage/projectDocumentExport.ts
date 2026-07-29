import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BrowserWindow } from "electron";
import type { ArchicodeNode, Flow, FlowEdge, ProjectBundle } from "../../shared/schema";
import { compareTopLevelFlows } from "../../shared/graph";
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

function svgText(lines: string[], x: number, y: number, options?: { className?: string; lineHeight?: number; fill?: string; textAnchor?: "start" | "middle" | "end" }): string {
  const lineHeight = options?.lineHeight ?? 19;
  return `<text class="${options?.className ?? ""}" x="${x}" y="${y}"${options?.fill ? ` style="fill:${options.fill}"` : ""}${options?.textAnchor ? ` text-anchor="${options.textAnchor}"` : ""}>${lines.map((line, index) =>
    `<tspan x="${x}" dy="${index ? lineHeight : 0}">${escapeHtml(line)}</tspan>`
  ).join("")}</text>`;
}

type Point = { x: number; y: number };
type HandleSide = "top" | "right" | "bottom" | "left";
type EdgePathStyle = "current" | "curved";

const HANDLE_SIDES = new Set<HandleSide>(["top", "right", "bottom", "left"]);

function nodeSize(node: ArchicodeNode): { width: number; height: number } {
  return node.size ?? { width: DEFAULT_NODE_WIDTH, height: DEFAULT_NODE_HEIGHT };
}

function handleSide(value: string | undefined): HandleSide | null {
  return value && HANDLE_SIDES.has(value as HandleSide) ? value as HandleSide : null;
}

function inferEdgeHandleSides(source: ArchicodeNode, target: ArchicodeNode, edge: FlowEdge): { source: HandleSide; target: HandleSide } {
  const explicitSource = handleSide(edge.sourceHandle);
  const explicitTarget = handleSide(edge.targetHandle);
  const deltaX = target.position.x - source.position.x;
  const deltaY = target.position.y - source.position.y;
  if (Math.abs(deltaX) >= Math.abs(deltaY)) {
    return {
      source: explicitSource ?? (deltaX >= 0 ? "right" : "left"),
      target: explicitTarget ?? (deltaX >= 0 ? "left" : "right")
    };
  }
  return {
    source: explicitSource ?? (deltaY >= 0 ? "bottom" : "top"),
    target: explicitTarget ?? (deltaY >= 0 ? "top" : "bottom")
  };
}

function endpointFor(node: ArchicodeNode, side: HandleSide, offset = 0): Point {
  const size = nodeSize(node);
  if (side === "top") return { x: node.position.x + size.width / 2 + offset, y: node.position.y };
  if (side === "bottom") return { x: node.position.x + size.width / 2 + offset, y: node.position.y + size.height };
  if (side === "left") return { x: node.position.x, y: node.position.y + size.height / 2 + offset };
  return { x: node.position.x + size.width, y: node.position.y + size.height / 2 + offset };
}

function moveOutward(point: Point, side: HandleSide, amount: number): Point {
  if (side === "top") return { x: point.x, y: point.y - amount };
  if (side === "bottom") return { x: point.x, y: point.y + amount };
  if (side === "left") return { x: point.x - amount, y: point.y };
  return { x: point.x + amount, y: point.y };
}

function collapseRoutePoints(points: Point[]): Point[] {
  const deduplicated = points.filter((point, index) => !index || point.x !== points[index - 1].x || point.y !== points[index - 1].y);
  return deduplicated.filter((point, index) => {
    if (!index || index === deduplicated.length - 1) return true;
    const previous = deduplicated[index - 1];
    const next = deduplicated[index + 1];
    return !((previous.x === point.x && point.x === next.x) || (previous.y === point.y && point.y === next.y));
  });
}

function pointAlongRoute(points: Point[]): Point {
  const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index].x, point.y - points[index].y));
  const total = lengths.reduce((sum, length) => sum + length, 0);
  let remaining = total / 2;
  for (let index = 0; index < lengths.length; index += 1) {
    const length = lengths[index];
    if (remaining <= length || index === lengths.length - 1) {
      const start = points[index];
      const end = points[index + 1];
      const ratio = length ? remaining / length : 0;
      return { x: start.x + (end.x - start.x) * ratio, y: start.y + (end.y - start.y) * ratio };
    }
    remaining -= length;
  }
  return points[0];
}

function roundedOrthogonalPath(points: Point[], radius = 18): string {
  if (points.length < 2) return "";
  let pathData = `M ${points[0].x} ${points[0].y}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1];
    const corner = points[index];
    const next = points[index + 1];
    const beforeLength = Math.hypot(corner.x - previous.x, corner.y - previous.y);
    const afterLength = Math.hypot(next.x - corner.x, next.y - corner.y);
    const cornerRadius = Math.min(radius, beforeLength / 2, afterLength / 2);
    const before = {
      x: corner.x + (previous.x - corner.x) * (cornerRadius / beforeLength),
      y: corner.y + (previous.y - corner.y) * (cornerRadius / beforeLength)
    };
    const after = {
      x: corner.x + (next.x - corner.x) * (cornerRadius / afterLength),
      y: corner.y + (next.y - corner.y) * (cornerRadius / afterLength)
    };
    pathData += ` L ${before.x} ${before.y} Q ${corner.x} ${corner.y} ${after.x} ${after.y}`;
  }
  const last = points[points.length - 1];
  return `${pathData} L ${last.x} ${last.y}`;
}

function orthogonalRoute(source: Point, target: Point, sourceSide: HandleSide, targetSide: HandleSide): Point[] {
  const sourceStub = moveOutward(source, sourceSide, 22);
  const targetStub = moveOutward(target, targetSide, 22);
  const sourceHorizontal = sourceSide === "left" || sourceSide === "right";
  const targetHorizontal = targetSide === "left" || targetSide === "right";
  let middle: Point[];
  if (sourceHorizontal && targetHorizontal) {
    const routeX = sourceSide === targetSide
      ? sourceSide === "right"
        ? Math.max(sourceStub.x, targetStub.x) + 36
        : Math.min(sourceStub.x, targetStub.x) - 36
      : (sourceStub.x + targetStub.x) / 2;
    middle = [{ x: routeX, y: sourceStub.y }, { x: routeX, y: targetStub.y }];
  } else if (!sourceHorizontal && !targetHorizontal) {
    const routeY = sourceSide === targetSide
      ? sourceSide === "bottom"
        ? Math.max(sourceStub.y, targetStub.y) + 36
        : Math.min(sourceStub.y, targetStub.y) - 36
      : (sourceStub.y + targetStub.y) / 2;
    middle = [{ x: sourceStub.x, y: routeY }, { x: targetStub.x, y: routeY }];
  } else {
    middle = sourceHorizontal
      ? [{ x: targetStub.x, y: sourceStub.y }]
      : [{ x: sourceStub.x, y: targetStub.y }];
  }
  return collapseRoutePoints([source, sourceStub, ...middle, targetStub, target]);
}

function bezierPath(source: Point, target: Point, sourceSide: HandleSide, targetSide: HandleSide): { path: string; label: Point } {
  const distance = Math.hypot(target.x - source.x, target.y - source.y);
  const controlDistance = Math.max(42, distance * 0.34);
  const sourceControl = moveOutward(source, sourceSide, controlDistance);
  const targetControl = moveOutward(target, targetSide, controlDistance);
  const label = {
    x: (source.x + 3 * sourceControl.x + 3 * targetControl.x + target.x) / 8,
    y: (source.y + 3 * sourceControl.y + 3 * targetControl.y + target.y) / 8
  };
  return {
    path: `M ${source.x} ${source.y} C ${sourceControl.x} ${sourceControl.y}, ${targetControl.x} ${targetControl.y}, ${target.x} ${target.y}`,
    label
  };
}

type EdgeLabelBox = { x: number; y: number; width: number; height: number };

function placeEdgeLabel(anchor: Point, text: string, occupied: EdgeLabelBox[]): EdgeLabelBox {
  const width = Math.min(260, Math.max(68, text.length * 6.6 + 18));
  const height = 22;
  const candidates = [
    { x: anchor.x, y: anchor.y - 9 },
    { x: anchor.x, y: anchor.y - 33 },
    { x: anchor.x, y: anchor.y + 17 },
    { x: anchor.x + 30, y: anchor.y - 9 },
    { x: anchor.x - 30, y: anchor.y - 9 },
    { x: anchor.x, y: anchor.y - 57 },
    { x: anchor.x, y: anchor.y + 41 }
  ];
  const selected = candidates.find((candidate) => occupied.every((box) =>
    Math.abs(candidate.x - box.x) >= (width + box.width) / 2 + 8 ||
    Math.abs(candidate.y - box.y) >= (height + box.height) / 2 + 5
  )) ?? candidates[candidates.length - 1];
  const result = { ...selected, width, height };
  occupied.push(result);
  return result;
}

type ExportGroupBox = {
  id: string;
  name: string;
  color: string;
  memberCount: number;
  bounds: { x: number; y: number; width: number; height: number };
};

function groupBoxesFor(flow: Flow): ExportGroupBox[] {
  const groupsById = new Map(flow.groups.map((group) => [group.id, group]));
  const membersByGroup = new Map<string, ArchicodeNode[]>();
  for (const node of flow.nodes) {
    if (!node.groupId || !groupsById.has(node.groupId)) continue;
    membersByGroup.set(node.groupId, [...(membersByGroup.get(node.groupId) ?? []), node]);
  }
  return [...membersByGroup.entries()].flatMap(([groupId, members]) => {
    const group = groupsById.get(groupId);
    if (!group) return [];
    const minX = Math.min(...members.map((node) => node.position.x));
    const minY = Math.min(...members.map((node) => node.position.y));
    const maxX = Math.max(...members.map((node) => node.position.x + nodeSize(node).width));
    const maxY = Math.max(...members.map((node) => node.position.y + nodeSize(node).height));
    return [{
      id: group.id,
      name: group.name,
      color: safeColor(group.color, "#7bc6d5"),
      memberCount: members.length,
      bounds: {
        x: minX - 30,
        y: minY - 42,
        width: maxX - minX + 60,
        height: maxY - minY + 70
      }
    }];
  });
}

function nodeShapeMarkup(node: ArchicodeNode, background: string): string {
  const { width, height } = nodeSize(node);
  const { x, y } = node.position;
  const stroke = "#9aa4b5";
  const shape = node.visual.shape ?? "rounded";
  const common = `fill="${background}" stroke="${stroke}" stroke-width="2"`;
  if (shape === "ellipse") return `<ellipse cx="${x + width / 2}" cy="${y + height / 2}" rx="${width / 2}" ry="${height / 2}" ${common} />`;
  if (shape === "diamond") return `<polygon points="${x + width / 2},${y} ${x + width},${y + height / 2} ${x + width / 2},${y + height} ${x},${y + height / 2}" ${common} />`;
  if (shape === "hexagon") return `<polygon points="${x + width * .12},${y} ${x + width * .88},${y} ${x + width},${y + height / 2} ${x + width * .88},${y + height} ${x + width * .12},${y + height} ${x},${y + height / 2}" ${common} />`;
  if (shape === "parallelogram") return `<polygon points="${x + width * .1},${y} ${x + width},${y} ${x + width * .9},${y + height} ${x},${y + height}" ${common} />`;
  if (shape === "cloud") {
    return `<path d="M ${x + width * .2} ${y + height * .82} C ${x + width * .05} ${y + height * .82}, ${x} ${y + height * .68}, ${x + width * .08} ${y + height * .55} C ${x + width * .02} ${y + height * .38}, ${x + width * .18} ${y + height * .25}, ${x + width * .33} ${y + height * .31} C ${x + width * .4} ${y + height * .04}, ${x + width * .7} ${y + height * .04}, ${x + width * .76} ${y + height * .34} C ${x + width * .94} ${y + height * .3}, ${x + width} ${y + height * .45}, ${x + width * .94} ${y + height * .58} C ${x + width} ${y + height * .72}, ${x + width * .88} ${y + height * .84}, ${x + width * .74} ${y + height * .82} Z" ${common} />`;
  }
  if (shape === "document") {
    const fold = Math.min(28, width * .14, height * .22);
    return `<path d="M ${x + 12} ${y} H ${x + width - fold} L ${x + width} ${y + fold} V ${y + height - 12} Q ${x + width} ${y + height} ${x + width - 12} ${y + height} H ${x + 12} Q ${x} ${y + height} ${x} ${y + height - 12} V ${y + 12} Q ${x} ${y} ${x + 12} ${y} Z" ${common} /><path d="M ${x + width - fold} ${y} V ${y + fold} H ${x + width}" fill="none" stroke="${stroke}" stroke-width="2" />`;
  }
  if (shape === "database") {
    const capHeight = Math.min(24, height * .18);
    return `<path d="M ${x} ${y + capHeight / 2} C ${x} ${y - capHeight / 2}, ${x + width} ${y - capHeight / 2}, ${x + width} ${y + capHeight / 2} V ${y + height - capHeight / 2} C ${x + width} ${y + height + capHeight / 2}, ${x} ${y + height + capHeight / 2}, ${x} ${y + height - capHeight / 2} Z" ${common} /><ellipse cx="${x + width / 2}" cy="${y + capHeight / 2}" rx="${width / 2}" ry="${capHeight / 2}" fill="none" stroke="${stroke}" stroke-width="2" />`;
  }
  if (shape === "actor") {
    const iconX = x + 40;
    const iconY = y + height / 2;
    return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="18" ${common} /><g class="actor-icon" fill="none" stroke="${readableText(background)}" stroke-width="4" stroke-linecap="round"><circle cx="${iconX}" cy="${iconY - 31}" r="10" /><path d="M ${iconX} ${iconY - 20} V ${iconY + 13} M ${iconX - 18} ${iconY - 5} H ${iconX + 18} M ${iconX} ${iconY + 13} L ${iconX - 16} ${iconY + 36} M ${iconX} ${iconY + 13} L ${iconX + 16} ${iconY + 36}" /></g>`;
  }
  const radius = shape === "rectangle" ? 2 : shape === "capsule" ? height / 2 : shape === "note" ? 18 : 16;
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" ${common} />`;
}

function flowDiagram(flow: Flow, edgePathStyle: EdgePathStyle = "current"): string {
  if (!flow.nodes.length) return '<div class="empty-flow">This flow has no nodes.</div>';
  const groupBoxes = groupBoxesFor(flow);
  const bounds = [...flow.nodes.map((node) => {
    const size = nodeSize(node);
    return { x: node.position.x, y: node.position.y, width: size.width, height: size.height };
  }), ...groupBoxes.map((group) => group.bounds)].reduce((result, item) => {
    return {
      minX: Math.min(result.minX, item.x),
      minY: Math.min(result.minY, item.y),
      maxX: Math.max(result.maxX, item.x + item.width),
      maxY: Math.max(result.maxY, item.y + item.height)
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
  const edgeHandles = new Map(flow.edges.flatMap((edge) => {
    const source = nodesById.get(edge.source);
    const target = nodesById.get(edge.target);
    return source && target ? [[edge.id, inferEdgeHandleSides(source, target, edge)] as const] : [];
  }));
  const pinMembership = new Map<string, { edgeId: string; end: "source" | "target"; oppositeNodeId: string }[]>();
  for (const edge of flow.edges) {
    const handles = edgeHandles.get(edge.id);
    if (!handles) continue;
    const sourceKey = `${edge.source}:${handles.source}`;
    const targetKey = `${edge.target}:${handles.target}`;
    pinMembership.set(sourceKey, [...(pinMembership.get(sourceKey) ?? []), { edgeId: edge.id, end: "source", oppositeNodeId: edge.target }]);
    pinMembership.set(targetKey, [...(pinMembership.get(targetKey) ?? []), { edgeId: edge.id, end: "target", oppositeNodeId: edge.source }]);
  }
  const endpointOffsets = new Map<string, number>();
  for (const members of pinMembership.values()) {
    const sorted = [...members].sort((left, right) =>
      left.oppositeNodeId.localeCompare(right.oppositeNodeId) || left.edgeId.localeCompare(right.edgeId) || left.end.localeCompare(right.end)
    );
    const center = (sorted.length - 1) / 2;
    sorted.forEach((member, index) => endpointOffsets.set(`${member.edgeId}:${member.end}`, sorted.length > 1 ? (index - center) * 16 : 0));
  }
  const markerPrefix = `arrow-${flow.id.replace(/[^a-z0-9_-]/gi, "-")}`;
  const markerDefinitions = flow.edges.map((edge) => {
    const color = safeColor(edge.color, "#77839a");
    const markerId = `${markerPrefix}-${edge.id.replace(/[^a-z0-9_-]/gi, "-")}`;
    return `<marker id="${markerId}" viewBox="0 0 10 8" markerWidth="12" markerHeight="10" refX="9" refY="4" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0,0 L10,4 L0,8 Z" fill="${color}" /></marker>`;
  }).join("");
  const occupiedEdgeLabels: EdgeLabelBox[] = [];
  const edgeLabels: string[] = [];
  const edges = flow.edges.map((edge) => {
    const source = nodesById.get(edge.source);
    const target = nodesById.get(edge.target);
    if (!source || !target) return "";
    const handles = edgeHandles.get(edge.id) ?? inferEdgeHandleSides(source, target, edge);
    const sourcePoint = endpointFor(source, handles.source, endpointOffsets.get(`${edge.id}:source`) ?? 0);
    const targetPoint = endpointFor(target, handles.target, endpointOffsets.get(`${edge.id}:target`) ?? 0);
    const route = edgePathStyle === "curved"
      ? bezierPath(sourcePoint, targetPoint, handles.source, handles.target)
      : (() => {
        const points = orthogonalRoute(sourcePoint, targetPoint, handles.source, handles.target);
        return { path: roundedOrthogonalPath(points), label: pointAlongRoute(points) };
      })();
    const color = safeColor(edge.color, "#77839a");
    const dash = edge.animated || edge.lineStyle === "dashed" ? ' stroke-dasharray="10 6"' : edge.lineStyle === "dotted" ? ' stroke-dasharray="2 8" stroke-linecap="round"' : "";
    const markerId = `${markerPrefix}-${edge.id.replace(/[^a-z0-9_-]/gi, "-")}`;
    const label = edge.label ? placeEdgeLabel(route.label, edge.label, occupiedEdgeLabels) : null;
    if (label) {
      edgeLabels.push(`<g class="edge edge-label"><rect class="edge-label-bg" x="${label.x - label.width / 2}" y="${label.y - 15}" width="${label.width}" height="${label.height}" rx="8" /><text x="${label.x}" y="${label.y}" text-anchor="middle">${escapeHtml(edge.label ?? "")}</text></g>`);
    }
    return `<g class="edge"><path d="${route.path}" fill="none" stroke="${color}" stroke-width="${edge.width ?? 2.35}"${dash}${edge.bidirectional ? ` marker-start="url(#${markerId})"` : ""} marker-end="url(#${markerId})" /></g>`;
  }).join("");
  const groups = groupBoxes.map((group) => {
    const labelWidth = Math.min(group.bounds.width - 28, Math.max(94, group.name.length * 8.5 + 48));
    return `<g class="group"><rect x="${group.bounds.x}" y="${group.bounds.y}" width="${group.bounds.width}" height="${group.bounds.height}" rx="8" fill="${group.color}" fill-opacity=".14" stroke="${group.color}" stroke-width="2" /><rect x="${group.bounds.x + 14}" y="${group.bounds.y}" width="${labelWidth}" height="34" rx="7" fill="${group.color}" /><text x="${group.bounds.x + 26}" y="${group.bounds.y + 22}">${escapeHtml(group.name)}</text><text class="group-count" x="${group.bounds.x + 14 + labelWidth - 15}" y="${group.bounds.y + 22}" text-anchor="end">${group.memberCount}</text></g>`;
  }).join("");
  const nodes = flow.nodes.map((node) => {
    const { width, height } = nodeSize(node);
    const background = safeColor(node.visual.backgroundColor, "#f7f8fb");
    const foreground = readableText(background);
    const centered = node.visual.shape === "ellipse" || node.visual.shape === "diamond" || node.visual.shape === "cloud";
    const leftInset = node.visual.shape === "actor" ? 76 : 18;
    const textX = centered ? node.position.x + width / 2 : node.position.x + leftInset;
    const textAnchor = centered ? "middle" as const : "start" as const;
    const maximumCharacters = centered ? Math.max(14, Math.floor(width / 12)) : Math.max(14, Math.floor((width - leftInset - 12) / 9));
    const titleLines = wrapText(node.title || node.id, maximumCharacters, 2);
    const descriptionLines = wrapText(node.description, centered ? maximumCharacters + 4 : Math.max(18, Math.floor((width - leftInset - 12) / 8)), centered ? 2 : 3);
    const meta = `${node.type} · ${node.stage === "draft-approved-production" ? "production" : node.stage.replaceAll("-", " ")}`;
    return `<g class="node">${nodeShapeMarkup(node, background)}${svgText([meta.toUpperCase()], textX, node.position.y + 22, { className: "node-meta", fill: foreground, textAnchor })}${svgText(titleLines, textX, node.position.y + 50, { className: "node-title", lineHeight: 22, fill: foreground, textAnchor })}${svgText(descriptionLines, textX, node.position.y + 98, { className: "node-description", lineHeight: 18, fill: foreground, textAnchor })}</g>`;
  }).join("");

  return `<div class="diagram" role="region" aria-label="Scrollable diagram: ${escapeHtml(flow.name)}" tabindex="0"><svg role="img" aria-label="${escapeHtml(flow.name)} diagram" viewBox="${viewBox.join(" ")}" preserveAspectRatio="xMidYMid meet"><defs>${markerDefinitions}</defs>${groups}${edges}${edgeLabels.join("")}${nodes}</svg></div>`;
}

function exportAnchorId(flow: Flow, section: "diagram" | "explainers"): string {
  return `${section}-${flow.id.replace(/[^a-z0-9_-]/gi, "-")}`;
}

function nodeDetail(node: ArchicodeNode, flow: Flow): string {
  const metadata = [node.type, node.stage, node.subflowId ? flow.subflows.find((item) => item.id === node.subflowId)?.name : null]
    .filter(Boolean)
    .map((item) => escapeHtml(String(item)))
    .join(" · ");
  return `<article class="node-detail"><h3>${escapeHtml(node.title || node.id)}</h3><p class="metadata">${metadata}</p>${node.description ? `<p>${escapeHtml(node.description)}</p>` : ""}${node.techStack.length ? `<p><strong>Tech:</strong> ${node.techStack.map(escapeHtml).join(", ")}</p>` : ""}${node.acceptanceCriteria.length ? `<ul>${node.acceptanceCriteria.map((criterion) => `<li>${escapeHtml(criterion)}</li>`).join("")}</ul>` : ""}</article>`;
}

function nodeIndex(flow: Flow): string {
  if (!flow.nodes.length) return "";
  const rows: string[] = [];
  for (let index = 0; index < flow.nodes.length; index += 2) {
    const left = flow.nodes[index];
    const right = flow.nodes[index + 1];
    rows.push(`<tr><td>${nodeDetail(left, flow)}</td><td>${right ? nodeDetail(right, flow) : ""}</td></tr>`);
  }
  return `<section class="node-index" id="${exportAnchorId(flow, "explainers")}"><h2>Node index · ${escapeHtml(flow.name)}</h2><table class="node-index-table"><tbody>${rows.join("")}</tbody></table></section>`;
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

function tableOfContents(exportScopes: ProjectExportScope[]): string {
  return `<nav class="contents" aria-label="Table of contents"><p class="contents-eyebrow">Architecture graph report</p><h1>Contents</h1><ol>${exportScopes.map((scope, index) => {
    const diagramId = exportAnchorId(scope.flow, "diagram");
    const explainersId = exportAnchorId(scope.flow, "explainers");
    return `<li class="${scope.context ? "is-detail" : "is-top-level"}"><span class="contents-number">${String(index + 1).padStart(2, "0")}</span><div><a class="contents-title" href="#${diagramId}">${escapeHtml(scope.flow.name)}</a>${scope.context ? `<span class="contents-context">${escapeHtml(scope.context)}</span>` : ""}<span class="contents-links"><a href="#${diagramId}">Diagram</a>${scope.flow.nodes.length ? `<a href="#${explainersId}">Node explanations</a>` : ""}<span>${scope.flow.nodes.length} nodes · ${scope.flow.edges.length} connections</span></span></div></li>`;
  }).join("")}</ol></nav>`;
}

export function createProjectExportHtml(bundle: ProjectBundle, flowIds: string[], appVersion: string): string {
  const requestedIds = new Set(flowIds);
  const flows = bundle.flows.filter((flow) => requestedIds.has(flow.id)).sort(compareTopLevelFlows);
  if (!flows.length) throw new Error("Choose at least one flow to export.");
  const scopesByFlow = flows.map(projectExportScopes);
  // Keep the report's main narrative on top-level canvases. Linked detail
  // canvases form an appendix so the second-most valuable flow is not buried
  // behind every detail scope belonging to the evidence backbone.
  const exportScopes = [
    ...scopesByFlow.flatMap((scopes) => scopes.slice(0, 1)),
    ...scopesByFlow.flatMap((scopes) => scopes.slice(1))
  ];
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
    .contents { width: min(1180px, calc(100% - 40px)); min-height: 650px; margin: 28px auto; padding: 38px 42px; border: 1px solid #d9dee8; border-radius: 18px; background: white; box-shadow: 0 12px 36px rgba(30, 40, 70, .08); }
    .contents-eyebrow { margin: 0 0 7px; color: #6750d8; font-size: 10px; font-weight: 750; letter-spacing: .1em; text-transform: uppercase; }
    .contents h1 { margin: 0 0 24px; font-size: 32px; }
    .contents ol { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 28px; margin: 0; padding: 0; list-style: none; }
    .contents li { display: grid; grid-template-columns: 34px minmax(0, 1fr); gap: 10px; padding: 11px 0; break-inside: avoid; border-top: 1px solid #e2e6ee; }
    .contents li.is-detail { padding-left: 18px; }
    .contents-number { padding-top: 2px; color: #8b94a5; font-size: 11px; font-weight: 800; }
    .contents-title { color: #17202a; font-size: 15px; font-weight: 750; text-decoration: none; }
    .contents-context { display: block; margin-top: 3px; overflow: hidden; color: #7a8495; font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
    .contents-links { display: flex; flex-wrap: wrap; gap: 9px; margin-top: 6px; color: #7a8495; font-size: 10px; }
    .contents-links a { color: #5b3fd0; font-weight: 700; text-decoration: none; }
    .flow { margin: 0 0 28px; padding: 28px; break-before: page; border: 1px solid #d9dee8; border-radius: 18px; background: white; box-shadow: 0 12px 36px rgba(30, 40, 70, .08); }
    .flow-header { display: flex; align-items: baseline; justify-content: space-between; gap: 18px; margin-bottom: 18px; }
    .flow-context { margin: 0 0 6px; color: #6750d8; font-size: 10px; font-weight: 750; letter-spacing: .08em; text-transform: uppercase; }
    .flow h1 { margin: 0; font-size: 25px; }
    .flow-description { margin: 7px 0 0; color: #5c6678; }
    .flow-stats { white-space: nowrap; color: #667085; font-size: 12px; }
    .diagram { width: 100%; height: min(62vh, 620px); min-height: 380px; overflow: hidden; border: 1px solid #dfe3eb; border-radius: 13px; background: #f7f8fb; }
    .diagram svg { display: block; width: 100%; height: 100%; }
    .edge text { paint-order: stroke; stroke: #f7f8fb; stroke-width: 5px; fill: #4d5768; font-size: 13px; }
    .edge-label-bg { fill: #f7f8fb; stroke: #d7dce6; stroke-width: 1px; }
    .group text { fill: #101316; font-size: 15px; font-weight: 800; }
    .group .group-count { font-size: 12px; font-weight: 900; }
    .node text { pointer-events: none; }
    .node-meta { font-size: 10px; font-weight: 700; letter-spacing: .04em; opacity: .72; }
    .node-title { fill: #17202a; font-size: 17px; font-weight: 700; }
    .node-description { fill: #465164; font-size: 13px; }
    .empty-flow { padding: 80px 24px; border: 1px dashed #c7ceda; border-radius: 13px; text-align: center; color: #667085; background: #f7f8fb; }
    .node-index { margin-top: 26px; }
    .node-index > h2 { margin: 0 0 8px; break-after: avoid-page; }
    .node-index-table { width: 100%; table-layout: fixed; border-collapse: separate; border-spacing: 0 12px; }
    .node-index-table tr { break-inside: avoid-page; page-break-inside: avoid; }
    .node-index-table td { width: 50%; padding: 0 7px; vertical-align: top; }
    .node-index-table td:first-child { padding-left: 0; }
    .node-index-table td:last-child { padding-right: 0; }
    .node-detail { display: block; width: 100%; padding: 15px; break-inside: avoid-page; page-break-inside: avoid; border: 1px solid #e1e5ed; border-radius: 10px; }
    .node-detail h3 { margin: 0; font-size: 15px; }
    .node-detail p, .node-detail li { font-size: 12px; line-height: 1.45; }
    .node-detail ul { margin: 8px 0 0; padding-left: 18px; }
    .metadata { margin: 4px 0 8px !important; color: #667085; }
    .archicode-attribution { width: min(1180px, calc(100% - 40px)); margin: 0 auto 18px; color: #7a8495; font-size: 10px; line-height: 1; text-align: right; }
    @media screen and (max-width: 760px) {
      :root { background: white; }
      html, body { max-width: 100%; overflow-x: hidden; }
      .cover, .contents, main, .archicode-attribution { width: 100%; margin-right: 0; margin-left: 0; }
      .cover { min-height: 0; margin-top: 0; margin-bottom: 0; padding: 28px 20px 24px; border-radius: 0; box-shadow: none; }
      .cover-brand { flex-wrap: wrap; gap: 12px; }
      .cover-body { padding: 42px 0 32px; }
      .cover h1 { font-size: clamp(32px, 11vw, 44px); overflow-wrap: anywhere; }
      .cover-lede { margin-top: 14px; font-size: 16px; }
      .cover-panels { grid-template-columns: minmax(0, 1fr); gap: 12px; margin-top: 26px; }
      .cover-panel { min-width: 0; padding: 17px; }
      .cover-stats { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .cover-stat { min-width: 0; padding-left: 10px; }
      .cover-stat strong { font-size: 21px; }
      .cover-stat span { overflow-wrap: anywhere; font-size: 8px; }
      .cover-meta { grid-template-columns: minmax(0, 1fr); gap: 13px; padding-top: 18px; }
      .contents { min-height: 0; margin-top: 0; margin-bottom: 0; padding: 30px 20px; border-right: 0; border-left: 0; border-radius: 0; box-shadow: none; }
      .contents h1 { margin-bottom: 18px; font-size: 28px; }
      .contents ol { grid-template-columns: minmax(0, 1fr); }
      .contents li, .contents li.is-detail { grid-template-columns: 30px minmax(0, 1fr); padding: 14px 0; }
      .contents li.is-detail { padding-left: 0; }
      .contents-title { font-size: 16px; line-height: 1.3; }
      .contents-context { overflow: visible; white-space: normal; }
      .contents-links { gap: 6px 12px; font-size: 11px; line-height: 1.4; }
      .contents-links a { padding: 3px 0; }
      main { margin-top: 0; margin-bottom: 0; }
      .flow { margin: 0; padding: 28px 16px 20px; overflow: hidden; border-right: 0; border-left: 0; border-radius: 0; box-shadow: none; }
      .flow-header { flex-direction: column; align-items: flex-start; gap: 9px; }
      .flow h1 { font-size: 23px; line-height: 1.18; overflow-wrap: anywhere; }
      .flow-description { font-size: 14px; line-height: 1.45; }
      .flow-stats { white-space: normal; }
      .diagram { height: min(72vh, 620px); min-height: 420px; overflow: auto; overscroll-behavior: contain; touch-action: pan-x pan-y pinch-zoom; -webkit-overflow-scrolling: touch; }
      .diagram:focus-visible { outline: 3px solid #6750d8; outline-offset: 3px; }
      .diagram svg { width: max(900px, 100%); max-width: none; height: auto; min-height: 100%; }
      .node-index { margin: 0; padding: 28px 16px 18px; }
      .node-index > h2 { margin-bottom: 14px; font-size: 22px; line-height: 1.22; overflow-wrap: anywhere; }
      .node-index-table, .node-index-table tbody, .node-index-table tr, .node-index-table td { display: block; width: 100%; }
      .node-index-table { border-spacing: 0; }
      .node-index-table tr { margin: 0; }
      .node-index-table td, .node-index-table td:first-child, .node-index-table td:last-child { padding: 0 0 12px; }
      .node-index-table td:empty { display: none; }
      .node-detail { padding: 17px; }
      .node-detail h3 { font-size: 17px; line-height: 1.3; }
      .node-detail p, .node-detail li { font-size: 14px; line-height: 1.55; }
      .archicode-attribution { padding: 18px 16px; text-align: left; }
    }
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
      .contents { width: auto; min-height: 176mm; margin: 0; padding: 7mm 8mm; break-after: page; border: 0; border-radius: 0; box-shadow: none; }
      .contents h1 { margin-bottom: 5mm; font-size: 28px; }
      .contents li { padding: 2.4mm 0; }
      main { width: auto; margin: 0; }
      .flow { padding: 0; border: 0; border-radius: 0; box-shadow: none; }
      .diagram { height: 145mm; min-height: 0; }
      .node-index { margin-top: 0; break-before: page; }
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
  ${tableOfContents(exportScopes)}
  <main>${exportScopes.map((scope) => `<section class="flow" id="${exportAnchorId(scope.flow, "diagram")}"><div class="flow-header"><div>${scope.context ? `<p class="flow-context">${escapeHtml(scope.context)}</p>` : ""}<h1>${escapeHtml(scope.flow.name)}</h1>${scope.description ? `<p class="flow-description">${escapeHtml(scope.description)}</p>` : ""}</div><span class="flow-stats">${scope.flow.nodes.length} nodes · ${scope.flow.edges.length} connections</span></div>${flowDiagram(scope.flow, bundle.project.settings.canvasEdgeStyle)}</section>${nodeIndex(scope.flow)}`).join("")}</main>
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
