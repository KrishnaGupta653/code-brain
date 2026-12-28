import { Dispatch, SetStateAction } from "react";
import * as d3 from "d3";
import { folderColor, nodeFilePath, truncateToWidth } from "../../lib/graph-utils";
import { D3View } from "./d3-view";
import { shortLabel } from "./node-data";

/** One card per folder with its files, classes and packages. */
export function drawCluster(
  { svg, rootLayer, nodes, width, height, selectNode }: D3View,
  clusterShowAll: boolean,
  expandedClusterFolders: Set<string>,
  setExpandedClusterFolders: Dispatch<SetStateAction<Set<string>>>,
) {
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
}
