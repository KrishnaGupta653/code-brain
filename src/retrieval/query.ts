import { GraphModel } from '../graph/index.js';
import { GraphEdge, GraphNode, NodeType, QueryResult } from '../types/models.js';
import { SQLiteStorage } from '../storage/index.js';
import { logger } from '../utils/index.js';

export class QueryEngine {
  private storage?: SQLiteStorage;
  private projectRoot?: string;

  constructor(private graph: GraphModel, storage?: SQLiteStorage, projectRoot?: string) {
    this.storage = storage;
    this.projectRoot = projectRoot;
  }

  getGraph(): GraphModel {
    return this.graph;
  }

  findRelated(nodeId: string, depth: number = 2, maxNodes: number = 250): QueryResult {
    const nodes = new Set<string>([nodeId]);
    const edges = new Map<string, GraphEdge>();
    const visited = new Set<string>();
    const queue: Array<{ id: string; currentDepth: number }> = [{ id: nodeId, currentDepth: 0 }];
    let head = 0;
    let truncated = false;

    while (head < queue.length) {
      const current = queue[head++];
      if (visited.has(current.id) || current.currentDepth > depth) {
        continue;
      }

      if (nodes.size >= maxNodes) {
        truncated = true;
        break;
      }

      visited.add(current.id);
      const relatedEdges = [
        ...this.graph.getOutgoingEdges(current.id),
        ...this.graph.getIncomingEdges(current.id)
      ];

      for (const edge of relatedEdges) {
        edges.set(edge.id, edge);
        const nextId = edge.from === current.id ? edge.to : edge.from;
        nodes.add(nextId);

        if (current.currentDepth < depth && !visited.has(nextId)) {
          queue.push({ id: nextId, currentDepth: current.currentDepth + 1 });
        }
      }
    }

    const resultNodes = Array.from(nodes)
      .map(id => this.graph.getNode(id))
      .filter((node): node is GraphNode => Boolean(node))
      .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));

    return {
      nodes: resultNodes,
      edges: Array.from(edges.values()).sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id)),
      expandedTo: depth,
      truncated
    };
  }

  findByName(pattern: string, limit: number = 50): GraphNode[] {
    const normalized = pattern.trim().toLowerCase();
    if (!normalized) {
      return [];
    }

    // Use FTS5 search if storage is available
    if (this.storage && this.projectRoot) {
      try {
        const searchResults = this.storage.searchNodesDetailed(this.projectRoot, normalized, limit);
        // Convert search results to GraphNode objects
        return searchResults
          .map(result => this.graph.getNode(result.nodeId))
          .filter((node): node is GraphNode => Boolean(node));
      } catch (error) {
        // Fall back to in-memory search if FTS5 fails
        logger.warn('FTS5 search failed, falling back to in-memory search', error);
      }
    }

    // Fallback: in-memory search
    return this.graph
      .getNodes()
      .filter(node => {
        const haystacks = [
          node.name,
          node.fullName || '',
          node.semanticPath || '',
          String(node.metadata?.filePath || ''),
          node.summary || ''
        ];
        return haystacks.some(value => value.toLowerCase().includes(normalized));
      })
      .sort((a, b) => {
        // Prioritize exact matches
        const aExact = a.name.toLowerCase() === normalized ? 0 : 1;
        const bExact = b.name.toLowerCase() === normalized ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        
        // Then by importance score
        const aScore = a.importance || 0;
        const bScore = b.importance || 0;
        if (aScore !== bScore) return bScore - aScore;
        
        // Finally alphabetically
        return a.name.localeCompare(b.name);
      })
      .slice(0, limit);
  }

  findByType(type: NodeType, limit: number = 100): GraphNode[] {
    return this.graph
      .getNodes()
      .filter(node => node.type === type)
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, limit);
  }

  findEntryPoints(): GraphNode[] {
    const entryIds = new Set(
      this.graph
        .getEdgesByType('ENTRY_POINT')
        .map(edge => edge.to)
    );

    return Array.from(entryIds)
      .map(id => this.graph.getNode(id))
      .filter((node): node is GraphNode => Boolean(node))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getModuleGraph(modulePath: string): QueryResult {
    const exact = this.resolveFocus(modulePath);
    if (!exact) {
      return { nodes: [], edges: [], truncated: false };
    }

    return this.findRelated(exact.id, 1);
  }

  getFileSymbols(filePath: string): GraphNode[] {
    const fileNode = this.graph
      .getNodes()
      .find(node => node.type === 'file' && (node.fullName === filePath || node.name === filePath));
    if (!fileNode) {
      return [];
    }

    return this.graph
      .getOutgoingEdges(fileNode.id)
      .filter(edge => edge.type === 'DEFINES')
      .map(edge => this.graph.getNode(edge.to))
      .filter((node): node is GraphNode => Boolean(node))
      .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  }

  resolveFocus(focus: string): GraphNode | null {
    const exactMatches = this.graph.getNodes().filter(node => {
      const names = [node.name, node.fullName || '', String(node.metadata?.filePath || '')];
      return names.includes(focus);
    });

    if (exactMatches.length === 1) {
      return exactMatches[0];
    }

    const caseInsensitiveExact = this.graph.getNodes().filter(node => {
      const names = [node.name, node.fullName || '', String(node.metadata?.filePath || '')];
      return names.some(value => value.toLowerCase() === focus.toLowerCase());
    });

    if (caseInsensitiveExact.length === 1) {
      return caseInsensitiveExact[0];
    }

    const fuzzy = this.findByName(focus, 10);
    return fuzzy.length === 1 ? fuzzy[0] : null;
  }

  /**
   * The files and symbols a newcomer should see first: those the rest of the project
   * uses most, with every relationship between them. Tests and data files are left out.
   */
  getProjectOverview(maxNodes: number = 160): QueryResult {
    const all = this.graph.getNodes();
    const testFiles = new Set(all.filter((node) => node.type === 'file' && node.metadata?.testFile).map((node) => node.location?.file));
    const usage = new Map<string, number>();
    for (const node of all) {
      const users = this.graph.getIncomingEdges(node.id)
        .filter((edge) => ['CALLS', 'IMPORTS', 'DEPENDS_ON', 'EXTENDS', 'IMPLEMENTS', 'USES', 'ENTRY_POINT'].includes(edge.type))
        .map((edge) => edge.from);
      usage.set(node.id, new Set(users).size);
    }
    const top = (types: string[], limit: number) => all
      .filter((node) => types.includes(node.type) && !testFiles.has(node.location?.file) && !node.metadata?.configFile)
      .sort((a, b) => usage.get(b.id)! - usage.get(a.id)! || a.name.localeCompare(b.name))
      .slice(0, limit);

    // A file is as important as its most-used contents, even when nothing imports it directly.
    for (const node of all) {
      if (node.type !== 'file') continue;
      const contents = this.graph.getOutgoingEdges(node.id).filter((edge) => edge.type === 'DEFINES');
      usage.set(node.id, usage.get(node.id)! + contents.reduce((sum, edge) => sum + (usage.get(edge.to) ?? 0), 0));
    }

    const nodes = [
      ...all.filter((node) => node.type === 'project'),
      ...top(['file'], Math.ceil(maxNodes * 0.25)),
      ...top(['route'], Math.ceil(maxNodes * 0.1)),
      ...top(['class', 'interface', 'function', 'method'], maxNodes),
    ].slice(0, maxNodes);
    const ids = new Set(nodes.map((node) => node.id));

    return {
      nodes,
      edges: this.graph.getEdges().filter((edge) => ids.has(edge.from) && ids.has(edge.to)),
      truncated: nodes.length < all.length,
    };
  }

  /**
   * Find all circular import chains using Tarjan's SCC algorithm.
   */
  findCycles(maxCycles: number = 50): GraphNode[][] {
    const cycles: GraphNode[][] = [];
    const index = new Map<string, number>();
    const lowLink = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    let currentIndex = 0;

    const strongConnect = (nodeId: string): void => {
      if (cycles.length >= maxCycles) return;

      index.set(nodeId, currentIndex);
      lowLink.set(nodeId, currentIndex);
      currentIndex++;
      stack.push(nodeId);
      onStack.add(nodeId);

      // Consider only structural edges for cycle detection
      const structuralEdges = this.graph
        .getOutgoingEdges(nodeId)
        .filter(e => ['IMPORTS', 'DEPENDS_ON', 'CALLS', 'EXTENDS', 'IMPLEMENTS'].includes(e.type));

      for (const edge of structuralEdges) {
        const targetId = edge.to;
        
        if (!index.has(targetId)) {
          strongConnect(targetId);
          lowLink.set(nodeId, Math.min(lowLink.get(nodeId)!, lowLink.get(targetId)!));
        } else if (onStack.has(targetId)) {
          lowLink.set(nodeId, Math.min(lowLink.get(nodeId)!, index.get(targetId)!));
        }
      }

      // If nodeId is a root node, pop the stack and generate an SCC
      if (lowLink.get(nodeId) === index.get(nodeId)) {
        const scc: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          scc.push(w);
        } while (w !== nodeId);

        // Only report cycles (SCCs with more than 1 node)
        if (scc.length > 1) {
          const cycleNodes = scc
            .map(id => this.graph.getNode(id))
            .filter((n): n is GraphNode => Boolean(n));
          if (cycleNodes.length > 1) {
            cycles.push(cycleNodes);
          }
        }
      }
    };

    // Run Tarjan's algorithm on all nodes
    for (const node of this.graph.getNodes()) {
      if (!index.has(node.id) && cycles.length < maxCycles) {
        strongConnect(node.id);
      }
    }

    return cycles;
  }

  /**
   * Find exported symbols that are never imported.
   */
  findDeadExports(): GraphNode[] {
    const entryPointIds = new Set(
      this.graph.getEdgesByType('ENTRY_POINT').map(e => e.to)
    );

    return this.graph
      .getNodes()
      .filter(node => {
        // Must be exported
        if (!node.metadata?.exported) return false;
        
        // Exclude entry points
        if (entryPointIds.has(node.id)) return false;
        
        // Check if it has any incoming IMPORTS or USES edges
        const incoming = this.graph.getIncomingEdges(node.id);
        const hasImporters = incoming.some(e => 
          e.type === 'IMPORTS' || e.type === 'USES' || e.type === 'CALLS'
        );
        
        return !hasImporters;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Find orphaned files (no imports in or out).
   */
  findOrphans(): GraphNode[] {
    return this.graph
      .getNodes()
      .filter(node => {
        if (node.type !== 'file') return false;
        
        const outgoing = this.graph.getOutgoingEdges(node.id);
        const incoming = this.graph.getIncomingEdges(node.id);
        
        const hasImports = outgoing.some(e => e.type === 'IMPORTS' || e.type === 'DEPENDS_ON');
        const hasImporters = incoming.some(e => 
          e.type === 'IMPORTS' || e.type === 'DEPENDS_ON' || e.type === 'OWNS'
        );
        
        return !hasImports && !hasImporters;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Find all callers of a symbol.
   */
  /** Every symbol with this name. Accepts `save`, `Store.save`, a full name or a node ID. */
  findDefinitions(symbol: string): GraphNode[] {
    const matches = this.graph.getNodes().filter((node) =>
      !node.fullName?.startsWith('unresolved:') && !['doc', 'example', 'module'].includes(node.type) &&
      (node.name === symbol || node.id === symbol || node.fullName === symbol || node.fullName?.endsWith(`#${symbol}`)));
    if (matches.length > 0) return matches;
    const closest = this.resolveFocus(symbol);
    return closest ? [closest] : [];
  }

  /** Symbols one call away, with the lines where the calls are made. */
  getDirectCalls(nodeId: string, direction: 'callers' | 'callees'): Array<{ node: GraphNode; lines: number[] }> {
    const edges = direction === 'callers' ? this.graph.getIncomingEdges(nodeId) : this.graph.getOutgoingEdges(nodeId);
    const found = new Map<string, { node: GraphNode; lines: number[] }>();
    for (const edge of edges) {
      if (!['CALLS', 'USES', 'TESTS'].includes(edge.type)) continue;
      const node = this.graph.getNode(direction === 'callers' ? edge.from : edge.to);
      if (!node) continue;
      const entry = found.get(node.id) ?? { node, lines: [] };
      const line = edge.sourceLocation?.[0]?.startLine;
      if (line && !entry.lines.includes(line)) entry.lines.push(line);
      found.set(node.id, entry);
    }
    return [...found.values()].sort((a, b) => (a.node.fullName || a.node.name).localeCompare(b.node.fullName || b.node.name));
  }

  /** Direct callers by default; pass a depth to include callers of callers. */
  findCallers(symbolName: string, maxDepth: number = 0): GraphNode[] {
    const targets = this.findDefinitions(symbolName);
    if (targets.length === 0) return [];

    const callers = new Set<string>();
    const visited = new Set<string>();
    const queue: Array<{ id: string; depth: number }> = targets.map((target) => ({ id: target.id, depth: 0 }));
    let head = 0;

    while (head < queue.length) {
      const { id, depth } = queue[head++];
      if (visited.has(id) || depth > maxDepth) continue;
      visited.add(id);

      const incoming = this.graph.getIncomingEdges(id);
      for (const edge of incoming) {
        if (edge.type === 'CALLS' || edge.type === 'USES' || edge.type === 'TESTS') {
          callers.add(edge.from);
          if (depth < maxDepth) {
            queue.push({ id: edge.from, depth: depth + 1 });
          }
        }
      }
    }

    return Array.from(callers)
      .map(id => this.graph.getNode(id))
      .filter((n): n is GraphNode => Boolean(n))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Find all callees of a symbol.
   */
  /** Direct callees by default; pass a depth to include callees of callees. */
  findCallees(symbolName: string, maxDepth: number = 0): GraphNode[] {
    const targets = this.findDefinitions(symbolName);
    if (targets.length === 0) return [];

    const callees = new Set<string>();
    const visited = new Set<string>();
    const queue: Array<{ id: string; depth: number }> = targets.map((target) => ({ id: target.id, depth: 0 }));
    let head = 0;

    while (head < queue.length) {
      const { id, depth } = queue[head++];
      if (visited.has(id) || depth > maxDepth) continue;
      visited.add(id);

      const outgoing = this.graph.getOutgoingEdges(id);
      for (const edge of outgoing) {
        if (edge.type === 'CALLS' || edge.type === 'USES') {
          callees.add(edge.to);
          if (depth < maxDepth) {
            queue.push({ id: edge.to, depth: depth + 1 });
          }
        }
      }
    }

    return Array.from(callees)
      .map(id => this.graph.getNode(id))
      .filter((n): n is GraphNode => Boolean(n))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Find shortest path between two symbols.
   */
  findPath(fromName: string, toName: string): GraphNode[] | null {
    const from = this.resolveFocus(fromName);
    const to = this.resolveFocus(toName);
    if (!from || !to) return null;

    const path = this.graph.findPath(from.id, to.id);
    if (!path) return null;

    return path
      .map(id => this.graph.getNode(id))
      .filter((n): n is GraphNode => Boolean(n));
  }

  /**
   * Find all files that import a given file.
   */
  findImporters(filePath: string): GraphNode[] {
    const target = this.resolveFocus(filePath);
    if (!target) return [];

    return this.graph
      .getIncomingEdges(target.id)
      .filter(e => e.type === 'IMPORTS' || e.type === 'DEPENDS_ON')
      .map(e => this.graph.getNode(e.from))
      .filter((n): n is GraphNode => Boolean(n))
      .filter(n => n.type === 'file')
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Find all files imported by a given file.
   */
  findImports(filePath: string): GraphNode[] {
    const target = this.resolveFocus(filePath);
    if (!target) return [];

    return this.graph
      .getOutgoingEdges(target.id)
      .filter(e => e.type === 'IMPORTS' || e.type === 'DEPENDS_ON')
      .map(e => this.graph.getNode(e.to))
      .filter((n): n is GraphNode => Boolean(n))
      .filter(n => n.type === 'file')
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Find impact of changing a file or symbol (reverse dependencies).
   */
  findImpact(target: string, maxDepth: number = 5): {
    impactedNodes: GraphNode[];
    impactedFiles: GraphNode[];
    criticalDependencies: GraphNode[];
    coveringTests: GraphNode[];
  } {
    const node = this.resolveFocus(target);
    if (!node) {
      return { impactedNodes: [], impactedFiles: [], criticalDependencies: [], coveringTests: [] };
    }

    const impacted = new Set<string>();
    const visited = new Set<string>();
    const queue: Array<{ id: string; depth: number }> = [{ id: node.id, depth: 0 }];
    let head = 0;

    while (head < queue.length) {
      const { id, depth } = queue[head++];
      if (visited.has(id) || depth > maxDepth) continue;
      visited.add(id);

      const incoming = this.graph.getIncomingEdges(id);
      for (const edge of incoming) {
        if (['IMPORTS', 'DEPENDS_ON', 'CALLS', 'USES', 'EXTENDS', 'IMPLEMENTS'].includes(edge.type)) {
          impacted.add(edge.from);
          if (depth < maxDepth) {
            queue.push({ id: edge.from, depth: depth + 1 });
          }
        }
      }
    }

    const impactedNodes = Array.from(impacted)
      .map(id => this.graph.getNode(id))
      .filter((n): n is GraphNode => Boolean(n));

    const impactedFiles = impactedNodes
      .filter(n => n.type === 'file')
      .sort((a, b) => (b.importance || 0) - (a.importance || 0));

    const criticalDependencies = impactedNodes
      .filter(n => (n.importance || 0) > 0.7)
      .sort((a, b) => (b.importance || 0) - (a.importance || 0))
      .slice(0, 10);

    const coveringTests = impactedNodes
      .filter(n => n.type === 'test' || n.metadata?.testFile)
      .sort((a, b) => a.name.localeCompare(b.name));

    return { impactedNodes, impactedFiles, criticalDependencies, coveringTests };
  }

  /**
   * Semantic search using hybrid BM25 + vector similarity
   * 
   * Requires embeddings to be generated first.
   * Falls back to BM25-only search if embeddings unavailable.
   * 
   * @param query Natural language or keyword query
   * @param limit Maximum number of results
   * @param hybridSearchEngine Optional hybrid search engine instance
   * @returns Array of nodes sorted by relevance
   */
  async semanticSearch(
    query: string,
    limit: number = 20,
    hybridSearchEngine?: any  // HybridSearchEngine - avoid circular dependency
  ): Promise<GraphNode[]> {
    if (!this.storage || !this.projectRoot) {
      logger.warn('Semantic search requires storage and projectRoot');
      return this.findByName(query, limit);
    }

    // If no hybrid search engine provided, fall back to BM25
    if (!hybridSearchEngine) {
      logger.debug('No hybrid search engine provided, using BM25 only');
      return this.findByName(query, limit);
    }

    try {
      // Perform hybrid search
      const results = await hybridSearchEngine.search(query, {
        limit,
        includeNodes: false,
      });

      // Get nodes from graph
      const nodes = results
        .map((result: any) => this.graph.getNode(result.nodeId))
        .filter((node: GraphNode | undefined): node is GraphNode => Boolean(node));

      logger.debug(`Semantic search returned ${nodes.length} results`);

      return nodes;
    } catch (error) {
      logger.warn('Semantic search failed, falling back to BM25', error);
      return this.findByName(query, limit);
    }
  }
}
