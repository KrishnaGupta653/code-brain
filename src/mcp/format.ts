/**
 * Plain-text answers for AI assistants. Results are grouped by file, so each path is
 * written once, and every line can be opened as file:line.
 */
import path from 'path';
import { GraphNode } from '../types/models.js';
import { normalizeProjectRoot } from '../utils/index.js';

export interface Listed {
  node: GraphNode;
  /** What follows the name: the lines of a call, or where the symbol is */
  detail?: string;
}

/** `Store.save`, or the file itself for code outside any function. */
function shortName(node: GraphNode): string {
  if (node.type === 'file') return '(top level)';
  return node.fullName?.split('#').slice(1).join('#') || node.name;
}

function relativeFile(node: GraphNode, root: string): string {
  return node.location?.file ? path.relative(normalizeProjectRoot(root), node.location.file) : '(no file)';
}

const lineRange = (node: GraphNode) => node.type === 'file' ? undefined : `${node.location?.startLine}-${node.location?.endLine}`;

/** One line per file: `src/store.ts  Store.save:10-20  Store.load:22-30` */
export function listByFile(items: Listed[], root: string, limit = 200): string {
  const files = new Map<string, string[]>();
  for (const { node, detail } of items.slice(0, limit)) {
    const file = relativeFile(node, root);
    const names = files.get(file) ?? files.set(file, []).get(file)!;
    names.push(detail ? `${shortName(node)}:${detail}` : shortName(node));
  }
  const lines = [...files].map(([file, names]) => `${file}  ${names.join('  ')}`);
  if (items.length > limit) lines.push(`(${items.length - limit} more not shown)`);
  return lines.join('\n');
}

export function listSymbols(nodes: GraphNode[], root: string, limit?: number): string {
  if (nodes.length === 0) return 'None found.';
  return listByFile(nodes.map((node) => ({ node, detail: lineRange(node) })), root, limit);
}

function definitionLine(node: GraphNode, root: string): string {
  return node.type === 'file' ? relativeFile(node, root) : `${node.type} ${shortName(node)}  ${relativeFile(node, root)}:${lineRange(node)}`;
}

/** Callers or callees of every definition with the requested name. */
export function describeCalls(
  definitions: Array<{ definition: GraphNode; calls: Array<{ node: GraphNode; lines: number[] }> }>,
  direction: 'callers' | 'callees',
  root: string,
): string {
  return definitions.map(({ definition, calls }) => {
    const heading = definitionLine(definition, root);
    if (calls.length === 0) return `${heading}\n${direction === 'callers' ? 'No callers found.' : 'No calls to project code found.'}`;
    // For callers the line is the call; callees are listed where they are defined, to be opened next.
    const items = calls.map(({ node, lines }) => ({ node, detail: direction === 'callers' ? lines.sort((a, b) => a - b).join(',') : lineRange(node) }));
    return `${heading}\n${direction === 'callers' ? `Called by ${calls.length} (name:line of call)` : `Calls ${calls.length}`}:\n${listByFile(items, root)}`;
  }).join('\n\n');
}

export function describeImpact(
  impact: { target: GraphNode; directImpact: GraphNode[]; transitiveImpact: GraphNode[]; affectedTests: GraphNode[] },
  root: string,
): string {
  const direct = new Set(impact.directImpact.map((node) => node.id));
  const indirect = impact.transitiveImpact.filter((node) => !direct.has(node.id));
  const names = (nodes: GraphNode[]) => listByFile(nodes.map((node) => ({ node })), root, 80);
  const section = (title: string, nodes: GraphNode[]) => nodes.length > 0 ? [`${title} (${nodes.length}):\n${names(nodes)}`] : [];
  return [
    `Changing ${definitionLine(impact.target, root)}`,
    ...(direct.size + indirect.length === 0 ? ['Nothing in the project depends on it.'] : []),
    ...section('Uses it directly', impact.directImpact),
    ...section('Affected through those', indirect),
    ...section('Tests to run', impact.affectedTests),
  ].join('\n\n');
}

export function describeRelations(nodes: GraphNode[], edges: Array<{ from: string; to: string; type: string }>): string {
  const names = new Map(nodes.map((node) => [node.id, node.type === 'file' ? node.name : shortName(node)]));
  const targets = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.type !== 'CALLS' || !names.has(edge.from) || !names.has(edge.to)) continue;
    const from = names.get(edge.from)!;
    (targets.get(from) ?? targets.set(from, new Set()).get(from)!).add(names.get(edge.to)!);
  }
  return [...targets].map(([from, to]) => `${from} -> ${[...to].join(', ')}`).join('\n');
}
