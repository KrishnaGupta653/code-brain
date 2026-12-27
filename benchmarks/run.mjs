#!/usr/bin/env node
/**
 * Measures how much an assistant has to read to answer common questions, with and
 * without code-brain, and how accurate the call graph is.
 *
 *   npm run build && npm run benchmark -- /path/to/project [more projects]
 *
 * Projects must already be indexed. Only reads; results go to stdout as Markdown.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { SQLiteStorage } from '../dist/storage/index.js';
import { QueryEngine } from '../dist/retrieval/query.js';
import { ExportEngine } from '../dist/retrieval/export.js';
import { ImpactTracer } from '../dist/retrieval/impact-tracer.js';
import { describeCalls, describeImpact } from '../dist/mcp/format.js';
import { getDbPath, normalizeProjectRoot } from '../dist/utils/index.js';

const SAMPLE = 100;

/**
 * Approximates a BPE tokenizer: every punctuation mark is a token, words are split about
 * every six characters. Counting characters instead would flatter JSON, which is mostly
 * punctuation, and code-brain's exports are JSON.
 */
function tokens(text) {
  let count = 0;
  for (const [match] of text.matchAll(/[A-Za-z]+|\d+|[^\sA-Za-z\d]/g)) count += /[A-Za-z]/.test(match) ? Math.ceil(match.length / 6) : Math.ceil(match.length / 3);
  return count;
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const percent = (part, whole) => (whole ? `${((part / whole) * 100).toFixed(0)}%` : 'n/a');

function load(root) {
  const storage = new SQLiteStorage(getDbPath(root));
  const graph = storage.loadGraph(root);
  const project = storage.getProject(root);
  return { graph, project, engine: new QueryEngine(graph, storage, root), storage };
}

function measureReading(root) {
  const { graph, project, engine, storage } = load(root);
  const codeFiles = graph.getNodes().filter((n) => n.type === 'file' && !['markdown', 'json', 'yaml', 'css', 'html', 'unknown', 'text'].includes(n.metadata?.language));
  const sources = new Map(codeFiles.map((n) => [n.location.file, fs.readFileSync(n.location.file, 'utf-8')]));
  const fileTokens = new Map([...sources].map(([file, text]) => [file, tokens(text)]));

  // Evenly spaced through a sorted list: repeatable, and not biased towards popular functions.
  const candidates = graph.getNodes()
    .filter((n) => ['function', 'method'].includes(n.type) && sources.has(n.location?.file) && engine.getDirectCalls(n.id, 'callers').length > 0)
    .sort((a, b) => a.id.localeCompare(b.id));
  const step = Math.max(1, Math.floor(candidates.length / SAMPLE));
  const sample = candidates.filter((_, i) => i % step === 0).slice(0, SAMPLE);

  const rows = sample.map((node) => {
    const name = new RegExp(`(?<![\\w$])${escape(node.name)}(?![\\w$])`);
    const hits = [];
    const hitFiles = new Set();
    for (const [file, text] of sources) {
      if (!text.includes(node.name)) continue;
      text.split('\n').forEach((line, i) => {
        if (!name.test(line)) return;
        hits.push(`${path.relative(root, file)}:${i + 1}:${line.trim()}`);
        hitFiles.add(file);
      });
    }
    const answer = describeCalls(engine.findDefinitions(node.name).map((definition) => ({ definition, calls: engine.getDirectCalls(definition.id, 'callers') })), 'callers', root);
    const impact = new ImpactTracer(graph).analyzeImpact(node.id, { maxDepth: 5, includeIndirect: true });
    return {
      grep: tokens(hits.join('\n')),
      files: [...hitFiles].reduce((sum, file) => sum + fileTokens.get(file), 0),
      callers: tokens(answer),
      impact: tokens(describeImpact(impact, root)),
      impactFiles: [...impact.affectedFiles].reduce((sum, file) => sum + (fileTokens.get(file) ?? 0), 0),
    };
  });

  const overview = JSON.stringify(new ExportEngine(graph, project, root).exportForAI(engine.getProjectOverview(320), undefined, undefined, 8000));
  storage.close();
  const pick = (key) => median(rows.map((row) => row[key]));
  return {
    name: path.basename(root), files: codeFiles.length, sampled: rows.length,
    all: [...fileTokens.values()].reduce((a, b) => a + b, 0),
    callers: pick('callers'), grep: pick('grep'), readFiles: pick('files'), impact: pick('impact'), impactFiles: pick('impactFiles'),
    overview: tokens(overview),
    beatsGrep: rows.filter((row) => row.callers < row.grep).length,
  };
}

/** Compares call edges with what the TypeScript compiler resolves for the same files. */
function measureAccuracy(root) {
  const { graph, storage } = load(root);
  const byPosition = new Map();
  for (const n of graph.getNodes()) {
    if (['function', 'method', 'class'].includes(n.type) && n.location) byPosition.set(`${n.location.file}:${n.name}`, [...(byPosition.get(`${n.location.file}:${n.name}`) ?? []), n]);
  }
  const files = graph.getNodes().filter((n) => n.type === 'file' && /\.tsx?$/.test(n.name) && !n.name.endsWith('.d.ts')).map((n) => n.location.file);
  if (files.length === 0) { storage.close(); return null; }

  const program = ts.createProgram(files, {
    allowJs: false, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, esModuleInterop: true,
  });
  const checker = program.getTypeChecker();
  const nodeFor = (declaration) => {
    if (!declaration) return undefined;
    // `const f = () => {}` is indexed as f, and a constructor as its class.
    const target = ts.isConstructorDeclaration(declaration) || ts.isArrowFunction(declaration) || ts.isFunctionExpression(declaration) ? declaration.parent : declaration;
    if (![ts.isVariableDeclaration, ts.isFunctionDeclaration, ts.isMethodDeclaration, ts.isClassDeclaration, ts.isAccessor].some((is) => is(target))) return undefined;
    const source = target.getSourceFile();
    const name = target.name && (ts.isStringLiteralLike(target.name) ? target.name.text : target.name.getText(source));
    const line = source.getLineAndCharacterOfPosition(target.getStart(source)).line + 1;
    return (byPosition.get(`${source.fileName}:${name}`) ?? []).find((n) => n.location.startLine <= line && n.location.endLine >= line);
  };
  const enclosing = (node) => {
    for (let current = node.parent; current; current = current.parent) {
      const found = (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current) || ts.isAccessor(current) || ts.isConstructorDeclaration(current) || ts.isPropertyDeclaration(current) || ts.isVariableDeclaration(current))
        && nodeFor(ts.isPropertyDeclaration(current) ? current.parent : current);
      if (found) return found;
    }
    return undefined;
  };

  const truth = new Set();
  for (const file of files) {
    const source = program.getSourceFile(file);
    const visit = (node) => {
      let callee = ts.isCallExpression(node) || ts.isNewExpression(node) ? node.expression
        : ts.isTaggedTemplateExpression(node) ? node.tag
        : ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node) ? node.tagName : undefined;
      // `compile.call(this, schema)` is a call to compile, unless `call` is a method of the project's own.
      if (callee && ts.isPropertyAccessExpression(callee) && ['call', 'apply'].includes(callee.name.text)
        && !(checker.getSymbolAtLocation(callee.name)?.declarations ?? []).some(nodeFor)) callee = callee.expression;
      if (callee) {
        let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        // The signature sees through destructured lazy imports; the symbol covers classes without a constructor.
        const target = symbol?.declarations?.map(nodeFor).find(Boolean) ?? nodeFor(checker.getResolvedSignature(node)?.declaration);
        const from = target && enclosing(node);
        if (from) truth.add(`${from.id}>${target.id}`);
      }
      ts.forEachChild(node, visit);
    };
    if (source) visit(source);
  }

  const inScope = new Set(files);
  const isCallable = (id) => { const n = graph.getNode(id); return n && inScope.has(n.location?.file) && ['function', 'method', 'class'].includes(n.type); };
  const found = new Set(graph.getEdges().filter((e) => ['CALLS', 'TESTS'].includes(e.type) && isCallable(e.from) && isCallable(e.to)).map((e) => `${e.from}>${e.to}`));
  const correct = [...found].filter((pair) => truth.has(pair)).length;
  if (process.env.SHOW_ERRORS) {
    const show = (pair) => pair.split('>').map((id) => graph.getNode(id).fullName).join('  ->  ');
    console.error('WRONG\n' + [...found].filter((p) => !truth.has(p)).slice(0, 25).map(show).join('\n'));
    console.error('MISSED\n' + [...truth].filter((p) => !found.has(p)).slice(0, 25).map(show).join('\n'));
  }
  storage.close();
  return { name: path.basename(root), truth: truth.size, found: found.size, correct };
}

const roots = process.argv.slice(2).map((dir) => normalizeProjectRoot(dir));
if (roots.length === 0) {
  console.error('Usage: npm run benchmark -- /path/to/indexed/project [...]');
  process.exit(1);
}
const n = (value) => value.toLocaleString('en-US');
const reading = roots.map(measureReading);
console.log(`\n### Tokens needed to answer a question (median of ${SAMPLE} functions per project)\n`);
console.log('| Project | Question | code-brain | Search results | Reading the matching files |\n|---|---|---|---|---|');
for (const r of reading) {
  console.log(`| ${r.name} (${r.files} files) | Who calls this function? | ${n(r.callers)} | ${n(r.grep)} | ${n(r.readFiles)} |`);
  console.log(`| | What does changing it affect? | ${n(r.impact)} | – | ${n(r.impactFiles)} |`);
  console.log(`| | Overview of the project | ${n(r.overview)} | – | ${n(r.all)} (all of it) |`);
}
for (const r of reading) console.error(`${r.name}: smaller than search results for ${r.beatsGrep} of ${r.sampled}`);
const accuracy = roots.map(measureAccuracy).filter(Boolean);
if (accuracy.length > 0) {
  console.log('\n### Call graph compared with the TypeScript compiler\n');
  console.log('| Project | Calls the compiler resolves | Found by code-brain | Correct | Found of all |\n|---|---|---|---|---|');
  for (const a of accuracy) console.log(`| ${a.name} | ${n(a.truth)} | ${n(a.found)} | ${percent(a.correct, a.found)} | ${percent(a.correct, a.truth)} |`);
}
