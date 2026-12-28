import * as d3 from "d3";
import { folderColor, truncateMiddle } from "../../lib/graph-utils";
import { D3View } from "./d3-view";

/** Dependencies drawn around a circle. */
export function drawBundle({ rootLayer, nodes, links, width, height, selectNode }: D3View) {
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
}
