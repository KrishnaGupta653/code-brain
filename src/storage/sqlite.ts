import { createHash } from "crypto";
import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { createRequire } from "module";
import {
  EdgeType,
  GraphEdge,
  NodeType,
  ProjectMetadata,
  IndexState,
  RankingScore,
  SourceSpan,
  GraphNode,
} from "../types/models.js";
import { SCHEMA } from "./schema.js";
import { logger, normalizeProjectRoot, StorageError, stableId } from "../utils/index.js";
import { GraphModel, createGraphNode, createGraphEdge } from "../graph/model.js";
import { runMigrations } from "./migrations.js";

interface StoredFileHash {
  path: string;
  hash: string;
}

interface ProjectRow {
  id: string;
  name: string;
  root: string;
  language: string;
  version: string;
  description: string;
  entry_points: string;
  created_at: number;
  updated_at: number;
}

/** Raise this when parsing or linking changes, so `update` rebuilds graphs made by older versions. */
const INDEX_VERSION = 3;

interface NodeRow {
  id: string;
  type: string;
  name: string;
  full_name: string;
  file_path: string | null;
  start_line: number;
  end_line: number;
  start_col: number;
  end_col: number;
  summary: string;
  metadata: string;
  semantic_path: string | null;
  namespace: string | null;
  hierarchy_label: string | null;
  semantic_role: string | null;
  community_id: number | null;
  importance: number;
  is_entry_point: number;
  is_dead: number;
  is_bridge: number;
  call_count_in: number;
  call_count_out: number;
  content_hash: string | null;
  created_at: number;
  updated_at: number;
}

interface EdgeRow {
  id: string;
  type: string;
  from_id: string;
  to_id: string;
  resolved: number;
  metadata: string;
  spans: string | null;
  created_at: number;
  updated_at: number;
}

const NODE_COLUMNS = [
  "file_path", "name", "full_name", "type", "start_line", "end_line", "start_col", "end_col", "summary", "metadata",
  "semantic_path", "namespace", "hierarchy_label", "semantic_role", "community_id", "importance",
  "is_entry_point", "is_dead", "is_bridge", "call_count_in", "call_count_out", "content_hash",
] as const;
const SEARCHED_COLUMNS = ["name", "full_name", "summary", "file_path"] as const;
const EDGE_COLUMNS = ["from_id", "to_id", "type", "resolved", "metadata", "spans"] as const;

type NodeValues = Record<(typeof NODE_COLUMNS)[number], string | number | null>;
type EdgeValues = Record<(typeof EDGE_COLUMNS)[number], string | number | null>;

function nodeValues(node: GraphNode): NodeValues {
  const filePath = node.location?.file || null;
  // These have their own columns, or repeat file_path; rowToNode puts them back.
  const { isEntryPoint, isDead, isBridge, callCountIn, callCountOut, filePath: metadataPath, ...metadata } = node.metadata ?? {};
  if (metadataPath !== undefined && metadataPath !== filePath) (metadata as Record<string, unknown>).filePath = metadataPath;
  const summary = node.summary || "";
  const fullName = node.fullName || node.name;
  return {
    file_path: filePath,
    name: node.name,
    full_name: fullName,
    type: node.type,
    start_line: node.location?.startLine ?? 0,
    end_line: node.location?.endLine ?? 0,
    start_col: node.location?.startCol ?? 0,
    end_col: node.location?.endCol ?? 0,
    summary,
    metadata: JSON.stringify(metadata),
    semantic_path: node.semanticPath || null,
    namespace: node.namespace || null,
    hierarchy_label: node.hierarchyLabel || null,
    semantic_role: node.semanticRole || null,
    community_id: node.communityId ?? null,
    importance: node.importance || 0,
    is_entry_point: isEntryPoint ? 1 : 0,
    is_dead: isDead ? 1 : 0,
    is_bridge: isBridge ? 1 : 0,
    call_count_in: Number(callCountIn) || 0,
    call_count_out: Number(callCountOut) || 0,
    content_hash: node.contentHash ?? createHash("sha1")
      .update([node.type, fullName, summary, node.location?.text ?? ""].join("\0"))
      .digest("base64url")
      .slice(0, 16),
  };
}

function edgeValues(edge: GraphEdge, graph: GraphModel): EdgeValues {
  // [startLine, startCol, endLine, endCol], plus the file when it isn't the source node's own.
  const ownFile = graph.getNode(edge.from)?.location?.file;
  const spans = (edge.sourceLocation ?? []).map((span) => [
    span.startLine, span.startCol, span.endLine, span.endCol, ...(span.file === ownFile ? [] : [span.file]),
  ]);
  return {
    from_id: edge.from,
    to_id: edge.to,
    type: edge.type,
    resolved: edge.resolved ? 1 : 0,
    metadata: JSON.stringify(edge.metadata || {}),
    spans: spans.length > 0 ? JSON.stringify(spans) : null,
  };
}

function rowToNode(row: NodeRow): GraphNode {
  const metadata = row.metadata ? JSON.parse(row.metadata) : {};
  if (row.file_path && metadata.filePath === undefined && !["project", "file"].includes(row.type)) metadata.filePath = row.file_path;
  metadata.isEntryPoint = row.is_entry_point === 1;
  metadata.isDead = row.is_dead === 1;
  metadata.isBridge = row.is_bridge === 1;
  metadata.callCountIn = row.call_count_in;
  metadata.callCountOut = row.call_count_out;

  const node = createGraphNode(
    row.id,
    row.type as NodeType,
    row.name,
    { file: row.file_path || "", startLine: row.start_line, endLine: row.end_line, startCol: row.start_col, endCol: row.end_col },
    row.full_name,
    row.summary || undefined,
    metadata,
  );
  node.semanticPath = row.semantic_path || undefined;
  node.namespace = row.namespace || undefined;
  node.hierarchyLabel = row.hierarchy_label || undefined;
  node.semanticRole = row.semantic_role || undefined;
  node.communityId = row.community_id ?? undefined;
  node.importance = row.importance || 0;
  node.contentHash = row.content_hash ?? undefined;
  node.provenance.createdAt = row.created_at;
  node.provenance.updatedAt = row.updated_at;
  return node;
}

function rowToEdge(row: EdgeRow, graph: GraphModel): GraphEdge {
  const ownFile = graph.getNode(row.from_id)?.location?.file ?? "";
  const spans: SourceSpan[] = row.spans
    ? (JSON.parse(row.spans) as Array<[number, number, number, number, string?]>).map(([startLine, startCol, endLine, endCol, file]) =>
        ({ file: file ?? ownFile, startLine, endLine, startCol, endCol }))
    : [];
  const edge = createGraphEdge(
    row.id, row.type as EdgeType, row.from_id, row.to_id, Boolean(row.resolved), spans, row.metadata ? JSON.parse(row.metadata) : {},
  );
  edge.provenance.createdAt = row.created_at;
  edge.provenance.updatedAt = row.updated_at;
  return edge;
}

export class SQLiteStorage {
  private db!: Database.Database;
  private sqliteVecAvailable = false;

  constructor(private dbPath: string) {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Check if directory is writable
    try {
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (error) {
      throw new StorageError(
        `Database directory is not writable: ${dir}. Check permissions.`,
        error
      );
    }

    // Test write capability with a temporary file
    // Per-process name: the UI server and CLI commands often open the database together.
    const testFile = path.join(dir, `.write-test-${process.pid}`);
    try {
      fs.writeFileSync(testFile, 'test');
      fs.unlinkSync(testFile);
    } catch (error) {
      const driveInfo = path.parse(dbPath).root;
      throw new StorageError(
        `Cannot write to directory: ${dir}. ` +
        `Drive ${driveInfo} may be: ` +
        `1) A network drive with restrictions, ` +
        `2) Protected by antivirus/security software, ` +
        `3) Experiencing hardware issues, ` +
        `4) Full or corrupted. ` +
        `Try using a local drive (C:) instead.`,
        error
      );
    }

    try {
      this.db = new Database(dbPath);
      
      // Try to load sqlite-vec extension
      this.loadSqliteVec();
      
      // Set pragmas with error handling
      try {
        this.db.pragma("journal_mode = WAL");
      } catch (walError) {
        logger.warn("Failed to set WAL mode, falling back to DELETE mode", walError);
        try {
          this.db.pragma("journal_mode = DELETE");
        } catch (deleteError) {
          // If even DELETE mode fails, the drive has serious I/O issues
          const driveInfo = path.parse(dbPath).root;
          this.db.close();
          throw new StorageError(
            `SQLite cannot operate on drive ${driveInfo}. ` +
            `This typically indicates: ` +
            `1) Network drive or external drive with I/O restrictions, ` +
            `2) Antivirus blocking database operations, ` +
            `3) Drive corruption or hardware failure. ` +
            `SOLUTION: Move your project to a local drive (C:) or use --path to specify a different location for the .codebrain directory.`,
            deleteError
          );
        }
      }
      
      this.db.pragma("synchronous = NORMAL");
      this.db.pragma("foreign_keys = ON");
      
      this.initialize();
      if (runMigrations(this.db)) {
        // Hand the space freed by the migration back to the disk.
        this.db.exec("VACUUM");
      }
    } catch (error) {
      // If database is already created, try to close it
      if (this.db) {
        try {
          this.db.close();
        } catch {
          // Ignore close errors
        }
      }
      
      throw new StorageError(
        `Failed to initialize database at ${dbPath}. ` +
        `This may be due to: ` +
        `1) Insufficient permissions, ` +
        `2) Disk full, ` +
        `3) Database locked by another process, ` +
        `4) Corrupted database file. ` +
        `Try removing the .codebrain directory and reinitializing.`,
        error
      );
    }
  }

  private loadSqliteVec(): void {
    try {
      const require = createRequire(import.meta.url);
      const sqliteVec = require('sqlite-vec');
      sqliteVec.load(this.db);
      this.sqliteVecAvailable = true;
      logger.info('✓ sqlite-vec extension loaded successfully');
    } catch (err) {
      logger.warn('sqlite-vec not available, falling back to full-scan vector search');
      this.sqliteVecAvailable = false;
    }
  }

  private initialize(): void {
    try {
      this.db.exec(SCHEMA);
      logger.debug("Database initialized");
    } catch (error) {
      throw new StorageError("Failed to initialize database", error);
    }
  }

  /** False when the stored graph was built by a version that extracted different data. */
  isIndexCurrent(): boolean {
    return this.db.pragma("user_version", { simple: true }) === INDEX_VERSION;
  }

  markIndexCurrent(): void {
    this.db.pragma(`user_version = ${INDEX_VERSION}`);
  }

  getProjectId(projectRoot: string): string {
    const normalizedRoot = normalizeProjectRoot(projectRoot);
    const existing = this.findProjectRow(normalizedRoot);
    return existing?.id ?? stableId("project", normalizedRoot);
  }

  private findProjectRow(projectRoot: string): ProjectRow | undefined {
    const normalizedRoot = normalizeProjectRoot(projectRoot);
    const exact = this.db
      .prepare("SELECT * FROM projects WHERE root = ?")
      .get(normalizedRoot) as ProjectRow | undefined;

    if (exact || process.platform !== "win32") {
      return exact;
    }

    return this.db
      .prepare("SELECT * FROM projects WHERE lower(root) = lower(?) ORDER BY updated_at DESC LIMIT 1")
      .get(normalizedRoot) as ProjectRow | undefined;
  }

  saveProject(metadata: ProjectMetadata): string {
    try {
      const normalizedRoot = normalizeProjectRoot(metadata.root);
      const existing = this.findProjectRow(normalizedRoot);
      const projectId = existing?.id ?? stableId("project", normalizedRoot);
      const now = Date.now();
      const stmt = this.db.prepare(`
        INSERT INTO projects
        (id, name, root, language, version, description, entry_points, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          root = excluded.root,
          language = excluded.language,
          version = excluded.version,
          description = excluded.description,
          entry_points = excluded.entry_points,
          updated_at = excluded.updated_at
      `);

      stmt.run(
        projectId,
        metadata.name,
        normalizedRoot,
        metadata.language,
        metadata.version || "",
        metadata.description || "",
        metadata.entryPoints ? JSON.stringify(metadata.entryPoints) : "[]",
        existing?.created_at || metadata.createdAt || now,
        metadata.updatedAt || now,
      );

      return projectId;
    } catch (error) {
      throw new StorageError("Failed to save project", error);
    }
  }

  getProject(projectRoot: string): ProjectMetadata | null {
    try {
      const row = this.findProjectRow(projectRoot);

      if (!row) return null;

      return {
        name: row.name,
        root: row.root,
        language: row.language,
        version: row.version || undefined,
        description: row.description || undefined,
        entryPoints: row.entry_points ? JSON.parse(row.entry_points) : [],
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        fileCount: this.getFileCount(row.id),
        symbolCount: this.getSymbolCount(row.id),
        edgeCount: this.getEdgeCount(row.id),
      };
    } catch (error) {
      throw new StorageError("Failed to retrieve project", error);
    }
  }

  getFileHashes(projectRoot: string): Map<string, string> {
    const projectId = this.getProjectId(projectRoot);
    const rows = this.db
      .prepare("SELECT path, hash FROM files WHERE project_id = ?")
      .all(projectId) as StoredFileHash[];

    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(row.path, row.hash);
    }
    return map;
  }

  saveFileHashes(
    projectRoot: string,
    files: Array<{
      path: string;
      hash: string;
      language: string;
      size: number;
    }>,
  ): void {
    const projectId = this.getProjectId(projectRoot);
    const now = Date.now();
    const upsert = this.db.prepare(`
      INSERT INTO files (project_id, path, language, hash, size, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, path) DO UPDATE SET
        language = excluded.language,
        hash = excluded.hash,
        size = excluded.size,
        updated_at = excluded.updated_at
    `);

    const tx = this.db.transaction(() => {
      for (const file of files) {
        upsert.run(
          projectId,
          file.path,
          file.language,
          file.hash,
          file.size,
          now,
          now,
        );
      }
    });

    tx();
  }

  removeMissingFileHashes(projectRoot: string, currentPaths: string[]): void {
    const projectId = this.getProjectId(projectRoot);
    const current = new Set(currentPaths);
    const rows = this.db
      .prepare("SELECT path FROM files WHERE project_id = ?")
      .all(projectId) as Array<{ path: string }>;

    const del = this.db.prepare(
      "DELETE FROM files WHERE project_id = ? AND path = ?",
    );
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        if (!current.has(row.path)) {
          del.run(projectId, row.path);
        }
      }
    });

    tx();
  }

  /**
   * Makes the stored graph match `graph`, touching only rows that differ. Unchanged nodes
   * keep their timestamps, embeddings and AI summaries.
   */
  replaceGraph(projectRoot: string, graph: GraphModel): void {
    if (!this.getProject(projectRoot)) {
      throw new StorageError(
        "Project not initialized. Run code-brain init first.",
      );
    }

    const projectId = this.getProjectId(projectRoot);
    const now = Date.now();
    const nodes = this.compareNodes(projectId, graph);
    const edges = this.compareRows(
      this.db.prepare(`SELECT id, ${EDGE_COLUMNS.join(", ")} FROM edges WHERE project_id = ?`).iterate(projectId),
      graph.getEdges().map((edge) => edge.id),
      (id) => edgeValues(graph.getEdge(id)!, graph),
      EDGE_COLUMNS,
    );

    const insert = (table: string, columns: readonly string[]) => this.db.prepare(
      `INSERT INTO ${table} (id, project_id, ${columns.join(", ")}, created_at, updated_at)
       VALUES (?, ?, ${columns.map(() => "?").join(", ")}, ?, ?)`,
    );
    const update = (table: string, columns: readonly string[]) => this.db.prepare(
      `UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(", ")}, updated_at = COALESCE(?, updated_at) WHERE id = ?`,
    );

    this.db.transaction(() => {
      const deleteEdge = this.db.prepare("DELETE FROM edges WHERE id = ?");
      for (const id of edges.removed) deleteEdge.run(id);
      const deleteNode = this.db.prepare("DELETE FROM nodes WHERE id = ?");
      for (const id of nodes.removed) deleteNode.run(id);

      const insertNode = insert("nodes", NODE_COLUMNS);
      for (const [id, values] of nodes.added) insertNode.run(id, projectId, ...NODE_COLUMNS.map((c) => values[c]), now, now);
      const updateNode = update("nodes", NODE_COLUMNS);
      const rewritten: string[] = [];
      for (const [id, values, changed] of nodes.changed) {
        // A shifted line or a new importance score is not a change to the code itself.
        const contentChanged = changed.has("content_hash");
        if (contentChanged) rewritten.push(id);
        updateNode.run(...NODE_COLUMNS.map((c) => values[c]), contentChanged ? now : null, id);
      }

      const insertEdge = insert("edges", EDGE_COLUMNS);
      for (const [id, values] of edges.added) insertEdge.run(id, projectId, ...EDGE_COLUMNS.map((c) => values[c]), now, now);
      const updateEdge = update("edges", EDGE_COLUMNS);
      for (const [id, values] of edges.changed) updateEdge.run(...EDGE_COLUMNS.map((c) => values[c]), now, id);

      this.updateSearchIndex(
        [...nodes.removed, ...nodes.changed.filter(([, , changed]) => SEARCHED_COLUMNS.some((c) => changed.has(c))).map(([id]) => id)],
        [...nodes.added, ...nodes.changed.filter(([, , changed]) => SEARCHED_COLUMNS.some((c) => changed.has(c)))],
      );
      this.dropDerivedContent(rewritten, nodes.removed);
      // Scores describe the graph as a whole, so any change makes them out of date.
      if (nodes.added.length + nodes.removed.length + edges.added.length + edges.removed.length > 0) {
        this.db.prepare("DELETE FROM ranking_scores WHERE project_id = ?").run(projectId);
      }
    })();

    logger.debug(
      `Saved graph: nodes +${nodes.added.length} ~${nodes.changed.length} -${nodes.removed.length}, ` +
      `edges +${edges.added.length} ~${edges.changed.length} -${edges.removed.length}`,
    );
  }

  /** What `graph` holds that the stored one doesn't, and the other way round, by the content of each node. */
  diffGraph(projectRoot: string, graph: GraphModel): { added: string[]; changed: string[]; removed: string[] } {
    const { added, changed, removed } = this.compareNodes(this.getProjectId(projectRoot), graph);
    return {
      added: added.map(([id]) => id),
      changed: changed.filter(([, , columns]) => columns.has("content_hash")).map(([id]) => id),
      removed,
    };
  }

  private compareNodes(projectId: string, graph: GraphModel) {
    return this.compareRows(
      this.db.prepare(`SELECT id, ${NODE_COLUMNS.join(", ")} FROM nodes WHERE project_id = ?`).iterate(projectId),
      graph.getNodes().map((node) => node.id),
      (id) => nodeValues(graph.getNode(id)!),
      NODE_COLUMNS,
    );
  }

  private compareRows<C extends string, V extends Record<C, string | number | null>>(
    stored: Iterable<unknown>,
    ids: string[],
    valuesFor: (id: string) => V,
    columns: readonly C[],
  ): { added: Array<[string, V]>; changed: Array<[string, V, Set<C>]>; removed: string[] } {
    const pending = new Set(ids);
    const changed: Array<[string, V, Set<C>]> = [];
    const removed: string[] = [];
    for (const row of stored as Iterable<V & { id: string }>) {
      if (!pending.delete(row.id)) {
        removed.push(row.id);
        continue;
      }
      const values = valuesFor(row.id);
      const different = columns.filter((column) => row[column] !== values[column]);
      if (different.length > 0) changed.push([row.id, values, new Set(different)]);
    }
    return { added: [...pending].map((id) => [id, valuesFor(id)]), changed, removed };
  }

  /** Done in one pass: the search table can only find a node by scanning, so per-row deletes would be quadratic. */
  private updateSearchIndex(outdated: string[], current: Array<[string, NodeValues, ...unknown[]]>): void {
    if (outdated.length > 0) {
      this.db.exec("CREATE TEMP TABLE IF NOT EXISTS outdated (id TEXT PRIMARY KEY); DELETE FROM outdated;");
      const mark = this.db.prepare("INSERT OR IGNORE INTO outdated VALUES (?)");
      for (const id of outdated) mark.run(id);
      this.db.exec("DELETE FROM nodes_fts WHERE node_id IN (SELECT id FROM outdated)");
    }
    const insert = this.db.prepare(`INSERT INTO nodes_fts (node_id, ${SEARCHED_COLUMNS.join(", ")}) VALUES (?, ?, ?, ?, ?)`);
    for (const [id, values] of current) insert.run(id, ...SEARCHED_COLUMNS.map((column) => values[column] ?? ""));
  }

  /** Embeddings and AI summaries describe code that has since changed or gone. */
  private dropDerivedContent(rewritten: string[], removed: string[]): void {
    const statements = ["DELETE FROM embeddings WHERE node_id = ?", "DELETE FROM summaries WHERE node_id = ?"].map((sql) => this.db.prepare(sql));
    for (const id of rewritten) statements.forEach((statement) => statement.run(id));
    try {
      const vector = this.db.prepare("DELETE FROM vec_embeddings WHERE node_id = ?");
      for (const id of [...rewritten, ...removed]) vector.run(id);
    } catch {
      // The vector table only exists when sqlite-vec is installed.
    }
  }

  loadGraph(projectRoot: string): GraphModel {
    const projectId = this.getProjectId(projectRoot);
    const graph = new GraphModel();
    for (const row of this.db.prepare("SELECT * FROM nodes WHERE project_id = ?").iterate(projectId)) {
      graph.addNode(rowToNode(row as NodeRow));
    }
    for (const row of this.db.prepare("SELECT * FROM edges WHERE project_id = ?").iterate(projectId)) {
      graph.addEdge(rowToEdge(row as EdgeRow, graph));
    }
    return graph;
  }

  /**
   * Load graph with level-based filtering for lazy loading.
   * Level 0: Files/modules only (< 200 nodes typically)
   * Level 1: + Classes/interfaces/routes (< 1000 nodes typically)
   * Level 2: Full load (all nodes)
   */
  loadGraphLevel(projectRoot: string, level: 0 | 1 | 2): GraphModel {
    const projectId = this.getProjectId(projectRoot);
    const graph = new GraphModel();

    // Define type filters per level
    const typeFilters: Record<number, string[]> = {
      0: ['project', 'file', 'module', 'config'],
      1: ['project', 'file', 'module', 'config', 'class', 'interface', 'route', 'enum', 'type'],
      2: [], // Empty = all types
    };

    const types = typeFilters[level];
    let nodeQuery: string;
    let nodeParams: any[];

    if (types.length > 0) {
      const placeholders = types.map(() => '?').join(',');
      nodeQuery = `SELECT * FROM nodes WHERE project_id = ? AND type IN (${placeholders}) ORDER BY importance DESC`;
      nodeParams = [projectId, ...types];
    } else {
      nodeQuery = 'SELECT * FROM nodes WHERE project_id = ?';
      nodeParams = [projectId];
    }

    const nodes = this.db.prepare(nodeQuery).all(...nodeParams) as NodeRow[];
    for (const row of nodes) graph.addNode(rowToNode(row));

    // Load edges between loaded nodes only
    const nodeIds = new Set(nodes.map(n => n.id));
    
    let edgeQuery: string;
    let edgeParams: any[];

    if (types.length > 0) {
      const placeholders = types.map(() => '?').join(',');
      edgeQuery = `
        SELECT e.* FROM edges e
        WHERE e.project_id = ?
        AND e.from_id IN (SELECT id FROM nodes WHERE project_id = ? AND type IN (${placeholders}))
        AND e.to_id IN (SELECT id FROM nodes WHERE project_id = ? AND type IN (${placeholders}))
      `;
      edgeParams = [projectId, projectId, ...types, projectId, ...types];
    } else {
      edgeQuery = 'SELECT * FROM edges WHERE project_id = ?';
      edgeParams = [projectId];
    }

    for (const row of this.db.prepare(edgeQuery).all(...edgeParams) as EdgeRow[]) {
      if (nodeIds.has(row.from_id) && nodeIds.has(row.to_id)) graph.addEdge(rowToEdge(row, graph));
    }

    logger.info(`Loaded graph level ${level}: ${nodes.length} nodes, ${graph.getEdges().length} edges`);
    return graph;
  }

  /**
   * Load nodes by namespace for on-demand expansion.
   */
  loadNodesByNamespace(projectRoot: string, namespace: string): GraphNode[] {
    const rows = this.db
      .prepare("SELECT * FROM nodes WHERE project_id = ? AND (namespace = ? OR namespace LIKE ?) ORDER BY importance DESC LIMIT 500")
      .all(this.getProjectId(projectRoot), namespace, `${namespace}.%`) as NodeRow[];
    return rows.map(rowToNode);
  }

  saveRankingScores(projectRoot: string, scores: RankingScore[]): void {
    const projectId = this.getProjectId(projectRoot);
    const now = Date.now();
    const del = this.db.prepare(
      "DELETE FROM ranking_scores WHERE project_id = ?",
    );
    const ins = this.db.prepare(`
      INSERT INTO ranking_scores (id, project_id, node_id, score, algorithm, components, computed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      del.run(projectId);
      for (const score of scores) {
        ins.run(
          stableId("rank", projectId, score.nodeId, score.algorithm),
          projectId,
          score.nodeId,
          score.score,
          score.algorithm,
          JSON.stringify(score.components || {}),
          now,
        );
      }
    });

    tx();
  }

  getRankingScores(projectRoot: string): RankingScore[] {
    const projectId = this.getProjectId(projectRoot);
    const rows = this.db
      .prepare(
        `SELECT node_id, score, algorithm, components
         FROM ranking_scores
         WHERE project_id = ?
         ORDER BY score DESC, node_id ASC`,
      )
      .all(projectId) as Array<{
      node_id: string;
      score: number;
      algorithm: string;
      components: string;
    }>;

    return rows.map((row) => ({
      nodeId: row.node_id,
      score: row.score,
      algorithm: row.algorithm,
      components: row.components ? JSON.parse(row.components) : {},
    }));
  }

  updateIndexState(projectRoot: string, state: Partial<IndexState>): void {
    const projectId = this.getProjectId(projectRoot);
    this.db
      .prepare(
        `
        INSERT INTO index_state
        (project_id, last_indexed_at, file_count, symbol_count, edge_count, status, error)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          last_indexed_at = excluded.last_indexed_at,
          file_count = excluded.file_count,
          symbol_count = excluded.symbol_count,
          edge_count = excluded.edge_count,
          status = excluded.status,
          error = excluded.error
      `,
      )
      .run(
        projectId,
        state.lastIndexedAt || Date.now(),
        state.totalFileCount || 0,
        state.totalSymbolCount || 0,
        state.totalEdgeCount || 0,
        state.status || "idle",
        state.error || "",
      );
  }

  getIndexState(projectRoot: string): IndexState | null {
    const projectId = this.getProjectId(projectRoot);
    const row = this.db
      .prepare("SELECT * FROM index_state WHERE project_id = ?")
      .get(projectId) as
      | {
          last_indexed_at: number;
          file_count: number;
          symbol_count: number;
          edge_count: number;
          status: "idle" | "indexing" | "error";
          error: string;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      projectName: path.basename(projectRoot),
      lastIndexedAt: row.last_indexed_at,
      lastModifiedFiles: [],
      totalFileCount: row.file_count,
      totalSymbolCount: row.symbol_count,
      totalEdgeCount: row.edge_count,
      status: row.status,
      error: row.error || undefined,
    };
  }

  // ============================================================================
  // Embedding Storage Methods
  // ============================================================================

  /**
   * Save an embedding for a node
   */
  saveEmbedding(
    nodeId: string,
    embedding: Float32Array,
    model: string,
    version: number = 1
  ): void {
    const buffer = Buffer.from(embedding.buffer);
    const now = Date.now();

    this.db
      .prepare(
        `
        INSERT INTO embeddings (node_id, embedding, embedding_model, embedding_version, dimensions, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id) DO UPDATE SET
          embedding = excluded.embedding,
          embedding_model = excluded.embedding_model,
          embedding_version = excluded.embedding_version,
          dimensions = excluded.dimensions,
          updated_at = excluded.updated_at
      `
      )
      .run(nodeId, buffer, model, version, embedding.length, now, now);
    
    // Also insert into vec_embeddings if sqlite-vec is available
    if (this.sqliteVecAvailable) {
      try {
        this.db.prepare(`
          INSERT OR REPLACE INTO vec_embeddings(node_id, embedding)
          VALUES (?, vec_f32(?))
        `).run(nodeId, buffer);
      } catch (err) {
        // Silently fail if vec_embeddings doesn't exist
        logger.debug('Failed to insert into vec_embeddings:', err);
      }
    }
  }

  /**
   * Save multiple embeddings in a transaction
   */
  saveEmbeddings(
    embeddings: Array<{
      nodeId: string;
      embedding: Float32Array;
      model: string;
      version?: number;
    }>
  ): void {
    const tx = this.db.transaction(() => {
      for (const item of embeddings) {
        this.saveEmbedding(
          item.nodeId,
          item.embedding,
          item.model,
          item.version || 1
        );
      }
    });
    tx();
  }

  /**
   * Get embedding for a node
   */
  getEmbedding(nodeId: string): {
    embedding: Float32Array;
    model: string;
    version: number;
    dimensions: number;
    createdAt: number;
    updatedAt: number;
  } | null {
    const row = this.db
      .prepare(
        `
        SELECT embedding, embedding_model, embedding_version, dimensions, created_at, updated_at
        FROM embeddings
        WHERE node_id = ?
      `
      )
      .get(nodeId) as
      | {
          embedding: Buffer;
          embedding_model: string;
          embedding_version: number;
          dimensions: number;
          created_at: number;
          updated_at: number;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      embedding: new Float32Array(
        row.embedding.buffer,
        row.embedding.byteOffset,
        row.embedding.length / 4
      ),
      model: row.embedding_model,
      version: row.embedding_version,
      dimensions: row.dimensions,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Get all embeddings for a project
   */
  getAllEmbeddings(projectRoot: string): Array<{
    nodeId: string;
    embedding: Float32Array;
    model: string;
    version: number;
  }> {
    const projectId = this.getProjectId(projectRoot);

    const rows = this.db
      .prepare(
        `
        SELECT e.node_id, e.embedding, e.embedding_model, e.embedding_version
        FROM embeddings e
        INNER JOIN nodes n ON e.node_id = n.id
        WHERE n.project_id = ?
      `
      )
      .all(projectId) as Array<{
      node_id: string;
      embedding: Buffer;
      embedding_model: string;
      embedding_version: number;
    }>;

    return rows.map((row) => ({
      nodeId: row.node_id,
      embedding: new Float32Array(
        row.embedding.buffer,
        row.embedding.byteOffset,
        row.embedding.length / 4
      ),
      model: row.embedding_model,
      version: row.embedding_version,
    }));
  }

  /**
   * Get embeddings filtered by node types (optimization for vector search)
   * This reduces the search space by 5-10× for most queries
   */
  getEmbeddingsByNodeTypes(
    projectRoot: string,
    nodeTypes: string[]
  ): Array<{
    nodeId: string;
    embedding: Float32Array;
    model: string;
    version: number;
  }> {
    const projectId = this.getProjectId(projectRoot);
    const placeholders = nodeTypes.map(() => '?').join(',');

    const rows = this.db
      .prepare(
        `
        SELECT e.node_id, e.embedding, e.embedding_model, e.embedding_version
        FROM embeddings e
        INNER JOIN nodes n ON e.node_id = n.id
        WHERE n.project_id = ? AND n.type IN (${placeholders})
      `
      )
      .all(projectId, ...nodeTypes) as Array<{
      node_id: string;
      embedding: Buffer;
      embedding_model: string;
      embedding_version: number;
    }>;

    return rows.map((row) => ({
      nodeId: row.node_id,
      embedding: new Float32Array(
        row.embedding.buffer,
        row.embedding.byteOffset,
        row.embedding.length / 4
      ),
      model: row.embedding_model,
      version: row.embedding_version,
    }));
  }

  /**
   * Get nodes without embeddings
   */
  getNodesWithoutEmbeddings(
    projectRoot: string,
    model?: string,
    version?: number
  ): string[] {
    const projectId = this.getProjectId(projectRoot);

    let query = `
      SELECT n.id
      FROM nodes n
      LEFT JOIN embeddings e ON n.id = e.node_id
      WHERE n.project_id = ?
        AND (e.node_id IS NULL
    `;

    const params: (string | number)[] = [projectId];

    if (model) {
      query += ` OR e.embedding_model != ?`;
      params.push(model);
    }

    if (version !== undefined) {
      query += ` OR e.embedding_version != ?`;
      params.push(version);
    }

    query += `)`;

    const rows = this.db.prepare(query).all(...params) as Array<{ id: string }>;

    return rows.map((row) => row.id);
  }

  /**
   * Delete embedding for a node
   */
  deleteEmbedding(nodeId: string): void {
    this.db.prepare(`DELETE FROM embeddings WHERE node_id = ?`).run(nodeId);
  }

  /**
   * Delete all embeddings for a project
   */
  deleteAllEmbeddings(projectRoot: string): void {
    const projectId = this.getProjectId(projectRoot);

    this.db
      .prepare(
        `
        DELETE FROM embeddings
        WHERE node_id IN (
          SELECT id FROM nodes WHERE project_id = ?
        )
      `
      )
      .run(projectId);
  }

  /**
   * Get embedding statistics for a project
   */
  getEmbeddingStats(projectRoot: string): {
    totalNodes: number;
    nodesWithEmbeddings: number;
    nodesWithoutEmbeddings: number;
    models: Array<{ model: string; count: number }>;
    totalSize: number;
  } {
    const projectId = this.getProjectId(projectRoot);

    const totalNodes = (
      this.db
        .prepare(`SELECT COUNT(*) as count FROM nodes WHERE project_id = ?`)
        .get(projectId) as { count: number }
    ).count;

    const nodesWithEmbeddings = (
      this.db
        .prepare(
          `
        SELECT COUNT(DISTINCT e.node_id) as count
        FROM embeddings e
        INNER JOIN nodes n ON e.node_id = n.id
        WHERE n.project_id = ?
      `
        )
        .get(projectId) as { count: number }
    ).count;

    const models = this.db
      .prepare(
        `
        SELECT e.embedding_model as model, COUNT(*) as count
        FROM embeddings e
        INNER JOIN nodes n ON e.node_id = n.id
        WHERE n.project_id = ?
        GROUP BY e.embedding_model
      `
      )
      .all(projectId) as Array<{ model: string; count: number }>;

    const totalSize = (
      this.db
        .prepare(
          `
        SELECT SUM(LENGTH(e.embedding)) as size
        FROM embeddings e
        INNER JOIN nodes n ON e.node_id = n.id
        WHERE n.project_id = ?
      `
        )
        .get(projectId) as { size: number | null }
    ).size || 0;

    return {
      totalNodes,
      nodesWithEmbeddings,
      nodesWithoutEmbeddings: totalNodes - nodesWithEmbeddings,
      models,
      totalSize,
    };
  }

  close(): void {
    this.db.close();
    logger.debug("Database closed");
  }

  /**
   * Save analytics results to cache.
   */
  saveAnalyticsCache(
    projectRoot: string,
    algorithm: string,
    results: unknown,
    fingerprint: string
  ): void {
    const projectId = this.getProjectId(projectRoot);
    const now = Date.now();
    
    this.db
      .prepare(`
        INSERT OR REPLACE INTO analytics_cache
        (project_id, algorithm, result_json, graph_fingerprint, computed_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(projectId, algorithm, JSON.stringify(results), fingerprint, now);
  }

  /**
   * Get cached analytics results if fingerprint matches.
   */
  getAnalyticsCache(
    projectRoot: string,
    algorithm: string,
    fingerprint: string
  ): unknown | null {
    const projectId = this.getProjectId(projectRoot);
    
    try {
      const row = this.db
        .prepare(`
          SELECT result_json, graph_fingerprint
          FROM analytics_cache
          WHERE project_id = ? AND algorithm = ?
        `)
        .get(projectId, algorithm) as { result_json: string; graph_fingerprint: string } | undefined;

      if (!row) return null;
      
      // Check if fingerprint matches
      if (row.graph_fingerprint !== fingerprint) return null;
      
      return JSON.parse(row.result_json);
    } catch {
      return null;
    }
  }

  /**
   * Save LLM-generated summary for a node.
   */
  saveSummary(
    projectRoot: string,
    nodeId: string,
    summary: string,
    metadata?: {
      purpose?: string;
      keyPoints?: string[];
      usage?: string;
      tokens?: number;
      generatedAt?: number;
    }
  ): void {
    const projectId = this.getProjectId(projectRoot);
    const id = `summary_${nodeId}`;
    const now = metadata?.generatedAt || Date.now();
    
    this.db
      .prepare(`
        INSERT OR REPLACE INTO summaries
        (id, project_id, node_id, summary, purpose, key_points, usage, tokens, generated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        projectId,
        nodeId,
        summary,
        metadata?.purpose || null,
        metadata?.keyPoints ? JSON.stringify(metadata.keyPoints) : null,
        metadata?.usage || null,
        metadata?.tokens || null,
        now
      );
  }

  /**
   * Get LLM-generated summary for a node.
   */
  getSummary(projectRoot: string, nodeId: string): unknown | null {
    const projectId = this.getProjectId(projectRoot);
    
    try {
      const row = this.db
        .prepare(`
          SELECT summary, purpose, key_points, usage, tokens, generated_at
          FROM summaries
          WHERE project_id = ? AND node_id = ?
        `)
        .get(projectId, nodeId) as {
          summary: string;
          purpose: string | null;
          key_points: string | null;
          usage: string | null;
          tokens: number | null;
          generated_at: number;
        } | undefined;

      if (!row) return null;
      
      return {
        summary: row.summary,
        purpose: row.purpose,
        keyPoints: row.key_points ? JSON.parse(row.key_points) : [],
        usage: row.usage,
        tokens: row.tokens,
        generatedAt: row.generated_at,
      };
    } catch {
      return null;
    }
  }

  /**
   * Delete summary for a node.
   */
  deleteSummary(projectRoot: string, nodeId: string): void {
    const projectId = this.getProjectId(projectRoot);
    
    this.db
      .prepare(`
        DELETE FROM summaries
        WHERE project_id = ? AND node_id = ?
      `)
      .run(projectId, nodeId);
  }

  /**
   * Get all summaries for a project.
   */
  getAllSummaries(projectRoot: string): Map<string, unknown> {
    const projectId = this.getProjectId(projectRoot);
    
    const rows = this.db
      .prepare(`
        SELECT node_id, summary, purpose, key_points, usage, tokens, generated_at
        FROM summaries
        WHERE project_id = ?
      `)
      .all(projectId) as Array<{
        node_id: string;
        summary: string;
        purpose: string | null;
        key_points: string | null;
        usage: string | null;
        tokens: number | null;
        generated_at: number;
      }>;

    const summaries = new Map<string, unknown>();
    
    for (const row of rows) {
      summaries.set(row.node_id, {
        summary: row.summary,
        purpose: row.purpose,
        keyPoints: row.key_points ? JSON.parse(row.key_points) : [],
        usage: row.usage,
        tokens: row.tokens,
        generatedAt: row.generated_at,
      });
    }
    
    return summaries;
  }

  private getFileCount(projectId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as count FROM files WHERE project_id = ?")
      .get(projectId) as { count: number };
    return row?.count || 0;
  }

  private getSymbolCount(projectId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) as count FROM nodes WHERE project_id = ? AND type NOT IN ('file', 'project')",
      )
      .get(projectId) as { count: number };
    return row?.count || 0;
  }

  private getEdgeCount(projectId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as count FROM edges WHERE project_id = ?")
      .get(projectId) as { count: number };
    return row?.count || 0;
  }

  /**
   * Search nodes using FTS5 full-text search.
   * Returns nodes ranked by relevance with BM25 scoring.
   * 
   * @param projectRoot - Project root path
   * @param query - Search query (supports FTS5 syntax: AND, OR, NOT, quotes, prefix*)
   * @param limit - Maximum number of results (default: 20)
   * @returns Array of node IDs with relevance scores
   */
  searchNodes(
    projectRoot: string,
    query: string,
    limit = 20
  ): Array<{ nodeId: string; score: number; rank: number }> {
    try {
      const projectId = this.getProjectId(projectRoot);
      
      // FTS5 query with BM25 ranking
      const rows = this.db.prepare(`
        SELECT 
          node_id,
          rank,
          bm25(nodes_fts) as score
        FROM nodes_fts
        WHERE nodes_fts MATCH ?
          AND node_id IN (
            SELECT id FROM nodes WHERE project_id = ?
          )
        ORDER BY rank
        LIMIT ?
      `).all(query, projectId, limit) as Array<{ 
        node_id: string; 
        rank: number;
        score: number;
      }>;
      
      return rows.map(r => ({
        nodeId: r.node_id,
        score: -r.score, // BM25 score (negative, higher is better)
        rank: r.rank,
      }));
    } catch (error) {
      logger.warn('FTS5 search failed, returning empty results', error);
      return [];
    }
  }

  /**
   * Search nodes with detailed results including node information.
   * 
   * @param projectRoot - Project root path
   * @param query - Search query
   * @param limit - Maximum number of results (default: 20)
   * @returns Array of search results with node details
   */
  searchNodesDetailed(
    projectRoot: string,
    query: string,
    limit = 20
  ): Array<{
    nodeId: string;
    name: string;
    type: string;
    fullName: string | null;
    filePath: string | null;
    summary: string | null;
    score: number;
  }> {
    try {
      const projectId = this.getProjectId(projectRoot);
      
      // Sanitize query for FTS5: remove special characters that cause syntax errors
      // FTS5 special chars: " * ? ( ) [ ] { } ^ $ | \ + -
      const sanitizedQuery = query
        .replace(/[?"*()[\]{}^$|\\+\-]/g, ' ')  // Replace special chars with space
        .replace(/\s+/g, ' ')  // Collapse multiple spaces
        .trim();
      
      if (!sanitizedQuery) {
        return [];
      }
      
      const rows = this.db.prepare(`
        SELECT 
          fts.node_id,
          n.name,
          n.type,
          n.full_name,
          n.file_path,
          n.summary,
          bm25(nodes_fts) as score
        FROM nodes_fts fts
        INNER JOIN nodes n ON fts.node_id = n.id
        WHERE nodes_fts MATCH ?
          AND n.project_id = ?
        ORDER BY bm25(nodes_fts)
        LIMIT ?
      `).all(sanitizedQuery, projectId, limit) as Array<{
        node_id: string;
        name: string;
        type: string;
        full_name: string | null;
        file_path: string | null;
        summary: string | null;
        score: number;
      }>;
      
      return rows.map(r => ({
        nodeId: r.node_id,
        name: r.name,
        type: r.type,
        fullName: r.full_name,
        filePath: r.file_path,
        summary: r.summary,
        score: -r.score, // BM25 score (negative, higher is better)
      }));
    } catch (error) {
      logger.warn('FTS5 detailed search failed, returning empty results', error);
      return [];
    }
  }
}
