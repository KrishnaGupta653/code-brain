import fs from 'fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { SQLiteStorage } from '../storage/sqlite.js';
import { ExportEngine } from '../retrieval/export.js';
import { QueryEngine } from '../retrieval/query.js';
import { ImpactTracer } from '../retrieval/impact-tracer.js';
import { PatternQueryEngine } from '../retrieval/pattern-query.js';
import { InvariantDetector, Violation } from '../graph/invariants.js';
import { describeCalls, describeImpact, describeRelations, listSymbols } from './format.js';
import { ContextAssembler } from '../retrieval/context-assembler.js';
import { GraphNode, QueryResult } from '../types/models.js';
import { requireIndex } from '../cli/open-index.js';
import { getDbPath, logger, normalizeProjectRoot, VERSION } from '../utils/index.js';

// Zod schemas for tool inputs
const GetGraphExportSchema = z.object({
  project_path: z.string().min(1, 'Project path is required').default(() => process.cwd()),
  focus: z.string().optional(),
  max_tokens: z.number().int().positive().optional().default(100000),
});

const GetGraphExportCBv2Schema = z.object({
  project_path: z.string().min(1, 'Project path is required').default(() => process.cwd()),
  focus: z.string().optional(),
  max_tokens: z.number().int().positive().optional().default(100000),
});

const SearchSymbolsSchema = z.object({
  project_path: z.string().min(1, 'Project path is required').default(() => process.cwd()),
  query: z.string().min(1, 'Query is required'),
  limit: z.number().int().positive().optional().default(20),
});

const FindCallersSchema = z.object({
  project_path: z.string().min(1, 'Project path is required').default(() => process.cwd()),
  symbol: z.string().min(1, 'Symbol name is required'),
});

const FindCalleesSchema = z.object({
  project_path: z.string().min(1, 'Project path is required').default(() => process.cwd()),
  symbol: z.string().min(1, 'Symbol name is required'),
});

const DetectCyclesSchema = z.object({
  project_path: z.string().min(1, 'Project path is required').default(() => process.cwd()),
});

const FindDeadExportsSchema = z.object({
  project_path: z.string().min(1, 'Project path is required').default(() => process.cwd()),
});

const AnalyzeImpactSchema = z.object({
  project_path: z.string().min(1, 'Project path is required').default(() => process.cwd()),
  symbol: z.string().min(1, 'Symbol name is required'),
});

const SemanticSearchSchema = z.object({
  project_path: z.string().min(1, 'Project path is required').default(() => process.cwd()),
  query: z.string().min(1, 'Query is required'),
  limit: z.number().int().positive().optional().default(20),
  hybrid: z.boolean().optional().default(true),
});

/** Changes when a file is replaced, even by one with the same path; null when it is missing. */
function fileIdentity(file: string): string | null {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat ? `${file}:${stat.dev}:${stat.ino}` : null;
}

const answer = (text: string) => ({ content: [{ type: 'text' as const, text }] });

export class CodeBrainMCPServer {
  private server: Server;
  private storageCache: Map<string, { storage: SQLiteStorage; file: string | null }> = new Map();
  private graphCache: Map<string, { graph: any; loadedAt: number }> = new Map();
  private updates: Map<string, Promise<void>> = new Map();
  private readonly GRAPH_CACHE_TTL = 30_000; // 30 seconds

  constructor() {
    this.server = new Server(
      {
        name: 'code-brain',
        version: VERSION,
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupHandlers();
  }

  private setupHandlers(): void {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools: Tool[] = [
        {
          name: 'get_graph_export',
          description: 'Export the code graph in AI-optimized format with hierarchical structure, PageRank importance scoring, dead code detection, and cycle analysis. Includes module summaries, knowledge index, and layout hints.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: {
                type: 'string',
                description: 'Project root (default: the current folder)',
              },
              focus: {
                type: 'string',
                description: 'Folder, file or symbol to limit the export to',
              },
              max_tokens: {
                type: 'number',
                description: 'Maximum tokens for the export (default: 100000)',
              },
            },
            required: [],
          },
        },
        {
          name: 'get_graph_export_cbv2',
          description: 'Export the code graph in CBv2 compact tuple format (10× token efficiency). Uses integer type codes, tuple arrays, and bitfield flags instead of verbose JSON objects.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: {
                type: 'string',
                description: 'Project root (default: the current folder)',
              },
              focus: {
                type: 'string',
                description: 'Folder, file or symbol to limit the export to',
              },
              max_tokens: {
                type: 'number',
                description: 'Maximum tokens for the export (default: 100000)',
              },
            },
            required: [],
          },
        },
        {
          name: 'search_symbols',
          description: 'Search for symbols (functions, classes, etc.) in the codebase',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: {
                type: 'string',
                description: 'Project root (default: the current folder)',
              },
              query: {
                type: 'string',
                description: 'Search query string',
              },
              limit: {
                type: 'number',
                description: 'Maximum number of results (default: 20)',
              },
            },
            required: ['query'],
          },
        },
        {
          name: 'find_callers',
          description: 'Who calls this function, method or class, with the file and line of each call. Accepts save, Store.save or src/store.ts#Store.save.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: {
                type: 'string',
                description: 'Project root (default: the current folder)',
              },
              symbol: {
                type: 'string',
                description: 'Symbol name to find callers for',
              },
            },
            required: ['symbol'],
          },
        },
        {
          name: 'find_callees',
          description: 'What project code this function, method or class calls, and where each is defined.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: {
                type: 'string',
                description: 'Project root (default: the current folder)',
              },
              symbol: {
                type: 'string',
                description: 'Symbol name to find callees for',
              },
            },
            required: ['symbol'],
          },
        },
        {
          name: 'detect_cycles',
          description: 'Detect circular dependencies in the codebase using Tarjan\'s strongly connected components algorithm. Returns dependency cycles that should be refactored.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: {
                type: 'string',
                description: 'Project root (default: the current folder)',
              },
            },
            required: [],
          },
        },
        {
          name: 'find_dead_exports',
          description: 'Find unused exports in the codebase (exported symbols that are never imported). Helps identify dead code that can be safely removed.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: {
                type: 'string',
                description: 'Project root (default: the current folder)',
              },
            },
            required: [],
          },
        },
        {
          name: 'analyze_impact',
          description: 'Analyze the impact of changing a specific symbol. Returns what uses it directly, what is affected through those, and which tests to run.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: {
                type: 'string',
                description: 'Project root (default: the current folder)',
              },
              symbol: {
                type: 'string',
                description: 'Symbol name to analyze impact for',
              },
            },
            required: ['symbol'],
          },
        },
        {
          name: 'semantic_search',
          description: 'Search codebase using natural language with hybrid BM25 + vector similarity (requires embeddings)',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: {
                type: 'string',
                description: 'Project root (default: the current folder)',
              },
              query: {
                type: 'string',
                description: 'Natural language or keyword search query',
              },
              limit: {
                type: 'number',
                description: 'Maximum number of results to return',
                default: 20,
              },
              hybrid: {
                type: 'boolean',
                description: 'Use hybrid search (BM25 + vector). Falls back to BM25 if embeddings unavailable.',
                default: true,
              },
            },
            required: ['query'],
          },
        },
        {
          name: 'query_pattern',
          description: 'Structural graph pattern query. Find nodes by type, edge relationships, importance, namespace, or name pattern. Example: find all route nodes that have no incoming TESTS edge (untested routes).',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: { type: 'string', description: 'Project root (default: the current folder)' },
              node_types: { type: 'array', items: { type: 'string' }, description: 'Filter by node types e.g. ["function","class","route"]' },
              has_edge_type: { type: 'string', description: 'Only nodes WITH this edge type (e.g. "TESTS")' },
              has_edge_direction: { type: 'string', enum: ['incoming', 'outgoing'], description: 'Direction for has_edge_type filter' },
              not_edge_type: { type: 'string', description: 'Only nodes WITHOUT this edge type' },
              not_edge_direction: { type: 'string', enum: ['incoming', 'outgoing'], description: 'Direction for not_edge_type filter' },
              min_importance: { type: 'number', description: 'Minimum importance score (0-1)' },
              name_pattern: { type: 'string', description: 'Regex pattern for node name' },
              namespace: { type: 'string', description: 'Folder, file or glob relative to the project root, e.g. src/api or src/**/*.ts' },
              is_dead: { type: 'boolean', description: 'Filter dead code nodes' },
              is_bridge: { type: 'boolean', description: 'Filter architectural bridge nodes' },
              limit: { type: 'number', description: 'Max results (default 20)' },
            },
            required: [],
          },
        },
        {
          name: 'check_invariants',
          description: 'Detect architectural invariants and violations. Finds patterns like "all routes call auth", "no direct DB access from API layer", "all exports have tests". Returns both confirmed invariants and violations. Critical for architecture review.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: { type: 'string', description: 'Project root (default: the current folder)' },
            },
            required: [],
          },
        },
        {
          name: 'assemble_context',
          description: 'Finds the code relevant to a task described in plain words, using names, comments and calls. A good first step in unfamiliar code. Returns where the code is and how it is connected, most relevant first.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: { type: 'string', description: 'Project root (default: the current folder)' },
              task: { type: 'string', description: 'Natural language description of what you are doing' },
              focus: { type: 'array', items: { type: 'string' }, description: 'Optional symbol names or file paths to focus on' },
              max_tokens: { type: 'number', description: 'Token budget for assembled context (default: 8000)' },
              task_type: { type: 'string', enum: ['bug_fix', 'feature_add', 'refactor', 'understand', 'test'], description: 'Optional task type hint' },
            },
            required: ['task'],
          },
        },
      ];

      return { tools };
    });

    // Handle tool calls
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        const outdated = await this.bringUpToDate(String(args?.project_path || process.cwd()));
        const result = await this.callTool(name, args);
        if (outdated) result.content.push({ type: 'text', text: outdated });
        return result;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    });
  }

  /**
   * The assistant edits code between questions, so the index has to follow. Checking takes
   * well under a second; the index is only rebuilt when a file changed.
   * Returns a warning for the assistant when that fails.
   */
  private async bringUpToDate(projectPath: string): Promise<string | undefined> {
    const root = normalizeProjectRoot(projectPath);
    requireIndex(root);
    // Assistants ask several questions at once; one update serves them all.
    let update = this.updates.get(root);
    if (!update) {
      update = import('../cli/commands/update.js')
        .then(({ updateCommand }) => updateCommand(root))
        .finally(() => this.updates.delete(root));
      this.updates.set(root, update);
    }
    try {
      await update;
    } catch (error) {
      return `Warning: the index could not be updated (${(error as Error).message}), so this answer may not include recent edits.`;
    }
  }

  private async callTool(name: string, args: unknown) {
    switch (name) {
      case 'get_graph_export':
        return await this.handleGetGraphExport(args);
      case 'get_graph_export_cbv2':
        return await this.handleGetGraphExportCBv2(args);
      case 'search_symbols':
        return await this.handleSearchSymbols(args);
      case 'find_callers':
        return await this.handleFindCallers(args);
      case 'find_callees':
        return await this.handleFindCallees(args);
      case 'detect_cycles':
        return await this.handleDetectCycles(args);
      case 'find_dead_exports':
        return await this.handleFindDeadExports(args);
      case 'analyze_impact':
        return await this.handleAnalyzeImpact(args);
      case 'semantic_search':
        return await this.handleSemanticSearch(args);
      case 'query_pattern':
        return await this.handleQueryPattern(args);
      case 'check_invariants':
        return await this.handleCheckInvariants(args);
      case 'assemble_context':
        return await this.handleAssembleContext(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private async queryEngine(projectPath: string): Promise<QueryEngine> {
    const storage = await this.initStorage(projectPath);
    return new QueryEngine(this.getCachedGraph(projectPath, storage), storage, projectPath);
  }

  private async initStorage(projectPath: string): Promise<SQLiteStorage> {
    const normalizedProjectPath = normalizeProjectRoot(projectPath);

    const dbPath = getDbPath(normalizedProjectPath);

    // `clean` deletes the database, but an open handle keeps reading the deleted file.
    const cached = this.storageCache.get(normalizedProjectPath);
    if (cached) {
      if (cached.file !== null && cached.file === fileIdentity(dbPath)) return cached.storage;
      this.invalidateCache(normalizedProjectPath);
    }

    requireIndex(normalizedProjectPath);
    const storage = new SQLiteStorage(dbPath);
    this.storageCache.set(normalizedProjectPath, { storage, file: fileIdentity(dbPath) });
    
    return storage;
  }

  // Get cached graph or load from storage
  private getCachedGraph(projectPath: string, storage: SQLiteStorage): any {
    const normalizedProjectPath = normalizeProjectRoot(projectPath);
    const state = storage.getIndexState(normalizedProjectPath);
    const lastIndexedAt = state?.lastIndexedAt ?? 0;
    const cacheKey = `${normalizedProjectPath}:${lastIndexedAt}`;
    
    const cached = this.graphCache.get(cacheKey);
    if (cached && Date.now() - cached.loadedAt < this.GRAPH_CACHE_TTL) {
      logger.debug(`Using cached graph for ${normalizedProjectPath} (indexed at ${lastIndexedAt})`);
      return cached.graph;
    }

    // Evict all stale entries for this project path
    for (const key of this.graphCache.keys()) {
      if (key.startsWith(normalizedProjectPath + ':')) {
        this.graphCache.delete(key);
      }
    }

    logger.debug(`Loading graph from storage for ${normalizedProjectPath}`);
    const graph = storage.loadGraph(normalizedProjectPath);
    this.graphCache.set(cacheKey, { graph, loadedAt: Date.now() });
    return graph;
  }

  // Drop everything read from a database that is gone
  private invalidateCache(projectPath: string): void {
    const normalizedProjectPath = normalizeProjectRoot(projectPath);
    this.storageCache.get(normalizedProjectPath)?.storage.close();
    this.storageCache.delete(normalizedProjectPath);
    for (const key of this.graphCache.keys()) {
      if (key.startsWith(normalizedProjectPath + ':')) {
        this.graphCache.delete(key);
      }
    }
    logger.debug(`Invalidated cache for ${normalizedProjectPath}`);
  }

  private async handleGetGraphExport(args: unknown) {
    const input = GetGraphExportSchema.parse(args);
    const storage = await this.initStorage(input.project_path);

    const graph = this.getCachedGraph(input.project_path, storage);
    const project = storage.getProject(input.project_path);
    
    if (!project) {
      throw new Error('Project not found. Run "code-brain index" first.');
    }

    const exporter = new ExportEngine(graph, project, input.project_path);
    const queryEngine = new QueryEngine(graph, storage, input.project_path);
    
    // Get all nodes or focus on specific path
    let queryResult: QueryResult;
    if (input.focus) {
      const folder = queryEngine.findFolder(input.focus);
      const focusNodes = folder ? [] : queryEngine.findByName(input.focus);
      if (folder) {
        queryResult = folder;
      } else if (focusNodes.length > 0) {
        queryResult = queryEngine.findRelated(focusNodes[0].id, 2, 1000);
      } else {
        queryResult = { nodes: [], edges: [], truncated: false };
      }
    } else {
      queryResult = queryEngine.getProjectOverview(Math.max(80, Math.min(2000, Math.floor((input.max_tokens ?? 8000) / 25))));
    }

    const result = exporter.exportForAI(
      queryResult,
      input.focus,
      undefined,
      input.max_tokens,
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result),
        },
      ],
    };
  }

  private async handleGetGraphExportCBv2(args: unknown) {
    const input = GetGraphExportCBv2Schema.parse(args);
    const storage = await this.initStorage(input.project_path);

    const graph = this.getCachedGraph(input.project_path, storage);
    const project = storage.getProject(input.project_path);
    
    if (!project) {
      throw new Error('Project not found. Run "code-brain index" first.');
    }

    const exporter = new ExportEngine(graph, project, input.project_path);
    const queryEngine = new QueryEngine(graph, storage, input.project_path);
    
    // Get all nodes or focus on specific path
    let queryResult: QueryResult;
    if (input.focus) {
      const folder = queryEngine.findFolder(input.focus);
      const focusNodes = folder ? [] : queryEngine.findByName(input.focus);
      if (folder) {
        queryResult = folder;
      } else if (focusNodes.length > 0) {
        queryResult = queryEngine.findRelated(focusNodes[0].id, 2, 1000);
      } else {
        queryResult = { nodes: [], edges: [], truncated: false };
      }
    } else {
      queryResult = queryEngine.getProjectOverview(Math.max(80, Math.min(2000, Math.floor((input.max_tokens ?? 8000) / 25))));
    }

    const result = exporter.exportCBv2(
      queryResult,
      input.max_tokens,
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result),
        },
      ],
    };
  }

  private async handleSearchSymbols(args: unknown) {
    const input = SearchSymbolsSchema.parse(args);
    const queryEngine = await this.queryEngine(input.project_path);
    // Ask for extra rows, since docs and unresolved placeholders are filtered out.
    const nodes = queryEngine.findByName(input.query, (input.limit ?? 20) * 3)
      .filter((node) => node.type !== 'doc' && !node.fullName?.startsWith('unresolved:'))
      .slice(0, input.limit ?? 20);
    return answer(listSymbols(nodes, input.project_path));
  }

  private async handleFindCallers(args: unknown) {
    const input = FindCallersSchema.parse(args);
    const queryEngine = await this.queryEngine(input.project_path);
    const definitions = queryEngine.findDefinitions(input.symbol)
      .map((definition) => ({ definition, calls: queryEngine.getDirectCalls(definition.id, 'callers') }));
    if (definitions.length === 0) throw new Error(`Symbol not found: ${input.symbol}. Try search_symbols first.`);
    return answer(describeCalls(definitions, 'callers', input.project_path));
  }

  private async handleFindCallees(args: unknown) {
    const input = FindCalleesSchema.parse(args);
    const queryEngine = await this.queryEngine(input.project_path);
    const definitions = queryEngine.findDefinitions(input.symbol)
      .map((definition) => ({ definition, calls: queryEngine.getDirectCalls(definition.id, 'callees') }));
    if (definitions.length === 0) throw new Error(`Symbol not found: ${input.symbol}. Try search_symbols first.`);
    return answer(describeCalls(definitions, 'callees', input.project_path));
  }

  private async handleDetectCycles(args: unknown) {
    const input = DetectCyclesSchema.parse(args);
    const cycles = (await this.queryEngine(input.project_path)).findCycles();
    if (cycles.length === 0) return answer('No circular dependencies found.');
    const name = (node: GraphNode) => node.type === 'file' ? node.name : node.fullName || node.name;
    return answer(cycles.map((cycle, index) => `${index + 1}. ${cycle.map(name).join(', ')}`).join('\n'));
  }

  private async handleFindDeadExports(args: unknown) {
    const input = FindDeadExportsSchema.parse(args);
    const unused = (await this.queryEngine(input.project_path)).findDeadExports();
    return answer(listSymbols(unused, input.project_path));
  }

  private async handleAnalyzeImpact(args: unknown) {
    const input = AnalyzeImpactSchema.parse(args);
    const storage = await this.initStorage(input.project_path);

    const graph = this.getCachedGraph(input.project_path, storage);
    const queryEngine = new QueryEngine(graph, storage, input.project_path);
    
    // Find the symbol and analyze its impact
    const symbolNodes = queryEngine.findDefinitions(input.symbol);
    if (symbolNodes.length === 0) {
      throw new Error(`Symbol not found: ${input.symbol}`);
    }

    const tracer = new ImpactTracer(graph);
    const analysis = tracer.analyzeImpact(symbolNodes[0].id, {
      maxDepth: 5,
      includeIndirect: true,
    });

    if (!analysis) {
      throw new Error(`Failed to analyze impact for symbol: ${input.symbol}`);
    }

    return answer(describeImpact(analysis, input.project_path));
  }

  private async handleSemanticSearch(args: unknown) {
    const input = SemanticSearchSchema.parse(args);
    const storage = await this.initStorage(input.project_path);

    const graph = this.getCachedGraph(input.project_path, storage);
    const queryEngine = new QueryEngine(graph, storage, input.project_path);

    let results;

    if (input.hybrid) {
      // Try hybrid search
      try {
        const { ConfigManager } = await import('../config/index.js');
        const { createEmbeddingProvider, resolveApiKey } = await import('../embeddings/index.js');
        const { HybridSearchEngine } = await import('../retrieval/hybrid-search.js');

        const configManager = new ConfigManager(input.project_path);
        const config = configManager.getConfig();
        const embeddingsConfig = config.embeddings;

        if (embeddingsConfig?.enabled) {
          // Resolve API key
          if (embeddingsConfig.apiKey) {
            embeddingsConfig.apiKey = resolveApiKey(embeddingsConfig.apiKey);
          }

          // Create provider
          const provider = createEmbeddingProvider(embeddingsConfig as any);

          if (provider) {
            // Create hybrid search engine
            const hybridSearch = new HybridSearchEngine(
              storage,
              input.project_path,
              provider,
              embeddingsConfig.hybridSearch
            );

            // Perform semantic search
            results = await queryEngine.semanticSearch(
              input.query,
              input.limit,
              hybridSearch
            );
          } else {
            // Fall back to BM25
            results = queryEngine.findByName(input.query, input.limit);
          }
        } else {
          // Embeddings disabled, use BM25
          results = queryEngine.findByName(input.query, input.limit);
        }
      } catch (error) {
        logger.warn('Hybrid search failed, falling back to BM25', error);
        results = queryEngine.findByName(input.query, input.limit);
      }
    } else {
      // BM25 only
      results = queryEngine.findByName(input.query, input.limit);
    }

    return answer(listSymbols(results.filter((node: GraphNode) => !node.fullName?.startsWith('unresolved:')), input.project_path));
  }

  private async handleQueryPattern(args: unknown) {
    const input = z.object({
      project_path: z.string().default(() => process.cwd()),
      node_types: z.array(z.string()).optional(),
      has_edge_type: z.string().optional(),
      has_edge_direction: z.enum(['incoming', 'outgoing']).optional(),
      not_edge_type: z.string().optional(),
      not_edge_direction: z.enum(['incoming', 'outgoing']).optional(),
      min_importance: z.number().optional(),
      name_pattern: z.string().optional(),
      namespace: z.string().optional(),
      is_dead: z.boolean().optional(),
      is_bridge: z.boolean().optional(),
      limit: z.number().optional(),
    }).parse(args);

    const storage = await this.initStorage(input.project_path);
    const graph = this.getCachedGraph(input.project_path, storage);
    const engine = new PatternQueryEngine(graph);

    // Build the query from individual params
    const query: any = {
      description: 'MCP pattern query',
      nodeFilter: {
        types: input.node_types as any,
        namePattern: input.name_pattern ? new RegExp(input.name_pattern, 'i') : undefined,
        minImportance: input.min_importance,
        namespace: input.namespace,
      },
      edgePattern: input.has_edge_type ? {
        type: input.has_edge_type as any,
        direction: (input.has_edge_direction ?? 'incoming') as any,
      } : undefined,
      notPattern: input.not_edge_type ? {
        type: input.not_edge_type as any,
        direction: (input.not_edge_direction ?? 'incoming') as any,
      } : undefined,
      metadataFilter: {
        matches: {
          ...(input.is_dead !== undefined ? { isDead: input.is_dead } : {}),
          ...(input.is_bridge !== undefined ? { isBridge: input.is_bridge } : {}),
        },
      },
    };

    const results = engine.query(query);
    const limited = results.slice(0, input.limit ?? 20);

    return answer(`${results.length} matches${limited.length < results.length ? `, showing ${limited.length}` : ''}\n${listSymbols(limited.map((match) => match.node), input.project_path)}`);
  }

  private async handleCheckInvariants(args: unknown) {
    const input = z.object({ project_path: z.string().default(() => process.cwd()) }).parse(args);
    const storage = await this.initStorage(input.project_path);
    const graph = this.getCachedGraph(input.project_path, storage);
    const detector = new InvariantDetector(graph);
    const report = detector.checkInvariants();

    // Errors and warnings say what is wrong; the info level is mostly naming style, so only count it.
    const list = (title: string, violations: Violation[]) => violations.length === 0 ? []
      : [`${title} (${violations.length}):\n${violations.slice(0, 50).map((v) => `[${v.ruleId}] ${v.message}`).join('\n')}`];
    return answer([
      `Architecture score ${Math.round(report.healthScore)}/100`,
      ...list('Errors', report.errors),
      ...list('Warnings', report.warnings),
      ...(report.info.length > 0 ? [`Plus ${report.info.length} minor notes.`] : []),
    ].join('\n\n'));
  }

  private async handleAssembleContext(args: unknown) {
    const input = z.object({
      project_path: z.string().default(() => process.cwd()),
      task: z.string(),
      focus: z.array(z.string()).optional(),
      max_tokens: z.number().optional(),
      task_type: z.enum(['bug_fix', 'feature_add', 'refactor', 'understand', 'test']).optional(),
    }).parse(args);

    const storage = await this.initStorage(input.project_path);
    const graph = this.getCachedGraph(input.project_path, storage);
    const assembler = new ContextAssembler(graph);

    const context = await assembler.assemble({
      task: input.task,
      focus: input.focus,
      maxTokens: input.max_tokens ?? 8000,
      taskType: input.task_type,
    });

    // Whole files and the project itself say nothing about where to look.
    const ranked = context.nodes.filter((node) => node.type !== 'file' && node.type !== 'project').sort((a, b) => (context.scores.get(b.id) ?? 0) - (context.scores.get(a.id) ?? 0));
    const relations = describeRelations(ranked, context.edges);
    return answer(`Most relevant first (name:lines):\n${listSymbols(ranked, input.project_path)}${relations ? `\n\nCalls between them:\n${relations}` : ''}`);
  }

  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    logger.info('Code-Brain MCP server running on stdio');
  }
}

// Run server if this is the main module
if (import.meta.url === `file://${process.argv[1]}`) {
  const server = new CodeBrainMCPServer();
  server.run().catch((error) => {
    logger.error('MCP server error:', error);
    process.exit(1);
  });
}
