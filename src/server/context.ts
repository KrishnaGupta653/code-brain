import { QueryEngine } from "../retrieval/query.js";
import { SQLiteStorage } from "../storage/index.js";
import { GraphNode, RankingScore } from "../types/models.js";
import { getDbPath, logger, normalizeProjectRoot } from "../utils/index.js";
import { computeAnalytics } from "./analytics.js";
import { stripSourceText, toVsCodeUri } from "./sanitize.js";
import { scanSecurityIssues, SecurityIssue } from "./security-scan.js";

type LoadedGraph = ReturnType<SQLiteStorage["loadGraph"]>;

/**
 * State shared by every route. The graph and everything derived from it is replaced
 * after a re-index, so always read it as `ctx.graph` and never keep a copy at start-up.
 */
export interface ServerContext {
  readonly storage: SQLiteStorage;
  readonly resolvedProjectRoot: string;
  readonly useLazyLoading: boolean;
  activeProjectRoot: string;
  graph: LoadedGraph;
  queryEngine: QueryEngine;
  graphStats: ReturnType<LoadedGraph["getStats"]>;
  analytics: ReturnType<typeof computeAnalytics>;
  rankingScores: RankingScore[];
  rankingByNode: Map<string, RankingScore>;
  loadedIndexAt: number | undefined;
  broadcast: (message: unknown) => void;
  getSecurityIssues: () => SecurityIssue[];
  activateGraph: (nextGraph: LoadedGraph, nextRoot: string, nextRankingScores?: RankingScore[]) => void;
}

function deriveRankingScores(analytics: ServerContext["analytics"]): RankingScore[] {
  return Object.entries(analytics.importance).map(([nodeId, score]) => ({
    nodeId,
    score: Number(score),
    algorithm: "degree_importance",
    components: {
      centrality: Number(analytics.centrality[nodeId] || 0),
    },
  }));
}

/** Opens the project's index and loads its graph. */
export function createServerContext(projectRoot: string): ServerContext {
  const resolvedProjectRoot = normalizeProjectRoot(projectRoot);
  const activeProjectRoot = resolvedProjectRoot;
  logger.info(`Server starting for projectRoot: ${projectRoot}`);
  logger.info(`Resolved to: ${resolvedProjectRoot}`);

  const storage = new SQLiteStorage(getDbPath(resolvedProjectRoot));
  
  // Use lazy loading for large projects (> 150000 nodes). Lazy loading drops function
  // nodes, so dead-code, duplicate and health results are only complete without it.
  // This prevents OOM errors and speeds up server startup
  const projectId = storage.getProjectId(resolvedProjectRoot);
  const nodeCountResult = storage['db'].prepare('SELECT COUNT(*) as count FROM nodes WHERE project_id = ?').get(projectId) as { count: number } | undefined;
  const nodeCount = nodeCountResult?.count ?? 0;
  const useLazyLoading = nodeCount > 150000;
  
  let graph: ReturnType<typeof storage.loadGraph>;
  if (useLazyLoading) {
    logger.info(`Large project detected (${nodeCount} nodes), using lazy loading (level 0)`);
    graph = storage.loadGraphLevel(resolvedProjectRoot, 0);
  } else {
    logger.info(`Loading full graph (${nodeCount} nodes)`);
    graph = storage.loadGraph(resolvedProjectRoot);
  }
  
  const queryEngine = new QueryEngine(graph, storage, activeProjectRoot);
  const graphStats = graph.getStats();
  const analytics = computeAnalytics(graph, activeProjectRoot);
  // Only the Python analytics stores scores; otherwise derive them from the loaded graph.
  let rankingScores = storage.getRankingScores(resolvedProjectRoot);
  if (rankingScores.length === 0) {
    rankingScores = deriveRankingScores(analytics);
  }
  const rankingByNode = new Map(rankingScores.map((score) => [score.nodeId, score]));

  // Reads every source file, and three endpoints need it, so scan once per loaded graph.
  let securityIssues: SecurityIssue[] | null = null;

  const ctx: ServerContext = {
    storage,
    resolvedProjectRoot,
    useLazyLoading,
    activeProjectRoot,
    graph,
    queryEngine,
    graphStats,
    analytics,
    rankingScores,
    rankingByNode,
    loadedIndexAt: storage.getIndexState(resolvedProjectRoot)?.lastIndexedAt,
    broadcast: () => {},
    getSecurityIssues: () => (securityIssues ??= scanSecurityIssues(ctx.activeProjectRoot, ctx.graph)),
    activateGraph: (nextGraph, nextRoot, nextRankingScores) => {
      ctx.graph = nextGraph;
      securityIssues = null;
      ctx.activeProjectRoot = nextRoot;
      ctx.graphStats = ctx.graph.getStats();
      ctx.analytics = computeAnalytics(ctx.graph, ctx.activeProjectRoot);
      ctx.rankingScores = nextRankingScores && nextRankingScores.length > 0
        ? nextRankingScores
        : deriveRankingScores(ctx.analytics);
      ctx.rankingByNode = new Map(ctx.rankingScores.map((score) => [score.nodeId, score]));
      // The stored search index only covers this project, so a GitHub repository is searched in memory.
      ctx.queryEngine = new QueryEngine(ctx.graph, nextRoot === resolvedProjectRoot ? storage : undefined, nextRoot);
    },
  };
  return ctx;
}

/** A node in the shape the UI's graph and search views use. */
export function toUiNode(ctx: ServerContext, node: GraphNode) {
  const incomingCount = ctx.graph.getIncomingEdges(node.id).length;
  const outgoingCount = ctx.graph.getOutgoingEdges(node.id).length;
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    fullName: node.fullName,
    summary: node.summary || "unknown",
    file: node.location?.file || "unknown",
    // The project node's metadata lists every node in build order: megabytes the UI never reads.
    metadata: node.type === "project" ? {} : node.metadata || {},
    location: node.location ? stripSourceText(node.location) : undefined,
    vscodeUri: toVsCodeUri(node.location),
    rank: ctx.rankingByNode.get(node.id),
    degree: incomingCount + outgoingCount,
    incomingCount,
    outgoingCount,
  };
}
