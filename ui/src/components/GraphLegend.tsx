import { GraphNode, ViewMode } from '../types';
import { bucketColor, bucketFor, ChurnData } from '../lib/graph-utils';

interface GraphLegendProps {
  viewMode: ViewMode;
  nodes: GraphNode[];
  churnData?: ChurnData | null;
}

const MAX_ITEMS = 9;

/** One-line key for the current colour mode, built from the nodes actually on screen. */
export function GraphLegend({ viewMode, nodes, churnData }: GraphLegendProps) {
  const counts = new Map<string, number>();
  nodes.forEach((node) => {
    const bucket = bucketFor(node, viewMode, churnData);
    counts.set(bucket, (counts.get(bucket) || 0) + 1);
  });
  const items = [...counts].sort((a, b) => b[1] - a[1]);

  return (
    <ul className="legend" aria-label="Colour key">
      {items.slice(0, MAX_ITEMS).map(([label, count]) => (
        <li key={label}>
          <span className="dot" style={{ background: bucketColor(label, viewMode) }} />
          {label}
          <small>{count}</small>
        </li>
      ))}
      {items.length > MAX_ITEMS && <li className="muted">+{items.length - MAX_ITEMS} more</li>}
    </ul>
  );
}
