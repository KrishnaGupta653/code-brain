/**
 * Graph Analytics Module
 * 
 * Implements graph algorithms for code intelligence:
 * - PageRank: Importance scoring based on graph topology
 * - Recency weighting: Boost importance for recently modified code
 * - Tarjan's SCC: Strongly connected components (dependency cycles)
 * - Dead code detection: Unreachable symbols
 * - Betweenness centrality: Bridge node detection
 * - Call count analysis: In/out degree metrics
 */

import fs from 'fs';
import path from 'path';
import { GraphModel } from './model.js';
import { GraphNode } from '../types/models.js';

// Whole path segments or suffixes only, so "latest/" or "inspector.ts" don't count as tests.
const TEST_PATH = /(^|[\\/])(tests?|__tests__|specs?)[\\/]|[._-](test|spec)\.[^.\\/]+$|(^|[\\/])(test|spec)[._-][^\\/]*$/i;

export class GraphAnalytics {
  constructor(private graph: GraphModel) {}

  /**
   * Run all analytics and update node metadata.
   */
  run(): void {
    const pr = this.pagerank();
    const recencyWeights = this.calculateRecencyWeights();
    const bridges = this.betweennessCentrality(pr);
    const dead = this.detectDeadCode();
    const sccs = this.tarjanSCC();

    // Write results back to nodes
    for (const node of this.graph.getNodes()) {
      const baseImportance = pr.get(node.id) ?? 0;
      const recencyWeight = recencyWeights.get(node.id) ?? 1.0;
      // Blend PageRank (70%) with recency weight (30%)
      const finalImportance = baseImportance * 0.7 + (baseImportance * recencyWeight * 0.3);
      node.importance = parseFloat(finalImportance.toFixed(4));
      node.metadata = {
        ...(node.metadata ?? {}),
        isBridge: bridges.has(node.id),
        isDead: dead.has(node.id),
        ...(recencyWeight !== 1 && { recencyWeight: parseFloat(recencyWeight.toFixed(3)) }),
      };
    }

    // Tag SCC members (cycles)
    for (const scc of sccs) {
      for (const id of scc) {
        const node = this.graph.getNode(id);
        if (node) {
          node.metadata = {
            ...(node.metadata ?? {}),
            inCycle: true,
            cycleSize: scc.length,
          };
        }
      }
    }
  }

  /**
   * Calculate recency weights based on file modification times.
   * Returns a map of node ID to recency weight (0.5 to 1.5).
   * Recently modified files get higher weights.
   */
  calculateRecencyWeights(): Map<string, number> {
    const weights = new Map<string, number>();
    const now = Date.now();
    const ONE_DAY = 24 * 60 * 60 * 1000;
    const ONE_WEEK = 7 * ONE_DAY;
    const ONE_MONTH = 30 * ONE_DAY;
    const SIX_MONTHS = 180 * ONE_DAY;

    // Group nodes by file
    const nodesByFile = new Map<string, GraphNode[]>();
    const lastCommitByFile = new Map<string, number>();
    for (const node of this.graph.getNodes()) {
      if (!node.location?.file) continue;
      const file = node.location.file;
      if (node.type === 'file' && node.metadata?.lastCommitAt) {
        lastCommitByFile.set(file, node.metadata.lastCommitAt as number);
      }
      if (!nodesByFile.has(file)) nodesByFile.set(file, []);
      nodesByFile.get(file)!.push(node);
    }

    // Calculate recency weight for each file based on last modification
    const fileWeights = new Map<string, number>();
    for (const file of nodesByFile.keys()) {
      // Try to get last modification time from node metadata
      const lastModified = lastCommitByFile.get(file);

      if (!lastModified) {
        // Default weight for files without git metadata
        fileWeights.set(file, 1.0);
        continue;
      }

      const age = now - lastModified;
      let weight: number;
      if (age < ONE_DAY) {
        weight = 1.5; // Very recent (< 1 day)
      } else if (age < ONE_WEEK) {
        weight = 1.3; // Recent (< 1 week)
      } else if (age < ONE_MONTH) {
        weight = 1.1; // Somewhat recent (< 1 month)
      } else if (age < SIX_MONTHS) {
        weight = 1.0; // Normal (< 6 months)
      } else {
        weight = 0.8; // Old (> 6 months)
      }
      fileWeights.set(file, weight);
    }

    // Apply file weights to all nodes in that file
    for (const [file, nodes] of nodesByFile) {
      const weight = fileWeights.get(file) ?? 1.0;
      for (const node of nodes) {
        weights.set(node.id, weight);
      }
    }

    // Default weight for nodes without file location
    for (const node of this.graph.getNodes()) {
      if (!weights.has(node.id)) {
        weights.set(node.id, 1.0);
      }
    }

    return weights;
  }

  /**
   * PageRank algorithm for importance scoring.
   * Damping factor 0.85, 50 iterations.
   */
  pagerank(damping = 0.85, iterations = 50): Map<string, number> {
    const nodes = this.graph.getNodes();
    const N = nodes.length;
    if (N === 0) return new Map();

    // Arrays indexed by position: this loop runs 50 times over every edge.
    const position = new Map(nodes.map((node, index) => [node.id, index]));
    const edges = this.graph.getEdges().filter((edge) => position.has(edge.from) && position.has(edge.to));
    const from = Int32Array.from(edges, (edge) => position.get(edge.from)!);
    const to = Int32Array.from(edges, (edge) => position.get(edge.to)!);
    const outDegree = new Int32Array(N);
    for (const index of from) outDegree[index]++;

    let scores = new Float64Array(N).fill(1 / N);
    for (let iter = 0; iter < iterations; iter++) {
      // Nodes without outgoing edges share their score with everyone.
      let danglingMass = 0;
      for (let i = 0; i < N; i++) if (outDegree[i] === 0) danglingMass += scores[i];
      const next = new Float64Array(N).fill((1 - damping) / N + (damping * danglingMass) / N);
      for (let e = 0; e < from.length; e++) next[to[e]] += (damping * scores[from[e]]) / outDegree[from[e]];

      let total = 0;
      for (const value of next) total += value;
      if (total > 0) for (let i = 0; i < N; i++) next[i] /= total;
      scores = next;
    }
    return new Map(nodes.map((node, index) => [node.id, scores[index]]));
  }

  /**
   * Tarjan's algorithm for strongly connected components (cycles).
   */
  tarjanSCC(edgeTypes?: string[]): string[][] {
    const index = new Map<string, number>();
    const lowlink = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const sccs: string[][] = [];
    let idx = 0;

    // Iterative: call chains in large projects are deep enough to overflow the stack.
    const visit = (root: string): void => {
      const work: Array<{ v: string; edges: string[]; next: number }> = [];
      const enter = (v: string) => {
        index.set(v, idx);
        lowlink.set(v, idx++);
        stack.push(v);
        onStack.add(v);
        work.push({ v, edges: this.graph.getOutgoingEdges(v).filter(e => !edgeTypes || edgeTypes.includes(e.type)).map(e => e.to), next: 0 });
      };
      enter(root);
      while (work.length > 0) {
        const frame = work[work.length - 1];
        if (frame.next < frame.edges.length) {
          const w = frame.edges[frame.next++];
          if (!index.has(w)) enter(w);
          else if (onStack.has(w)) lowlink.set(frame.v, Math.min(lowlink.get(frame.v)!, index.get(w)!));
          continue;
        }
        work.pop();
        const parent = work[work.length - 1];
        if (parent) lowlink.set(parent.v, Math.min(lowlink.get(parent.v)!, lowlink.get(frame.v)!));
        if (lowlink.get(frame.v) === index.get(frame.v)) {
          const scc: string[] = [];
          let w: string;
          do {
            w = stack.pop()!;
            onStack.delete(w);
            scc.push(w);
          } while (w !== frame.v);
          if (scc.length > 1) sccs.push(scc);
        }
      }
    };

    for (const node of this.graph.getNodes()) {
      if (!index.has(node.id)) visit(node.id);
    }
    return sccs;
  }

  /**
   * Detect dead code: functions, methods and classes that nothing appears to use.
   * Deliberately conservative, since a wrong "dead" label invites deleting live code:
   * a symbol is only reported if its name is never called anywhere and never appears
   * again in its own file (callbacks, references, decorators).
   */
  detectDeadCode(): Set<string> {
    const calledNames = new Set<string>();
    const languagesWithCalls = new Set<string>();
    for (const edge of this.graph.getEdges()) {
      if (!['CALLS', 'CALLS_UNRESOLVED', 'TESTS'].includes(edge.type)) continue;
      calledNames.add((this.graph.getNode(edge.to)?.name ?? '').split(/[.:]/).pop()!);
      languagesWithCalls.add(path.extname(this.graph.getNode(edge.from)?.location?.file ?? ''));
    }

    const dead = new Set<string>();
    const fileText = new Map<string, string>();
    for (const node of this.graph.getNodes()) {
      if (!['function', 'method', 'class'].includes(node.type)) continue;
      if (node.name === 'constructor' || calledNames.has(node.name)) continue;

      const file = node.location?.file ?? '';
      const isExported = node.metadata?.isExported === true;
      const isEntry = node.metadata?.isEntryPoint === true;
      if (isExported || isEntry || TEST_PATH.test(file)) continue;

      // Methods are called from other files, which we can't see without call data.
      if (node.type === 'method' && !languagesWithCalls.has(path.extname(file))) continue;

      const usages = this.graph.getIncomingEdges(node.id)
        .filter(e => ['USES', 'REFERENCES', 'ENTRY_POINT', 'EXTENDS', 'IMPLEMENTS'].includes(e.type));
      if (usages.length > 0) continue;

      if (!fileText.has(file)) {
        try {
          fileText.set(file, fs.readFileSync(file, 'utf-8'));
        } catch {
          fileText.set(file, '');
        }
      }
      const escaped = node.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mentions = fileText.get(file)!.match(new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g')) ?? [];
      if (mentions.length <= 1) dead.add(node.id);
    }
    return dead;
  }

  /**
   * Betweenness centrality (Brandes algorithm) to find bridge nodes.
   * Uses top-30% by PageRank as sources for efficiency on large graphs.
   */
  betweennessCentrality(pageRankScores: Map<string, number>): Set<string> {
    const nodes = this.graph.getNodes();
    if (nodes.length === 0) return new Set();

    const betweenness = new Map<string, number>(nodes.map(n => [n.id, 0]));
    const successors = new Map<string, string[]>(
      nodes.map(n => [n.id, this.graph.getOutgoingEdges(n.id).map(e => e.to)]),
    );

    // Exact on small graphs; larger ones sample the highest-ranked nodes so the cost
    // grows with project size instead of its square.
    const MAX_SOURCES = 1000;
    const sources = nodes.length <= MAX_SOURCES
      ? nodes
      : [...nodes].sort((a, b) => (pageRankScores.get(b.id) ?? 0) - (pageRankScores.get(a.id) ?? 0)).slice(0, MAX_SOURCES);

    for (const s of sources) {
      const stack: string[] = [];
      const pred = new Map<string, string[]>([[s.id, []]]);
      const sigma = new Map<string, number>();
      const dist = new Map<string, number>();
      sigma.set(s.id, 1);
      dist.set(s.id, 0);

      let head = 0;
      const queue = [s.id];
      while (head < queue.length) {
        const v = queue[head++];
        stack.push(v);
        for (const w of successors.get(v) ?? []) {
          if (!dist.has(w)) {
            queue.push(w);
            pred.set(w, []);
            dist.set(w, dist.get(v)! + 1);
          }
          if (dist.get(w) === dist.get(v)! + 1) {
            sigma.set(w, (sigma.get(w) ?? 0) + sigma.get(v)!);
            pred.get(w)!.push(v);
          }
        }
      }

      const delta = new Map<string, number>();
      while (stack.length > 0) {
        const w = stack.pop()!;
        for (const v of pred.get(w)!) {
          delta.set(v, (delta.get(v) ?? 0) + (sigma.get(v)! / sigma.get(w)!) * (1 + (delta.get(w) ?? 0)));
        }
        if (w !== s.id) betweenness.set(w, (betweenness.get(w) ?? 0) + (delta.get(w) ?? 0));
      }
    }

    // Normalize and mark top-15% as bridges
    let maxBetweenness = 1;
    for (const value of betweenness.values()) maxBetweenness = Math.max(maxBetweenness, value);
    betweenness.forEach((v, k) => betweenness.set(k, v / maxBetweenness));
    const threshold = 0.85;
    return new Set([...betweenness.entries()].filter(([, v]) => v >= threshold).map(([k]) => k));
  }

  /**
   * Populate call count metadata (in/out degree for CALLS edges).
   */
  populateCallCounts(): void {
    for (const node of this.graph.getNodes()) {
      const incoming = this.graph.getIncomingEdges(node.id).filter(e => e.type === 'CALLS').length;
      const outgoing = this.graph.getOutgoingEdges(node.id).filter(e => e.type === 'CALLS').length;
      node.metadata = {
        ...(node.metadata ?? {}),
        callCountIn: incoming,
        callCountOut: outgoing,
      };
    }
  }

  /**
   * Topological sort (Kahn's algorithm) on IMPORTS + DEPENDS_ON edges.
   * Returns build order. Length < node count means cycles exist.
   */
  topologicalSort(): string[] {
    const inDegree = new Map<string, number>();
    const nodes = this.graph.getNodes();
    for (const n of nodes) inDegree.set(n.id, 0);

    for (const edge of this.graph.getEdges()) {
      if (edge.type !== 'IMPORTS' && edge.type !== 'DEPENDS_ON') continue;
      inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
    }

    let head = 0;
    const queue: string[] = [];
    for (const [id, deg] of inDegree) if (deg === 0) queue.push(id);
    const order: string[] = [];

    while (head < queue.length) {
      const v = queue[head++];
      order.push(v);
      for (const edge of this.graph.getOutgoingEdges(v)) {
        if (edge.type !== 'IMPORTS' && edge.type !== 'DEPENDS_ON') continue;
        const newDeg = (inDegree.get(edge.to) ?? 1) - 1;
        inDegree.set(edge.to, newDeg);
        if (newDeg === 0) queue.push(edge.to);
      }
    }
    return order;
  }
}
