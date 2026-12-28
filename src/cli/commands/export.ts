import path from "path";
import fs from "fs";
import { ConfigManager } from "../../config/index.js";
import { QueryEngine } from "../../retrieval/query.js";
import { ExportEngine } from "../../retrieval/export.js";
import { PythonBridge } from "../../python/index.js";
import { openIndex } from "../open-index.js";
import { logger } from "../../utils/index.js";
import { AnalyticsResult, ProjectMetadata } from "../../types/models.js";
import { SQLiteStorage } from "../../storage/index.js";

export async function exportCommand(
  projectRoot: string,
  format: "json" | "yaml" | "ai" | "cbv2" = "json",
  focus?: string,
  maxTokens?: number,
  top?: number,
  full?: boolean,
  outputFile?: string,
  stdout?: boolean,
): Promise<string> {
  logger.info(`Exporting code-brain graph (format: ${format}${full ? ', full graph' : ''})`);

  let storage: SQLiteStorage | null = null;

  try {
    // Load config
    const configManager = new ConfigManager(projectRoot);
    const config = configManager.getConfig();
    
    // Generate default filename based on project name
    const projectName = path.basename(projectRoot);
    const fileExtension = format === "yaml" ? "yaml" : "json";
    const defaultFilename = `${projectName}-export.${fileExtension}`;
    
    // Determine output file: use provided outputFile, or default filename, or null if stdout
    const finalOutputFile = stdout ? undefined : (outputFile || defaultFilename);

    storage = openIndex(projectRoot);
    const graph = storage.loadGraph(projectRoot);
    const stats = graph.getStats();
    const storedProject = storage.getProject(projectRoot);
    const project: ProjectMetadata = storedProject || {
      name: path.basename(projectRoot),
      root: projectRoot,
      language: "typescript",
      fileCount: stats.nodesByType["file"] || 0,
      symbolCount: Math.max(
        0,
        stats.nodeCount -
          (stats.nodesByType["file"] || 0) -
          (stats.nodesByType["project"] || 0),
      ),
      edgeCount: stats.edgeCount,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const queryEngine = new QueryEngine(graph, storage, projectRoot);
    let queryResult;

    if (full) {
      // Export all nodes and edges without filtering
      logger.info('Exporting full graph (all nodes and edges)');
      queryResult = {
        nodes: graph.getNodes(),
        edges: graph.getEdges(),
        truncated: false,
      };
    } else if (focus) {
      const folder = queryEngine.findFolder(focus);
      const focusNode = folder ? null : queryEngine.resolveFocus(focus);
      if (folder) {
        queryResult = folder;
      } else if (!focusNode) {
        logger.warn(`No nodes found matching focus: ${focus}`);
        queryResult = { nodes: [], edges: [], truncated: false };
      } else {
        queryResult = queryEngine.findRelated(focusNode.id, 2);
      }
    } else {
      queryResult = queryEngine.getProjectOverview(
        // Roughly 25 tokens per symbol; the exporter trims to the exact budget.
        Math.max(80, Math.min(2000, Math.floor((maxTokens || config.maxTokensExport || 4000) / 25))),
      );
    }

    // Run analytics if enabled (with caching)
    let analyticsResult: AnalyticsResult | undefined;
    if (
      config.enableAnalytics &&
      queryResult.nodes.length > 0 &&
      queryResult.edges.length > 0
    ) {
      try {
        const graphData = {
          nodes: queryResult.nodes.map((n) => ({
            id: n.id,
            type: n.type,
            name: n.name,
          })),
          edges: queryResult.edges.map((e) => ({
            from: e.from,
            to: e.to,
            type: e.type,
          })),
        };

        analyticsResult = await PythonBridge.runAnalytics(
          graphData,
          config.pythonPath,
          storage,
          projectRoot,
        );

        if (analyticsResult.centrality.size > 0) {
          const importanceMap = analyticsResult.importance;
          const rankingScores = Array.from(
            analyticsResult.centrality.entries(),
          ).map(([nodeId, score]) => ({
            nodeId,
            score,
            algorithm: "betweenness_centrality",
            components: {
              importance: importanceMap.get(nodeId) || 0,
            },
          }));
          storage.saveRankingScores(projectRoot, rankingScores);
        }
      } catch (error) {
        logger.debug("Analytics failed, continuing without analytics", error);
      }
    }

    // Export with optional token limit
    const tokenBudget = maxTokens || config.maxTokensExport;
    const exporter = new ExportEngine(graph, project, projectRoot);

    let output = "";
    if (format === "ai") {
      const bundle = exporter.exportForAI(
        queryResult,
        focus,
        analyticsResult,
        tokenBudget,
        top,
      );
      output = JSON.stringify(bundle); // compact: indentation costs an LLM ~30% more tokens
    } else if (format === "cbv2") {
      const bundle = exporter.exportCBv2(
        queryResult,
        tokenBudget,
      );
      output = JSON.stringify(bundle);
    } else if (format === "json") {
      output = exporter.exportAsJSON(queryResult, focus);
    } else if (format === "yaml") {
      output = exporter.exportAsYAML(queryResult, focus);
    }

    logger.success("Export complete");
    
    // Save to file by default (unless noSave is true)
    if (finalOutputFile) {
      const absolutePath = path.isAbsolute(finalOutputFile) 
        ? finalOutputFile 
        : path.join(projectRoot, finalOutputFile);
      
      fs.writeFileSync(absolutePath, output, 'utf-8');
      logger.success(`Export saved to: ${absolutePath}`);
    }
    
    return output;
  } catch (error) {
    logger.error("Export failed", error);
    throw error;
  } finally {
    storage?.close();
  }
}
