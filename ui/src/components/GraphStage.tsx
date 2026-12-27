import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Graph from "graphology";
import Sigma from "sigma";
import forceAtlas2 from "graphology-layout-forceatlas2";
import { Download, Layers, Maximize2, Pin, Scan, ZoomIn, ZoomOut } from "lucide-react";
import * as d3 from "d3";
import { GraphNode, GraphPayload, LayoutMode, ViewMode, VizType } from "../types";
import {
  basename, bucketColor, ChurnData, clamp, colorForViewMode, edgeTypeColor, fileWeight, folderColor, folderLabel,
  hexToRgba, layerName, nodeFilePath, relPath, showNotification, stableNumber, truncateMiddle, truncateToWidth,
} from "../lib/graph-utils";
import { GraphLegend } from "./GraphLegend";
import { GraphToolbar } from "./GraphToolbar";

interface NodeAttributes {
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

interface EdgeAttributes {
  type: string;
  color?: string;
  baseColor?: string;
  size?: number;
  hidden?: boolean;
}

function nodeSize(node: GraphNode): number {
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

function drawCleanNodeLabel(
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

function drawCleanNodeHover(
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

function withAlpha(color: string, alpha: number): string {
  const safeAlpha = clamp(alpha, 0, 1);
  if (color.startsWith("#")) return hexToRgba(color, safeAlpha);

  const rgbaMatch = color.match(/^rgba?\(([^)]+)\)$/i);
  if (!rgbaMatch) return color;

  const channels = rgbaMatch[1].split(",").map((part) => part.trim());
  if (channels.length < 3) return color;
  return `rgba(${channels[0]}, ${channels[1]}, ${channels[2]}, ${safeAlpha})`;
}

function nodeDepthScale(attrs: Partial<NodeAttributes>): number {
  return clamp(Number(attrs.depthScale ?? 1), 0.84, 1.18);
}

function scaledNodeSize(attrs: Partial<NodeAttributes>, emphasis = 1): number {
  const baseSize = Number(attrs.baseSize ?? attrs.size ?? 4);
  return baseSize * nodeDepthScale(attrs) * emphasis;
}

function depthTintedColor(baseColor: string, attrs: Partial<NodeAttributes>, opacity = 1): string {
  const depthOpacity = 0.66 + (nodeDepthScale(attrs) - 0.84) * 0.9;
  return withAlpha(baseColor, depthOpacity * opacity);
}

function buildCommunityLookup(payload: GraphPayload): Map<string, number> {
  const lookup = new Map<string, number>();
  payload.analytics?.communities?.forEach((community, index) => {
    community.nodeIds.forEach((nodeId) => lookup.set(nodeId, index));
  });
  return lookup;
}

function selectSourceNodeId(node: GraphNode): string {
  return typeof node.metadata?.sourceNodeId === 'string' ? node.metadata.sourceNodeId : node.id;
}

function buildFlowPayload(payload: GraphPayload): GraphPayload {
  const originalLookup = new Map(payload.nodes.map((node) => [node.id, node]));
  const fileNodeByPath = new Map<string, GraphNode>();
  const fallbackByPath = new Map<string, GraphNode>();

  payload.nodes.forEach((node) => {
    const file = nodeFilePath(node);
    if (!file || node.type === 'project') return;
    fallbackByPath.set(file, fallbackByPath.get(file) ?? node);
    if (node.type === 'file') {
      fileNodeByPath.set(file, node);
    }
  });

  const paths = [...new Set([...fileNodeByPath.keys(), ...fallbackByPath.keys()])].sort();
  const nodes = paths.map((file) => {
    const source = fileNodeByPath.get(file) ?? fallbackByPath.get(file)!;
    const dependents = payload.edges.filter((edge) => {
      const from = originalLookup.get(edge.from);
      const to = originalLookup.get(edge.to);
      return nodeFilePath(to) === file && nodeFilePath(from) !== file;
    }).length;
    const dependencies = payload.edges.filter((edge) => {
      const from = originalLookup.get(edge.from);
      const to = originalLookup.get(edge.to);
      return nodeFilePath(from) === file && nodeFilePath(to) !== file;
    }).length;

    return {
      ...source,
      name: basename(file),
      fullName: file,
      file,
      type: 'file',
      summary: `${dependencies} dependencies, ${dependents} dependents`,
      degree: dependencies + dependents,
      incomingCount: dependents,
      outgoingCount: dependencies,
      metadata: {
        ...source.metadata,
        flowMap: true,
        sourceNodeId: source.id,
        dependencies,
        dependents,
      },
    };
  });

  const nodeIdByPath = new Map(nodes.map((node) => [nodeFilePath(node), node.id]));
  const edgeCounts = new Map<string, { from: string; to: string; count: number; unresolved: number }>();

  payload.edges.forEach((edge) => {
    const from = originalLookup.get(edge.from);
    const to = originalLookup.get(edge.to);
    const fromPath = nodeFilePath(from);
    const toPath = nodeFilePath(to);
    const fromId = nodeIdByPath.get(fromPath);
    const toId = nodeIdByPath.get(toPath);
    if (!fromId || !toId || fromId === toId) return;
    const key = `${fromId}->${toId}`;
    const existing = edgeCounts.get(key) ?? { from: fromId, to: toId, count: 0, unresolved: 0 };
    existing.count += 1;
    if (!edge.resolved) existing.unresolved += 1;
    edgeCounts.set(key, existing);
  });

  const edges = [...edgeCounts.values()].map((edge) => ({
    id: `flow:${edge.from}:${edge.to}`,
    from: edge.from,
    to: edge.to,
    type: 'DEPENDS_ON',
    resolved: edge.unresolved === 0,
    metadata: {
      flowMap: true,
      count: edge.count,
      unresolved: edge.unresolved,
    },
  }));

  return {
    ...payload,
    nodes,
    edges,
    stats: {
      ...payload.stats,
      nodeCount: nodes.length,
      edgeCount: edges.length,
      nodesByType: { file: nodes.length },
      edgesByType: { DEPENDS_ON: edges.length },
    },
  };
}

function edgeWeight(type: string, resolved: boolean): number {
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

const VIEW_NOTES: Partial<Record<VizType, string>> = {
  matrix: "most connected files; rows depend on columns",
  tree: "click a folder to expand it",
  cluster: "click a card to expand it",
  vector: "Shift+drag to rotate",
};

/** Solid colour between the background and `color`. Overlapping translucent WebGL edges burn out to white. */
function fade(color: string, amount: number): string {
  return d3.interpolateRgb(themeColor("--bg"), color)(amount);
}

function themeColor(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Exported SVGs leave the page, so its CSS variables have to be replaced with real colours. */
function resolveThemeColors(svg: string): string {
  return svg.replace(/var\((--[\w-]+)\)/g, (_match, name) => themeColor(name));
}

/** File name, with its folder for names like index.ts that say nothing on their own. */
function shortLabel(node: GraphNode): string {
  if (node.type !== "file") return node.name;
  const parts = relPath(nodeFilePath(node)).split("/");
  return /^(index|main|mod|__init__)\./.test(parts[parts.length - 1]) ? parts.slice(-2).join("/") : parts[parts.length - 1];
}

export function GraphStage({
  payload,
  selectedId,
  selectedFile,
  onSelect,
  cameraLocked,
  onToggleCameraLock,
  viewMode,
  onViewModeChange,
  layoutMode,
  onLayoutModeChange,
  vizType,
  onVizTypeChange,
  blastNodes,
  blastSourceId,
  pathNodes,
  pathSourceId,
  onContextMenu,
  searchQuery,
  churnData,
  highlightFiles,
  darkMode,
  showSidebars,
  onToggleSidebars,
}: {
  payload: GraphPayload;
  selectedId: string | null;
  /** File holding the selection, so picking a function still highlights its file. */
  selectedFile: string | null;
  onSelect: (id: string) => void;
  cameraLocked?: boolean;
  onToggleCameraLock?: () => void;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  layoutMode: LayoutMode;
  onLayoutModeChange: (mode: LayoutMode) => void;
  vizType: VizType;
  onVizTypeChange: (type: VizType) => void;
  blastNodes: Set<string>;
  blastSourceId: string | null;
  pathNodes: Set<string>;
  pathSourceId: string | null;
  onContextMenu: (x: number, y: number, nodeId: string, nodeName: string) => void;
  searchQuery: string;
  churnData?: ChurnData | null;
  /** Files to emphasise (blast radius or path); null means no overlay. */
  highlightFiles: Set<string> | null;
  darkMode: boolean;
  showSidebars: boolean;
  onToggleSidebars: () => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const d3StageRef = useRef<HTMLDivElement | null>(null);
  const d3ZoomRef = useRef<any>(null);
  const d3SvgRef = useRef<any>(null);
  const d3NodesRef = useRef<any[]>([]);
  const treemapRef = useRef<HTMLDivElement | null>(null);
  const miniMapRef = useRef<HTMLCanvasElement | null>(null);
  const sigmaRef = useRef<Sigma | null>(null);
  const graphRef = useRef<any>(null);
  const graphInstanceRef = useRef(0);
  const lastAppliedLayoutRef = useRef<LayoutMode | null>(null);
  const refreshRafRef = useRef<number | null>(null);
  const prevNodeCount = useRef(0);
  const [expandedTreePaths, setExpandedTreePaths] = useState<Set<string>>(() => new Set(['root']));
  const [clusterShowAll, setClusterShowAll] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [expandedClusterFolders, setExpandedClusterFolders] = useState<Set<string>>(() => new Set());
  const rotationRef = useRef({ x: -0.18, y: 0.42 });
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    rotationX: number;
    rotationY: number;
  } | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<() => void>(() => {});
  const zoomRef = useRef<(factor: number) => void>(() => {});
  const [canvasSize, setCanvasSize] = useState('');
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const observer = new ResizeObserver(([entry]) => {
      clearTimeout(timer);
      timer = setTimeout(() => setCanvasSize(`${Math.round(entry.contentRect.width)}x${Math.round(entry.contentRect.height)}`), 120);
    });
    observer.observe(canvasRef.current!);
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, []);
  const filePayload = useMemo(() => buildFlowPayload(payload), [payload]);
  const visualPayload = useMemo(
    () => (vizType === 'symbols' || vizType === 'vector' || vizType === 'cluster') ? payload : filePayload,
    [filePayload, payload, vizType],
  );
  const nodeLookup = useMemo(
    () => new Map(visualPayload.nodes.map((node) => [node.id, node])),
    [visualPayload.nodes],
  );
  const communityLookup = useMemo(() => buildCommunityLookup(visualPayload), [visualPayload]);
  const hasGraphOverlay = blastNodes.size > 0 || pathNodes.size > 0;
  const hasGraphOverlayRef = useRef(false);

  useEffect(() => {
    hasGraphOverlayRef.current = hasGraphOverlay;
  }, [hasGraphOverlay]);

  useEffect(() => {
    setExpandedTreePaths(new Set(['root']));
    setExpandedClusterFolders(new Set());
  }, [visualPayload, vizType]);

  const projectSphere = useCallback(() => {
    const graph = graphRef.current;
    const sigma = sigmaRef.current;
    if (!graph || !sigma) return;

    const { x: pitch, y: yaw } = rotationRef.current;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const cosX = Math.cos(pitch);
    const sinX = Math.sin(pitch);
    const maxDepth = Math.max(
      1,
      ...graph.nodes().map((id: string) =>
        Math.abs(Number(graph.getNodeAttribute(id, "baseZ") ?? 0)),
      ),
    );

    graph.forEachNode((id: string, attrs: NodeAttributes) => {
      const baseX = Number(attrs.baseX ?? attrs.x ?? 0);
      const baseY = Number(attrs.baseY ?? attrs.y ?? 0);
      const baseZ = Number(attrs.baseZ ?? 0);
      const yawX = baseX * cosY + baseZ * sinY;
      const yawZ = -baseX * sinY + baseZ * cosY;
      const projectedY = baseY * cosX - yawZ * sinX;
      const projectedZ = baseY * sinX + yawZ * cosX;
      const depthScale = vizType === "vector"
        ? 0.9 + ((projectedZ / maxDepth + 1) / 2) * 0.18
        : 0.72 + ((projectedZ / maxDepth + 1) / 2) * 0.56;
      const baseSize = Number(attrs.baseSize ?? attrs.size ?? 4);
      const baseColor = String(attrs.baseColor || attrs.color || "#e2e8f0");

      graph.setNodeAttribute(id, "x", yawX);
      graph.setNodeAttribute(id, "y", projectedY);
      graph.setNodeAttribute(id, "size", baseSize * depthScale);
      graph.setNodeAttribute(id, "depthScale", depthScale);
      graph.setNodeAttribute(id, "color", depthTintedColor(baseColor, { depthScale }));
      graph.setNodeAttribute(id, "zIndex", Math.round(depthScale * 100));
    });

    sigma.refresh();
  }, [vizType]);

  useEffect(() => {
    if (!containerRef.current || (vizType !== 'symbols' && vizType !== 'vector')) return;

    const instanceId = graphInstanceRef.current + 1;
    graphInstanceRef.current = instanceId;
    let cancelled = false;

    const scheduleSigmaRefresh = () => {
      if (refreshRafRef.current !== null) return;
      refreshRafRef.current = requestAnimationFrame(() => {
        refreshRafRef.current = null;
        if (!cancelled && graphInstanceRef.current === instanceId) {
          sigmaRef.current?.refresh();
        }
      });
    };

    const graph: any = new Graph({ multi: true, type: "directed" });
    const radius = Math.max(12, Math.sqrt(visualPayload.nodes.length) * 3.5);
    const communityCount = Math.max(1, visualPayload.analytics?.communities?.length || 1);
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    const importantNodeIds = new Set(
      [...visualPayload.nodes]
        .sort((a, b) =>
          ((b.rank?.score ?? 0) - (a.rank?.score ?? 0)) ||
          ((b.degree ?? 0) - (a.degree ?? 0)),
        )
        .slice(0, Math.min(28, Math.max(10, Math.floor(visualPayload.nodes.length * 0.05))))
        .map((node) => node.id),
    );
    const displayLabelFor = (node: GraphNode): string => {
      if (node.type === 'file') return truncateMiddle(shortLabel(node), 24);
      if (node.type === 'module' && String(node.metadata?.external) === 'true') return truncateMiddle(node.name, 20);
      return truncateMiddle(node.name, 24);
    };

    visualPayload.nodes.forEach((node, index) => {
      const fileSeed = nodeFilePath(node) || node.type;
      const community = communityLookup.get(node.id) ?? Number(node.metadata?.communityId ?? stableNumber(String(fileSeed)) % communityCount);
      const communityAngle = community * goldenAngle;
      const communityRadius = Math.sqrt(community + 1) * radius * 2.8;
      const localSeed = stableNumber(`${node.id}:${index}`);
      const localAngle = (localSeed % 3600) / 3600 * Math.PI * 2;
      const localRadius = Math.sqrt((localSeed % 1000) / 1000) * Math.max(8, radius * 1.2);
      const rankScore = node.rank?.score ?? 0;
      const depthAngle = localAngle * 1.7 + communityAngle;
      const baseSize = vizType === 'vector'
        ? Math.min(12, nodeSize(node) * 0.82)
        : nodeSize(node);
      const baseColor = colorForViewMode(node, viewMode, churnData);
      graph.addNode(node.id, {
        type: "circle",
        label: displayLabelFor(node),
        x: Math.cos(communityAngle) * communityRadius + Math.cos(localAngle) * localRadius,
        y: Math.sin(communityAngle) * communityRadius + Math.sin(localAngle) * localRadius,
        z: Math.sin(depthAngle) * radius * (0.65 + rankScore * 0.8),
        size: baseSize,
        color: baseColor,
        baseColor,
        baseSize,
        semanticType: node.type,
        community,
        rankScore,
        forceLabel: node.type === 'project' || importantNodeIds.has(node.id),
        labelPriority: importantNodeIds.has(node.id) ? 1 : 0,
      });
    });

    visualPayload.edges.forEach((edge) => {
      if (graph.hasNode(edge.from) && graph.hasNode(edge.to) && !graph.hasEdge(edge.id)) {
        graph.addDirectedEdgeWithKey(edge.id, edge.from, edge.to, {
          label: edge.type,
          size: edge.resolved ? 0.8 : 0.55,
          color: edge.resolved
            ? fade(edgeTypeColor(edge.type), 0.24)
            : fade("#d9a531", 0.24),
          baseColor: edge.resolved ? edgeTypeColor(edge.type) : "#f59e0b",
          baseSize: edge.resolved ? 0.8 : 0.55,
          weight: edgeWeight(edge.type, edge.resolved),
          type: "arrow",
        });
      }
    });

    const snapshotBasePositions = () => {
      graph.forEachNode((id: string, attrs: NodeAttributes) => {
        graph.setNodeAttribute(id, "baseX", attrs.x);
        graph.setNodeAttribute(id, "baseY", attrs.y);
        graph.setNodeAttribute(id, "baseZ", attrs.z ?? 0);
      });
    };

    const isExpansion = prevNodeCount.current > 0 && graph.order > prevNodeCount.current;
    prevNodeCount.current = graph.order;

    // Community-seeded ForceAtlas2 with MessageChannel chunked rendering.
    // MessageChannel is a browser-native microtask queue — it yields between
    // every chunk, allowing the browser to paint and keep the UI responsive.
    if (graph.order > 2 && graph.order < 1800) {
      const inferred = forceAtlas2.inferSettings(graph);
      const totalIterations = isExpansion
        ? Math.min(80, graph.order)
        : Math.min(260, Math.max(70, graph.order * 2.4));
      const chunkSize = graph.order > 600 ? 20 : 40;
      const fa2Settings = {
        ...inferred,
        gravity: vizType === 'vector' ? 0.035 : 0.05,
        scalingRatio: graph.order > 600 ? (vizType === 'vector' ? 40 : 28) : (vizType === 'vector' ? 26 : 18),
        strongGravityMode: false,
        adjustSizes: true,
        barnesHutOptimize: graph.order > 250,
        edgeWeightInfluence: vizType === 'vector' ? 0.38 : 0.6,
        slowDown: vizType === 'vector' ? 4.2 : 3.2,
      };

      // Yield between chunks via MessageChannel (more reliable than setTimeout(0))
      const yieldToMain = () => new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
      });

      (async () => {
        let remaining = totalIterations;
        while (remaining > 0) {
          if (cancelled || graphInstanceRef.current !== instanceId) return;
          const batch = Math.min(chunkSize, remaining);
          forceAtlas2.assign(graph, { iterations: batch, settings: fa2Settings });
          remaining -= batch;
          scheduleSigmaRefresh();
          await yieldToMain();
        }
        if (cancelled || graphInstanceRef.current !== instanceId) return;
        // Final snapshot and render once layout has converged
        snapshotBasePositions();
        if (sigmaRef.current && graphRef.current === graph) {
          scheduleSigmaRefresh();
          projectSphere();
        }
      })();
    } else if (graph.order >= 1800) {
      console.info(`Large graph detected (${graph.order} nodes), using optimized layout`);
      snapshotBasePositions();
    } else {
      snapshotBasePositions();
    }

    const sigma = new Sigma(graph, containerRef.current, {
      allowInvalidContainer: true,
      renderEdgeLabels: false,
      defaultEdgeType: "arrow",
      labelSize: 11,
      labelWeight: "650",
      labelDensity: vizType === 'vector' ? 0.004 : 0.008,
      labelGridCellSize: vizType === 'vector' ? 300 : 240,
      labelRenderedSizeThreshold: vizType === 'vector' ? 18 : 16,
      defaultDrawNodeLabel: drawCleanNodeLabel,
      defaultDrawNodeHover: drawCleanNodeHover,
      minCameraRatio: vizType === 'vector' ? 0.18 : 0.08,
      maxCameraRatio: vizType === 'vector' ? 3.2 : 4,
      // Keep edges visible during movement. Hiding them is faster, but it makes
      // the vector graph feel broken on dense repos because pan/zoom can leave
      // users looking at nodes only until the next render.
      hideEdgesOnMove: false,
      hideLabelsOnMove: vizType === 'vector' ? false : true,
      enableEdgeEvents: false,        // Disables all edge events (click, hover, wheel)
      zIndex: true,                   // Important nodes render on top
      defaultEdgeColor: "#334155",    // Fast rendering without lookup
    });

    // Coalesce movement refreshes into a single render frame.
    let moveTimeout: NodeJS.Timeout | null = null;
    const scheduleRefresh = () => {
      if (moveTimeout) clearTimeout(moveTimeout);
      moveTimeout = setTimeout(() => {
        scheduleSigmaRefresh();
        moveTimeout = null;
      }, 80);
    };

    // Restore edges after zoom/wheel events
    sigma.on("wheelStage", () => scheduleRefresh());
    // Restore edges after pan/drag completes
    sigma.on("upStage", () => scheduleRefresh());

    sigma.on("clickNode", ({ node }) => {
      const nodeData = nodeLookup.get(node);
      const sourceNodeId = nodeData?.metadata?.sourceNodeId;
      onSelect(typeof sourceNodeId === 'string' ? sourceNodeId : node);
    });

    // Hover dimming: applied directly on graph attributes inside the Sigma event
    // handlers to avoid triggering React re-renders on every mousemove.
    // Uses a ref snapshot of applyFocusState so the closure is always fresh.
    const applyHoverRef = { fn: null as null | ((id: string | null) => void) };
    const hoverDimHandler = (hoverId: string | null) => {
      if (applyHoverRef.fn) applyHoverRef.fn(hoverId);
    };
    sigma.on('enterNode', ({ node }) => hoverDimHandler(node));
    sigma.on('leaveNode', () => hoverDimHandler(null));
    // Expose setter so the applyFocusState callback can be injected after mount
    (sigma as any)._hoverApplyRef = applyHoverRef;

    // Context menu on right-click
    sigma.on("rightClickNode", ({ node, event }) => {
      event.original.preventDefault();
      const nodeData = nodeLookup.get(node);
      onContextMenu(event.x, event.y, node, nodeData?.name ?? node);
    });
    sigma.on("rightClickStage", () => onContextMenu(0, 0, '', ''));
    sigma.on("clickStage", () => onContextMenu(0, 0, '', ''));

    sigma.on("afterRender", () => {
      const miniMap = miniMapRef.current;
      if (!miniMap) return;
      const context = miniMap.getContext("2d");
      if (!context) return;

      context.clearRect(0, 0, miniMap.width, miniMap.height);
      context.fillStyle = themeColor('--panel');
      context.fillRect(0, 0, miniMap.width, miniMap.height);

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      graph.forEachNode((id: string, attrs: NodeAttributes) => {
        if (attrs.hidden) return;
        minX = Math.min(minX, Number(attrs.x));
        maxX = Math.max(maxX, Number(attrs.x));
        minY = Math.min(minY, Number(attrs.y));
        maxY = Math.max(maxY, Number(attrs.y));
      });

      if (!Number.isFinite(minX) || !Number.isFinite(minY)) return;

      const pad = 8;
      const rangeX = maxX - minX || 1;
      const rangeY = maxY - minY || 1;
      const width = miniMap.width - pad * 2;
      const height = miniMap.height - pad * 2;

      graph.forEachNode((id: string, attrs: NodeAttributes) => {
        if (attrs.hidden) return;
        const x = pad + ((Number(attrs.x) - minX) / rangeX) * width;
        const y = pad + ((Number(attrs.y) - minY) / rangeY) * height;
        context.fillStyle = attrs.color ?? '#64748b';
        context.beginPath();
        context.arc(x, y, Math.max(1, Math.min(2.2, Number(attrs.size ?? 2) / 5)), 0, Math.PI * 2);
        context.fill();
      });

      const cameraState = sigma.getCamera().getState();
      const viewportWidth = (1 / cameraState.ratio) * rangeX * 0.38;
      const viewportHeight = (1 / cameraState.ratio) * rangeY * 0.38;
      const viewportX = pad + ((cameraState.x - viewportWidth / 2 - minX) / rangeX) * width;
      const viewportY = pad + ((cameraState.y - viewportHeight / 2 - minY) / rangeY) * height;
      const viewportW = (viewportWidth / rangeX) * width;
      const viewportH = (viewportHeight / rangeY) * height;

      context.strokeStyle = themeColor('--accent');
      context.lineWidth = 1.5;
      context.strokeRect(viewportX, viewportY, viewportW, viewportH);
    });

    sigmaRef.current = sigma;
    graphRef.current = graph;
    lastAppliedLayoutRef.current = null;
    projectSphere();

    return () => {
      cancelled = true;
      if (refreshRafRef.current !== null) {
        cancelAnimationFrame(refreshRafRef.current);
        refreshRafRef.current = null;
      }
      if (moveTimeout) clearTimeout(moveTimeout);
      sigma.kill();
      sigmaRef.current = null;
      graphRef.current = null;
    };
  }, [visualPayload, vizType, viewMode, onSelect, projectSphere, communityLookup, canvasSize, darkMode]);

  // App-level shortcuts reach whichever renderer is active through these refs.
  useEffect(() => {
    const handleZoom = (event: Event) => zoomRef.current((event as CustomEvent).detail.direction === 'in' ? 0.72 : 1.38);
    const handleFit = () => fitRef.current();
    window.addEventListener('codebrain:zoom', handleZoom);
    window.addEventListener('codebrain:fit', handleFit);
    return () => {
      window.removeEventListener('codebrain:zoom', handleZoom);
      window.removeEventListener('codebrain:fit', handleFit);
    };
  }, []);

  // Track last applied focus so we can undo it cheaply on the next hover
  const lastFocusRef = useRef<{ focusId: string | null; neighbors: Set<string> }>({
    focusId: null,
    neighbors: new Set(),
  });
  const hoverRafRef = useRef<number | null>(null);

  // Helper: apply dim/highlight state for a given focusId to only affected nodes
  const applyFocusState = useCallback((
    graph: any,
    focusId: string | null,
    selectedId: string | null,
  ) => {
    const neighbors = new Set<string>();
    if (focusId && graph.hasNode(focusId)) {
      neighbors.add(focusId);
      graph.forEachNeighbor(focusId, (n: string) => neighbors.add(n));
    }
    lastFocusRef.current = { focusId, neighbors };

    graph.forEachNode((id: string, attrs: NodeAttributes) => {
      const related = !focusId || neighbors.has(id);
      const emphasis = id === selectedId
        ? (vizType === 'vector' ? 1.12 : 1.3)
        : related
          ? (vizType === 'vector' ? 1 : 1.05)
          : (vizType === 'vector' ? 0.82 : 0.7);
      const baseColor = String(attrs.baseColor || attrs.color || "#e2e8f0");

      const opacity = related ? 1.0 : (focusId ? 0.16 : 0.4);
      graph.setNodeAttribute(
        id, "color",
        depthTintedColor(baseColor, attrs, opacity),
      );
      graph.setNodeAttribute(id, "highlighted", id === selectedId || id === focusId);
      graph.setNodeAttribute(id, "forceLabel", id === selectedId || id === focusId);
      graph.setNodeAttribute(id, "zIndex", id === selectedId ? 10 : related ? 2 : 0);
      graph.setNodeAttribute(id, "size", scaledNodeSize(attrs, emphasis));
    });

    graph.forEachEdge((edgeId: string, attrs: EdgeAttributes, source: string, target: string) => {
      const sourceVisible = !graph.getNodeAttribute(source, "hidden");
      const targetVisible = !graph.getNodeAttribute(target, "hidden");
      const related = !focusId || neighbors.has(source) || neighbors.has(target);
      const baseColor = String(attrs.baseColor || attrs.color || "#64748b");
      const baseSize = Number((attrs as any).baseSize ?? attrs.size ?? 0.8);
      const edgeOpacity = focusId ? (related ? 0.8 : 0.04) : 0.24;
      graph.setEdgeAttribute(edgeId, "hidden", !(sourceVisible && targetVisible));
      graph.setEdgeAttribute(edgeId, "color", fade(baseColor, edgeOpacity));
      graph.setEdgeAttribute(edgeId, "size", sourceVisible && targetVisible ? (focusId ? (related ? 2.2 : 0.35) : baseSize) : 0.25);
    });
  }, [nodeLookup, vizType]);

  // Selection effect: runs on click, camera animation, and type filter, but not hover.
  useEffect(() => {
    const graph = graphRef.current;
    const sigma = sigmaRef.current;
    if (!graph || !sigma) return;
    if (hasGraphOverlay) return;

    applyFocusState(graph, selectedId, selectedId);

    if (selectedId && graph.hasNode(selectedId) && !cameraLocked) {
      const position = sigma.getNodeDisplayData(selectedId);
      const camera = sigma.getCamera();
      const currentState = camera.getState();
      if (position) {
        const dx = position.x - currentState.x;
        const dy = position.y - currentState.y;
        const distance = Math.sqrt(dx * dx + dy * dy);
        const viewportRadius = 1 / currentState.ratio;
        if (distance > viewportRadius * 0.6) {
          sigma.getCamera().animate(
            { x: position.x, y: position.y, ratio: Math.min(currentState.ratio, 0.7) },
            { duration: 300 },
          );
        }
      }
    }

    requestAnimationFrame(() => { sigma.refresh(); });
  }, [selectedId, cameraLocked, applyFocusState, hasGraphOverlay]);

  // Hover effect: wired directly into Sigma events (not React state) to avoid
  // re-renders on every mousemove. We inject applyFocusState into the sigma
  // hover ref so the event handler always calls the latest closure.
  useEffect(() => {
    const sigma = sigmaRef.current;
    const graph = graphRef.current;
    if (!sigma || !graph) return;
    const applyHoverRef = (sigma as any)._hoverApplyRef;
    if (!applyHoverRef) return;

    applyHoverRef.fn = (hoverId: string | null) => {
      if (hasGraphOverlayRef.current) return;
      if (hoverRafRef.current !== null) cancelAnimationFrame(hoverRafRef.current);
      // When hovering a node: dim everything except it and its neighbors.
      // When leaving: restore to selection focus (or no focus).
      hoverRafRef.current = requestAnimationFrame(() => {
        hoverRafRef.current = null;
        const effectiveFocus = hoverId ?? selectedId;
        applyFocusState(graph, effectiveFocus, selectedId);
        sigma.refresh();
      });
    };

    return () => {
      if (hoverRafRef.current !== null) {
        cancelAnimationFrame(hoverRafRef.current);
        hoverRafRef.current = null;
      }
      if (applyHoverRef) applyHoverRef.fn = null;
    };
  }, [selectedId, applyFocusState]);

  // View mode effect: recolor nodes based on selected visualization mode
  useEffect(() => {
    const sigma = sigmaRef.current;
    const graph = graphRef.current;
    if (!sigma || !graph) return;
    if (hasGraphOverlay) return;

    graph.forEachNode((id: string) => {
      const nodeData = nodeLookup.get(id);
      if (!nodeData) return;

      const color = colorForViewMode(nodeData, viewMode, churnData);
      graph.setNodeAttribute(id, 'color', color);
      graph.setNodeAttribute(id, 'baseColor', color);
      graph.setNodeAttribute(id, 'color', depthTintedColor(color, {
        depthScale: graph.getNodeAttribute(id, 'depthScale'),
      }));
    });

    // Use requestAnimationFrame to batch refresh and prevent flashing
    requestAnimationFrame(() => {
      sigma.refresh();
    });
  }, [viewMode, vizType, nodeLookup, hasGraphOverlay, churnData]);

  // Search dimming effect: dim non-matching nodes as user types
  useEffect(() => {
    const sigma = sigmaRef.current;
    const graph = graphRef.current;
    if (!sigma || !graph) return;
    if (hasGraphOverlay) return;

    if (selectedId && searchQuery.length > 0) return;

    if (searchQuery.length === 0) {
      graph.forEachNode((id: string) => {
        const nodeData = nodeLookup.get(id);
        if (!nodeData) return;
        const color = colorForViewMode(nodeData, viewMode, churnData);
        graph.setNodeAttribute(id, 'baseColor', color);
        graph.setNodeAttribute(id, 'color', depthTintedColor(color, {
          depthScale: graph.getNodeAttribute(id, 'depthScale'),
        }));
      });
      requestAnimationFrame(() => {
        sigma.refresh();
      });
      return;
    }

    if (searchQuery.length < 2) {
      return;
    }

    const lower = searchQuery.toLowerCase();
    graph.forEachNode((id: string) => {
      const nodeData = nodeLookup.get(id);
      if (!nodeData) return;

      const matches = nodeData.name?.toLowerCase().includes(lower) ||
        nodeData.fullName?.toLowerCase().includes(lower) ||
        nodeFilePath(nodeData).toLowerCase().includes(lower);

      const baseColor = colorForViewMode(nodeData, viewMode, churnData);
      const color = matches
        ? depthTintedColor(baseColor, { depthScale: graph.getNodeAttribute(id, 'depthScale') })
        : 'rgba(71,85,105,0.2)';
      graph.setNodeAttribute(id, 'color', color);
    });

    // Use requestAnimationFrame to batch refresh and prevent flashing
    requestAnimationFrame(() => {
      sigma.refresh();
    });
  }, [searchQuery, nodeLookup, selectedId, viewMode, hasGraphOverlay, churnData]);

  const overlayWasActiveRef = useRef(false);

  useEffect(() => {
    const graph = graphRef.current;
    const sigma = sigmaRef.current;
    if (!graph || !sigma) return;

    const activeOverlay = pathNodes.size > 0 ? pathNodes : blastNodes;
    const sourceId = pathNodes.size > 0 ? pathSourceId : blastSourceId;
    const mode = pathNodes.size > 0 ? 'path' : 'blast';

    if (activeOverlay.size === 0) {
      if (overlayWasActiveRef.current) {
        overlayWasActiveRef.current = false;
        applyFocusState(graph, selectedId, selectedId);
        requestAnimationFrame(() => sigma.refresh());
      }
      return;
    }

    overlayWasActiveRef.current = true;

    graph.forEachNode((id: string, attrs: NodeAttributes) => {
      const isSource = id === sourceId;
      const isActive = activeOverlay.has(id);
      const emphasis = mode === 'path'
        ? (isActive ? (isSource ? 1.22 : 1.08) : 0.62)
        : (isSource ? 1.28 : isActive ? 1.04 : 0.68);

      graph.setNodeAttribute(id, 'forceLabel', isSource || isActive);
      graph.setNodeAttribute(id, 'highlighted', isSource || isActive);
      graph.setNodeAttribute(id, 'zIndex', isSource ? 20 : isActive ? 12 : 0);

      if (mode === 'path') {
        graph.setNodeAttribute(id, 'color', isActive ? '#22c55e' : 'rgba(71,85,105,0.12)');
      } else {
        // Blast radius: source = gold (the changed file), affected = orange, rest = dimmed
        graph.setNodeAttribute(
          id,
          'color',
          isSource ? '#fbbf24' : isActive ? '#f97316' : 'rgba(71,85,105,0.12)',
        );
      }
      graph.setNodeAttribute(id, 'size', scaledNodeSize(attrs, emphasis));
    });

    graph.forEachEdge((edgeId: string, attrs: EdgeAttributes, source: string, target: string) => {
      const sourceActive = activeOverlay.has(source);
      const targetActive = activeOverlay.has(target);
      const related = sourceActive && targetActive;
      graph.setEdgeAttribute(edgeId, 'hidden', false);
      graph.setEdgeAttribute(edgeId, 'color', related ? (mode === 'path' ? '#22c55e' : '#f97316') : 'rgba(71,85,105,0.08)');
      graph.setEdgeAttribute(edgeId, 'size', related ? 2.6 : 0.35);
    });

    requestAnimationFrame(() => sigma.refresh());
  }, [
    applyFocusState,
    blastNodes,
    blastSourceId,
    nodeLookup,
    pathNodes,
    pathSourceId,
    selectedId,
  ]);

  const applyLayout = useCallback((mode: LayoutMode): boolean => {
    const graph = graphRef.current;
    const sigma = sigmaRef.current;
    const container = containerRef.current;
    if (!graph || !sigma || !container) return false;
    if (hasGraphOverlayRef.current) return false;

    const nodes = graph.nodes().map((id: string) => ({
      id,
      type: nodeLookup.get(id)?.type ?? 'file',
      ...graph.getNodeAttributes(id),
    }));
    if (nodes.length === 0) return false;

    const width = Math.max(640, container.offsetWidth || 1);
    const height = Math.max(480, container.offsetHeight || 1);

    if (mode === 'radial') {
      const radius = Math.min(width, height) * 0.35;
      nodes.forEach((node: any, index: number) => {
        const angle = (index / nodes.length) * 2 * Math.PI;
        graph.setNodeAttribute(node.id, 'x', Math.cos(angle) * radius);
        graph.setNodeAttribute(node.id, 'y', Math.sin(angle) * radius);
      });
    } else if (mode === 'hierarchical') {
      const layerOrder: Record<string, number> = {
        project: 0,
        file: 1,
        module: 2,
        class: 3,
        function: 4,
        method: 5,
        route: 6,
        test: 7,
        config: 8,
      };
      const groups = new Map<number, string[]>();
      nodes.forEach((node: any) => {
        const layer = layerOrder[node.type] ?? 4;
        groups.set(layer, [...(groups.get(layer) ?? []), node.id]);
      });
      const ordered = [...groups.entries()].sort(([a], [b]) => a - b);
      const graphWidth = Math.min(width * 0.78, ordered.length * 220);
      const startX = -graphWidth / 2;
      ordered.forEach(([, ids], layerIndex) => {
        const x = startX + ((layerIndex + 0.5) / ordered.length) * graphWidth;
        const layerHeight = Math.min(height * 0.78, Math.max(260, ids.length * 28));
        ids.forEach((id, index) => {
          graph.setNodeAttribute(id, 'x', x);
          graph.setNodeAttribute(id, 'y', -layerHeight / 2 + ((index + 1) / (ids.length + 1)) * layerHeight);
        });
      });
    } else if (mode === 'grid') {
      const columns = Math.ceil(Math.sqrt(nodes.length));
      const rows = Math.ceil(nodes.length / columns);
      const cellWidth = Math.min(120, width / Math.max(1, columns));
      const cellHeight = Math.min(90, height / Math.max(1, rows));
      nodes.forEach((node: any, index: number) => {
        graph.setNodeAttribute(node.id, 'x', (index % columns - (columns - 1) / 2) * cellWidth);
        graph.setNodeAttribute(node.id, 'y', (Math.floor(index / columns) - (rows - 1) / 2) * cellHeight);
      });
    } else {
      const inferred = forceAtlas2.inferSettings(graph);
      forceAtlas2.assign(graph, {
        iterations: Math.min(120, Math.max(40, graph.order)),
        settings: { ...inferred, gravity: 0.05, scalingRatio: 18, adjustSizes: true },
      });
    }

    graph.forEachNode((id: string, attrs: NodeAttributes) => {
      graph.setNodeAttribute(id, 'baseX', attrs.x);
      graph.setNodeAttribute(id, 'baseY', attrs.y);
      graph.setNodeAttribute(id, 'baseZ', attrs.z ?? 0);
    });
    sigma.getCamera().animatedReset({ duration: 400 });
    projectSphere();
    sigma.refresh();
    return true;
  }, [nodeLookup, projectSphere]);

  useEffect(() => {
    if (lastAppliedLayoutRef.current === layoutMode) return;
    const frame = requestAnimationFrame(() => {
      if (lastAppliedLayoutRef.current === layoutMode) return;
      const applied = applyLayout(layoutMode);
      if (applied) {
        lastAppliedLayoutRef.current = layoutMode;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [applyLayout, layoutMode]);

  const handleLayoutModeChange = useCallback((mode: LayoutMode) => {
    onLayoutModeChange(mode);
    lastAppliedLayoutRef.current = null;

    // Apply immediately for Sigma-backed views so the button click visibly
    // changes the graph in the same interaction, not only after a remount.
    const appliedNow = applyLayout(mode);
    if (appliedNow) {
      lastAppliedLayoutRef.current = mode;
      return;
    }

    requestAnimationFrame(() => {
      const applied = applyLayout(mode);
      if (applied) {
        lastAppliedLayoutRef.current = mode;
      }
    });
  }, [applyLayout, onLayoutModeChange]);

  const isSigmaViz = vizType === 'symbols' || vizType === 'vector';
  const isTreemapViz = vizType === 'treemap';
  const isD3Viz = !isSigmaViz && !isTreemapViz;

  const withD3Viewport = (action: (svg: any, zoomBehavior: any) => void, warning: string) => {
    const svg = d3SvgRef.current;
    const zoomBehavior = d3ZoomRef.current;
    if (!svg || !zoomBehavior) {
      console.warn(warning);
      return;
    }
    action(svg, zoomBehavior);
  };

  const exportPNG = () => {
    try {
      if (isSigmaViz) {
        const sigma = sigmaRef.current;
        if (!sigma) {
          console.warn('Export PNG: Sigma instance not found');
          showNotification('Cannot export: Graph not fully loaded. Please wait and try again.', 'error');
          return;
        }
        const canvas = sigma.getContainer().querySelector('canvas') as HTMLCanvasElement | null;
        if (!canvas) {
          console.warn('Export PNG: Canvas element not found');
          showNotification('Cannot export: Canvas not found. Please try again.', 'error');
          return;
        }
        const output = document.createElement('canvas');
        output.width = canvas.width;
        output.height = canvas.height;
        const context = output.getContext('2d');
        if (!context) {
          showNotification('Cannot export: Failed to create canvas context.', 'error');
          return;
        }
        context.fillStyle = themeColor('--bg');
        context.fillRect(0, 0, output.width, output.height);
        context.drawImage(canvas, 0, 0);
        const link = document.createElement('a');
        link.download = `code-brain-${vizType}.png`;
        link.href = output.toDataURL('image/png');
        link.click();
        showNotification('✓ PNG exported successfully');
      } else {
        const container = d3StageRef.current;
        if (!container) {
          console.warn('Export PNG: Container not found');
          showNotification('Cannot export: Graph container not found. Please try again.', 'error');
          return;
        }
        const svg = container.querySelector('svg');
        if (!svg) {
          console.warn('Export PNG: SVG element not found in container');
          showNotification('Cannot export: SVG not found. Make sure the graph is fully rendered.', 'error');
          return;
        }
        const serializer = new XMLSerializer();
        let svgStr = resolveThemeColors(serializer.serializeToString(svg));
        
        if (!svgStr.includes('background-color')) {
          svgStr = svgStr.replace('<svg ', `<svg style="background-color:${themeColor('--bg')};" `);
        }

        const img = new Image();
        const svgBlob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(svgBlob);
        
        img.onload = () => {
          const output = document.createElement('canvas');
          output.width = svg.clientWidth || 1920;
          output.height = svg.clientHeight || 1080;
          const context = output.getContext('2d');
          if (!context) {
            showNotification('Cannot export: Failed to create canvas context.', 'error');
            URL.revokeObjectURL(url);
            return;
          }
          context.fillStyle = themeColor('--bg');
          context.fillRect(0, 0, output.width, output.height);
          context.drawImage(img, 0, 0);
          
          const link = document.createElement('a');
          link.download = `code-brain-${vizType}.png`;
          link.href = output.toDataURL('image/png');
          link.click();
          URL.revokeObjectURL(url);
          showNotification('✓ PNG exported successfully');
        };
        img.onerror = () => {
          console.error('Export PNG: Failed to load SVG as image');
          showNotification('Failed to export PNG. The graph may be too complex. Try exporting as SVG instead.', 'error');
          URL.revokeObjectURL(url);
        };
        img.src = url;
      }
    } catch (error) {
      console.error('Failed to export PNG:', error);
      showNotification('Failed to export PNG. Check console for details.', 'error');
    }
  };

  const exportJSON = () => {
    try {
      const data = {
        exportedAt: new Date().toISOString(),
        vizType,
        nodes: visualPayload.nodes.map(n => ({
          id: n.id,
          name: n.name,
          type: n.type,
          file: n.file,
          degree: n.degree,
          rank: n.rank?.score,
          folder: folderLabel(n),
          isDead: n.metadata?.isDead,
          isBridge: n.metadata?.isBridge,
        })),
        edges: visualPayload.edges.map(e => ({
          id: e.id,
          from: e.from,
          to: e.to,
          type: e.type,
          resolved: e.resolved,
        })),
        stats: visualPayload.stats,
      };
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.download = 'code-brain-graph.json';
      link.href = URL.createObjectURL(blob);
      link.click();
      URL.revokeObjectURL(link.href);
      showNotification('✓ Graph JSON exported successfully');
    } catch (error) {
      console.error('Failed to export JSON:', error);
      showNotification('Failed to export JSON. Check console for details.', 'error');
    }
  };

  const exportAIJSON = async () => {
    try {
      console.info('Fetching AI export from server...');
      
      // Call the backend API endpoint with no token limit for full export
      // This matches the CLI behavior when no maxTokens is specified
      const response = await fetch('/api/export/ai?maxTokens=200000');
      
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Unknown error' }));
        throw new Error(error.error || `Server returned ${response.status}`);
      }
      
      const aiBundle = await response.json();
      
      // Download the AI export
      const blob = new Blob([JSON.stringify(aiBundle, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.download = 'code-brain-ai-analysis.json';
      link.href = URL.createObjectURL(blob);
      link.click();
      URL.revokeObjectURL(link.href);
      showNotification('✓ AI JSON exported successfully');
    } catch (error) {
      console.error('Failed to export AI JSON:', error);
      showNotification(`Failed to export AI JSON: ${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  };

  const exportMarkdown = () => {
    try {
      const nodes = visualPayload.nodes;
      const topHubs = [...nodes].sort((a, b) => (b.degree || 0) - (a.degree || 0)).slice(0, 15);
      const deadNodes = nodes.filter(n => n.metadata?.isDead);
      const bridgeNodes = nodes.filter(n => n.metadata?.isBridge);
      const cycles = visualPayload.analytics?.cycles ?? [];

      const lines = [
        `# Code-Brain Graph Report`,
        ``,
        `> Generated: ${new Date().toLocaleString()}`,
        ``,
        `## Overview`,
        ``,
        `| Metric | Value |`,
        `|--------|-------|`,
        `| Nodes | ${nodes.length} |`,
        `| Edges | ${visualPayload.edges.length} |`,
        `| Clusters | ${visualPayload.analytics?.communities?.length ?? 0} |`,
        `| Unresolved Edges | ${visualPayload.analytics?.health?.unresolvedEdges ?? 0} |`,
        ``,
        `## Top Signal Hubs (by degree)`,
        ``,
        ...topHubs.map(n => `- **${n.name}** (${n.type}) — degree ${n.degree}, rank ${n.rank?.score?.toFixed(3) ?? 'n/a'}`),
        ``,
        deadNodes.length > 0 ? `## Dead Code (${deadNodes.length} nodes)` : '',
        deadNodes.length > 0 ? `` : '',
        ...deadNodes.slice(0, 20).map(n => `- ${n.name} (${n.file ?? 'unknown'})`),
        deadNodes.length > 0 ? `` : '',
        bridgeNodes.length > 0 ? `## Bridge Nodes (${bridgeNodes.length} critical connectors)` : '',
        bridgeNodes.length > 0 ? `` : '',
        ...bridgeNodes.slice(0, 10).map(n => `- **${n.name}** — removing this breaks graph connectivity`),
        bridgeNodes.length > 0 ? `` : '',
        cycles.length > 0 ? `## Circular Dependencies (${cycles.length})` : '',
        cycles.length > 0 ? `` : '',
        ...cycles.slice(0, 10).map((cycle: string[], i: number) => `${i + 1}. ${cycle.join(' → ')}`),
      ].filter(l => l !== undefined);

      const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
      const link = document.createElement('a');
      link.download = 'code-brain-report.md';
      link.href = URL.createObjectURL(blob);
      link.click();
      URL.revokeObjectURL(link.href);
      showNotification('✓ Markdown report exported successfully');
    } catch (error) {
      console.error('Failed to export Markdown:', error);
      showNotification('Failed to export Markdown. Check console for details.', 'error');
    }
  };

  const exportSVG = () => {
    try {
      const container = d3StageRef.current;
      if (!container) {
        console.warn('Export SVG: Container not found');
        showNotification('Cannot export: Graph container not found. Please try again.', 'error');
        return;
      }
      const svg = container.querySelector('svg');
      if (!svg) {
        console.warn('Export SVG: SVG element not found in container');
        showNotification('Cannot export: SVG not found. Make sure the graph is fully rendered.', 'error');
        return;
      }
      const serializer = new XMLSerializer();
      const svgStr = resolveThemeColors(serializer.serializeToString(svg));
      const blob = new Blob([svgStr], { type: 'image/svg+xml' });
      const link = document.createElement('a');
      link.download = `code-brain-${vizType}.svg`;
      link.href = URL.createObjectURL(blob);
      link.click();
      URL.revokeObjectURL(link.href);
      showNotification('✓ SVG exported successfully');
    } catch (error) {
      console.error('Failed to export SVG:', error);
      showNotification('Failed to export SVG. Check console for details.', 'error');
    }
  };

  useEffect(() => {
    const container = d3StageRef.current;
    if (!container || vizType === 'symbols' || vizType === 'vector' || vizType === 'treemap') {
      // Clear refs when not using D3 visualizations
      if (vizType === 'symbols' || vizType === 'vector' || vizType === 'treemap') {
        d3SvgRef.current = null;
        d3ZoomRef.current = null;
      }
      return;
    }

    const rect = container.getBoundingClientRect();
    const width = Math.max(720, rect.width || 1);
    const height = Math.max(520, rect.height || 1);
    const nodes = visualPayload.nodes.map((node) => ({
      ...node,
      folder: folderLabel(node),
      folderPath: folderLabel(node),
      weight: fileWeight(node),
      radius: Math.max(7, Math.min(30, 7 + Math.sqrt(node.degree || 1) * 2.6)),
    }));
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const links = visualPayload.edges
      .map((edge) => ({
        ...edge,
        sourceNode: nodeById.get(edge.from),
        targetNode: nodeById.get(edge.to),
        weight: Number(edge.metadata?.count ?? 1),
      }))
      .filter((edge) => edge.sourceNode && edge.targetNode);

    let simulation: d3.Simulation<any, undefined> | null = null;
    container.innerHTML = '';

    const svg = d3
      .select(container)
      .append('svg')
      .attr('width', width)
      .attr('height', height)
      .attr('viewBox', `0 0 ${width} ${height}`)
      .attr('role', 'img');

    const rootLayer = svg.append('g');
    const zoom = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.12, 8])
      .on('zoom', (event) => {
        rootLayer.attr('transform', event.transform);
        // Labels divide their size by --zoom, so they stay readable at any scale.
        rootLayer.style('--zoom', event.transform.k).classed('zoomed-in', event.transform.k > 1.5);
      });
    svg.call(zoom as any);
    d3ZoomRef.current = zoom;
    d3SvgRef.current = svg;
    d3NodesRef.current = nodes;

    const selectNode = (node: GraphNode) => onSelect(selectSourceNodeId(node));

    const drawForceGraph = () => {
      const isFolderGraph = vizType === 'graph';
      const linkLayer = rootLayer.append('g').attr('class', 'codeflow-links');
      const hullLayer = rootLayer.append('g').attr('class', 'codeflow-hulls');
      const nodeLayer = rootLayer.append('g').attr('class', 'codeflow-nodes');
      const labelLayer = rootLayer.append('g').attr('class', 'codeflow-labels');

      const graphLinks = links.map((edge) => ({
        ...edge,
        source: edge.sourceNode!.id,
        target: edge.targetNode!.id,
      }));

      const linkSelection = linkLayer
        .selectAll('path')
        .data(graphLinks)
        .join('path')
        .attr('fill', 'none')
        .attr('stroke', (edge) => folderColor(edge.sourceNode!.folder, edge.resolved ? 0.6 : 0.35))
        .attr('stroke-width', (edge) => Math.max(0.8, Math.min(3.5, Math.sqrt(edge.weight))))
        .attr('stroke-opacity', 0.52);

      const getRadius = (node: any) => isFolderGraph ? Math.max(4, Math.min(18, node.radius * 0.6)) : node.radius;

      const nodeSelection = nodeLayer
        .selectAll('circle')
        .data(nodes)
        .join('circle')
        .attr('r', getRadius)
        .attr('fill', (node) => colorForViewMode(node, viewMode, churnData))
        .attr('stroke', 'var(--bg)')
        .attr('stroke-width', isFolderGraph ? 1.5 : 2.4)
        .style('cursor', 'pointer')
        .on('click', (_event, node) => selectNode(node))
        .on('contextmenu', (event: MouseEvent, node) => {
          event.preventDefault();
          onContextMenu(event.clientX, event.clientY, selectSourceNodeId(node), node.name);
        });

      nodeSelection.append('title').text((node) => `${relPath(nodeFilePath(node))}\n${node.degree} links`);

      const readableNodeLabel = (node: any) => truncateMiddle(shortLabel(node), 24);

      // The two busiest files of each folder are always labelled; the rest appear when zoomed in.
      const major = new Set(
        [...d3.group(nodes, (node) => node.folder).values()].flatMap((group) =>
          [...group].sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0)).slice(0, 2).map((node) => node.id)),
      );
      const nodeLabels = labelLayer
        .selectAll('text')
        .data(nodes)
        .join('text')
        .attr('class', (node) => `node-label${major.has(node.id) ? ' major' : ''}`)
        .attr('dy', '1.05em')
        .text((node) => readableNodeLabel(node));

      const getClusterKey = (node: any) => viewMode === 'layer' ? layerName(node) : node.folder;

      const drawHulls = () => {
        const grouped = d3.group(nodes, getClusterKey);
        // Enhanced styling for vein graph
        const basePad = isFolderGraph ? 22 : 26;
        const fillOpacity = isFolderGraph ? 0.08 : 0.04;
        const strokeOpacity = 0.35;
        const strokeWidth = 1.2;

        const hulls = [...grouped.entries()]
          .map(([clusterKey, groupNodes]) => {
            // Calculate dynamic padding based on cluster size and node spread
            const minX = d3.min(groupNodes, (n: any) => n.x) ?? 0;
            const maxX = d3.max(groupNodes, (n: any) => n.x) ?? 0;
            const minY = d3.min(groupNodes, (n: any) => n.y) ?? 0;
            const maxY = d3.max(groupNodes, (n: any) => n.y) ?? 0;
            
            const spreadX = maxX - minX;
            const spreadY = maxY - minY;
            const maxSpread = Math.max(spreadX, spreadY, 50);
            
            // Dynamic padding: base padding + increase with node count
            const nodeFactor = Math.min(1.8, 1 + Math.log10(groupNodes.length + 1) * 0.3);
            const spreadFactor = Math.max(1, (maxSpread / 200) * 0.4);
            const pad = isFolderGraph ? basePad : basePad * nodeFactor * (1 + spreadFactor);
            
            const points: [number, number][] = [];
            groupNodes.forEach((node: any) => {
              if (isFolderGraph) {
                // Circular point distribution for softer organic boundaries
                for(let i = 0; i < 8; i++) {
                  const angle = (i / 8) * Math.PI * 2;
                  points.push([node.x + Math.cos(angle) * pad, node.y + Math.sin(angle) * pad]);
                }
              } else {
                points.push(
                  [node.x - pad, node.y - pad],
                  [node.x + pad, node.y - pad],
                  [node.x + pad, node.y + pad],
                  [node.x - pad, node.y + pad],
                );
              }
            });
            const hull = d3.polygonHull(points);
            if (!hull) return null;
            const cx = d3.mean(groupNodes, (node: any) => node.x) ?? 0;
            // Position label at TOP of hull (like codeflow), not center
            const cy = d3.min(groupNodes, (node: any) => node.y) ?? 0;
            return { folder: clusterKey, hull, cx, cy, color: viewMode === 'layer' ? bucketColor(clusterKey, 'layer') : folderColor(clusterKey), count: groupNodes.length, pad };
          })
          .filter(Boolean) as Array<{ folder: string; hull: [number, number][]; cx: number; cy: number; color: string; count: number; pad: number }>;

        const hullGroup = hullLayer.selectAll('g').data(hulls, (datum: any) => datum.folder).join('g');
        hullGroup
          .selectAll('path')
          .data((datum) => [datum])
          .join('path')
          .attr('d', (datum) => isFolderGraph ? `${d3.line<[number, number]>().curve(d3.curveCatmullRomClosed)(datum.hull)}` : `${d3.line<[number, number]>()(datum.hull)}Z`)
          .attr('fill', (datum) => hexToRgba(datum.color, fillOpacity))
          .attr('stroke', (datum) => hexToRgba(datum.color, strokeOpacity))
          .attr('stroke-width', strokeWidth);
          
        hullGroup
          .selectAll('text')
          .data((datum) => [datum])
          .join('text')
          .attr('x', (datum) => datum.cx)
          .attr('y', (datum) => datum.cy - datum.pad - 5)
          .attr('fill', (datum) => datum.color)
          .attr('class', 'folder-label')
          .text((datum) => {
            return `${truncateMiddle(datum.folder, 28)} (${datum.count})`;
          });
      };


      // Give every folder its own circle, sized by file count, so groups never overlap.
      const circles = d3.rollups(nodes, (group) => group.length, getClusterKey)
        .sort((a, b) => b[1] - a[1])
        .map(([key, count]) => ({ key, r: 25 * Math.sqrt(count) + 34, x: 0, y: 0 }));
      d3.packSiblings(circles);
      const centers = new Map(circles.map((circle) => [circle.key, circle]));

      let forceLinkDist: any = (edge: any) => isFolderGraph ? 90 : (80 + Math.min(80, edge.weight * 8));
      let forceLinkStrength = isFolderGraph ? 0.004 : 0.28;
      let forceCharge = isFolderGraph ? -40 : -210;
      let forceChargeMax = isFolderGraph ? 90 : 1000;
      let collideRadius: any = (node: any) => isFolderGraph ? getRadius(node) + 11 : node.radius + 13;
      
      let xForce = d3.forceX<any>((node) => isFolderGraph ? centers.get(getClusterKey(node))!.x : width * (0.2 + (stableNumber(node.folderPath) % 600) / 1000)).strength(isFolderGraph ? 0.5 : 0.035);
      let yForce = d3.forceY<any>((node) => isFolderGraph ? centers.get(getClusterKey(node))!.y : height * (0.18 + (stableNumber(`${node.folderPath}:y`) % 640) / 1000)).strength(isFolderGraph ? 0.5 : 0.035);

      if (layoutMode === 'radial') {
        const r = Math.min(width, height) * 0.35;
        nodes.forEach((n: any, i: number) => {
          const angle = (i / nodes.length) * 2 * Math.PI;
          n.targetX = width / 2 + Math.cos(angle) * r;
          n.targetY = height / 2 + Math.sin(angle) * r;
        });
        forceLinkDist = () => isFolderGraph ? 45 : 40;
        forceLinkStrength = 0.05;
        forceCharge = isFolderGraph ? -100 : -60;
        collideRadius = (node: any) => node.radius + 8;
        xForce = d3.forceX<any>((node) => node.targetX).strength(0.8);
        yForce = d3.forceY<any>((node) => node.targetY).strength(0.8);
      } else if (layoutMode === 'hierarchical') {
        const clusters = [...new Set(nodes.map(n => getClusterKey(n)))].sort((a, b) => a.localeCompare(b));
        const numCols = Math.max(3, Math.ceil(Math.sqrt(clusters.length / 1.5)));
        const colW = width / (numCols + 1);
        
        const clusterNodes: Record<string, any[]> = {};
        nodes.forEach((n: any) => {
          const c = getClusterKey(n);
          if (!clusterNodes[c]) clusterNodes[c] = [];
          clusterNodes[c].push(n);
        });

        const clustersInCol: string[][] = Array.from({ length: numCols }, () => []);
        clusters.forEach((c, i) => clustersInCol[i % numCols].push(c));

        clustersInCol.forEach((colClusters, colIndex) => {
          const targetX = (colIndex + 1) * colW;
          let currentY = 100;
          
          colClusters.forEach((c) => {
            const g = clusterNodes[c];
            const clusterHeight = g.length * 30;
            const clusterCenterY = currentY + clusterHeight / 2;
            
            g.forEach((n: any, ni: number) => {
              n.targetX = targetX;
              const yOffset = (ni - g.length / 2) * 25; 
              n.targetY = clusterCenterY + yOffset;
            });
            
            currentY += clusterHeight + 100; // Gap between clusters
          });
        });

        forceLinkDist = () => isFolderGraph ? 30 : 40;
        forceLinkStrength = 0.15;
        forceCharge = isFolderGraph ? -120 : -80;
        forceChargeMax = 300;
        collideRadius = (node: any) => node.radius + 15;
        xForce = d3.forceX<any>((node) => node.targetX || width / 2).strength(0.85);
        yForce = d3.forceY<any>((node) => node.targetY || height / 2).strength(0.7);
      } else if (layoutMode === 'grid') {
        const gridCols = Math.ceil(Math.sqrt(nodes.length));
        const cellW = width / (gridCols + 1);
        const cellH = height / (Math.ceil(nodes.length / gridCols) + 1);
        nodes.forEach((n: any, i: number) => {
          n.targetX = (i % gridCols + 1) * cellW;
          n.targetY = (Math.floor(i / gridCols) + 1) * cellH;
        });
        forceLinkDist = () => isFolderGraph ? 135 : 120;
        forceLinkStrength = 0.02;
        collideRadius = (node: any) => node.radius + 15;
        xForce = d3.forceX<any>((node) => node.targetX).strength(1);
        yForce = d3.forceY<any>((node) => node.targetY).strength(1);
      }

      simulation = d3.forceSimulation(nodes as any[])
        .force('link', d3.forceLink(graphLinks as any[]).id((datum: any) => datum.id).distance(forceLinkDist).strength(forceLinkStrength))
        .force('charge', d3.forceManyBody().strength(forceCharge).distanceMax(forceChargeMax))
        .force('center', layoutMode === 'force' && !isFolderGraph ? d3.forceCenter(width / 2, height / 2) : null)
        .force('collide', d3.forceCollide<any>(collideRadius))
        .force('x', xForce)
        .force('y', yForce)
        .stop();
      // Lay out before the first paint: no jitter, and the result can be fitted to the canvas.
      simulation.tick(nodes.length > 300 ? 160 : 260);
      {
          linkSelection.attr('d', (edge: any) => {
            const sx = edge.source.x;
            const sy = edge.source.y;
            const tx = edge.target.x;
            const ty = edge.target.y;
            const mx = (sx + tx) / 2;
            const my = (sy + ty) / 2 - Math.min(90, Math.hypot(tx - sx, ty - sy) * 0.18);
            return `M${sx},${sy} Q${mx},${my} ${tx},${ty}`;
          });
          nodeSelection.attr('cx', (node: any) => node.x).attr('cy', (node: any) => node.y);
          nodeLabels.attr('x', (node: any) => node.x).attr('y', (node: any) => node.y + getRadius(node));
          if (isFolderGraph) drawHulls();
      }
      requestAnimationFrame(() => fitRef.current());
    };

    const drawMatrix = () => {
      const maxMatrixNodes = Math.min(nodes.length, width < 1100 ? 72 : 108);
      const ordered = [...nodes]
        .sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0))
        .slice(0, maxMatrixNodes)
        .sort((a, b) => a.folder.localeCompare(b.folder) || (b.degree ?? 0) - (a.degree ?? 0));
      const indexById = new Map(ordered.map((node, index) => [node.id, index]));
      const margin = { top: 136, right: 40, bottom: 44, left: 196 };
      const cell = Math.max(10, Math.min(26, Math.floor(Math.min(width - margin.left - margin.right, height - margin.top - margin.bottom) / Math.max(1, ordered.length))));
      const grid = rootLayer.append('g').attr('transform', `translate(${margin.left},${margin.top})`);
      const matrixSize = ordered.length * cell;
      const folderBreaks: Array<{ folder: string; start: number; end: number }> = [];

      ordered.forEach((node, index) => {
        const folder = node.folder;
        const current = folderBreaks[folderBreaks.length - 1];
        if (!current || current.folder !== folder) {
          folderBreaks.push({ folder, start: index, end: index });
        } else {
          current.end = index;
        }
      });

      grid.append('rect')
        .attr('x', -1)
        .attr('y', -1)
        .attr('width', matrixSize + 2)
        .attr('height', matrixSize + 2)
        .attr('rx', 10)
        .attr('fill', 'var(--panel)')
        .attr('stroke', 'var(--line)');

      grid
        .selectAll('rect.bg')
        .data(ordered.flatMap((row, y) => ordered.map((col, x) => ({ row, col, x, y }))))
        .join('rect')
        .attr('x', (datum) => datum.x * cell)
        .attr('y', (datum) => datum.y * cell)
        .attr('width', cell - 1)
        .attr('height', cell - 1)
        .attr('rx', 2)
        .attr('fill', (datum) => datum.x === datum.y ? 'var(--accent-soft)' : 'var(--line)');

      grid.append('g')
        .selectAll('path.folder-break-row')
        .data(folderBreaks)
        .join('path')
        .attr('d', (datum) => `M0,${datum.start * cell - 4} H${matrixSize}`)
        .attr('stroke', 'var(--accent-soft)')
        .attr('stroke-width', 1);

      grid.append('g')
        .selectAll('path.folder-break-col')
        .data(folderBreaks)
        .join('path')
        .attr('d', (datum) => `M${datum.start * cell - 4},0 V${matrixSize}`)
        .attr('stroke', 'var(--accent-soft)')
        .attr('stroke-width', 1);

      const cellLinks = links
        .map((edge) => ({ edge, x: indexById.get(edge.from), y: indexById.get(edge.to) }))
        .filter((datum) => datum.x !== undefined && datum.y !== undefined);

      const rowHighlight = grid.append('rect')
        .attr('fill', 'var(--accent-soft)')
        .attr('rx', 6)
        .style('display', 'none')
        .style('pointer-events', 'none');

      const colHighlight = grid.append('rect')
        .attr('fill', 'var(--accent-soft)')
        .attr('rx', 6)
        .style('display', 'none')
        .style('pointer-events', 'none');

      const showMatrixHighlight = (index: number) => {
        rowHighlight
          .style('display', null)
          .attr('x', -4)
          .attr('y', index * cell - 4)
          .attr('width', matrixSize + 8)
          .attr('height', cell + 8);
        colHighlight
          .style('display', null)
          .attr('x', index * cell - 4)
          .attr('y', -4)
          .attr('width', cell + 8)
          .attr('height', matrixSize + 8);
      };

      const hideMatrixHighlight = () => {
        rowHighlight.style('display', 'none');
        colHighlight.style('display', 'none');
      };

      const linkCells = grid
        .selectAll('rect.link')
        .data(cellLinks)
        .join('rect')
        .attr('x', (datum) => Number(datum.x) * cell)
        .attr('y', (datum) => Number(datum.y) * cell)
        .attr('width', cell - 1)
        .attr('height', cell - 1)
        .attr('rx', 3)
        .attr('fill', (datum) => folderColor(datum.edge.sourceNode!.folder, Math.min(0.92, 0.42 + datum.edge.weight * 0.08)))
        .attr('stroke', (datum) => datum.x === datum.y ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.14)')
        .attr('stroke-width', (datum) => datum.x === datum.y ? 1.2 : 0.6)
        .style('cursor', 'pointer')
        .on('mouseenter', (_event, datum) => {
          showMatrixHighlight(Number(datum.y));
          d3.selectAll<SVGRectElement, any>('rect.link')
            .attr('opacity', 0.16);
          d3.selectAll<SVGTextElement, any>('text.matrix-label')
            .attr('fill', 'var(--muted)');
          linkCells
            .filter((d: any) => d.x === datum.x || d.y === datum.y)
            .attr('opacity', 1);
          rowLabels
            .filter((_d: any, i: number) => i === datum.y)
            .attr('fill', 'var(--accent)');
          colLabels
            .filter((_d: any, i: number) => i === datum.x)
            .attr('fill', 'var(--accent)');
        })
        .on('mouseleave', () => {
          hideMatrixHighlight();
          linkCells.attr('opacity', 1);
          rowLabels.attr('fill', 'var(--muted)');
          colLabels.attr('fill', 'var(--muted)');
        })
        .on('click', (_event, datum) => onSelect(selectSourceNodeId(datum.edge.sourceNode!)));

      linkCells.append('title')
        .text((datum) => `${datum.edge.sourceNode!.name} -> ${datum.edge.targetNode!.name}\n${datum.edge.weight} connections`);

      const rowLabels = grid
        .append('g')
        .selectAll('text.row')
        .data(ordered)
        .join('text')
        .attr('class', 'matrix-label')
        .attr('x', -14)
        .attr('y', (_node, index) => index * cell + cell * 0.72)
        .attr('text-anchor', 'end')
        .attr('fill', 'var(--muted)')
        .attr('font-size', 12)
        .attr('font-weight', (node) => (node.degree ?? 0) > 10 ? 700 : 560)
        .style('cursor', 'pointer')
        .text((node) => truncateMiddle(shortLabel(node), 22))
        .on('mouseenter', (_event, node) => showMatrixHighlight(indexById.get(node.id) ?? 0))
        .on('mouseleave', hideMatrixHighlight)
        .on('click', (_event, node) => onSelect(selectSourceNodeId(node)));

      const colLabels = grid
        .append('g')
        .selectAll('text.col')
        .data(ordered)
        .join('text')
        .attr('class', 'matrix-label')
        .attr('transform', (_node, index) => `translate(${index * cell + cell * 0.6},-16) rotate(-50)`)
        .attr('text-anchor', 'start')
        .attr('fill', 'var(--muted)')
        .attr('font-size', 12)
        .attr('font-weight', (node) => (node.degree ?? 0) > 10 ? 700 : 560)
        .style('cursor', 'pointer')
        .text((node) => truncateMiddle(shortLabel(node), 22))
        .on('mouseenter', (_event, node) => showMatrixHighlight(indexById.get(node.id) ?? 0))
        .on('mouseleave', hideMatrixHighlight)
        .on('click', (_event, node) => onSelect(selectSourceNodeId(node)));

      rootLayer.append('text')
        .attr('x', margin.left)
        .attr('y', margin.top - 96)
        .attr('fill', 'var(--muted)')
        .attr('font-size', 10)
        .attr('font-weight', 700)
        .attr('letter-spacing', '0.08em')
        .text('TARGET FILES');

    };

    const drawTree = () => {
      const root: any = { name: 'root', children: [], path: 'root', branchCount: 0, leafCount: 0 };
      const ensureChild = (parent: any, name: string, path: string) => {
        parent.children ??= [];
        let child = parent.children.find((item: any) => item.name === name);
        if (!child) {
          child = { name, path, children: [], branchCount: 0, leafCount: 0 };
          parent.children.push(child);
        }
        return child;
      };

      nodes.forEach((node) => {
        const parts = relPath(nodeFilePath(node)).split('/');
        if (parts.length === 0) return;
        let cursor = root;
        parts.forEach((part, index) => {
          const path = parts.slice(0, index + 1).join('/');
          cursor = ensureChild(cursor, part, path);
          cursor.branchCount = (cursor.branchCount || 0) + (index < parts.length - 1 ? 1 : 0);
          cursor.leafCount += 1;
        });
        cursor.node = node;
        delete cursor.children;
      });

      const initialExpanded = new Set(expandedTreePaths);
      if (initialExpanded.size === 1 && initialExpanded.has('root')) {
        (root.children || [])
          .slice()
          .sort((a: any, b: any) => (b.leafCount || 0) - (a.leafCount || 0))
          .slice(0, width < 1100 ? 3 : 4)
          .forEach((child: any) => initialExpanded.add(child.path));
      }

      const hierarchy = d3.hierarchy(root, (datum: any) => {
        const children = [...(datum.children || [])]
          .sort((a: any, b: any) => (b.leafCount || 0) - (a.leafCount || 0) || a.name.localeCompare(b.name));
        if (datum.path === 'root') return children;
        if (datum.node) return undefined;
        return initialExpanded.has(datum.path) ? children : undefined;
      });

      const descendants = hierarchy.descendants();
      const hasHiddenDescendants = new Set<string>();
      descendants.forEach((datum) => {
        if (!datum.data.children?.length || datum.data.node) return;
        if (!initialExpanded.has(datum.data.path) && datum.data.path !== 'root') {
          hasHiddenDescendants.add(datum.data.path);
        }
      });

      const tree = d3.tree<any>()
        .nodeSize([30, Math.max(150, Math.min(240, width / Math.max(3.2, hierarchy.height + 1)))])
        .separation((a, b) => a.parent === b.parent ? 1.15 : 1.5);
      tree(hierarchy);
      const allDesc = hierarchy.descendants();
      const minX = d3.min(allDesc, (datum) => datum.x) ?? 0;
      const maxX = d3.max(allDesc, (datum) => datum.x) ?? 0;
      const contentHeight = Math.max(1, maxX - minX);
      const initialScale = 1; // Always use scale 1, let user zoom as needed
      const group = rootLayer.append('g').attr('transform', `translate(96,${Math.max(84, (height - contentHeight * initialScale) / 2) - minX * initialScale}) scale(${initialScale})`);
      const linkGen = d3.linkHorizontal<any, any>().x((datum) => datum.y).y((datum) => datum.x);

      group.selectAll('path')
        .data(hierarchy.links())
        .join('path')
        .attr('d', linkGen)
        .attr('fill', 'none')
        .attr('stroke', 'var(--line)') // Increased opacity from 0.14 to 0.2
        .attr('stroke-width', 2); // Increased from 1.6 to 2

      const treeNodes = group.selectAll('g.node')
        .data(hierarchy.descendants())
        .join('g')
        .attr('class', 'tree-node')
        .attr('transform', (datum) => `translate(${datum.y},${datum.x})`)
        .style('cursor', (datum) => (datum.data.node || datum.data.children?.length) ? 'pointer' : 'default')
        .on('click', (_event, datum) => {
          if (datum.data.node) {
            selectNode(datum.data.node);
            return;
          }
          if (datum.data.children?.length) {
            setExpandedTreePaths((current) => {
              const next = new Set(current);
              if (next.has(datum.data.path)) next.delete(datum.data.path);
              else next.add(datum.data.path);
              next.add('root');
              return next;
            });
          }
        })
        .on('mouseenter', function(event, datum) {
          // Highlight the node on hover
          d3.select(this).select('circle')
            .transition()
            .duration(150)
            .attr('r', (d: any) => d.data.node ? 10 : d.data.children?.length ? 9 : 7)
            .attr('stroke-width', 3.5);
          d3.select(this).select('text')
            .transition()
            .duration(150)
            .attr('fill', 'var(--accent)')
            .attr('font-size', (d: any) => d.depth <= 2 ? 14 : 12);
        })
        .on('mouseleave', function(event, datum) {
          // Reset on mouse leave
          d3.select(this).select('circle')
            .transition()
            .duration(150)
            .attr('r', (d: any) => d.data.node ? 8 : d.data.children?.length ? 7 : 6)
            .attr('stroke-width', 2.4);
          d3.select(this).select('text')
            .transition()
            .duration(150)
            .attr('fill', (d: any) => d.data.node ? 'var(--text)' : 'var(--muted)')
            .attr('font-size', (d: any) => d.depth <= 2 ? 13 : 11);
        });

      treeNodes.append('circle')
        .attr('r', (datum) => datum.data.node ? 8 : datum.data.children?.length ? 7 : 6)
        .attr('fill', (datum) => datum.data.node ? folderColor(folderLabel(datum.data.node), 0.95) : 'var(--panel)')
        .attr('stroke', (datum) => hasHiddenDescendants.has(datum.data.path) ? 'var(--accent)' : datum.data.node ? 'var(--bg)' : 'var(--line)')
        .attr('stroke-width', 2.4);

      treeNodes
        .filter((datum: any) => hasHiddenDescendants.has(datum.data.path))
        .append('text')
        .attr('x', 0)
        .attr('y', 3)
        .attr('text-anchor', 'middle')
        .attr('fill', 'var(--accent)')
        .attr('font-size', 10)
        .attr('font-weight', 800)
        .text('+');

      treeNodes.append('title')
        .text((datum) => {
          if (datum.data.node) {
            return `${nodeFilePath(datum.data.node)}\nDegree: ${datum.data.node.degree ?? 0}\nType: ${datum.data.node.type}`;
          }
          const childCount = datum.data.children?.length ?? 0;
          const hiddenLabel = hasHiddenDescendants.has(datum.data.path) ? '\nClick to expand' : childCount > 0 ? '\nClick to collapse' : '';
          return `${datum.data.path || datum.data.name}\n${datum.data.leafCount || childCount} items${hiddenLabel}`;
        });

      const labels = treeNodes.filter((datum) =>
        datum.depth <= 5 ||
        Boolean(datum.data.node && ((datum.data.node.degree ?? 0) >= 1 || datum.depth <= 6)),
      );

      labels.append('text')
        .attr('x', (datum) => datum.children ? -16 : 16)
        .attr('dy', 4)
        .attr('text-anchor', (datum) => datum.children ? 'end' : 'start')
        .attr('fill', (datum) => datum.data.node ? 'var(--text)' : 'var(--muted)')
        .attr('font-size', (datum) => datum.depth <= 2 ? 13 : 11)
        .attr('font-weight', (datum) => datum.depth <= 2 ? 750 : 620)
        .attr('paint-order', 'stroke')
        .attr('stroke', 'var(--bg)')
        .attr('stroke-width', 4)
        .text((datum) => {
          if (!datum.data.node && hasHiddenDescendants.has(datum.data.path)) {
            return `${truncateMiddle(datum.data.name, datum.depth <= 2 ? 28 : 22)} (${datum.data.children?.length ?? 0})`;
          }
          return truncateMiddle(datum.data.name, datum.depth <= 2 ? 32 : 24);
        });

    };

    const drawFlow = () => {
      const nodeGroup = new Map(nodes.map((node) => [node.id, folderLabel(node)]));
      const groupCounts = d3.rollups(nodes, (items) => items.length, (node) => nodeGroup.get(node.id) || node.folder);
      const groupCountMap = new Map(groupCounts);
      const linkGroups = links
        .map((edge) => ({
          source: nodeGroup.get(edge.sourceNode!.id) || edge.sourceNode!.folder,
          target: nodeGroup.get(edge.targetNode!.id) || edge.targetNode!.folder,
          value: edge.weight,
        }))
        .filter((edge) => edge.source && edge.target);

      const activity = new Map<string, number>();
      linkGroups.forEach((edge) => {
        activity.set(edge.source, (activity.get(edge.source) || 0) + edge.value);
        activity.set(edge.target, (activity.get(edge.target) || 0) + edge.value);
      });

      const maxGroups = Math.max(12, Math.min(32, Math.floor(height / 60))); // Increased from 8-16 to 12-32, reduced spacing from 78 to 60
      const groups = [...new Set([...activity.keys(), ...groupCountMap.keys()])]
        .sort((a, b) => {
          const activityDelta = (activity.get(b) || 0) - (activity.get(a) || 0);
          if (activityDelta !== 0) return activityDelta;
          return (groupCountMap.get(b) || 0) - (groupCountMap.get(a) || 0);
        })
        .slice(0, maxGroups);
      const visibleGroups = new Set(groups);
      const aggregated = d3.rollups(
        linkGroups.filter((edge) => visibleGroups.has(edge.source) && visibleGroups.has(edge.target)),
        (items) => d3.sum(items, (edge) => edge.value),
        (edge) => edge.source,
        (edge) => edge.target,
      );

      const flatLinks = aggregated
        .flatMap(([source, targets]) => targets.map(([target, value]) => ({ source, target, value })))
        .sort((a, b) => b.value - a.value);
      const sourceX = 120; // Increased from 80 to give more label space
      const midX = width * 0.5; // Centered from 0.47
      const targetX = width - 160; // Increased margin from 130 to 160
      const yFor = (index: number, count: number) => 70 + (index / Math.max(1, count - 1)) * (height - 140); // Reduced top margin from 88 to 70, bottom from 176 to 140
      const groupY = new Map(groups.map((group, index) => [group, yFor(index, groups.length)]));

      if (flatLinks.length === 0) {
        rootLayer.append('text')
          .attr('x', width / 2)
          .attr('y', height / 2)
          .attr('text-anchor', 'middle')
          .attr('fill', 'var(--muted)')
          .attr('font-size', 15)
          .attr('font-weight', 700)
          .attr('paint-order', 'stroke')
          .attr('stroke', 'var(--bg)')
          .attr('stroke-width', 4)
          .text('No dependency flow found between the visible groups');
      }

      rootLayer.append('text')
        .attr('x', 24)
        .attr('y', 30)
        .attr('fill', 'var(--accent)')
        .attr('font-size', 13)
        .attr('font-weight', 750)
        .attr('paint-order', 'stroke')
        .attr('stroke', 'var(--bg)')
        .attr('stroke-width', 3)
        .text(`Showing ${groups.length} of ${[...new Set([...activity.keys(), ...groupCountMap.keys()])].length} dependency groups • Hover to highlight`);

      const flowPaths = rootLayer.selectAll<SVGPathElement, { source: string; target: string; value: number }>('path.flow-link')
        .data(flatLinks)
        .join('path')
        .attr('class', 'flow-link')
        .attr('d', (edge) => {
          const sy = groupY.get(edge.source) ?? height / 2;
          const ty = groupY.get(edge.target) ?? height / 2;
          const lift = edge.source === edge.target ? Math.max(26, Math.min(80, edge.value * 2.2)) : 0;
          return `M${sourceX + 12},${sy} C${midX},${sy - lift} ${midX},${ty - lift} ${targetX - 12},${ty}`;
        })
        .attr('fill', 'none')
        .attr('stroke', (edge) => edge.source === edge.target ? folderColor(edge.source, 0.26) : folderColor(edge.source, 0.38))
        .attr('stroke-width', (edge) => Math.max(5, Math.min(42, Math.sqrt(edge.value) * 7)))
        .attr('stroke-linecap', 'round')
        .style('cursor', 'pointer')
        .on('mouseenter', function(event, edge) {
          d3.select(this)
            .transition()
            .duration(200)
            .attr('stroke', folderColor(edge.source, 0.8))
            .attr('stroke-width', (d: any) => Math.max(7, Math.min(48, Math.sqrt(d.value) * 8)));
        })
        .on('mouseleave', function(event, edge) {
          d3.select(this)
            .transition()
            .duration(200)
            .attr('stroke', edge.source === edge.target ? folderColor(edge.source, 0.26) : folderColor(edge.source, 0.38))
            .attr('stroke-width', (d: any) => Math.max(5, Math.min(42, Math.sqrt(d.value) * 7)));
        });
      flowPaths.append('title')
        .text((edge) => `${edge.source} -> ${edge.target}: ${edge.value} links`);

      const folderNodes = [
        ...groups.map((folder, index) => ({ folder, x: sourceX, y: yFor(index, groups.length), side: 'source' })),
        ...groups.map((folder, index) => ({ folder, x: targetX, y: yFor(index, groups.length), side: 'target' })),
      ];
      const folderGroups = rootLayer.selectAll('g.flow-folder').data(folderNodes).join('g')
        .attr('class', 'flow-folder')
        .attr('transform', (datum) => `translate(${datum.x},${datum.y})`)
        .style('cursor', 'pointer')
        .on('mouseenter', function() {
          d3.select(this).select('rect')
            .transition()
            .duration(200)
            .attr('width', 24)
            .attr('height', 72)
            .attr('x', -12)
            .attr('y', -36);
          d3.select(this).select('text')
            .transition()
            .duration(200)
            .attr('fill', 'var(--accent)')
            .attr('font-size', 16);
        })
        .on('mouseleave', function() {
          d3.select(this).select('rect')
            .transition()
            .duration(200)
            .attr('width', 20)
            .attr('height', 68)
            .attr('x', -10)
            .attr('y', -34);
          d3.select(this).select('text')
            .transition()
            .duration(200)
            .attr('fill', 'var(--text)')
            .attr('font-size', 14);
        });
      folderGroups.append('rect')
        .attr('x', -10)
        .attr('y', -34)
        .attr('width', 20)
        .attr('height', 68)
        .attr('rx', 5)
        .attr('fill', (datum) => folderColor(datum.folder, 0.95));
      folderGroups.append('text')
        .attr('x', (datum) => datum.side === 'source' ? 24 : -24) // Increased spacing from 20/-20 to 24/-24
        .attr('y', 5)
        .attr('text-anchor', (datum) => datum.side === 'source' ? 'start' : 'end')
        .attr('fill', 'var(--text)')
        .attr('font-size', 14) // Increased from 15 to 14 for better fit
        .attr('font-weight', 750)
        .attr('paint-order', 'stroke')
        .attr('stroke', 'var(--bg)')
        .attr('stroke-width', 4)
        .text((datum) => `${truncateMiddle(datum.folder, 36)} (${groupCountMap.get(datum.folder) ?? 0})`); // Increased from 24 to 36 chars
    };

    const drawCluster = () => {
      const grouped = d3.groups(nodes, (node) => node.folderPath || node.folder)
        .sort((a, b) => b[1].length - a[1].length);
      const gap = 24;
      const largestClusterSize = d3.max(grouped, ([, groupNodes]) => groupNodes.length) ?? 1;
      const minCardW = clusterShowAll
        ? largestClusterSize >= 24 ? 220 : largestClusterSize >= 12 ? 176 : 146
        : 146;
      const columns = Math.max(2, Math.min(grouped.length, Math.floor((width - gap) / (minCardW + gap)) || 2));
      const cardW = (width - gap * (columns + 1)) / columns;
      const headerH = 46;
      const cellW = 44;
      const cellH = 48;
      const innerPadX = 16;
      const nodeCols = Math.max(1, Math.floor((cardW - innerPadX * 2) / cellW));
      const partialRows = Math.max(2, Math.min(4, Math.floor((height / Math.max(2, Math.ceil(grouped.length / columns)) - headerH - 32) / cellH)));

      const cardLayouts = grouped.map(([folder, groupNodes]) => {
        const isExpanded = clusterShowAll || expandedClusterFolders.has(folder);
        const visibleCount = isExpanded
          ? groupNodes.length
          : Math.min(groupNodes.length, nodeCols * partialRows);
        const rows = Math.max(2, Math.ceil(visibleCount / nodeCols));
        return {
          folder,
          groupNodes,
          height: Math.max(148, headerH + rows * cellH + (visibleCount < groupNodes.length ? 34 : 20)),
          visibleCount,
          isExpanded,
        };
      });

      const columnHeights = Array.from({ length: columns }, () => gap);
      const positionedCards = cardLayouts.map((layout) => {
        const column = columnHeights.indexOf(Math.min(...columnHeights));
        const x = gap + column * (cardW + gap);
        const y = columnHeights[column];
        columnHeights[column] += layout.height + gap;
        return { ...layout, x, y };
      });
      const contentHeight = Math.max(height, Math.max(...columnHeights) + gap);
      svg
        .attr('height', contentHeight)
        .attr('viewBox', `0 0 ${width} ${contentHeight}`);

      const folderCards = rootLayer.selectAll('g.cluster-card').data(positionedCards).join('g')
        .attr('transform', (datum) => `translate(${datum.x},${datum.y})`)
        .style('cursor', (datum) => clusterShowAll || (!datum.isExpanded && datum.groupNodes.length <= datum.visibleCount) ? 'default' : 'pointer')
        .on('click', (_event, datum) => {
          if (clusterShowAll || (!datum.isExpanded && datum.groupNodes.length <= datum.visibleCount)) return;
          setExpandedClusterFolders((current) => {
            const next = new Set(current);
            if (next.has(datum.folder)) next.delete(datum.folder);
            else next.add(datum.folder);
            return next;
          });
        });
      folderCards.append('title')
        .text((datum) => {
          if (clusterShowAll) return `${datum.folder} (${datum.groupNodes.length} nodes)`;
          return datum.isExpanded
            ? `${datum.folder} (${datum.groupNodes.length} nodes) - click to collapse`
            : `${datum.folder} (${datum.groupNodes.length} nodes) - click to expand`;
        });
      folderCards.append('rect')
        .attr('width', cardW)
        .attr('height', (datum) => datum.height)
        .attr('rx', 8)
        .attr('fill', (datum) => folderColor(datum.folder, 0.08))
        .attr('stroke', (datum) => folderColor(datum.folder, 0.25));
      folderCards.append('text')
        .attr('x', 16)
        .attr('y', 26)
        .attr('fill', (datum) => folderColor(datum.folder))
        .attr('font-size', 15)
        .attr('font-weight', 800)
        .attr('paint-order', 'stroke')
        .attr('stroke', 'var(--bg)')
        .attr('stroke-width', 4)
        .text((datum) => `${truncateToWidth(datum.folder, cardW - 54, 15)} (${datum.groupNodes.length})`);
      folderCards.each(function (datum) {
        const { folder, groupNodes, height: cardH, visibleCount } = datum;
        const local = d3.select(this);
        const visibleNodes = groupNodes
          .slice()
          .sort((a, b) => (b.degree || 0) - (a.degree || 0) || a.name.localeCompare(b.name))
          .slice(0, visibleCount);
        const rows = Math.max(1, Math.ceil(visibleNodes.length / nodeCols));
        const startX = (cardW - (nodeCols - 1) * cellW) / 2;
        const hasHiddenNodes = visibleNodes.length < groupNodes.length;
        const availableH = Math.max(cellH, cardH - headerH - (hasHiddenNodes ? 34 : 16));
        const rowGap = rows > 1 ? Math.min(cellH, availableH / rows) : 0;
        const nodePosition = (_node: any, index: number) => {
          const col = index % nodeCols;
          const row = Math.floor(index / nodeCols);
          return {
            x: startX + col * cellW,
            y: headerH + 20 + row * rowGap,
          };
        };
        const circles = local.selectAll('circle').data(visibleNodes).join('circle')
          .attr('cx', (node, index) => nodePosition(node, index).x)
          .attr('cy', (node, index) => nodePosition(node, index).y)
          .attr('r', (node) => Math.max(5, Math.min(13, node.radius * 0.56)))
          .attr('fill', folderColor(folder, 0.95))
          .attr('stroke', 'var(--bg)')
          .attr('stroke-width', 2)
          .style('cursor', 'pointer')
          .on('click', (event, node) => {
            event.stopPropagation();
            selectNode(node);
          });
        circles.append('title').text((node) => nodeFilePath(node));

        local.selectAll('text.cluster-node-label')
          .data(visibleNodes)
          .join('text')
          .attr('class', 'cluster-node-label')
          .attr('x', (node, index) => nodePosition(node, index).x)
          .attr('y', (node, index) => nodePosition(node, index).y + 18)
          .attr('fill', 'var(--text)')
          .attr('font-size', 9)
          .attr('font-weight', 700)
          .attr('text-anchor', 'middle')
          .attr('paint-order', 'stroke')
          .attr('stroke', 'var(--bg)')
          .attr('stroke-width', 3)
          .attr('pointer-events', 'none')
          .text((node) => truncateToWidth(shortLabel(node).replace(/\.[^.]+$/, ''), cellW - 6, 9));

        if (hasHiddenNodes) {
          local.append('text')
            .attr('x', cardW / 2)
            .attr('y', cardH - 13)
            .attr('fill', folderColor(folder))
            .attr('font-size', 10)
            .attr('font-weight', 800)
            .attr('text-anchor', 'middle')
            .attr('paint-order', 'stroke')
            .attr('stroke', 'var(--bg)')
            .attr('stroke-width', 3)
            .attr('pointer-events', 'none')
            .text(`${groupNodes.length - visibleNodes.length} hidden - click cluster to expand`);
        }
      });
    };

    const drawBundle = () => {
      const ordered = [...nodes].sort((a, b) => a.folder.localeCompare(b.folder) || a.name.localeCompare(b.name)).slice(0, 140);
      const index = new Map(ordered.map((node, itemIndex) => [node.id, itemIndex]));
      const radius = Math.min(width, height) * 0.37;
      const center = { x: width / 2, y: height / 2 + 20 };
      const angleFor = (itemIndex: number) => (itemIndex / Math.max(1, ordered.length)) * Math.PI * 2 - Math.PI / 2;
      const positionFor = (itemIndex: number, offset = 0) => {
        const angle = angleFor(itemIndex);
        return {
          x: center.x + Math.cos(angle) * (radius + offset),
          y: center.y + Math.sin(angle) * (radius + offset),
          angle,
        };
      };

      const bundleLinks = links
        .map((edge) => ({ edge, s: index.get(edge.from), t: index.get(edge.to) }))
        .filter((datum) => datum.s !== undefined && datum.t !== undefined)
        .slice(0, 260);

      rootLayer.selectAll('path.bundle-link')
        .data(bundleLinks)
        .join('path')
        .attr('fill', 'none')
        .attr('stroke', (datum) => folderColor(datum.edge.sourceNode!.folder, 0.35))
        .attr('stroke-width', (datum) => Math.max(0.8, Math.min(3.2, Math.sqrt(datum.edge.weight))))
        .attr('d', (datum) => {
          const source = positionFor(Number(datum.s), -28);
          const target = positionFor(Number(datum.t), -28);
          const line = d3.line<[number, number]>().curve(d3.curveBundle.beta(0.82));
          return line([[source.x, source.y], [center.x, center.y], [target.x, target.y]]);
        });

      const byFolder = d3.groups(ordered, (node) => node.folder);
      const arc = d3.arc<any>().innerRadius(radius + 10).outerRadius(radius + 18);
      rootLayer.selectAll('path.bundle-arc')
        .data(byFolder)
        .join('path')
        .attr('d', ([, groupNodes]) => {
          const indexes = groupNodes.map((node) => index.get(node.id) ?? 0);
          return arc({
            startAngle: angleFor(Math.min(...indexes)) + Math.PI / 2,
            endAngle: angleFor(Math.max(...indexes) + 1) + Math.PI / 2,
          });
        })
        .attr('transform', `translate(${center.x},${center.y})`)
        .attr('fill', ([folder]) => folderColor(folder, 0.56));

      const itemGroups = rootLayer.selectAll('g.bundle-node').data(ordered).join('g')
        .attr('class', 'bundle-node')
        .attr('transform', (_node, itemIndex) => {
          const position = positionFor(itemIndex);
          return `translate(${position.x},${position.y})`;
        })
        .style('cursor', 'pointer')
        .on('click', (_event, node) => selectNode(node));
      itemGroups.append('circle')
        .attr('r', (node) => Math.max(5, Math.min(11, node.radius * 0.55)))
        .attr('fill', (node) => folderColor(node.folder, 0.95))
        .attr('stroke', 'var(--bg)')
        .attr('stroke-width', 2);
      itemGroups.append('text')
        .attr('transform', (_node, itemIndex) => {
          const angle = angleFor(itemIndex);
          const degrees = angle * 180 / Math.PI;
          return `rotate(${degrees}) translate(16,4) ${degrees > 90 || degrees < -90 ? 'rotate(180)' : ''}`;
        })
        .attr('text-anchor', (_node, itemIndex) => {
          const angle = angleFor(itemIndex);
          return angle > Math.PI / 2 || angle < -Math.PI / 2 ? 'end' : 'start';
        })
        .attr('fill', 'var(--muted)')
        .attr('font-size', 11)
        .text((node) => truncateMiddle(node.name, 15));
    };

    if (vizType === 'graph' || vizType === 'vein') drawForceGraph();
    if (vizType === 'matrix') drawMatrix();
    if (vizType === 'tree') drawTree();
    if (vizType === 'flow') drawFlow();
    if (vizType === 'cluster') drawCluster();
    if (vizType === 'bundle') drawBundle();
    if (['bundle', 'matrix', 'tree'].includes(vizType)) requestAnimationFrame(() => fitRef.current());

    return () => {
      simulation?.stop();
      container.innerHTML = '';
    };
  }, [onSelect, visualPayload, viewMode, churnData, vizType, canvasSize, expandedTreePaths, layoutMode, clusterShowAll, expandedClusterFolders]);

  useEffect(() => {
    const svg = d3SvgRef.current;
    if (!svg || (vizType !== 'graph' && vizType !== 'vein')) return;
    let active = highlightFiles;
    if (!active) {
      const selected = selectedFile ? visualPayload.nodes.find((node) => nodeFilePath(node) === selectedFile) : undefined;
      if (selected) {
        active = new Set([nodeFilePath(selected)]);
        for (const edge of visualPayload.edges) {
          if (edge.from === selected.id) active.add(nodeFilePath(nodeLookup.get(edge.to)));
          if (edge.to === selected.id) active.add(nodeFilePath(nodeLookup.get(edge.from)));
        }
      }
    }
    const isOn = (node: GraphNode) => !active || active.has(nodeFilePath(node));
    svg.selectAll('.codeflow-nodes circle, .node-label').style('opacity', (node: any) => isOn(node) ? 1 : 0.12);
    svg.selectAll('.node-label').classed('on', (node: any) => Boolean(active?.has(nodeFilePath(node))));
    svg.selectAll('.codeflow-links path').style('opacity', (edge: any) => {
      if (!active) return 1;
      if (!isOn(edge.sourceNode) || !isOn(edge.targetNode)) return 0.05;
      // For a selection, only its own links matter, not links between its neighbours.
      return highlightFiles || [edge.sourceNode, edge.targetNode].some((node) => nodeFilePath(node) === selectedFile) ? 1 : 0.08;
    });
  }, [selectedFile, highlightFiles, visualPayload, nodeLookup, vizType, viewMode, churnData, layoutMode, canvasSize]);

  const treemapData = useMemo(() => {
    const children = visualPayload.nodes
      .filter((node) => (node.degree ?? 0) > 0)
      .map((node) => ({
        name: node.name,
        value: fileWeight(node),
        type: node.type,
        id: node.id,
        folder: folderLabel(node),
      }));
    const folders = new Map<string, typeof children>();
    children.forEach((child) => {
      const folderChildren = folders.get(child.folder) ?? [];
      folderChildren.push(child);
      folders.set(child.folder, folderChildren);
    });
    return {
      name: 'root',
      children: [...folders.entries()].map(([name, folderChildren]) => ({ name, children: folderChildren })),
    };
  }, [visualPayload.nodes]);

  useEffect(() => {
    const container = treemapRef.current;
    if (!container || vizType !== 'treemap') return;

    const rect = container.getBoundingClientRect();
    const width = Math.max(320, rect.width);
    const height = Math.max(240, rect.height);
    container.innerHTML = '';

    const svg = d3
      .select(container)
      .append('svg')
      .attr('width', width)
      .attr('height', height)
      .attr('viewBox', `0 0 ${width} ${height}`)
      .attr('role', 'img');

    // Add defs for clipping paths
    const defs = svg.append('defs');
    defs.selectAll('clipPath')
      .data(treemapData.children ?? [])
      .join('clipPath')
      .attr('id', (_d: any, i: number) => `clip-${i}`)
      .append('rect')
      .attr('x', 0)
      .attr('y', 0)
      .attr('width', (_d: any, i: number) => {
        // Will be set by data join below
        return 1000;
      })
      .attr('height', (_d: any, i: number) => {
        return 1000;
      });

    const root = d3
      .hierarchy<any>(treemapData)
      .sum((datum) => datum.value ?? 0)
      .sort((a, b) => (b.value ?? 0) - (a.value ?? 0));

    const treemapRoot = d3.treemap<any>()
      .size([width, height])
      .paddingOuter(12)
      .paddingTop(28)
      .paddingInner(8)
      .round(true)(root) as d3.HierarchyRectangularNode<any>;

    const folders = svg
      .selectAll('g.treemap-folder')
      .data(treemapRoot.children ?? [])
      .join('g')
      .attr('class', 'treemap-folder');

    // Folder background rectangles with subtle styling
    folders
      .append('rect')
      .attr('x', (datum) => datum.x0)
      .attr('y', (datum) => datum.y0)
      .attr('width', (datum) => Math.max(0, datum.x1 - datum.x0))
      .attr('height', (datum) => Math.max(0, datum.y1 - datum.y0))
      .attr('rx', 8)
      .attr('fill', 'var(--panel)')
      .attr('stroke', 'var(--line)')
      .attr('stroke-width', 1);

    // Folder labels with background for readability
    folders
      .append('text')
      .attr('x', (datum) => datum.x0 + 8)
      .attr('y', (datum) => datum.y0 + 18)
      .attr('fill', 'var(--muted)')
      .attr('font-size', 12)
      .attr('font-weight', 700)
      .attr('text-anchor', 'start')
      .text((datum) => {
        const folderWidth = datum.x1 - datum.x0 - 16;
        const maxChars = Math.max(12, Math.floor(folderWidth / 7));
        return String(datum.data.name).slice(0, maxChars);
      });

    const leaves = svg
      .selectAll('g.treemap-cell')
      .data(treemapRoot.leaves())
      .join('g')
      .attr('class', 'treemap-cell')
      .attr('transform', (datum) => `translate(${datum.x0},${datum.y0})`)
      .style('cursor', 'pointer')
      .on('click', (_event, datum) => {
        const node = nodeLookup.get(datum.data.id);
        onSelect(node ? selectSourceNodeId(node) : datum.data.id);
      });

    leaves
      .append('rect')
      .attr('width', (datum) => Math.max(0, datum.x1 - datum.x0))
      .attr('height', (datum) => Math.max(0, datum.y1 - datum.y0))
      .attr('rx', 6)
      .attr('fill', (datum) => colorForViewMode(nodeLookup.get(datum.data.id) ?? datum.data, viewMode, churnData))
      .attr('fill-opacity', 0.85)
      .attr('stroke', 'var(--bg)')
      .attr('stroke-width', 1.2);

    leaves
      .append('text')
      .attr('x', 7)
      .attr('y', 15)
      .attr('fill', '#ffffff')
      .attr('font-size', 11)
      .attr('font-weight', 600)
      .attr('dominant-baseline', 'middle')
      .attr('clip-path', (datum) => {
        const width = datum.x1 - datum.x0;
        const height = datum.y1 - datum.y0;
        return width > 12 && height > 12 ? null : null;
      })
      .style('overflow', 'hidden')
      .style('text-overflow', 'ellipsis')
      .text((datum) => {
        const boxWidth = datum.x1 - datum.x0;
        const boxHeight = datum.y1 - datum.y0;
        
        // Skip text if box too small
        if (boxWidth < 30 || boxHeight < 20) return '';
        
        const maxChars = Math.max(3, Math.floor((boxWidth - 14) / 6.2));
        const text = String(datum.data.name).slice(0, maxChars);
        return text.length < String(datum.data.name).length ? text + '…' : text;
      });

    leaves
      .append('title')
      .text((datum) => `${datum.data.folder}/${datum.data.name}\n${Number(datum.data.value).toLocaleString()} lines`);
  }, [nodeLookup, onSelect, treemapData, viewMode, churnData, vizType, canvasSize]);

  const zoom = (factor: number) => {
    if (isSigmaViz) {
      const sigma = sigmaRef.current;
      if (!sigma) {
        console.warn('Zoom: Sigma instance not found');
        return;
      }
      const camera = sigma.getCamera();
      const currentState = camera.getState();
      camera.setState({
        ...currentState,
        ratio: currentState.ratio * factor
      });
    } else {
      withD3Viewport(
        (svg, zoomBehavior) => {
          svg
            .transition()
            .duration(300)
            .call((selection: any) => zoomBehavior.scaleBy(selection, 1 / factor));
        },
        'Zoom: D3 SVG or zoom behavior not initialized'
      );
    }
  };

  const resetCamera = () => {
    sigmaRef.current?.getCamera().animatedReset({ duration: 300 });
  };

  const resetSphere = () => {
    if (isSigmaViz) {
      if (hasGraphOverlay) return;
      rotationRef.current = { x: -0.18, y: 0.42 };
      projectSphere();
      resetCamera();
    } else {
      withD3Viewport(
        (svg, zoomBehavior) => {
          const svgNode = svg.node() as SVGSVGElement;
          const box = (svgNode.firstElementChild as SVGGElement).getBBox();
          const { clientWidth, clientHeight } = svgNode;
          if (vizType === 'cluster' || !box.width || !box.height) {
            svg.call(zoomBehavior.transform, d3.zoomIdentity);
            return;
          }
          const scale = Math.min(1.4, (clientWidth - 48) / box.width, (clientHeight - 48) / box.height);
          svg.call(zoomBehavior.transform, d3.zoomIdentity
            .translate(clientWidth / 2 - scale * (box.x + box.width / 2), clientHeight / 2 - scale * (box.y + box.height / 2))
            .scale(scale));
        },
        'Reset: D3 SVG or zoom behavior not initialized'
      );
    }
  };

  fitRef.current = resetSphere;
  zoomRef.current = zoom;

  const startSphereDrag = (event: React.PointerEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest(".graph-actions, .graph-toolbar, .treemap-overlay, .minimap-overlay")) return;
    if (!event.shiftKey && !event.altKey && event.button !== 1) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      rotationX: rotationRef.current.x,
      rotationY: rotationRef.current.y,
    };
  };

  const rotateSphere = (event: React.PointerEvent<HTMLElement>) => {
    if (hasGraphOverlay) return;
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    rotationRef.current = {
      x: clamp(drag.rotationX + dy * 0.006, -1.15, 1.15),
      y: drag.rotationY + dx * 0.006,
    };
    // Throttle sphere rotation updates with requestAnimationFrame
    if (refreshRafRef.current === null) {
      refreshRafRef.current = requestAnimationFrame(() => {
        refreshRafRef.current = null;
        projectSphere();
      });
    }
  };

  const stopSphereDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
    }
  };

  const handleMinimapInteraction = (event: React.MouseEvent<HTMLCanvasElement>) => {
    if (event.buttons !== 1) return;
    
    const canvas = miniMapRef.current;
    if (!canvas) return;
    
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    
    if (isD3Viz) {
      if (!d3ZoomRef.current || !d3SvgRef.current || d3NodesRef.current.length === 0) return;
      
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      d3NodesRef.current.forEach((n) => {
        if (n.x === undefined || n.y === undefined) return;
        minX = Math.min(minX, n.x);
        maxX = Math.max(maxX, n.x);
        minY = Math.min(minY, n.y);
        maxY = Math.max(maxY, n.y);
      });
      if (minX === Infinity) return;
      
      const padding = 10;
      const graphWidth = maxX - minX || 1;
      const graphHeight = maxY - minY || 1;
      const scaleX = (canvas.width - padding * 2) / graphWidth;
      const scaleY = (canvas.height - padding * 2) / graphHeight;
      const scale = Math.min(scaleX, scaleY);
      
      const offsetX = (canvas.width - graphWidth * scale) / 2 - minX * scale;
      const offsetY = (canvas.height - graphHeight * scale) / 2 - minY * scale;
      
      const targetX = (x - offsetX) / scale;
      const targetY = (y - offsetY) / scale;
      
      const svgElement = d3SvgRef.current.node() as SVGSVGElement;
      const svgRect = svgElement.getBoundingClientRect();
      const currentTransform = d3.zoomTransform(svgElement);
      
      const newX = svgRect.width / 2 - targetX * currentTransform.k;
      const newY = svgRect.height / 2 - targetY * currentTransform.k;
      
      d3SvgRef.current.call(d3ZoomRef.current.transform, d3.zoomIdentity.translate(newX, newY).scale(currentTransform.k));
    } else {
      const sigma = sigmaRef.current;
      if (!sigma) return;
      const camera = sigma.getCamera();
      
      const graph = sigma.getGraph();
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      graph.forEachNode((_, attrs) => {
        if (attrs.hidden) return;
        minX = Math.min(minX, Number(attrs.x));
        maxX = Math.max(maxX, Number(attrs.x));
        minY = Math.min(minY, Number(attrs.y));
        maxY = Math.max(maxY, Number(attrs.y));
      });
      if (minX === Infinity) return;
      
      const padding = 10;
      const graphWidth = maxX - minX || 1;
      const graphHeight = maxY - minY || 1;
      const scaleX = (canvas.width - padding * 2) / graphWidth;
      const scaleY = (canvas.height - padding * 2) / graphHeight;
      const scale = Math.min(scaleX, scaleY);
      
      const offsetX = (canvas.width - graphWidth * scale) / 2 - minX * scale;
      const offsetY = (canvas.height - graphHeight * scale) / 2 - minY * scale;
      
      const targetX = (x - offsetX) / scale;
      const targetY = (y - offsetY) / scale;
      
      camera.setState({ x: targetX, y: targetY });
    }
  };

  useEffect(() => {
    if (vizType !== 'graph' && vizType !== 'vein') return;
    
    let rafId: number;
    const renderMiniMap = () => {
      const miniMap = miniMapRef.current;
      if (!miniMap) {
        rafId = requestAnimationFrame(renderMiniMap);
        return;
      }
      
      if ((!d3NodesRef.current.length || !d3ZoomRef.current)) {
        rafId = requestAnimationFrame(renderMiniMap);
        return;
      }

      const context = miniMap.getContext("2d");
      if (!context) return;

      context.clearRect(0, 0, miniMap.width, miniMap.height);
      context.fillStyle = themeColor('--panel');
      context.fillRect(0, 0, miniMap.width, miniMap.height);

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      
      d3NodesRef.current.forEach((n) => {
        if (n.x === undefined || n.y === undefined) return;
        minX = Math.min(minX, n.x);
        maxX = Math.max(maxX, n.x);
        minY = Math.min(minY, n.y);
        maxY = Math.max(maxY, n.y);
      });

      if (minX === Infinity) {
        rafId = requestAnimationFrame(renderMiniMap);
        return;
      }

      const padding = 10;
      const graphWidth = maxX - minX || 1;
      const graphHeight = maxY - minY || 1;
      const scaleX = (miniMap.width - padding * 2) / graphWidth;
      const scaleY = (miniMap.height - padding * 2) / graphHeight;
      const scale = Math.min(scaleX, scaleY);

      const offsetX = (miniMap.width - graphWidth * scale) / 2 - minX * scale;
      const offsetY = (miniMap.height - graphHeight * scale) / 2 - minY * scale;

      context.fillStyle = themeColor('--accent');
      context.beginPath();
      
      d3NodesRef.current.forEach((n) => {
        if (n.x === undefined || n.y === undefined) return;
        const x = n.x * scale + offsetX;
        const y = n.y * scale + offsetY;
        context.moveTo(x + 1, y);
        context.arc(x, y, 1, 0, Math.PI * 2);
      });
      context.fill();

      if (d3SvgRef.current) {
        const svgElement = d3SvgRef.current.node() as SVGSVGElement;
        const rect = svgElement.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const transform = d3.zoomTransform(svgElement);
          const vw = rect.width / transform.k;
          const vh = rect.height / transform.k;
          const vx = -transform.x / transform.k;
          const vy = -transform.y / transform.k;

          context.strokeStyle = themeColor('--accent');
          context.lineWidth = 1;
          context.strokeRect(
            vx * scale + offsetX,
            vy * scale + offsetY,
            vw * scale,
            vh * scale
          );
        }
      }

      rafId = requestAnimationFrame(renderMiniMap);
    };
    
    rafId = requestAnimationFrame(renderMiniMap);
    return () => cancelAnimationFrame(rafId);
  }, [vizType]);

  const exports: Array<[label: string, hint: string, run: () => void]> = [
    ['For AI assistants', 'JSON sized for an LLM prompt', exportAIJSON],
    ['Markdown report', 'Summary of hubs and issues', exportMarkdown],
    ['Graph data', 'Nodes and links as JSON', exportJSON],
    ['PNG image', 'Current view', exportPNG],
    ...(isD3Viz ? [['SVG image', 'Current view, scalable', exportSVG] as [string, string, () => void]] : []),
  ];

  return (
    <section
      className={`graph-stage codeflow-${vizType}`}
      onPointerDown={startSphereDrag}
      onPointerMove={rotateSphere}
      onPointerUp={stopSphereDrag}
      onPointerCancel={stopSphereDrag}
    >
      <GraphToolbar
        vizType={vizType}
        onVizTypeChange={onVizTypeChange}
        viewMode={viewMode}
        onViewModeChange={onViewModeChange}
        layoutMode={layoutMode}
        onLayoutModeChange={handleLayoutModeChange}
      />
      <GraphLegend
        viewMode={['graph', 'vein', 'treemap', 'vector'].includes(vizType) ? viewMode : 'folder'}
        nodes={visualPayload.nodes}
        churnData={churnData}
      />
      <div ref={canvasRef} className="graph-canvas">
        <div ref={containerRef} className="sigma-stage" style={{ visibility: isSigmaViz ? 'visible' : 'hidden' }} />
        <div ref={d3StageRef} className="codeflow-stage" style={{ display: isD3Viz ? 'block' : 'none' }} />
        <div ref={treemapRef} className="treemap-overlay" style={{ display: isTreemapViz ? 'block' : 'none' }} />
        {['graph', 'vein', 'vector'].includes(vizType) && (
          <canvas
            ref={miniMapRef}
            className="minimap-overlay"
            width={160}
            height={100}
            onPointerDown={handleMinimapInteraction as any}
            onPointerMove={(e) => {
              if (e.buttons === 1) handleMinimapInteraction(e as any);
            }}
          />
        )}
        <div className="graph-count">
          {visualPayload.nodes.length} {visualPayload === filePayload ? 'files' : 'nodes'}, {visualPayload.edges.length} links
          {VIEW_NOTES[vizType] && ` · ${VIEW_NOTES[vizType]}`}
        </div>
        <div className="graph-actions" aria-label="Graph controls">
          {!isTreemapViz && (
            <>
              <button type="button" className="icon" title="Zoom in (+)" aria-label="Zoom in" onClick={() => zoom(0.72)}><ZoomIn size={17} /></button>
              <button type="button" className="icon" title="Zoom out (-)" aria-label="Zoom out" onClick={() => zoom(1.28)}><ZoomOut size={17} /></button>
              <button type="button" className="icon" title="Fit to screen (F)" aria-label="Fit to screen" onClick={resetSphere}><Scan size={17} /></button>
            </>
          )}
          {isSigmaViz && (
            <button type="button" className="icon" aria-pressed={cameraLocked} title="Keep the camera still when selecting" aria-label="Lock camera" onClick={onToggleCameraLock}><Pin size={17} /></button>
          )}
          {vizType === 'cluster' && (
            <button type="button" className="icon" aria-pressed={clusterShowAll} title="Expand all clusters" aria-label="Expand all clusters" onClick={() => setClusterShowAll((showAll) => !showAll)}><Layers size={17} /></button>
          )}
          <button type="button" className="icon" aria-pressed={!showSidebars} title="Focus on the graph (hide panels)" aria-label="Toggle side panels" onClick={onToggleSidebars}><Maximize2 size={17} /></button>
          <div className="menu">
            <button type="button" className="icon" title="Export" aria-label="Export" aria-expanded={exportOpen} onClick={() => setExportOpen(!exportOpen)}><Download size={17} /></button>
            {exportOpen && (
              <div className="menu-items" onMouseLeave={() => setExportOpen(false)}>
                {exports.map(([label, hint, run]) => (
                  <button key={label} type="button" onClick={() => { setExportOpen(false); run(); }}>{label}<small>{hint}</small></button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
