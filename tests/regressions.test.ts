import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { GraphBuilder } from '../src/graph/index';
import { Parser } from '../src/parser/index';
import { GitIntegration } from '../src/git/index';
import { PythonBridge } from '../src/python/bridge';
import { scanSourceFiles } from '../src/utils/index';

describe('Regressions', () => {
  let dir: string;
  const write = (name: string, content: string): string => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-latest-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(['false', 'no-such-python'])('survives a Python that cannot run analytics (%s)', async (python) => {
    // Large enough to overflow the pipe buffer, which is what triggers EPIPE.
    const nodes = Array.from({ length: 5000 }, (_, i) => ({ id: `node-${i}`, type: 'function', name: `fn${i}` }));
    const result = await PythonBridge.runAnalytics({ nodes, edges: [] }, python);
    expect(result.importance).toBeInstanceOf(Map);
    await PythonBridge.shutdown();
  });

  it('stores string node types for Haskell data constructors', () => {
    const file = write('User.hs', 'module User where\n\ndata User = User { name :: String }\n');
    for (const symbol of Parser.parseFile(file).symbols) {
      expect(typeof symbol.type).toBe('string');
    }
  });

  it('indexes data files without symbols and falls back when a grammar is missing', () => {
    expect(Parser.parseFile(write('data.json', '{"a": {"b": 1}}')).symbols).toEqual([]);
    expect(Parser.parseFile(write('style.css', '.a { color: red }')).symbols).toEqual([]);
    const swift = Parser.parseFile(write('App.swift', 'func greet() {}\n'));
    expect(swift.symbols.map((symbol) => symbol.name)).toContain('greet');
  });

  it('resolves this.method() and Class.method() to the right definition', async () => {
    write('src/helper.ts', 'export function run() {}\nexport class Other { static run() {} }');
    write('src/app.tsx', `
      import { run, Other } from './helper';
      export class App {
        constructor() { this.run(); }
        run() { run(); Other.run(); return <Panel />; }
      }
      function Panel() { return null; }
    `);
    const graph = await new GraphBuilder().buildFromRepository(dir);
    const name = (id: string) => graph.getNode(id)?.fullName;
    const calls = graph.getEdges().filter((edge) => edge.type === 'CALLS').map((edge) => `${name(edge.from)} -> ${name(edge.to)}`);
    expect(calls.sort()).toEqual([
      'src/app.tsx#App -> src/app.tsx#App.run',
      'src/app.tsx#App.run -> src/app.tsx#Panel',
      'src/app.tsx#App.run -> src/helper.ts#Other.run',
      'src/app.tsx#App.run -> src/helper.ts#run',
    ]);
  });

  it('tracks lazy import() calls', () => {
    const parsed = Parser.parseFile(write('lazy.ts', "export const load = async () => (await import('./other.js')).run();"));
    expect(parsed.imports.map((entry) => entry.module)).toEqual(['./other.js']);
  });

  it('reports git churn for absolute paths, including below the git root', async () => {
    const file = write('pkg/src/a.ts', 'export const a = 1;');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir });
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'one');
    const stats = await new GitIntegration(path.join(dir, 'pkg')).getFileStats([file]);
    expect(stats.get(file)?.changeCount).toBe(1);
  });

  it('honours directory globs and skips secrets, lockfiles, binaries and huge files', () => {
    ['src/a.ts', 'src/deep/b.ts', 'lib/c.ts', '.env', '.env.local', '.env.example', 'server.pem', 'id_rsa', 'package-lock.json']
      .forEach((name) => write(name, ''));
    fs.writeFileSync(path.join(dir, 'data.db'), Buffer.from([83, 81, 76, 0, 1, 2]));
    fs.writeFileSync(path.join(dir, 'bundle.js'), 'x'.repeat(3 * 1024 * 1024));
    const scan = (include: string[], exclude: string[]) =>
      scanSourceFiles(dir, include, exclude).map((file) => path.relative(dir, file)).sort();
    expect(scan(['src/**'], [])).toEqual(['src/a.ts', 'src/deep/b.ts']);
    expect(scan(['**'], ['src/**'])).toEqual(['.env.example', 'lib/c.ts']);
    expect(scan(['**'], [])).toEqual(['.env.example', 'lib/c.ts', 'src/a.ts', 'src/deep/b.ts']);
  });

  it('only reports unused, unexported code as dead', async () => {
    write('src/app.ts', `
      export function exported() { return used(); }
      function used() { return 1; }
      function unused() { return 2; }
      console.log(exported());
    `);
    const graph = await new GraphBuilder().buildFromRepository(dir);
    const dead = graph.getNodes().filter((node) => node.metadata?.isDead).map((node) => node.name);
    expect(dead).toEqual(['unused']);
  });
});
