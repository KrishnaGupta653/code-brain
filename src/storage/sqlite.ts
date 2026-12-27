import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { createRequire } from "module";
import {
  EdgeType,
  NodeType,
  ProjectMetadata,
  IndexState,
  ProvenanceRecord,
  RankingScore,
  SourceSpan,
  GraphNode,
} from "../types/models.js";
import { SCHEMA } from "./schema.js";
import { logger, normalizeProjectRoot, StorageError, stableId } from "../utils/index.js";
import { createGraphNode, createGraphEdge } from "../graph/index.js";
import { GraphModel } from "../graph/index.js";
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

interface ProvenanceRow {
  node_id: string;
  type: "parser" | "inference" | "config";
  source_file: string;
  source_start_col: number;
  source_start_line: number;
  source_end_col: number;
  source_end_line: number;
  source_text: string;
  confidence: number;
  created_at: number;
  updated_at: number;
}

export class SQLiteStorage {
  private provenanceByNode: Map<string, ProvenanceRow[]> | null = null;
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
      runMigrations(this.db);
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

  replaceGraph(projectRoot: string, graph: GraphModel): void {
    const project = this.getProject(projectRoot);
    if (!project) {
      throw new StorageError(
        "Project not initialized. Run code-brain init first.",
      );
    }

    const projectId = this.getProjectId(projectRoot);
    const nodes = graph.getNodes();
    const edges = graph.getEdges();
    const now = Date.now();

    const tx = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM provenance WHERE project_id = ?")
        .run(projectId);
      this.db.prepare("DELETE FROM edges WHERE project_id = ?").run(projectId);
      // Empty the search index in one pass. Otherwise the per-row delete trigger scans
      // all of it for every node, which is quadratic on large projects.
      this.db
        .prepare("DELETE FROM nodes_fts WHERE node_id IN (SELECT id FROM nodes WHERE project_id = ?)")
        .run(projectId);
      this.db.prepare("DELETE FROM nodes WHERE project_id = ?").run(projectId);

      const insertNode = this.db.prepare(`
        INSERT INTO nodes
        (id, project_id, file_path, name, full_name, type, start_line, end_line, start_col, end_col, summary, metadata, 
         semantic_path, namespace, hierarchy_label, semantic_role, community_id, importance, 
         is_entry_point, is_dead, is_bridge, call_count_in, call_count_out, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertEdge = this.db.prepare(`
        INSERT INTO edges
        (id, project_id, from_id, to_id, type, resolved, metadata, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertProv = this.db.prepare(`
        INSERT INTO provenance
        (id, project_id, node_id, type, source_file, source_start_col, source_start_line, source_end_col, source_end_line, source_text, confidence, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const node of nodes) {
        const meta = node.metadata || {};
        insertNode.run(
          node.id,
          projectId,
          node.location?.file || null,
          node.name,
          node.fullName || node.name,
          node.type,
          node.location?.startLine ?? 0,
          node.location?.endLine ?? 0,
          node.location?.startCol ?? 0,
          node.location?.endCol ?? 0,
          node.summary || "",
          JSON.stringify(meta),
          node.semanticPath || null,
          node.namespace || null,
          node.hierarchyLabel || null,
          node.semanticRole || null,
          node.communityId || null,
          node.importance || 0,
          meta.isEntryPoint ? 1 : 0,
          meta.isDead ? 1 : 0,
          meta.isBridge ? 1 : 0,
          (meta.callCountIn as number) || 0,
          (meta.callCountOut as number) || 0,
          node.provenance.createdAt || now,
          node.provenance.updatedAt || now,
        );

        this.insertProvenanceSpans(
          insertProv,
          projectId,
          node.id,
          node.provenance,
        );
      }

      for (const edge of edges) {
        insertEdge.run(
          edge.id,
          projectId,
          edge.from,
          edge.to,
          edge.type,
          edge.resolved ? 1 : 0,
          JSON.stringify(edge.metadata || {}),
          edge.provenance.createdAt || now,
          edge.provenance.updatedAt || now,
        );

        // Nodes already store their source text; repeating it on every edge that points at
        // them multiplies the database size.
        this.insertProvenanceSpans(insertProv, projectId, edge.id, {
          ...edge.provenance,
          source: edge.provenance.source.map((source) => ({ ...source, text: undefined })),
        });
      }
    });

    tx();
  }

  loadGraph(projectRoot: string): GraphModel {
    const projectId = this.getProjectId(projectRoot);
    return this.withAllProvenance(projectId, () => this.readGraph(projectId));
  }

  private readGraph(projectId: string): GraphModel {
    const graph = new GraphModel();

    const nodes = this.db
      .prepare("SELECT * FROM nodes WHERE project_id = ?")
      .all(projectId) as Array<{
      id: string;
      type: string;
      name: string;
      full_name: string;
      file_path: string;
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
      created_at: number;
      updated_at: number;
    }>;

    for (const row of nodes) {
      const source: SourceSpan = {
        file: row.file_path || "",
        startLine: row.start_line,
        endLine: row.end_line,
        startCol: row.start_col,
        endCol: row.end_col,
      };

      const metadata = row.metadata ? JSON.parse(row.metadata) : {};
      // Add analytics flags to metadata
      metadata.isEntryPoint = row.is_entry_point === 1;
      metadata.isDead = row.is_dead === 1;
      metadata.isBridge = row.is_bridge === 1;
      metadata.callCountIn = row.call_count_in;
      metadata.callCountOut = row.call_count_out;

      const node = createGraphNode(
        row.id,
        row.type as NodeType,
        row.name,
        source,
        row.full_name,
        row.summary || undefined,
        metadata,
      );

      // Restore semantic fields
      node.semanticPath = row.semantic_path || undefined;
      node.namespace = row.namespace || undefined;
      node.hierarchyLabel = row.hierarchy_label || undefined;
      node.semanticRole = row.semantic_role || undefined;
      node.communityId = row.community_id || undefined;
      node.importance = row.importance || 0;

      node.provenance = this.getProvenanceFor(
        row.id,
        projectId,
        row.created_at,
        row.updated_at,
      );
      graph.addNode(node);
    }

    const edges = this.db
      .prepare("SELECT * FROM edges WHERE project_id = ?")
      .all(projectId) as Array<{
      id: string;
      type: string;
      from_id: string;
      to_id: string;
      resolved: number;
      metadata: string;
      created_at: number;
      updated_at: number;
    }>;

    for (const row of edges) {
      const sourceSpans = this.getSourceSpans(row.id, projectId);
      const edge = createGraphEdge(
        row.id,
        row.type as EdgeType,
        row.from_id,
        row.to_id,
        Boolean(row.resolved),
        sourceSpans,
        row.metadata ? JSON.parse(row.metadata) : {},
      );

      edge.provenance = this.getProvenanceFor(
        row.id,
        projectId,
        row.created_at,
        row.updated_at,
      );
      graph.addEdge(edge);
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

    const nodes = this.db.prepare(nodeQuery).all(...nodeParams) as Array<{
      id: string;
      type: string;
      name: string;
      full_name: string;
      file_path: string;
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
      created_at: number;
      updated_at: number;
    }>;

    // Load nodes
    for (const row of nodes) {
      const source: SourceSpan = {
        file: row.file_path || "",
        startLine: row.start_line,
        endLine: row.end_line,
        startCol: row.start_col,
        endCol: row.end_col,
      };

      const metadata = row.metadata ? JSON.parse(row.metadata) : {};
      metadata.isEntryPoint = row.is_entry_point === 1;
      metadata.isDead = row.is_dead === 1;
      metadata.isBridge = row.is_bridge === 1;
      metadata.callCountIn = row.call_count_in;
      metadata.callCountOut = row.call_count_out;

      const node = createGraphNode(
        row.id,
        row.type as NodeType,
        row.name,
        source,
        row.full_name,
        row.summary || undefined,
        metadata,
      );

      node.semanticPath = row.semantic_path || undefined;
      node.namespace = row.namespace || undefined;
      node.hierarchyLabel = row.hierarchy_label || undefined;
      node.semanticRole = row.semantic_role || undefined;
      node.communityId = row.community_id || undefined;
      node.importance = row.importance || 0;

      node.provenance = this.getProvenanceFor(
        row.id,
        projectId,
        row.created_at,
        row.updated_at,
      );
      graph.addNode(node);
    }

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

    const edges = this.db.prepare(edgeQuery).all(...edgeParams) as Array<{
      id: string;
      type: string;
      from_id: string;
      to_id: string;
      resolved: number;
      metadata: string;
      created_at: number;
      updated_at: number;
    }>;

    for (const row of edges) {
      // Only add edges where both nodes are loaded
      if (nodeIds.has(row.from_id) && nodeIds.has(row.to_id)) {
        const sourceSpans = this.getSourceSpans(row.id, projectId);
        const edge = createGraphEdge(
          row.id,
          row.type as EdgeType,
          row.from_id,
          row.to_id,
          Boolean(row.resolved),
          sourceSpans,
          row.metadata ? JSON.parse(row.metadata) : {},
        );

        edge.provenance = this.getProvenanceFor(
          row.id,
          projectId,
          row.created_at,
          row.updated_at,
        );
        
        try {
          graph.addEdge(edge);
        } catch {
          // Skip edges with missing nodes (shouldn't happen but be defensive)
        }
      }
    }

    logger.info(`Loaded graph level ${level}: ${nodes.length} nodes, ${graph.getEdges().length} edges`);
    return graph;
  }

  /**
   * Load nodes by namespace for on-demand expansion.
   */
  loadNodesByNamespace(projectRoot: string, namespace: string): GraphNode[] {
    const projectId = this.getProjectId(projectRoot);
    
    const nodes = this.db
      .prepare("SELECT * FROM nodes WHERE project_id = ? AND (namespace = ? OR namespace LIKE ?) ORDER BY importance DESC LIMIT 500")
      .all(projectId, namespace, `${namespace}.%`) as Array<{
      id: string;
      type: string;
      name: string;
      full_name: string;
      file_path: string;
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
      created_at: number;
      updated_at: number;
    }>;

    return nodes.map(row => {
      const source: SourceSpan = {
        file: row.file_path || "",
        startLine: row.start_line,
        endLine: row.end_line,
        startCol: row.start_col,
        endCol: row.end_col,
      };

      const metadata = row.metadata ? JSON.parse(row.metadata) : {};
      metadata.isEntryPoint = row.is_entry_point === 1;
      metadata.isDead = row.is_dead === 1;
      metadata.isBridge = row.is_bridge === 1;
      metadata.callCountIn = row.call_count_in;
      metadata.callCountOut = row.call_count_out;

      const node = createGraphNode(
        row.id,
        row.type as NodeType,
        row.name,
        source,
        row.full_name,
        row.summary || undefined,
        metadata,
      );

      node.semanticPath = row.semantic_path || undefined;
      node.namespace = row.namespace || undefined;
      node.hierarchyLabel = row.hierarchy_label || undefined;
      node.semanticRole = row.semantic_role || undefined;
      node.communityId = row.community_id || undefined;
      node.importance = row.importance || 0;

      node.provenance = this.getProvenanceFor(
        row.id,
        projectId,
        row.created_at,
        row.updated_at,
      );

      return node;
    });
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

  /**
   * Convert a database row to a GraphNode.
   */
  private rowToGraphNode(
    row: {
      id: string;
      type: string;
      name: string;
      full_name: string;
      file_path: string;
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
      created_at: number;
      updated_at: number;
    },
    projectId: string,
  ): GraphNode {
    const source: SourceSpan = {
      file: row.file_path || "",
      startLine: row.start_line,
      endLine: row.end_line,
      startCol: row.start_col,
      endCol: row.end_col,
    };

    const node = createGraphNode(
      row.id,
      row.type as NodeType,
      row.name,
      source,
      row.full_name,
      row.summary || undefined,
      row.metadata ? JSON.parse(row.metadata) : {},
    );

    // Restore semantic fields
    node.semanticPath = row.semantic_path || undefined;
    node.namespace = row.namespace || undefined;
    node.hierarchyLabel = row.hierarchy_label || undefined;
    node.semanticRole = row.semantic_role || undefined;
    node.communityId = row.community_id || undefined;
    node.importance = row.importance || 0;

    node.provenance = this.getProvenanceFor(
      row.id,
      projectId,
      row.created_at,
      row.updated_at,
    );

    return node;
  }

  private insertProvenanceSpans(
    insertProv: Database.Statement,
    projectId: string,
    nodeId: string,
    provenance: ProvenanceRecord,
  ): void {
    const sourceSpans =
      provenance.source.length > 0
        ? provenance.source
        : [
            {
              file: "",
              startLine: 0,
              endLine: 0,
              startCol: 0,
              endCol: 0,
            },
          ];

    let index = 0;
    for (const source of sourceSpans) {
      insertProv.run(
        stableId(
          "prov",
          projectId,
          nodeId,
          source.file || "",
          source.startLine,
          source.startCol,
          index++,
        ),
        projectId,
        nodeId,
        provenance.type,
        source.file || "",
        source.startCol || 0,
        source.startLine || 0,
        source.endCol || 0,
        source.endLine || 0,
        source.text || "",
        provenance.confidence,
        provenance.createdAt,
        provenance.updatedAt,
      );
    }
  }

  /** Rows for one node or edge, from the bulk map while a whole graph is loading. */
  private provenanceRows(nodeId: string, projectId: string): ProvenanceRow[] {
    if (this.provenanceByNode) return this.provenanceByNode.get(nodeId) ?? [];
    return this.db
      .prepare("SELECT * FROM provenance WHERE project_id = ? AND node_id = ?")
      .all(projectId, nodeId) as ProvenanceRow[];
  }

  /** One query for the whole project instead of three for every node and edge. */
  private withAllProvenance<T>(projectId: string, load: () => T): T {
    const byNode = new Map<string, ProvenanceRow[]>();
    const rows = this.db.prepare("SELECT * FROM provenance WHERE project_id = ?").iterate(projectId) as Iterable<ProvenanceRow>;
    for (const row of rows) {
      const existing = byNode.get(row.node_id);
      if (existing) existing.push(row);
      else byNode.set(row.node_id, [row]);
    }
    this.provenanceByNode = byNode;
    try {
      return load();
    } finally {
      this.provenanceByNode = null;
    }
  }

  private getSourceSpans(nodeId: string, projectId: string): SourceSpan[] {
    return this.provenanceRows(nodeId, projectId).map((row) => ({
      file: row.source_file,
      startLine: row.source_start_line,
      endLine: row.source_end_line,
      startCol: row.source_start_col,
      endCol: row.source_end_col,
      text: row.source_text || undefined,
    }));
  }

  private getProvenanceFor(
    nodeId: string,
    projectId: string,
    fallbackCreatedAt: number,
    fallbackUpdatedAt: number,
  ): ProvenanceRecord {
    const row = this.provenanceRows(nodeId, projectId)[0];
    return {
      nodeId,
      type: row?.type || "parser",
      source: this.getSourceSpans(nodeId, projectId),
      confidence: row?.confidence ?? 1,
      createdAt: row?.created_at ?? fallbackCreatedAt,
      updatedAt: row?.updated_at ?? fallbackUpdatedAt,
    };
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
