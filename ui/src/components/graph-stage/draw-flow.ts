import * as d3 from "d3";
import { folderColor, folderLabel, truncateMiddle } from "../../lib/graph-utils";
import { D3View } from "./d3-view";

/** Which folders depend on which. */
export function drawFlow({ rootLayer, nodes, links, width, height }: D3View) {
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
}
