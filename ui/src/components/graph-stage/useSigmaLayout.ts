import { RefObject, useCallback, useEffect } from "react";
import Sigma from "sigma";
import forceAtlas2 from "graphology-layout-forceatlas2";
import { GraphNode, LayoutMode } from "../../types";
import { NodeAttributes } from "./sigma-style";

/** Applies the chosen layout to the WebGL graph. Returns the handler for the layout picker. */
export function useSigmaLayout({
  containerRef, sigmaRef, graphRef, lastAppliedLayoutRef, hasGraphOverlayRef, nodeLookup, projectSphere, layoutMode, onLayoutModeChange,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  sigmaRef: RefObject<Sigma | null>;
  graphRef: RefObject<any>;
  lastAppliedLayoutRef: RefObject<LayoutMode | null>;
  hasGraphOverlayRef: RefObject<boolean>;
  nodeLookup: Map<string, GraphNode>;
  projectSphere: () => void;
  layoutMode: LayoutMode;
  onLayoutModeChange: (mode: LayoutMode) => void;
}) {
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

  return handleLayoutModeChange;
}
