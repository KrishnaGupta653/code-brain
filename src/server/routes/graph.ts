import type { Express } from "express";
import path from "path";
import { ExportEngine } from "../../retrieval/export.js";
import { GraphNode } from "../../types/models.js";
import { logger } from "../../utils/index.js";
import { toUiNode, type ServerContext } from "../context.js";
import { sanitizeInput, stripSourceText, toVsCodeUri } from "../sanitize.js";

/** The graph itself: every level of detail, namespace expansion and the AI export. */
export function registerGraphRoutes(app: Express, ctx: ServerContext): void {
  // Add namespace expansion endpoint for lazy loading
  app.get('/api/expand/namespace', (req, res) => {
    const ns = sanitizeInput(String(req.query.ns || ''), 200);
    if (!ns) {
      res.status(400).json({ error: 'ns parameter required' });
      return;
    }
    
    try {
      const nodes = ctx.storage.loadNodesByNamespace(ctx.resolvedProjectRoot, ns);
      res.json({
        namespace: ns,
        count: nodes.length,
        nodes: nodes.map(node => ({
          id: node.id,
          name: node.name,
          type: node.type,
          fullName: node.fullName,
          namespace: node.namespace,
          importance: node.importance,
          location: node.location ? stripSourceText(node.location) : undefined,
        }))
      });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // Add level-based graph endpoint
  app.get("/api/graph", (req, res) => {
    const level = Number.parseInt(String(req.query.level || "0"), 10);
    const communityId = req.query.community ? Number.parseInt(String(req.query.community), 10) : undefined;
    const focusNodeId = String(req.query.focus || "");

    // Level 0: Cluster view (30-100 nodes representing communities)
    if (level === 0 && communityId === undefined) {
      const communities = ctx.analytics.communities || [];
      const clusterNodes = communities.slice(0, 30).map((community, index) => {
        const memberNodes = community.nodeIds
          .map(id => ctx.graph.getNode(id))
          .filter((n): n is GraphNode => Boolean(n));
        
        const topMember = memberNodes
          .sort((a, b) => (ctx.rankingByNode.get(b.id)?.score || 0) - (ctx.rankingByNode.get(a.id)?.score || 0))[0];
        
        const avgImportance = memberNodes.reduce((sum, n) => sum + (ctx.rankingByNode.get(n.id)?.score || 0), 0) / memberNodes.length;

        return {
          id: `cluster_${index}`,
          name: community.label || `Cluster ${index + 1}`,
          type: 'module',
          fullName: community.label,
          summary: `${community.size} nodes`,
          file: topMember?.location?.file || 'unknown',
          metadata: {
            isCluster: true,
            communityId: index,
            memberCount: community.size,
            topSymbols: memberNodes.slice(0, 5).map(n => n.name),
          },
          location: topMember?.location ? stripSourceText(topMember.location) : undefined,
          vscodeUri: topMember ? toVsCodeUri(topMember.location) : undefined,
          rank: { nodeId: `cluster_${index}`, score: avgImportance, algorithm: 'cluster_importance' },
          degree: community.size,
          incomingCount: 0,
          outgoingCount: 0,
        };
      });

      // Create edges between clusters based on inter-cluster connections
      const clusterEdges: any[] = [];
      const nodeToCluster = new Map<string, number>();
      communities.forEach((community, index) => {
        community.nodeIds.forEach(nodeId => nodeToCluster.set(nodeId, index));
      });

      const interClusterEdges = new Map<string, number>();
      for (const edge of ctx.graph.getEdges()) {
        const fromCluster = nodeToCluster.get(edge.from);
        const toCluster = nodeToCluster.get(edge.to);
        if (fromCluster !== undefined && toCluster !== undefined && fromCluster !== toCluster) {
          const key = `${fromCluster}-${toCluster}`;
          interClusterEdges.set(key, (interClusterEdges.get(key) || 0) + 1);
        }
      }

      for (const [key, count] of interClusterEdges) {
        const [from, to] = key.split('-').map(Number);
        if (count > 5) { // Only show significant connections
          clusterEdges.push({
            id: `cluster_edge_${key}`,
            from: `cluster_${from}`,
            to: `cluster_${to}`,
            type: 'DEPENDS_ON',
            resolved: true,
            metadata: { edgeCount: count },
          });
        }
      }

      res.json({
        nodes: clusterNodes,
        edges: clusterEdges,
        stats: { ...ctx.graphStats, level: 0, clustered: true },
        ranking: ctx.rankingScores.slice(0, 50),
        analytics: {
          health: ctx.analytics.health,
          hubs: ctx.analytics.hubs,
          communities: ctx.analytics.communities,
        },
      });
      return;
    }

    // Community expansion: Return all nodes in a specific community
    if (communityId !== undefined) {
      const community = ctx.analytics.communities[communityId];
      if (!community) {
        res.status(404).json({ error: 'Community not found' });
        return;
      }

      const communityNodeIds = new Set(community.nodeIds);
      const nodes = Array.from(communityNodeIds)
        .map(id => ctx.graph.getNode(id))
        .filter((node): node is GraphNode => Boolean(node))
        .slice(0, 300) // Limit to 300 nodes
        .map(node => ({
          id: node.id,
          name: node.name,
          type: node.type,
          fullName: node.fullName,
          summary: node.summary || "unknown",
          file: node.location?.file || "unknown",
          metadata: node.metadata || {},
          location: node.location ? stripSourceText(node.location) : undefined,
          vscodeUri: toVsCodeUri(node.location),
          rank: ctx.rankingByNode.get(node.id),
          degree: ctx.graph.getIncomingEdges(node.id).length + ctx.graph.getOutgoingEdges(node.id).length,
          incomingCount: ctx.graph.getIncomingEdges(node.id).length,
          outgoingCount: ctx.graph.getOutgoingEdges(node.id).length,
        }));

      const nodeIds = new Set(nodes.map(n => n.id));
      const edges = ctx.graph.getEdges()
        .filter(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to))
        .map(edge => ({
          id: edge.id,
          from: edge.from,
          to: edge.to,
          type: edge.type,
          resolved: edge.resolved,
        }));

      res.json({
        nodes,
        edges,
        stats: { ...ctx.graphStats, level: 2, communityId },
        ranking: ctx.rankingScores.slice(0, 50),
      });
      return;
    }

    // Level 1: File-level nodes only (no methods/functions)
    if (level === 1) {
      // Order by type so the cap never drops real files in favour of externals, and
      // leave out placeholders for calls that could not be resolved.
      const typeOrder = ['project', 'file', 'class', 'module'];
      const deadByFile = new Map<string, number>();
      for (const node of ctx.graph.getNodes()) {
        const file = node.location?.file;
        if (file && node.metadata?.isDead) deadByFile.set(file, (deadByFile.get(file) || 0) + 1);
      }
      const fileNodes = ctx.graph.getNodes()
        .filter(node => typeOrder.includes(node.type) && !node.fullName?.startsWith('unresolved:'))
        .sort((a, b) => typeOrder.indexOf(a.type) - typeOrder.indexOf(b.type))
        .slice(0, 500)
        .map((node) => toUiNode(ctx, node))
        .map((node) => node.type === 'file'
          ? { ...node, metadata: { ...node.metadata, deadSymbols: deadByFile.get(node.file) || 0 } }
          : node);

      const nodeIds = new Set(fileNodes.map(n => n.id));
      const fileIdByPath = new Map(fileNodes.filter((n) => n.type === 'file').map((n) => [n.file, n.id]));
      const edges: Array<{ id: string; from: string; to: string; type: string; resolved: boolean }> = [];
      const callLinks = new Set<string>();
      for (const edge of ctx.graph.getEdges()) {
        if (nodeIds.has(edge.from) && nodeIds.has(edge.to)) {
          edges.push({ id: edge.id, from: edge.from, to: edge.to, type: edge.type, resolved: edge.resolved });
        } else if (edge.type === 'CALLS' || edge.type === 'TESTS') {
          // Functions are not sent at this level, so show their calls as links between files.
          // Languages like Go and Java often have no other link inside a package.
          const from = fileIdByPath.get(ctx.graph.getNode(edge.from)?.location?.file ?? '');
          const to = fileIdByPath.get(ctx.graph.getNode(edge.to)?.location?.file ?? '');
          const id = `calls:${from}:${to}`;
          if (!from || !to || from === to || callLinks.has(id)) continue;
          callLinks.add(id);
          edges.push({ id, from, to, type: edge.type, resolved: true });
        }
      }

      res.json({
        nodes: fileNodes,
        edges,
        stats: { ...ctx.graphStats, level: 1 },
        ranking: ctx.rankingScores.slice(0, 50),
        analytics: {
          health: ctx.analytics.health,
          hubs: ctx.analytics.hubs,
          communities: ctx.analytics.communities,
        },
      });
      return;
    }

    // Level 2 with focus: Full neighborhood around a node
    if (level === 2 && focusNodeId) {
      const focusNode = ctx.graph.getNode(focusNodeId);
      if (!focusNode) {
        res.status(404).json({ error: 'Focus node not found' });
        return;
      }

      const relatedIds = new Set<string>([focusNodeId]);
      const queue = [focusNodeId];
      const visited = new Set<string>();
      const maxDepth = 2;
      const maxNodes = 300;
      let head = 0;

      while (head < queue.length && relatedIds.size < maxNodes) {
        const currentId = queue[head++];
        if (visited.has(currentId)) continue;
        visited.add(currentId);

        const outgoing = ctx.graph.getOutgoingEdges(currentId);
        const incoming = ctx.graph.getIncomingEdges(currentId);

        for (const edge of [...outgoing, ...incoming]) {
          const nextId = edge.from === currentId ? edge.to : edge.from;
          if (!visited.has(nextId) && relatedIds.size < maxNodes) {
            relatedIds.add(nextId);
            if (visited.size < maxDepth * 10) {
              queue.push(nextId);
            }
          }
        }
      }

      const nodes = Array.from(relatedIds)
        .map(id => ctx.graph.getNode(id))
        .filter((node): node is GraphNode => Boolean(node))
        .map(node => ({
          id: node.id,
          name: node.name,
          type: node.type,
          fullName: node.fullName,
          summary: node.summary || "unknown",
          file: node.location?.file || "unknown",
          metadata: node.metadata || {},
          location: node.location ? stripSourceText(node.location) : undefined,
          vscodeUri: toVsCodeUri(node.location),
          rank: ctx.rankingByNode.get(node.id),
          degree: ctx.graph.getIncomingEdges(node.id).length + ctx.graph.getOutgoingEdges(node.id).length,
          incomingCount: ctx.graph.getIncomingEdges(node.id).length,
          outgoingCount: ctx.graph.getOutgoingEdges(node.id).length,
        }));

      const nodeIds = new Set(nodes.map(n => n.id));
      const edges = ctx.graph.getEdges()
        .filter(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to))
        .map(edge => ({
          id: edge.id,
          from: edge.from,
          to: edge.to,
          type: edge.type,
          resolved: edge.resolved,
        }));

      res.json({
        nodes,
        edges,
        stats: { ...ctx.graphStats, level: 2, focus: focusNodeId },
        ranking: ctx.rankingScores.slice(0, 50),
      });
      return;
    }

    // Default: Return full graph (legacy behavior, but warn if too large)
    const nodes = ctx.graph.getNodes().map((node) => ({
      id: node.id,
      name: node.name,
      type: node.type,
      fullName: node.fullName,
      summary: node.summary || "unknown",
      file: node.location?.file || "unknown",
      metadata: node.metadata || {},
      location: node.location ? stripSourceText(node.location) : undefined,
      vscodeUri: toVsCodeUri(node.location),
      rank: ctx.rankingByNode.get(node.id),
      degree: ctx.graph.getIncomingEdges(node.id).length + ctx.graph.getOutgoingEdges(node.id).length,
      incomingCount: ctx.graph.getIncomingEdges(node.id).length,
      outgoingCount: ctx.graph.getOutgoingEdges(node.id).length,
    }));

    const edges = ctx.graph.getEdges().map((edge) => ({
      id: edge.id,
      from: edge.from,
      to: edge.to,
      type: edge.type,
      resolved: edge.resolved,
    }));

    res.json({
      nodes,
      edges,
      stats: ctx.graphStats,
      ranking: ctx.rankingScores.slice(0, 50),
      analytics: {
        health: ctx.analytics.health,
        hubs: ctx.analytics.hubs,
        communities: ctx.analytics.communities,
      },
      warning: nodes.length > 5000 ? 'Large graph: Consider using ?level=0 for cluster view' : undefined,
    });
  });

  // AI Export endpoint - matches CLI `code-brain export --format ai`
  app.get("/api/export/ai", async (req, res) => {
    try {
      const focus = req.query.focus ? sanitizeInput(String(req.query.focus), 200) : undefined;
      const maxTokens = req.query.maxTokens ? Number.parseInt(String(req.query.maxTokens), 10) : undefined;
      const top = req.query.top ? Number.parseInt(String(req.query.top), 10) : undefined;
      
      // Get project metadata
      const storedProject = ctx.storage.getProject(ctx.activeProjectRoot);
      const project = storedProject || {
        name: path.basename(ctx.activeProjectRoot),
        root: ctx.activeProjectRoot,
        language: "typescript",
        fileCount: ctx.graphStats.nodesByType["file"] || 0,
        symbolCount: Math.max(
          0,
          ctx.graphStats.nodeCount -
            (ctx.graphStats.nodesByType["file"] || 0) -
            (ctx.graphStats.nodesByType["project"] || 0),
        ),
        edgeCount: ctx.graphStats.edgeCount,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      // Get query result (project overview or focused view)
      let queryResult;
      if (focus) {
        const folder = ctx.queryEngine.findFolder(focus);
        const focusNode = folder ? undefined : ctx.queryEngine.resolveFocus(focus);
        if (!folder && !focusNode) {
          res.status(404).json({ error: `No nodes found matching focus: ${focus}` });
          return;
        }
        queryResult = folder ?? ctx.queryEngine.findRelated(focusNode!.id, 2);
      } else {
        queryResult = ctx.queryEngine.getProjectOverview(160);
      }

      // Create export engine and generate AI export
      const exporter = new ExportEngine(ctx.graph, project, ctx.activeProjectRoot);
      const aiBundle = exporter.exportForAI(
        queryResult,
        focus,
        undefined, // Analytics is optional - let ExportEngine compute what it needs
        maxTokens,
        top,
      );

      res.json(aiBundle);
    } catch (error) {
      logger.error("AI export failed", error);
      res.status(500).json({ error: String(error) });
    }
  });
}
