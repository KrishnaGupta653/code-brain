import type { Express } from "express";
import { ImpactTracer } from "../../retrieval/impact-tracer.js";
import { PatternQueryEngine } from "../../retrieval/pattern-query.js";
import { GraphNode } from "../../types/models.js";
import { toUiNode, type ServerContext } from "../context.js";
import { sanitizeEdge, sanitizeInput, sanitizeNode, stripSourceText } from "../sanitize.js";

/** Questions about the graph: search, paths, callers, callees, impact, patterns and totals. */
export function registerQueryRoutes(app: Express, ctx: ServerContext): void {
  app.get("/api/search", (req, res) => {
    // Everything in one file, by its full path. Editors show it next to the code.
    if (req.query.file) {
      const file = String(req.query.file).replace(/\\/g, "/");
      res.json(ctx.graph.getNodes().filter((node) => node.location?.file.replace(/\\/g, "/") === file).map((node) => toUiNode(ctx, node)));
      return;
    }

    const pattern = sanitizeInput(String(req.query.q || "").trim(), 500);
    if (!pattern) {
      res.status(400).json({ error: "Query parameter q is required" });
      return;
    }

    const results = ctx.queryEngine.findByName(pattern, 50)
      .filter((node) => !node.fullName?.startsWith("unresolved:"));
    res.json(results.map((node) => toUiNode(ctx, node)));
  });

  app.get("/api/related/:id", (req, res) => {
    const depth = Number.parseInt(String(req.query.depth || "2"), 10);
    res.json(
      ctx.queryEngine.findRelated(req.params.id, Number.isNaN(depth) ? 2 : depth),
    );
  });

  app.get("/api/path", (req, res) => {
    const from = String(req.query.from || "");
    const to = String(req.query.to || "");
    if (!from || !to) {
      res
        .status(400)
        .json({ error: "Query parameters from and to are required" });
      return;
    }

    const pathIds = ctx.graph.findPath(from, to) || [];
    res.json({
      path: pathIds
        .map((id) => ctx.graph.getNode(id))
        .filter((node): node is GraphNode => Boolean(node))
        .map((node) => sanitizeNode(node, ctx.rankingByNode.get(node.id))),
      edges: pathIds.slice(0, -1).flatMap((id, index) =>
        ctx.graph
          .getOutgoingEdges(id)
          .filter((edge) => edge.to === pathIds[index + 1])
          .map((edge) => sanitizeEdge(edge)),
      ),
    });
  });

  app.get("/api/entry-points", (_req, res) => {
    res.json(ctx.queryEngine.findEntryPoints());
  });

  app.get("/api/stats", (_req, res) => {
    res.json(ctx.graphStats);
  });

  app.get("/api/analytics", (_req, res) => {
    res.json(ctx.analytics);
  });

  app.get("/api/query/callers", (req, res) => {
    const symbol = sanitizeInput(String(req.query.symbol || ""), 200);
    if (!symbol) {
      res.status(400).json({ error: "Query parameter symbol is required" });
      return;
    }
    const callers = ctx.queryEngine.findCallers(symbol);
    res.json({
      symbol,
      count: callers.length,
      callers: callers.map(n => ({
        id: n.id,
        name: n.name,
        type: n.type,
        file: n.location?.file,
        location: n.location && stripSourceText(n.location)
      }))
    });
  });

  app.get("/api/query/callees", (req, res) => {
    const symbol = sanitizeInput(String(req.query.symbol || ""), 200);
    if (!symbol) {
      res.status(400).json({ error: "Query parameter symbol is required" });
      return;
    }
    const callees = ctx.queryEngine.findCallees(symbol);
    res.json({
      symbol,
      count: callees.length,
      callees: callees.map(n => ({
        id: n.id,
        name: n.name,
        type: n.type,
        file: n.location?.file
      }))
    });
  });

  app.get("/api/query/impact", (req, res) => {
    const target = sanitizeInput(String(req.query.target || ""), 200);
    if (!target) {
      res.status(400).json({ error: "Query parameter target is required" });
      return;
    }
    const impact = ctx.queryEngine.findImpact(target);
    res.json({
      target,
      impactedCount: impact.impactedNodes.length,
      impactedFiles: impact.impactedFiles.map(n => ({
        id: n.id,
        name: n.name,
        path: n.location?.file,
        importance: n.importance
      })),
      criticalDependencies: impact.criticalDependencies.map(n => ({
        id: n.id,
        name: n.name,
        type: n.type,
        importance: n.importance
      })),
      coveringTests: impact.coveringTests.map(n => ({
        id: n.id,
        name: n.name,
        file: n.location?.file
      }))
    });
  });

  // Pattern query endpoint
  app.get('/api/query/pattern', (req, res) => {
    try {
      const nodeTypes = req.query.types ? String(req.query.types).split(',') : undefined;
      const hasEdgeType = req.query.has_edge ? String(req.query.has_edge) : undefined;
      const hasEdgeDir = (req.query.has_edge_dir as 'incoming' | 'outgoing') || 'incoming';
      const notEdgeType = req.query.not_edge ? String(req.query.not_edge) : undefined;
      const notEdgeDir = (req.query.not_edge_dir as 'incoming' | 'outgoing') || 'incoming';
      const minImportance = req.query.min_importance ? Number(req.query.min_importance) : undefined;
      const namePattern = req.query.name ? String(req.query.name) : undefined;
      const isDead = req.query.is_dead === 'true' ? true : req.query.is_dead === 'false' ? false : undefined;
      const isBridge = req.query.is_bridge === 'true' ? true : req.query.is_bridge === 'false' ? false : undefined;
      const limit = req.query.limit ? Math.min(100, Number(req.query.limit)) : 20;

      const engine = new PatternQueryEngine(ctx.graph);
      const results = engine.query({
        description: 'REST pattern query',
        nodeFilter: {
          types: nodeTypes as any,
          namePattern: namePattern ? new RegExp(namePattern, 'i') : undefined,
          minImportance,
        },
        edgePattern: hasEdgeType ? { type: hasEdgeType as any, direction: hasEdgeDir } : undefined,
        notPattern: notEdgeType ? { type: notEdgeType as any, direction: notEdgeDir } : undefined,
        metadataFilter: {
          matches: {
            ...(isDead !== undefined ? { isDead } : {}),
            ...(isBridge !== undefined ? { isBridge } : {}),
          },
        },
      });

      res.json({ total: results.length, results: results.slice(0, limit).map(m => m.node) });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // Impact trace endpoint (uses ImpactTracer, replacing the basic findImpact)
  app.get('/api/query/impact-full', (req, res) => {
    try {
      const target = sanitizeInput(String(req.query.target || ''), 200);
      const maxDepth = Math.min(10, Number(req.query.depth || 5));
      if (!target) { res.status(400).json({ error: 'target is required' }); return; }

      // Accept a node ID (exact) or a symbol name (best match)
      const targetNode = ctx.graph.getNode(target) ?? ctx.queryEngine.findByName(target)[0];
      if (!targetNode) { res.status(404).json({ error: `Symbol not found: ${target}` }); return; }

      const tracer = new ImpactTracer(ctx.graph);
      const analysis = tracer.analyzeImpact(targetNode.id, { maxDepth });
      if (!analysis) { res.status(500).json({ error: 'Failed to analyze impact' }); return; }

      res.json({
        target: { id: analysis.target.id, name: analysis.target.name },
        blastRadius: analysis.blastRadius,
        explanation: analysis.explanation,
        directImpact: analysis.directImpact,
        transitiveImpact: analysis.transitiveImpact,
        affectedTests: analysis.affectedTests,
        affectedFiles: Array.from(analysis.affectedFiles),
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });
}
