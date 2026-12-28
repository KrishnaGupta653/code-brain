import { RefObject } from "react";
import * as d3 from "d3";
import { LayoutMode, ViewMode, VizType } from "../../types";
import {
  bucketColor, ChurnData, colorForViewMode, folderColor, hexToRgba, layerName, nodeFilePath, relPath, stableNumber, truncateMiddle,
} from "../../lib/graph-utils";
import { D3View } from "./d3-view";
import { selectSourceNodeId, shortLabel } from "./node-data";

/** The Graph view (files grouped by folder) and the Links view. Returns the simulation so it can be stopped. */
export function drawForceGraph({ rootLayer, nodes, links, width, height, selectNode }: D3View, {
  vizType, viewMode, layoutMode, churnData, onContextMenu, fitRef,
}: {
  vizType: VizType;
  viewMode: ViewMode;
  layoutMode: LayoutMode;
  churnData?: ChurnData | null;
  onContextMenu: (x: number, y: number, nodeId: string, nodeName: string) => void;
  fitRef: RefObject<() => void>;
}): d3.Simulation<any, undefined> {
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

  const simulation: d3.Simulation<any, undefined> = d3.forceSimulation(nodes as any[])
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
  return simulation;
}
