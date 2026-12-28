/**
 * Diff command - Export only what changed since the last index
 */
import { SQLiteStorage } from '../../storage/index.js';
import { GraphModel } from '../../graph/model.js';
import { GraphNode } from '../../types/models.js';
import { changedFiles } from '../open-index.js';
import { ExportEngine } from '../../retrieval/export.js';
import { logger, getDbPath } from '../../utils/index.js';
import fs from 'fs';

export interface DiffCommandOptions {
  format?: string;
  since?: string;
  output?: string;
}

export async function diffCommand(
  projectRoot: string,
  options: DiffCommandOptions = {}
): Promise<void> {
  try {
    const storage = new SQLiteStorage(getDbPath(projectRoot));

    if (!storage.getIndexState(projectRoot)) {
      logger.error('No index state found. Run `code-brain index` first.');
      process.exit(1);
    }

    const { graph, changed, removed } = options.since === undefined
      ? await changesSinceIndex(projectRoot, storage)
      : changesSinceTime(projectRoot, storage, options.since);

    if (changed.length === 0 && removed.length === 0) {
      logger.info('No changes detected');
      storage.close();
      return;
    }

    const changedNodeIds = new Set(changed.map(n => n.id));
    const queryResult = {
      nodes: changed,
      edges: graph.getEdges().filter(edge => changedNodeIds.has(edge.from) || changedNodeIds.has(edge.to)),
      truncated: false,
    };

    // Export
    const project = storage.getProject(projectRoot);
    
    if (!project) {
      logger.error('Project metadata not found');
      process.exit(1);
    }

    const projectMetadata = {
      name: project.name,
      root: project.root,
      language: project.language,
      version: project.version,
      description: project.description,
      entryPoints: project.entryPoints,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      fileCount: project.fileCount,
      symbolCount: project.symbolCount,
      edgeCount: project.edgeCount,
    };

    const exportEngine = new ExportEngine(graph, projectMetadata);

    let output: string;
    const format = options.format || 'ai';
    
    if (format === 'ai') {
      const bundle = exportEngine.exportForAI(queryResult);
      output = JSON.stringify({ ...bundle, removed }, null, 2);
    } else if (format === 'json') {
      output = JSON.stringify({ ...JSON.parse(exportEngine.exportAsJSON(queryResult)), removed }, null, 2);
    } else if (format === 'yaml') {
      output = `${exportEngine.exportAsYAML(queryResult).trimEnd()}\nremoved: ${JSON.stringify(removed)}\n`;
    } else {
      logger.error(`Unknown format: ${format}`);
      process.exit(1);
    }

    if (options.output) {
      fs.writeFileSync(options.output, output);
      logger.success(`Diff exported to ${options.output}`);
    } else {
      console.log(output);
    }

    storage.close();
  } catch (error) {
    logger.error('Diff failed:', error);
    throw error;
  }
}

interface Changes {
  graph: GraphModel;
  /** New nodes, and nodes whose code is different */
  changed: GraphNode[];
  /** Names of the nodes that are gone */
  removed: string[];
}

/** Compares the files as they are now with the index. */
async function changesSinceIndex(projectRoot: string, storage: SQLiteStorage): Promise<Changes> {
  if (!storage.isIndexCurrent()) {
    throw new Error('This index was made by an older version of code-brain. Run `code-brain update` first.');
  }
  const files = changedFiles(projectRoot, storage);
  if (files.changed + files.deleted === 0) return { graph: new GraphModel(), changed: [], removed: [] };

  const { buildGraph } = await import('./index.js');
  const { graph } = await buildGraph(projectRoot);
  const stored = storage.loadGraph(projectRoot);
  const { added, changed, removed } = storage.diffGraph(projectRoot, graph);
  logger.info(`Since the last index: ${added.length} new, ${changed.length} changed, ${removed.length} removed`);
  return {
    graph,
    changed: [...added, ...changed].map(id => graph.getNode(id)!),
    removed: removed.map(id => stored.getNode(id)!).map(node => node.fullName || node.name),
  };
}

/** What earlier index runs recorded as changed after `since`. Removed code leaves no record. */
function changesSinceTime(projectRoot: string, storage: SQLiteStorage, since: string): Changes {
  const time = Number(since);
  if (!Number.isFinite(time)) throw new Error(`--since needs a time in milliseconds, not "${since}"`);
  const graph = storage.loadGraph(projectRoot);
  const changed = graph.getNodes().filter(node => node.provenance.updatedAt > time);
  logger.info(`Since ${new Date(time).toISOString()}: ${changed.length} new or changed`);
  return { graph, changed, removed: [] };
}
