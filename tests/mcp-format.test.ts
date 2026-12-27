import fs from 'fs';
import os from 'os';
import path from 'path';
import { GraphBuilder } from '../src/graph/index';
import { ImpactTracer } from '../src/retrieval/impact-tracer';
import { QueryEngine } from '../src/retrieval/query';
import { describeCalls, describeImpact, listSymbols } from '../src/mcp/format';

describe('MCP answers', () => {
  let dir: string;
  let engine: QueryEngine;
  let impactOf: (symbol: string) => string;

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-mcp-')));
    fs.writeFileSync(path.join(dir, 'store.ts'), 'export class Store {\n  save() { return this.check(); }\n  check() { return 1; }\n}\n');
    fs.writeFileSync(path.join(dir, 'app.ts'), "import { Store } from './store';\nexport function run(store: Store) {\n  store.save();\n  store.save();\n}\nexport function main(store: Store) { run(store); store.save(); }\n");
    const graph = await new GraphBuilder().buildFromRepository(dir);
    engine = new QueryEngine(graph);
    impactOf = (symbol) => describeImpact(new ImpactTracer(graph).analyzeImpact(engine.findDefinitions(symbol)[0].id)!, dir);
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = (symbol: string, direction: 'callers' | 'callees') => describeCalls(
    engine.findDefinitions(symbol).map((definition) => ({ definition, calls: engine.getDirectCalls(definition.id, direction) })), direction, dir);

  it('lists callers once per file with the lines of each call', () => {
    expect(calls('save', 'callers')).toBe('method Store.save  store.ts:2-2\nCalled by 2 (name:line of call):\napp.ts  main:6  run:3,4');
  });

  it('says where callees are defined, and says so when there are none', () => {
    expect(calls('Store.save', 'callees')).toBe('method Store.save  store.ts:2-2\nCalls 1:\nstore.ts  Store.check:3-3');
    expect(calls('main', 'callers')).toContain('No callers found.');
  });

  it('separates direct from indirect impact', () => {
    const text = impactOf('Store.check');
    expect(text).toMatch(/Uses it directly \(1\):\nstore\.ts {2}Store\.save/);
    expect(text).toMatch(/Affected through those \(\d+\):[\s\S]*app\.ts[\s\S]*run/);
  });

  it('says how many results were left out', () => {
    const nodes = engine.findDefinitions('run').concat(engine.findDefinitions('main'));
    expect(listSymbols(nodes, dir, 1)).toBe('app.ts  run:2-5\n(1 more not shown)');
    expect(listSymbols([], dir)).toBe('None found.');
  });
});
