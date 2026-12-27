import path from "path";
import { SQLiteStorage } from "../storage/index.js";
import { GraphEdge, GraphNode } from "../types/models.js";

export function computeAnalytics(graph: ReturnType<SQLiteStorage["loadGraph"]>, projectRoot: string) {
  const nodes = graph.getNodes();
  const edges = graph.getEdges();
  const degree = new Map<string, number>();
  const outgoing = new Map<string, number>();
  const incoming = new Map<string, number>();

  for (const node of nodes) {
    const out = graph.getOutgoingEdges(node.id).length;
    const inc = graph.getIncomingEdges(node.id).length;
    outgoing.set(node.id, out);
    incoming.set(node.id, inc);
    degree.set(node.id, out + inc);
  }

  const maxDegree = Math.max(1, ...Array.from(degree.values()));
  const pageRank = computePageRank(nodes, edges);
  const maxPageRank = Math.max(1e-9, ...Array.from(pageRank.values()));
  const centrality = Object.fromEntries(
    nodes.map((node) => [node.id, Number(((degree.get(node.id) || 0) / maxDegree).toFixed(6))]),
  );
  const importance = Object.fromEntries(
    nodes.map((node) => {
      const normalizedPageRank = (pageRank.get(node.id) || 0) / maxPageRank;
      const score =
        normalizedPageRank * 0.55 +
        ((incoming.get(node.id) || 0) / maxDegree) * 0.25 +
        ((outgoing.get(node.id) || 0) / maxDegree) * 0.12 +
        (node.type === "project" ? 0.08 : 0);
      return [node.id, Number(Math.min(1, score).toFixed(6))];
    }),
  );

  const hubs = nodes
    .map((node) => ({
      id: node.id,
      name: node.name,
      type: node.type,
      fullName: node.fullName,
      degree: degree.get(node.id) || 0,
      incoming: incoming.get(node.id) || 0,
      outgoing: outgoing.get(node.id) || 0,
    }))
    .sort((a, b) => b.degree - a.degree || a.name.localeCompare(b.name))
    .slice(0, 25);

  const communities = new Map<string, string[]>();
  for (const node of nodes) {
    const file = String(node.metadata?.filePath || node.location?.file || "project");
    const key = file === "project" ? "project" : path.dirname(file);
    const label = key === "project" ? key : path.relative(projectRoot, key) || "(root)";
    if (!communities.has(label)) {
      communities.set(label, []);
    }
    communities.get(label)!.push(node.id);
  }

  return {
    status: "ok",
    derivedFrom: "deterministic-graph",
    algorithms: {
      centrality: "degree_centrality",
      importance: "pagerank_blended_with_degree",
      cycles: "bounded_dfs_cycle_scan",
      communities: "directory_partition",
      layout: "community_seeded_forceatlas2",
    },
    centrality,
    importance,
    hubs,
    communities: Array.from(communities.entries())
      .map(([label, nodeIds]) => ({ label, nodeIds, size: nodeIds.length }))
      .sort((a, b) => b.size - a.size)
      .slice(0, 30),
    cycles: findCycles(graph, 20),
    health: {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      unresolvedEdges: edges.filter((edge) => !edge.resolved).length,
      isolatedNodes: nodes.filter((node) => (degree.get(node.id) || 0) === 0).length,
    },
  };
}

function computePageRank(nodes: GraphNode[], edges: GraphEdge[]): Map<string, number> {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();

  for (const node of nodes) {
    outgoing.set(node.id, []);
    incoming.set(node.id, []);
  }

  for (const edge of edges) {
    if (!edge.resolved || !nodeIds.has(edge.from) || !nodeIds.has(edge.to)) continue;
    if (!["IMPORTS", "DEPENDS_ON", "CALLS", "DEFINES", "EXTENDS", "IMPLEMENTS", "ENTRY_POINT"].includes(edge.type)) continue;
    outgoing.get(edge.from)?.push(edge.to);
    incoming.get(edge.to)?.push(edge.from);
  }

  const count = Math.max(1, nodes.length);
  const damping = 0.85;
  let ranks = new Map(nodes.map((node) => [node.id, 1 / count]));

  for (let iteration = 0; iteration < 40; iteration++) {
    const next = new Map<string, number>();
    const danglingMass = nodes.reduce((sum, node) => {
      return sum + ((outgoing.get(node.id)?.length || 0) === 0 ? ranks.get(node.id) || 0 : 0);
    }, 0);

    for (const node of nodes) {
      let score = (1 - damping) / count;
      score += damping * danglingMass / count;
      for (const source of incoming.get(node.id) || []) {
        const outDegree = outgoing.get(source)?.length || 1;
        score += damping * (ranks.get(source) || 0) / outDegree;
      }
      next.set(node.id, score);
    }

    ranks = next;
  }

  return ranks;
}

function findCycles(
  graph: ReturnType<SQLiteStorage["loadGraph"]>,
  limit: number,
): string[][] {
  const cycles: string[][] = [];
  const stack: string[] = [];
  const inStack = new Set<string>();
  const seen = new Set<string>();

  const visit = (nodeId: string, depth: number): void => {
    if (cycles.length >= limit || depth > 12) {
      return;
    }

    if (inStack.has(nodeId)) {
      // Skip self-calls (plain recursion) and cycles already found from another node
      const members = stack.slice(stack.indexOf(nodeId));
      const key = [...members].sort().join("|");
      if (members.length > 1 && !seen.has(key)) {
        seen.add(key);
        cycles.push([...members, nodeId]);
      }
      return;
    }

    stack.push(nodeId);
    inStack.add(nodeId);
    for (const edge of graph.getOutgoingEdges(nodeId)) {
      if (["IMPORTS", "DEPENDS_ON", "CALLS", "EXTENDS", "IMPLEMENTS"].includes(edge.type)) {
        visit(edge.to, depth + 1);
      }
    }
    stack.pop();
    inStack.delete(nodeId);
  };

  for (const node of graph.getNodes()) {
    visit(node.id, 0);
    if (cycles.length >= limit) {
      break;
    }
  }

  return cycles;
}
