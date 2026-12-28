import { Dispatch, SetStateAction } from "react";
import * as d3 from "d3";
import { folderColor, folderLabel, nodeFilePath, relPath, truncateMiddle } from "../../lib/graph-utils";
import { D3View } from "./d3-view";

/** Folder and file tree. */
export function drawTree(
  { rootLayer, nodes, width, height, selectNode }: D3View,
  expandedTreePaths: Set<string>,
  setExpandedTreePaths: Dispatch<SetStateAction<Set<string>>>,
) {
  const root: any = { name: 'root', children: [], path: 'root', branchCount: 0, leafCount: 0 };
  const ensureChild = (parent: any, name: string, path: string) => {
    parent.children ??= [];
    let child = parent.children.find((item: any) => item.name === name);
    if (!child) {
      child = { name, path, children: [], branchCount: 0, leafCount: 0 };
      parent.children.push(child);
    }
    return child;
  };

  nodes.forEach((node) => {
    const parts = relPath(nodeFilePath(node)).split('/');
    if (parts.length === 0) return;
    let cursor = root;
    parts.forEach((part, index) => {
      const path = parts.slice(0, index + 1).join('/');
      cursor = ensureChild(cursor, part, path);
      cursor.branchCount = (cursor.branchCount || 0) + (index < parts.length - 1 ? 1 : 0);
      cursor.leafCount += 1;
    });
    cursor.node = node;
    delete cursor.children;
  });

  const initialExpanded = new Set(expandedTreePaths);
  if (initialExpanded.size === 1 && initialExpanded.has('root')) {
    (root.children || [])
      .slice()
      .sort((a: any, b: any) => (b.leafCount || 0) - (a.leafCount || 0))
      .slice(0, width < 1100 ? 3 : 4)
      .forEach((child: any) => initialExpanded.add(child.path));
  }

  const hierarchy = d3.hierarchy(root, (datum: any) => {
    const children = [...(datum.children || [])]
      .sort((a: any, b: any) => (b.leafCount || 0) - (a.leafCount || 0) || a.name.localeCompare(b.name));
    if (datum.path === 'root') return children;
    if (datum.node) return undefined;
    return initialExpanded.has(datum.path) ? children : undefined;
  });

  const descendants = hierarchy.descendants();
  const hasHiddenDescendants = new Set<string>();
  descendants.forEach((datum) => {
    if (!datum.data.children?.length || datum.data.node) return;
    if (!initialExpanded.has(datum.data.path) && datum.data.path !== 'root') {
      hasHiddenDescendants.add(datum.data.path);
    }
  });

  const tree = d3.tree<any>()
    .nodeSize([30, Math.max(150, Math.min(240, width / Math.max(3.2, hierarchy.height + 1)))])
    .separation((a, b) => a.parent === b.parent ? 1.15 : 1.5);
  tree(hierarchy);
  const allDesc = hierarchy.descendants();
  const minX = d3.min(allDesc, (datum) => datum.x) ?? 0;
  const maxX = d3.max(allDesc, (datum) => datum.x) ?? 0;
  const contentHeight = Math.max(1, maxX - minX);
  const initialScale = 1; // Always use scale 1, let user zoom as needed
  const group = rootLayer.append('g').attr('transform', `translate(96,${Math.max(84, (height - contentHeight * initialScale) / 2) - minX * initialScale}) scale(${initialScale})`);
  const linkGen = d3.linkHorizontal<any, any>().x((datum) => datum.y).y((datum) => datum.x);

  group.selectAll('path')
    .data(hierarchy.links())
    .join('path')
    .attr('d', linkGen)
    .attr('fill', 'none')
    .attr('stroke', 'var(--line)') // Increased opacity from 0.14 to 0.2
    .attr('stroke-width', 2); // Increased from 1.6 to 2

  const treeNodes = group.selectAll('g.node')
    .data(hierarchy.descendants())
    .join('g')
    .attr('class', 'tree-node')
    .attr('transform', (datum) => `translate(${datum.y},${datum.x})`)
    .style('cursor', (datum) => (datum.data.node || datum.data.children?.length) ? 'pointer' : 'default')
    .on('click', (_event, datum) => {
      if (datum.data.node) {
        selectNode(datum.data.node);
        return;
      }
      if (datum.data.children?.length) {
        setExpandedTreePaths((current) => {
          const next = new Set(current);
          if (next.has(datum.data.path)) next.delete(datum.data.path);
          else next.add(datum.data.path);
          next.add('root');
          return next;
        });
      }
    })
    .on('mouseenter', function(event, datum) {
      // Highlight the node on hover
      d3.select(this).select('circle')
        .transition()
        .duration(150)
        .attr('r', (d: any) => d.data.node ? 10 : d.data.children?.length ? 9 : 7)
        .attr('stroke-width', 3.5);
      d3.select(this).select('text')
        .transition()
        .duration(150)
        .attr('fill', 'var(--accent)')
        .attr('font-size', (d: any) => d.depth <= 2 ? 14 : 12);
    })
    .on('mouseleave', function(event, datum) {
      // Reset on mouse leave
      d3.select(this).select('circle')
        .transition()
        .duration(150)
        .attr('r', (d: any) => d.data.node ? 8 : d.data.children?.length ? 7 : 6)
        .attr('stroke-width', 2.4);
      d3.select(this).select('text')
        .transition()
        .duration(150)
        .attr('fill', (d: any) => d.data.node ? 'var(--text)' : 'var(--muted)')
        .attr('font-size', (d: any) => d.depth <= 2 ? 13 : 11);
    });

  treeNodes.append('circle')
    .attr('r', (datum) => datum.data.node ? 8 : datum.data.children?.length ? 7 : 6)
    .attr('fill', (datum) => datum.data.node ? folderColor(folderLabel(datum.data.node), 0.95) : 'var(--panel)')
    .attr('stroke', (datum) => hasHiddenDescendants.has(datum.data.path) ? 'var(--accent)' : datum.data.node ? 'var(--bg)' : 'var(--line)')
    .attr('stroke-width', 2.4);

  treeNodes
    .filter((datum: any) => hasHiddenDescendants.has(datum.data.path))
    .append('text')
    .attr('x', 0)
    .attr('y', 3)
    .attr('text-anchor', 'middle')
    .attr('fill', 'var(--accent)')
    .attr('font-size', 10)
    .attr('font-weight', 800)
    .text('+');

  treeNodes.append('title')
    .text((datum) => {
      if (datum.data.node) {
        return `${nodeFilePath(datum.data.node)}\nDegree: ${datum.data.node.degree ?? 0}\nType: ${datum.data.node.type}`;
      }
      const childCount = datum.data.children?.length ?? 0;
      const hiddenLabel = hasHiddenDescendants.has(datum.data.path) ? '\nClick to expand' : childCount > 0 ? '\nClick to collapse' : '';
      return `${datum.data.path || datum.data.name}\n${datum.data.leafCount || childCount} items${hiddenLabel}`;
    });

  const labels = treeNodes.filter((datum) =>
    datum.depth <= 5 ||
    Boolean(datum.data.node && ((datum.data.node.degree ?? 0) >= 1 || datum.depth <= 6)),
  );

  labels.append('text')
    .attr('x', (datum) => datum.children ? -16 : 16)
    .attr('dy', 4)
    .attr('text-anchor', (datum) => datum.children ? 'end' : 'start')
    .attr('fill', (datum) => datum.data.node ? 'var(--text)' : 'var(--muted)')
    .attr('font-size', (datum) => datum.depth <= 2 ? 13 : 11)
    .attr('font-weight', (datum) => datum.depth <= 2 ? 750 : 620)
    .attr('paint-order', 'stroke')
    .attr('stroke', 'var(--bg)')
    .attr('stroke-width', 4)
    .text((datum) => {
      if (!datum.data.node && hasHiddenDescendants.has(datum.data.path)) {
        return `${truncateMiddle(datum.data.name, datum.depth <= 2 ? 28 : 22)} (${datum.data.children?.length ?? 0})`;
      }
      return truncateMiddle(datum.data.name, datum.depth <= 2 ? 32 : 24);
    });

}
