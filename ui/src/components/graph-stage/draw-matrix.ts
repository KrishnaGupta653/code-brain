import * as d3 from "d3";
import { folderColor, truncateMiddle } from "../../lib/graph-utils";
import { D3View } from "./d3-view";
import { selectSourceNodeId, shortLabel } from "./node-data";

/** File-to-file dependency matrix. */
export function drawMatrix({ rootLayer, nodes, links, width, height, onSelect }: D3View) {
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

}
