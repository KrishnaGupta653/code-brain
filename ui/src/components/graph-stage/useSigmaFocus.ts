import { RefObject, useCallback, useEffect, useRef } from "react";
import Sigma from "sigma";
import { GraphNode, ViewMode, VizType } from "../../types";
import { ChurnData, colorForViewMode, nodeFilePath } from "../../lib/graph-utils";
import { fade } from "./colors";
import { depthTintedColor, EdgeAttributes, NodeAttributes, scaledNodeSize } from "./sigma-style";

/** Recolours and resizes the WebGL graph for selection, hover, colour mode, search, blast radius and paths. */
export function useSigmaFocus({
  sigmaRef, graphRef, hasGraphOverlayRef, hasGraphOverlay, nodeLookup, vizType, viewMode, churnData, selectedId, cameraLocked,
  searchQuery, blastNodes, blastSourceId, pathNodes, pathSourceId,
}: {
  sigmaRef: RefObject<Sigma | null>;
  graphRef: RefObject<any>;
  hasGraphOverlayRef: RefObject<boolean>;
  hasGraphOverlay: boolean;
  nodeLookup: Map<string, GraphNode>;
  vizType: VizType;
  viewMode: ViewMode;
  churnData?: ChurnData | null;
  selectedId: string | null;
  cameraLocked?: boolean;
  searchQuery: string;
  blastNodes: Set<string>;
  blastSourceId: string | null;
  pathNodes: Set<string>;
  pathSourceId: string | null;
}) {
  // Reads the ref when it runs: the view may have changed and destroyed the instance by then.
  const redrawNextFrame = useCallback(() => {
    requestAnimationFrame(() => sigmaRef.current?.refresh());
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

    redrawNextFrame();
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
    redrawNextFrame();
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
      redrawNextFrame();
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
    redrawNextFrame();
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
        redrawNextFrame();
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

    redrawNextFrame();
  }, [
    applyFocusState,
    blastNodes,
    blastSourceId,
    nodeLookup,
    pathNodes,
    pathSourceId,
    selectedId,
  ]);
}
