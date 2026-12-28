import { GraphNode, GraphPayload } from "../../types";
import { basename, nodeFilePath, relPath } from "../../lib/graph-utils";

export function buildCommunityLookup(payload: GraphPayload): Map<string, number> {
  const lookup = new Map<string, number>();
  payload.analytics?.communities?.forEach((community, index) => {
    community.nodeIds.forEach((nodeId) => lookup.set(nodeId, index));
  });
  return lookup;
}

export function selectSourceNodeId(node: GraphNode): string {
  return typeof node.metadata?.sourceNodeId === 'string' ? node.metadata.sourceNodeId : node.id;
}

export function buildFlowPayload(payload: GraphPayload): GraphPayload {
  const originalLookup = new Map(payload.nodes.map((node) => [node.id, node]));
  const fileNodeByPath = new Map<string, GraphNode>();
  const fallbackByPath = new Map<string, GraphNode>();

  payload.nodes.forEach((node) => {
    const file = nodeFilePath(node);
    if (!file || node.type === 'project') return;
    fallbackByPath.set(file, fallbackByPath.get(file) ?? node);
    if (node.type === 'file') {
      fileNodeByPath.set(file, node);
    }
  });

  const paths = [...new Set([...fileNodeByPath.keys(), ...fallbackByPath.keys()])].sort();
  const nodes = paths.map((file) => {
    const source = fileNodeByPath.get(file) ?? fallbackByPath.get(file)!;
    const dependents = payload.edges.filter((edge) => {
      const from = originalLookup.get(edge.from);
      const to = originalLookup.get(edge.to);
      return nodeFilePath(to) === file && nodeFilePath(from) !== file;
    }).length;
    const dependencies = payload.edges.filter((edge) => {
      const from = originalLookup.get(edge.from);
      const to = originalLookup.get(edge.to);
      return nodeFilePath(from) === file && nodeFilePath(to) !== file;
    }).length;

    return {
      ...source,
      name: basename(file),
      fullName: file,
      file,
      type: 'file',
      summary: `${dependencies} dependencies, ${dependents} dependents`,
      degree: dependencies + dependents,
      incomingCount: dependents,
      outgoingCount: dependencies,
      metadata: {
        ...source.metadata,
        flowMap: true,
        sourceNodeId: source.id,
        dependencies,
        dependents,
      },
    };
  });

  const nodeIdByPath = new Map(nodes.map((node) => [nodeFilePath(node), node.id]));
  const edgeCounts = new Map<string, { from: string; to: string; count: number; unresolved: number }>();

  payload.edges.forEach((edge) => {
    const from = originalLookup.get(edge.from);
    const to = originalLookup.get(edge.to);
    const fromPath = nodeFilePath(from);
    const toPath = nodeFilePath(to);
    const fromId = nodeIdByPath.get(fromPath);
    const toId = nodeIdByPath.get(toPath);
    if (!fromId || !toId || fromId === toId) return;
    const key = `${fromId}->${toId}`;
    const existing = edgeCounts.get(key) ?? { from: fromId, to: toId, count: 0, unresolved: 0 };
    existing.count += 1;
    if (!edge.resolved) existing.unresolved += 1;
    edgeCounts.set(key, existing);
  });

  const edges = [...edgeCounts.values()].map((edge) => ({
    id: `flow:${edge.from}:${edge.to}`,
    from: edge.from,
    to: edge.to,
    type: 'DEPENDS_ON',
    resolved: edge.unresolved === 0,
    metadata: {
      flowMap: true,
      count: edge.count,
      unresolved: edge.unresolved,
    },
  }));

  return {
    ...payload,
    nodes,
    edges,
    stats: {
      ...payload.stats,
      nodeCount: nodes.length,
      edgeCount: edges.length,
      nodesByType: { file: nodes.length },
      edgesByType: { DEPENDS_ON: edges.length },
    },
  };
}

/** File name, with its folder for names like index.ts that say nothing on their own. */
export function shortLabel(node: GraphNode): string {
  if (node.type !== "file") return node.name;
  const parts = relPath(nodeFilePath(node)).split("/");
  return /^(index|main|mod|__init__)\./.test(parts[parts.length - 1]) ? parts.slice(-2).join("/") : parts[parts.length - 1];
}
