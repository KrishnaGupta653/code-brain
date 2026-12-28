import { GraphNode } from "../../types";
import { clamp } from "../../lib/graph-utils";
import { themeColor, withAlpha } from "./colors";

export interface NodeAttributes {
  x: number;
  y: number;
  size: number;
  color: string;
  label: string;
  type: string;
  baseX?: number;
  baseY?: number;
  baseZ?: number;
  baseSize?: number;
  baseColor?: string;
  z?: number;
  hidden?: boolean;
  highlighted?: boolean;
  forceLabel?: boolean;
  zIndex?: number;
  community?: number;
  rankScore?: number;
  depthScale?: number;
}

export interface EdgeAttributes {
  type: string;
  color?: string;
  baseColor?: string;
  size?: number;
  hidden?: boolean;
}

export function nodeSize(node: GraphNode): number {
  const rankBoost = node.rank ? Math.min(10, node.rank.score * 14) : 0;
  const isCluster = node.metadata?.isCluster;
  const baseSize = isCluster ? 8 : 4; // Clusters are larger
  return Math.max(3.5, Math.min(18, baseSize + Math.sqrt(node.degree || 1) * 1.6 + rankBoost));
}

type LabelData = {
  x: number;
  y: number;
  size: number;
  label: string | null;
  color: string;
};

type LabelSettings = {
  labelSize: number;
  labelFont: string;
  labelWeight: string;
  labelColor: { color?: string; attribute?: string };
};

export function drawCleanNodeLabel(
  context: CanvasRenderingContext2D,
  data: LabelData,
  settings: LabelSettings,
) {
  if (!data.label) return;
  const size = settings.labelSize;
  context.font = `${settings.labelWeight} ${size}px ${settings.labelFont}`;
  context.fillStyle = themeColor("--text");
  context.lineWidth = 3;
  context.strokeStyle = themeColor("--bg");
  context.strokeText(data.label, data.x + data.size + 5, data.y + size / 3);
  context.fillText(data.label, data.x + data.size + 5, data.y + size / 3);
}

export function drawCleanNodeHover(
  context: CanvasRenderingContext2D,
  data: LabelData,
  settings: LabelSettings,
) {
  context.beginPath();
  context.arc(data.x, data.y, Math.max(0, data.size) + 4, 0, Math.PI * 2);
  context.strokeStyle = themeColor("--accent");
  context.lineWidth = 2;
  context.stroke();
  drawCleanNodeLabel(context, data, settings);
}

function nodeDepthScale(attrs: Partial<NodeAttributes>): number {
  return clamp(Number(attrs.depthScale ?? 1), 0.84, 1.18);
}

export function scaledNodeSize(attrs: Partial<NodeAttributes>, emphasis = 1): number {
  const baseSize = Number(attrs.baseSize ?? attrs.size ?? 4);
  return baseSize * nodeDepthScale(attrs) * emphasis;
}

export function depthTintedColor(baseColor: string, attrs: Partial<NodeAttributes>, opacity = 1): string {
  const depthOpacity = 0.66 + (nodeDepthScale(attrs) - 0.84) * 0.9;
  return withAlpha(baseColor, depthOpacity * opacity);
}

export function edgeWeight(type: string, resolved: boolean): number {
  const base: Record<string, number> = {
    ENTRY_POINT: 5,
    DEFINES: 4,
    CALLS: 3.5,
    IMPORTS: 3,
    DEPENDS_ON: 3,
    EXTENDS: 2.8,
    IMPLEMENTS: 2.5,
    TESTS: 1.8,
    REFERENCES: 1.4,
    CALLS_UNRESOLVED: 0.8,
  };
  return (base[type] || 1.2) * (resolved ? 1 : 0.55);
}
