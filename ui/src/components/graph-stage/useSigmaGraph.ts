import { RefObject, useCallback, useEffect, useRef } from "react";
import Graph from "graphology";
import Sigma from "sigma";
import forceAtlas2 from "graphology-layout-forceatlas2";
import { GraphNode, GraphPayload, LayoutMode, ViewMode, VizType } from "../../types";
import { ChurnData, colorForViewMode, edgeTypeColor, nodeFilePath, stableNumber, truncateMiddle } from "../../lib/graph-utils";
import { fade } from "./colors";
import { drawSigmaMinimap } from "./minimap";
import { shortLabel } from "./node-data";
import { depthTintedColor, drawCleanNodeHover, drawCleanNodeLabel, edgeWeight, NodeAttributes, nodeSize } from "./sigma-style";

/** Builds the WebGL graph for the 3D and symbols views, and projects it when it is rotated. */
export function useSigmaGraph({
  visualPayload, vizType, viewMode, churnData, darkMode, canvasSize, nodeLookup, communityLookup, miniMapRef, onSelect, onContextMenu,
}: {
  visualPayload: GraphPayload;
  vizType: VizType;
  viewMode: ViewMode;
  churnData?: ChurnData | null;
  darkMode: boolean;
  canvasSize: string;
  nodeLookup: Map<string, GraphNode>;
  communityLookup: Map<string, number>;
  miniMapRef: RefObject<HTMLCanvasElement | null>;
  onSelect: (id: string) => void;
  onContextMenu: (x: number, y: number, nodeId: string, nodeName: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sigmaRef = useRef<Sigma | null>(null);
  const graphRef = useRef<any>(null);
  const graphInstanceRef = useRef(0);
  const lastAppliedLayoutRef = useRef<LayoutMode | null>(null);
  const refreshRafRef = useRef<number | null>(null);
  const prevNodeCount = useRef(0);
  const rotationRef = useRef({ x: -0.18, y: 0.42 });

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

    sigma.on("afterRender", () => drawSigmaMinimap(miniMapRef.current, graph, sigma));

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

  return { containerRef, sigmaRef, graphRef, rotationRef, refreshRafRef, lastAppliedLayoutRef, projectSphere };
}
