import { useEffect, useMemo, useRef } from "react";
import * as d3 from "d3";
import { GraphNode, GraphPayload, ViewMode, VizType } from "../../types";
import { ChurnData, colorForViewMode, fileWeight, folderLabel } from "../../lib/graph-utils";
import { selectSourceNodeId } from "./node-data";

/** Draws the treemap: files sized by lines of code. */
export function useTreemap({ visualPayload, nodeLookup, vizType, viewMode, churnData, canvasSize, onSelect }: {
  visualPayload: GraphPayload;
  nodeLookup: Map<string, GraphNode>;
  vizType: VizType;
  viewMode: ViewMode;
  churnData?: ChurnData | null;
  canvasSize: string;
  onSelect: (id: string) => void;
}) {
  const treemapRef = useRef<HTMLDivElement | null>(null);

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

  return treemapRef;
}
