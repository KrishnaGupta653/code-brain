import { Dispatch, RefObject, SetStateAction, useEffect, useRef } from "react";
import * as d3 from "d3";
import { GraphNode, GraphPayload, LayoutMode, ViewMode, VizType } from "../../types";
import { ChurnData, fileWeight, folderLabel, nodeFilePath } from "../../lib/graph-utils";
import { D3View } from "./d3-view";
import { drawBundle } from "./draw-bundle";
import { drawCluster } from "./draw-cluster";
import { drawFlow } from "./draw-flow";
import { drawForceGraph } from "./draw-force";
import { drawMatrix } from "./draw-matrix";
import { drawTree } from "./draw-tree";
import { selectSourceNodeId } from "./node-data";

/** Draws the SVG views (everything except the treemap and the WebGL graph) and dims files outside the selection. */
export function useD3View({
  visualPayload, nodeLookup, vizType, viewMode, layoutMode, churnData, canvasSize, selectedFile, highlightFiles, fitRef,
  expandedTreePaths, setExpandedTreePaths, clusterShowAll, expandedClusterFolders, setExpandedClusterFolders, onSelect, onContextMenu,
}: {
  visualPayload: GraphPayload;
  nodeLookup: Map<string, GraphNode>;
  vizType: VizType;
  viewMode: ViewMode;
  layoutMode: LayoutMode;
  churnData?: ChurnData | null;
  canvasSize: string;
  selectedFile: string | null;
  highlightFiles: Set<string> | null;
  fitRef: RefObject<() => void>;
  expandedTreePaths: Set<string>;
  setExpandedTreePaths: Dispatch<SetStateAction<Set<string>>>;
  clusterShowAll: boolean;
  expandedClusterFolders: Set<string>;
  setExpandedClusterFolders: Dispatch<SetStateAction<Set<string>>>;
  onSelect: (id: string) => void;
  onContextMenu: (x: number, y: number, nodeId: string, nodeName: string) => void;
}) {
  const d3StageRef = useRef<HTMLDivElement | null>(null);
  const d3ZoomRef = useRef<any>(null);
  const d3SvgRef = useRef<any>(null);
  const d3NodesRef = useRef<any[]>([]);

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
    const view: D3View = { svg, rootLayer, nodes, links, width, height, onSelect, selectNode };

    if (vizType === 'graph' || vizType === 'vein') simulation = drawForceGraph(view, { vizType, viewMode, layoutMode, churnData, onContextMenu, fitRef });
    if (vizType === 'matrix') drawMatrix(view);
    if (vizType === 'tree') drawTree(view, expandedTreePaths, setExpandedTreePaths);
    if (vizType === 'flow') drawFlow(view);
    if (vizType === 'cluster') drawCluster(view, clusterShowAll, expandedClusterFolders, setExpandedClusterFolders);
    if (vizType === 'bundle') drawBundle(view);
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

  return { d3StageRef, d3ZoomRef, d3SvgRef, d3NodesRef };
}
