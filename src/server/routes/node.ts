import type { Express } from "express";
import fs from "fs";
import path from "path";
import type { ServerContext } from "../context.js";
import { detectLanguage, groupEdgesByType, isInsideRoot, sanitizeEdge, sanitizeNode, toVsCodeUri } from "../sanitize.js";

/** One node, its source code, and source file excerpts. */
export function registerNodeRoutes(app: Express, ctx: ServerContext): void {
  app.get("/api/node/:id", (req, res) => {
    const node = ctx.graph.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: "Node not found" });
      return;
    }

    const outgoing = ctx.graph.getOutgoingEdges(node.id);
    const incoming = ctx.graph.getIncomingEdges(node.id);

    const sanitizedNode = sanitizeNode(node, ctx.rankingByNode.get(node.id));
    sanitizedNode.incomingCount = incoming.length;
    sanitizedNode.outgoingCount = outgoing.length;
    sanitizedNode.degree = incoming.length + outgoing.length;

    res.json({
      ...sanitizedNode,
      relationSummary: {
        outgoing: groupEdgesByType(outgoing),
        incoming: groupEdgesByType(incoming),
      },
      sourcePreview: node.location
        ? {
            file: node.location.file,
            startLine: node.location.startLine,
            endLine: node.location.endLine,
            startCol: node.location.startCol,
            endCol: node.location.endCol,
            vscodeUri: toVsCodeUri(node.location),
          }
        : undefined,
      outgoing: outgoing.map((edge) => ({
        ...sanitizeEdge(edge),
        target: ctx.graph.getNode(edge.to)
          ? sanitizeNode(ctx.graph.getNode(edge.to)!, ctx.rankingByNode.get(edge.to))
          : undefined,
      })),
      incoming: incoming.map((edge) => ({
        ...sanitizeEdge(edge),
        source: ctx.graph.getNode(edge.from)
          ? sanitizeNode(ctx.graph.getNode(edge.from)!, ctx.rankingByNode.get(edge.from))
          : undefined,
      })),
    });
  });

  // New endpoint to fetch source code for a node
  app.get("/api/node/:id/code", (req, res) => {
    const node = ctx.graph.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: "Node not found" });
      return;
    }

    // If node has location with text, return it
    if (node.location?.text) {
      res.json({
        code: node.location.text,
        file: node.location.file,
        startLine: node.location.startLine,
        endLine: node.location.endLine,
        language: detectLanguage(node.location.file),
      });
      return;
    }

    // Otherwise, try to read from file system
    if (node.location?.file) {
      const resolvedFile = path.isAbsolute(node.location.file)
        ? path.resolve(node.location.file)
        : path.resolve(ctx.activeProjectRoot, node.location.file);

      if (!isInsideRoot(ctx.activeProjectRoot, resolvedFile)) {
        res.status(403).json({ error: "Source file must be inside project root" });
        return;
      }

      if (!fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
        res.status(404).json({ error: "Source file not found" });
        return;
      }

      try {
        const lines = fs.readFileSync(resolvedFile, "utf-8").split(/\r?\n/);
        const startLine = Math.max(0, (node.location.startLine || 1) - 1);
        const endLine = Math.min(lines.length, node.location.endLine || startLine + 1);
        const code = lines.slice(startLine, endLine).join('\n');

        res.json({
          code,
          file: node.location.file,
          startLine: node.location.startLine,
          endLine: node.location.endLine,
          language: detectLanguage(node.location.file),
        });
      } catch (error) {
        res.status(500).json({ error: "Failed to read source file" });
      }
      return;
    }

    res.status(404).json({ error: "No source code available for this node" });
  });

  app.get("/api/source", (req, res) => {
    const file = String(req.query.file || "");
    const requestedStart = Number.parseInt(String(req.query.startLine || "1"), 10);
    const requestedEnd = Number.parseInt(String(req.query.endLine || requestedStart), 10);
    const context = Math.min(
      20,
      Math.max(0, Number.parseInt(String(req.query.context || "6"), 10) || 0),
    );

    if (!file) {
      res.status(400).json({ error: "Query parameter file is required" });
      return;
    }

    const resolvedFile = path.isAbsolute(file)
      ? path.resolve(file)
      : path.resolve(ctx.activeProjectRoot, file);
    if (!isInsideRoot(ctx.activeProjectRoot, resolvedFile)) {
      res.status(403).json({ error: "Source file must be inside project root" });
      return;
    }

    if (!fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
      res.status(404).json({ error: "Source file not found" });
      return;
    }

    const lines = fs.readFileSync(resolvedFile, "utf-8").split(/\r?\n/);
    const startLine = Math.max(1, requestedStart - context);
    const endLine = Math.min(lines.length, requestedEnd + context);
    const snippet = lines.slice(startLine - 1, endLine).map((text, index) => ({
      line: startLine + index,
      text,
      highlighted:
        startLine + index >= requestedStart &&
        startLine + index <= requestedEnd,
    }));

    res.json({
      file: resolvedFile,
      relativeFile: path.relative(ctx.activeProjectRoot, resolvedFile),
      startLine,
      endLine,
      requestedStartLine: requestedStart,
      requestedEndLine: requestedEnd,
      vscodeUri: toVsCodeUri({
        file: resolvedFile,
        startLine: requestedStart,
        endLine: requestedEnd,
        startCol: 1,
        endCol: 1,
      }),
      lines: snippet,
    });
  });
}
