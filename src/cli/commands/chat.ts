/**
 * Chat Command
 * 
 * Natural language chat interface for querying the codebase
 * Sends the code a question is about to an AI model, with how it is connected
 */

import fs from 'fs';
import path from 'path';
import { ContextAssembler, SYMBOL_TYPES } from '../../retrieval/context-assembler.js';
import { GraphModel } from '../../graph/model.js';
import { ConfigManager } from '../../config/index.js';
import { SQLiteStorage } from '../../storage/index.js';
import { HybridSearchEngine } from '../../retrieval/hybrid-search.js';
import { QueryEngine } from '../../retrieval/query.js';
import { createEmbeddingProvider, resolveApiKey } from '../../embeddings/index.js';
import { EmbeddingConfig } from '../../embeddings/provider.js';
import { logger, getDbPath, hashFile } from '../../utils/index.js';
import { loadEnv, getChatProvider, getChatModel } from '../../utils/env.js';
import { GraphNode, GraphEdge } from '../../types/models.js';

export interface ChatCommandOptions {
  json?: boolean;
  provider?: 'anthropic' | 'openai' | 'ollama';
  model?: string;
}

export async function chatCommand(
  projectRoot: string,
  question: string,
  options: ChatCommandOptions = {}
): Promise<void> {
  try {
    // Load environment variables from .env file
    loadEnv(projectRoot);

    // 1. Load config + storage
    const config = new ConfigManager(projectRoot).getConfig();
    const dbPath = getDbPath(projectRoot);
    const storage = new SQLiteStorage(dbPath);
    const graph = storage.loadGraph(projectRoot);
    const project = storage.getProject(projectRoot);

    if (!project) {
      throw new Error('Project not indexed. Run "code-brain index" first.');
    }

    // 2. Build hybrid search if embeddings are available
    let embeddingProvider = null;
    if (config.embeddings?.enabled && config.embeddings.provider !== 'none') {
      const apiKey = resolveApiKey(config.embeddings.apiKey);
      const providerType = config.embeddings.provider || 'openai';
      const embeddingConfig: EmbeddingConfig = {
        enabled: config.embeddings.enabled,
        provider: providerType as 'openai' | 'anthropic' | 'local' | 'none',
        model: config.embeddings.model || 'text-embedding-3-small',
        dimensions: config.embeddings.dimensions || 1536,
        batchSize: config.embeddings.batchSize || 100,
        apiKey,
      };
      embeddingProvider = createEmbeddingProvider(embeddingConfig);
    }

    // 3. Find the code the question is about
    logger.info('Searching codebase...');
    const { nodes: contextNodes, edges: contextEdges } = embeddingProvider
      ? await searchByMeaning(new HybridSearchEngine(storage, projectRoot, embeddingProvider), new QueryEngine(graph, storage, projectRoot), graph, question)
      : await new ContextAssembler(graph).assemble({ task: question, maxTokens: 8000 });

    if (contextNodes.length === 0) {
      logger.warn('No relevant code found for your question');
      return;
    }

    // 4. Send that code to the model
    const provider = options.provider || getChatProvider();
    const model = options.model || getChatModel(provider);
    // About 15,000 tokens; local models usually have far less room.
    const { text, files } = codeContext(contextNodes, contextEdges, graph, projectRoot, provider === 'ollama' ? 12_000 : 60_000);

    const indexed = storage.getFileHashes(projectRoot);
    if (files.some((file) => indexed.get(file) !== hashFile(file))) {
      logger.warn('Some of this code changed since the last index. Run "code-brain update" for exact answers.');
    }
    logger.info(`Sending code from ${files.length} file(s) to ${provider} (${model})...\n`);

    let answer = '';
    for await (const piece of ask(provider, model, `${text}\n\nQUESTION: ${question}`)) {
      answer += piece;
      if (!options.json) process.stdout.write(piece);
    }
    if (!answer) throw new Error(`${model} returned no answer`);
    if (options.json) {
      console.log(JSON.stringify({ question, provider, model, answer, files: files.map((file) => path.relative(projectRoot, file)) }, null, 2));
    } else {
      process.stdout.write('\n\n');
    }

    storage.close();
  } catch (error) {
    logger.error('Chat failed', error);
    throw error;
  }
}

/** The closest matches by embedding, with the code around them. */
async function searchByMeaning(
  hybridEngine: HybridSearchEngine,
  queryEngine: QueryEngine,
  graph: GraphModel,
  question: string,
): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
  const searchResults = await hybridEngine.search(question, { limit: 20, includeNodes: true });

  const allNodes = new Set<string>();
  const allEdges = new Map<string, GraphEdge>();
  for (const result of searchResults.slice(0, 10)) {
    const subgraph = queryEngine.findRelated(result.nodeId, 2, 50);
    subgraph.nodes.forEach((n) => allNodes.add(n.id));
    subgraph.edges.forEach((e) => allEdges.set(e.id, e));
  }

  const nodes = Array.from(allNodes)
    .map((id) => graph.getNode(id))
    .filter((n): n is GraphNode => Boolean(n))
    .sort((a, b) => (b.importance || 0) - (a.importance || 0))
    .slice(0, 40); // cap at 40 nodes
  return { nodes, edges: Array.from(allEdges.values()) };
}

/** Each JSON message of a streamed reply. A message can be split over several network chunks. */
export async function* streamedJson(body: AsyncIterable<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of body) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      const json = line.replace(/^data: /, '').trim();
      if (json.startsWith('{')) yield JSON.parse(json);
    }
  }
  const last = pending.replace(/^data: /, '').trim();
  if (last.startsWith('{')) yield JSON.parse(last);
}

const SYSTEM_PROMPT = `You are a codebase expert. You are given source code from a project, with line numbers, and how its parts are connected. Answer the user's question using ONLY that. If something is not there, say so — do not invent code behavior. Be specific: reference exact file paths, function names, and line numbers.`;

/** Asks the model and yields its answer piece by piece. */
async function* ask(provider: string, model: string, message: string): AsyncGenerator<string> {
  let response: Response;
  if (provider === 'anthropic') {
    response = await post('https://api.anthropic.com/v1/messages', {
      'x-api-key': requireKey('ANTHROPIC_API_KEY'),
      'anthropic-version': '2023-06-01',
    }, {
      model,
      max_tokens: 16000,
      stream: true,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: message }],
    });
  } else if (provider === 'openai') {
    response = await post('https://api.openai.com/v1/chat/completions', {
      'Authorization': `Bearer ${requireKey('OPENAI_API_KEY')}`,
    }, {
      model,
      max_completion_tokens: 16000,
      stream: true,
      messages: [{ role: 'developer', content: SYSTEM_PROMPT }, { role: 'user', content: message }],
    });
  } else if (provider === 'ollama') {
    response = await post(`${process.env.OLLAMA_BASE_URL || 'http://localhost:11434'}/api/chat`, {}, {
      model,
      stream: true,
      options: { num_ctx: 8192 }, // Ollama's default is smaller and silently cuts the start of the message
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: message }],
    });
  } else {
    throw new Error(`Unknown provider: ${provider}`);
  }

  for await (const data of streamedJson(response.body!)) {
    if (data.error) throw new Error(`${provider} error: ${data.error.message ?? data.error}`);
    const text = data.delta?.text ?? data.choices?.[0]?.delta?.content ?? data.message?.content;
    if (typeof text === 'string') yield text;
  }
}

function requireKey(name: string): string {
  const key = process.env[name];
  if (!key) throw new Error(`${name} not set. Export it or add it to .env.`);
  return key;
}

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<Response> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}: ${await response.text()}`);
  return response;
}

const MAX_SYMBOL_LINES = 120;

/** The code of each symbol, most relevant first, until `maxChars` is used up; then how they connect. */
export function codeContext(nodes: GraphNode[], edges: GraphEdge[], graph: GraphModel, projectRoot: string, maxChars: number): { text: string; files: string[] } {
  const sources = new Map<string, string[]>();
  const sent = new Map<string, Array<[number, number]>>();
  const parts: string[] = [];
  let used = 0;

  for (const node of nodes) {
    if (!SYMBOL_TYPES.has(node.type) || !node.location?.file) continue;
    const { file, startLine } = node.location;
    const endLine = Math.min(node.location.endLine, startLine + MAX_SYMBOL_LINES - 1);
    // A method is already there when its class was sent.
    if (sent.get(file)?.some(([from, to]) => from <= startLine && endLine <= to)) continue;

    let lines = sources.get(file);
    if (!lines) {
      try {
        lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      } catch {
        lines = []; // deleted since the project was indexed
      }
      sources.set(file, lines);
    }
    const code = lines.slice(startLine - 1, endLine).map((line, index) => `${startLine + index}: ${line}`);
    if (code.length === 0) continue;
    if (endLine < node.location.endLine) code.push(`... cut, continues to line ${node.location.endLine}`);

    const part = `--- ${path.relative(projectRoot, file)} (${node.type} ${node.name})\n${code.join('\n')}`;
    if (used + part.length > maxChars) continue; // a smaller one may still fit
    used += part.length;
    parts.push(part);
    sent.set(file, [...(sent.get(file) ?? []), [startLine, endLine]]);
  }

  const name = (id: string) => graph.getNode(id)?.name ?? id;
  const links = edges.slice(0, 60).map((edge) => `${name(edge.from)} ${edge.type} ${name(edge.to)}`);
  return {
    text: `CODE:\n${parts.join('\n\n')}\n\nCONNECTIONS:\n${links.join('\n')}`,
    files: [...sent.keys()],
  };
}
