import fs from 'fs';
import os from 'os';
import path from 'path';
import { GraphBuilder } from '../src/graph/index';
import { Parser } from '../src/parser/index';
import { PythonBridge } from '../src/python/bridge';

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
