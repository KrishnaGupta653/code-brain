/**
 * Picks the code that matters for a task described in plain words.
 *
 * Every symbol is scored by the words it shares with the task: in its own name, its class,
 * its file and the comment that describes it. Rare words count for more than common ones. The best
 * matches then pull in the code they call and are called by.
 */

import fs from 'fs';
import { GraphModel } from '../graph/model.js';
import { GraphNode, GraphEdge } from '../types/models.js';

export interface ContextRequest {
  /** Natural language task description */
  task: string;

  /** Optional focus symbols/files (e.g., ["src/api/handler.ts", "UserService"]) */
  focus?: string[];

  /** Maximum tokens for assembled context */
  maxTokens: number;

  /** Task type hint (auto-detected if not provided) */
  taskType?: TaskType;
}

export interface AssembledContext {
  /** Selected nodes, most relevant first */
  nodes: GraphNode[];

  /** Edges connecting selected nodes */
  edges: GraphEdge[];

  /** Relevance scores for each selected node */
  scores: Map<string, number>;
}

type TaskType = 'bug_fix' | 'feature_add' | 'refactor' | 'understand' | 'test';

export const SYMBOL_TYPES = new Set(['function', 'method', 'class', 'interface', 'type', 'enum', 'variable', 'constant', 'route', 'test']);

const STOP_WORDS = new Set((
  'the a an and or but if in on at to for of with by from as is was are were be been being have has had do does did done will would should ' +
  'could may might must can this that these those i you he she it we they its their our my your not no so than then there here into out ' +
  'how what where when why which who whether work works working use used uses using code function method bug fix issue implement feature ' +
  'make makes need needs want please refactor improve understand explain show about after before all any some each'
).split(' '));

/** How much a match says, by where it is found */
const NAME = 1, OWNER = 0.6, DESCRIPTION = 0.6, FILE = 0.5, FOLDER = 0.25;
const MIN_RESULTS = 10, MAX_RESULTS = 30;

export class ContextAssembler {
  private symbols: GraphNode[];
  private root: string;

  constructor(private graph: GraphModel) {
    this.symbols = graph.getNodes().filter((node) => SYMBOL_TYPES.has(node.type) && node.location?.file);
    this.root = commonFolder(this.symbols);
  }

  async assemble(request: ContextRequest): Promise<AssembledContext> {
    const taskType = request.taskType ?? detectTaskType(request.task.toLowerCase());
    const scores = this.scoreByWords(request, taskType === 'test');
    this.addConnected(scores, taskType);

    const ranked = [...scores].sort((a, b) => b[1] - a[1]);
    const cutoff = (ranked[0]?.[1] ?? 0) * 0.25;
    const nodes: GraphNode[] = [];
    let tokens = 0;
    for (const [id, score] of ranked) {
      const node = this.graph.getNode(id)!;
      tokens += Math.ceil(((node.fullName ?? node.name).length + 10) / 4);
      if (nodes.length === MAX_RESULTS || (score < cutoff && nodes.length >= MIN_RESULTS) || tokens > request.maxTokens) break;
      nodes.push(node);
    }

    const selected = new Set(nodes.map((node) => node.id));
    return {
      nodes,
      edges: nodes.flatMap((node) => this.graph.getOutgoingEdges(node.id).filter((edge) => selected.has(edge.to))),
      scores: new Map(nodes.map((node) => [node.id, scores.get(node.id)!])),
    };
  }

  private scoreByWords(request: ContextRequest, wantsTests: boolean): Map<string, number> {
    const files = new Map<string, string[]>();
    const described = this.symbols.map((node) => ({ node, words: symbolWords(node, this.root, description(node, files)) }));

    const frequency = new Map<string, number>();
    for (const { words } of described) for (const word of words.keys()) frequency.set(word, (frequency.get(word) ?? 0) + 1);

    // Each task word also stands for longer and shorter forms: `auth` for `authorization`.
    const taskWords = [...new Set(wordsIn(request.task.replace(/[^\w$]+/g, ' '), true))];
    const terms = taskWords.map((word) => {
      const forms = new Map<string, number>(frequency.has(word) ? [[word, 1]] : []);
      if (word.length >= 4) {
        for (const other of frequency.keys()) {
          if (other !== word && other.length >= 4 && (other.startsWith(word) || word.startsWith(other))) forms.set(other, 0.6);
        }
      }
      const seen = Math.max(1, frequency.get(word) ?? Math.max(0, ...[...forms.keys()].map((form) => frequency.get(form)!)));
      return { forms, weight: Math.log(1 + this.symbols.length / seen) };
    }).filter((term) => term.forms.size > 0);
    const total = terms.reduce((sum, term) => sum + term.weight, 0);

    const written = new Set(request.task.match(/[A-Za-z_$][\w$]*/g)?.filter((word) => /[a-z][A-Z]|_|^[A-Z][a-z]+[A-Z]/.test(word)));
    const focus = (request.focus ?? []).map((item) => item.toLowerCase());

    const scores = new Map<string, number>();
    for (const { node, words } of described) {
      let score = 0;
      let matched = 0;
      let inName = 0;
      for (const { forms, weight } of terms) {
        let best = 0;
        for (const [form, closeness] of forms) best = Math.max(best, (words.get(form) ?? 0) * closeness);
        if (best === 0) continue;
        score += weight * best;
        matched += weight;
        if (best >= NAME * 0.6 && [...forms.keys()].some((form) => words.get(form) === NAME)) inName++;
      }
      // Matching more of the task, and more of the name, is worth more than one strong word.
      if (score > 0) score *= Math.sqrt(matched / total) * (0.6 + 0.4 * inName / wordsIn(node.name).length);
      if (written.has(node.name)) score += total + 1;
      if (focus.some((item) => node.name.toLowerCase() === item || node.fullName?.toLowerCase().includes(item))) score += total + 1;
      if (score === 0) continue;
      if (!wantsTests && isTest(node, this.root)) score *= 0.3;
      if (node.type === 'variable' || node.type === 'constant') score *= 0.7;
      scores.set(node.id, score);
    }
    return scores;
  }

  /** Code next to a good match is relevant too, less so when it is next to everything. */
  private addConnected(scores: Map<string, number>, taskType: TaskType): void {
    const best = [...scores].sort((a, b) => b[1] - a[1]).slice(0, 20);
    const callers = taskType !== 'feature_add' && taskType !== 'test';
    const gained = new Map<string, number>();
    const visit = (id: string, edges: GraphEdge[], score: number) => {
      const node = this.graph.getNode(id);
      if (!node || !SYMBOL_TYPES.has(node.type) || !node.location?.file) return;
      const share = score * 0.3 / Math.log2(1 + edges.length) * (taskType !== 'test' && isTest(node, this.root) ? 0.3 : 1);
      gained.set(id, Math.max(gained.get(id) ?? 0, share));
    };
    for (const [id, score] of best) {
      const outgoing = this.graph.getOutgoingEdges(id).filter((edge) => edge.type === 'CALLS' && edge.resolved);
      const incoming = this.graph.getIncomingEdges(id).filter((edge) => edge.resolved && (edge.type === 'TESTS' || (callers && edge.type === 'CALLS')));
      for (const edge of outgoing) visit(edge.to, outgoing, score);
      for (const edge of incoming) visit(edge.from, incoming, score);
    }
    for (const [id, share] of gained) scores.set(id, (scores.get(id) ?? 0) + share);
  }
}

function detectTaskType(task: string): TaskType {
  if (/\b(fix|bug|error|crash|fail|broken|issue)/.test(task)) return 'bug_fix';
  if (/\b(tests?|spec|coverage)\b/.test(task)) return 'test';
  if (/\b(add|create|implement|new|feature|support)\b/.test(task)) return 'feature_add';
  if (/\b(refactor|clean|improve|optimize|simplify|reorganize)\b/.test(task)) return 'refactor';
  return 'understand';
}

function isTest(node: GraphNode, root: string): boolean {
  return node.type === 'test' || node.metadata?.isTest === true || /\/(tests?|__tests__)\/|[._]test\.|\.spec\.|\/test_/.test(node.location!.file.slice(root.length));
}

function commonFolder(symbols: GraphNode[]): string {
  let folder = symbols[0]?.location?.file.split('/').slice(0, -1) ?? [];
  for (const { location } of symbols) {
    const parts = location!.file.split('/');
    const end = folder.findIndex((part, index) => part !== parts[index]);
    if (end >= 0) folder = folder.slice(0, end);
  }
  return folder.join('/');
}

/** The words describing a symbol, each with the weight of the best place it appears. */
function symbolWords(node: GraphNode, root: string, comment: string): Map<string, number> {
  const words = new Map<string, number>();
  const add = (text: string, weight: number) => {
    for (const word of wordsIn(text)) if ((words.get(word) ?? 0) < weight) words.set(word, weight);
  };
  const folders = node.location!.file.slice(root.length).split('/');
  const file = folders.pop()!.replace(/\.\w+$/, '');
  add(node.name, NAME);
  add(node.fullName?.split('#').slice(1).join('#') ?? '', OWNER);
  add(`${node.summary ?? ''} ${comment}`, DESCRIPTION);
  add(file, FILE);
  add(folders.join(' '), FOLDER);
  return words;
}

/** The start of the comment above a symbol, or of its Python docstring. */
function description(node: GraphNode, files: Map<string, string[]>): string {
  const { file, startLine } = node.location!;
  let lines = files.get(file);
  if (!lines) {
    try {
      lines = fs.readFileSync(file, 'utf8').split('\n');
    } catch {
      lines = []; // deleted since the project was indexed
    }
    files.set(file, lines);
  }
  if (file.endsWith('.py')) {
    const after = lines.slice(startLine, startLine + 8);
    const start = after.findIndex((line) => /^\s*(r?("""|''')|(def|class|return)\b)/.test(line));
    if (start >= 0 && /"""|'''/.test(after[start])) return after.slice(start, start + 3).join(' ').slice(0, 300);
  }
  let first = startLine - 1;
  while (first > 0 && /^\s*(\/\/|\/\*|\*|#(?!include|define|if|endif)|@\w)/.test(lines[first - 1] ?? '')) first--;
  return lines.slice(first, startLine - 1).join(' ').slice(0, 300);
}

/** `readSetCookies` -> read, set, cooki. Endings go, so that `parsed`, `parser` and `parse` are one word. */
function wordsIn(text: string, skipCommon = false): string[] {
  const words = text.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
  return words.filter((word) => !skipCommon || (word.length > 1 && !STOP_WORDS.has(word))).map(stem);
}

function stem(word: string): string {
  if (word.length <= 3) return word;
  const base = word.replace(/(ations?|ators?|ating|ated|ate|ings?|ers?|ed|es|s|e)$/, '').replace(/([^aeiouls])\1$/, '$1').replace(/y$/, 'i');
  return base.length >= 3 ? base : word;
}
