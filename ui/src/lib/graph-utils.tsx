import { BoxSelect, Braces, CircleDot, Code2, Package, Route } from "lucide-react";
import { GraphNode, GraphPayload, ViewMode } from "../types";

export type ChurnData = Record<string, { changes: number; authors: number; hotspot: boolean }>;

const LAYER_MAP: Record<string, string> = {
  utils: "Utilities", util: "Utilities",
  services: "Services", service: "Services",
  components: "Components", component: "Components",
  controllers: "Controllers", controller: "Controllers",
  models: "Models", model: "Models",
  lib: "Libraries", libs: "Libraries",
  tests: "Tests", test: "Tests", __tests__: "Tests",
  config: "Config",
};

// Mid-tone hues that stay readable on both the light and dark background.
const PALETTE = [
  "#4f8ff7", "#e8833a", "#2fb380", "#d9569a", "#8b6cf0", "#c9a227",
  "#22a6b8", "#e05d5d", "#6fa83b", "#b06fd8", "#4c7fa8", "#b8744a",
];

// Set once per loaded graph so paths and folder colours are consistent in every view.
let projectRoot = "";
let folderOrder = new Map<string, number>();
let kindOrder = new Map<string, number>();
let sortedScores: number[] = [];

export function setGraphContext(payload: GraphPayload): void {
  const project = payload.nodes.find((node) => node.type === "project");
  projectRoot = (project?.fullName || "").replace(/\\/g, "/").replace(/\/$/, "");
  // The most common groups get distinct palette colours; hashing alone would collide.
  const rank = (nodes: GraphNode[], key: (node: GraphNode) => string) => {
    const counts = new Map<string, number>();
    nodes.forEach((node) => counts.set(key(node), (counts.get(key(node)) || 0) + 1));
    return new Map([...counts].sort((a, b) => b[1] - a[1]).map(([name], index) => [name, index]));
  };
  folderOrder = rank(payload.nodes.filter((node) => node.type === "file"), folderLabel);
  kindOrder = rank(payload.nodes, nodeKind);
  sortedScores = payload.nodes.filter((node) => node.type === "file").map((node) => node.rank?.score ?? 0).sort((a, b) => b - a);
}

export function nodeFilePath(node?: Pick<GraphNode, "file" | "location" | "type" | "fullName" | "name">): string {
  if (!node) return "";
  return String(node.file || node.location?.file || (node.type === "file" ? node.fullName || node.name : ""));
}

/** Path relative to the project root, with forward slashes. */
export function relPath(value?: string): string {
  const path = String(value || "").replace(/\\/g, "/");
  return projectRoot && path.startsWith(`${projectRoot}/`) ? path.slice(projectRoot.length + 1) : path;
}

export function basename(file: string): string {
  return relPath(file).split("/").pop() || file || "unknown";
}

/** The first two directories of a node's path, e.g. "src/parser". Used for grouping and colour. */
export function folderLabel(node: GraphNode): string {
  if (node.type === "module") return "External packages";
  return relPath(nodeFilePath(node)).split("/").slice(0, -1).slice(0, 2).join("/") || "Project root";
}

export function layerName(node: GraphNode): string {
  const part = relPath(nodeFilePath(node)).toLowerCase().split("/").find((value) => LAYER_MAP[value]);
  return part ? LAYER_MAP[part] : "Other";
}

/** Files are distinguished by extension, everything else by node type. */
export function nodeKind(node: GraphNode): string {
  if (node.type !== "file") return node.type;
  const name = basename(nodeFilePath(node));
  return name.includes(".") ? `.${name.split(".").pop()!.toLowerCase()}` : "file";
}

export function fileLines(node: GraphNode): number {
  return Number(node.metadata?.lineCount ?? 0);
}

export function fileWeight(node: GraphNode): number {
  const span = node.location ? node.location.endLine - node.location.startLine + 1 : 0;
  return Math.max(1, fileLines(node) || span);
}

export function churnLevel(node: GraphNode, churn?: ChurnData | null): string {
  if (!churn) return "Loading";
  const stats = churn[nodeFilePath(node)];
  if (!stats || stats.changes === 0) return "No changes";
  if (stats.hotspot) return "Hotspot";
  if (stats.changes < 3) return "Low";
  return stats.changes < 8 ? "Medium" : "High";
}

/** Share of files ranked above this node, 0–100. Raw scores are too skewed to read directly. */
export function importancePercentile(node: GraphNode): number {
  const score = node.rank?.score ?? 0;
  const above = sortedScores.filter((other) => other > score).length;
  return Math.max(1, Math.ceil((above / Math.max(1, sortedScores.length)) * 100));
}

function heatLevel(node: GraphNode): string {
  const percentile = importancePercentile(node);
  return percentile <= 10 ? "High" : percentile <= 35 ? "Medium" : "Low";
}

const NEUTRAL = "#8592a6";
const LEVEL_COLORS: Record<string, string> = {
  Hotspot: "#e05d5d", High: "#e8833a", Medium: "#c9a227", Low: "#22a6b8",
  "Has unused code": "#e05d5d", Bridge: "#e8833a",
};

/** The legend bucket a node falls into for the current colour mode. */
export function bucketFor(node: GraphNode, mode: ViewMode, churn?: ChurnData | null): string {
  switch (mode) {
    case "folder": return folderLabel(node);
    case "layer": return layerName(node);
    case "importance": return heatLevel(node);
    case "churn": return churnLevel(node, churn);
    case "dead": return node.metadata?.isDead || Number(node.metadata?.deadSymbols) > 0 ? "Has unused code" : "In use";
    case "bridge": return node.metadata?.isBridge ? "Bridge" : "Normal";
    default: return nodeKind(node);
  }
}

export function bucketColor(bucket: string, mode: ViewMode): string {
  if (mode === "folder") return folderColor(bucket);
  if (mode === "type") return nodeTypeColor(bucket);
  if (mode === "layer") return bucket === "Other" ? NEUTRAL : colorFromKey(bucket);
  return LEVEL_COLORS[bucket] ?? NEUTRAL;
}

export function colorForViewMode(node: GraphNode, mode: ViewMode, churn?: ChurnData | null): string {
  return bucketColor(bucketFor(node, mode, churn), mode);
}

export function folderColor(folder: string, opacity = 1): string {
  const index = folderOrder.get(folder);
  const color = index === undefined ? colorFromKey(folder) : PALETTE[index % PALETTE.length];
  return opacity >= 1 ? color : hexToRgba(color, opacity);
}

export function nodeTypeColor(type: string): string {
  const index = kindOrder.get(type);
  return index === undefined ? colorFromKey(type || "unknown") : PALETTE[index % PALETTE.length];
}

export function edgeTypeColor(type: string, opacity = 1): string {
  const color = colorFromKey(`edge:${type || "relationship"}`);
  return opacity >= 1 ? color : hexToRgba(color, opacity);
}

function colorFromKey(key: string): string {
  return PALETTE[stableNumber(key) % PALETTE.length];
}

export function hexToRgba(hex: string, alpha: number): string {
  const normalized = hex.replace("#", "");
  if (normalized.length !== 6) return hex;
  const value = Number.parseInt(normalized, 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function stableNumber(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function truncateMiddle(value: string, maxLength = 18): string {
  if (value.length <= maxLength) return value;
  const keep = Math.max(4, Math.floor((maxLength - 1) / 2));
  return `${value.slice(0, keep)}…${value.slice(-keep)}`;
}

export function truncateToWidth(value: string, maxWidth: number, fontSize = 12): string {
  return truncateMiddle(String(value || ""), Math.max(4, Math.floor(maxWidth / (fontSize * 0.58))));
}

export function typeIcon(type: string) {
  if (type === "route") return <Route size={14} />;
  if (type === "file") return <Code2 size={14} />;
  if (type === "class" || type === "interface") return <BoxSelect size={14} />;
  if (type === "function" || type === "method") return <Braces size={14} />;
  if (type === "module") return <Package size={14} />;
  return <CircleDot size={14} />;
}

export function showNotification(message: string, type: "success" | "error" = "success") {
  const notification = document.createElement("div");
  notification.className = `notification ${type}`;
  notification.setAttribute("role", type === "error" ? "alert" : "status");
  notification.textContent = message;
  document.body.appendChild(notification);
  setTimeout(() => notification.remove(), type === "error" ? 6000 : 2800);
}
