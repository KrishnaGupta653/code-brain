import fs from 'fs';
import os from 'os';
import path from 'path';
import { GraphBuilder, GraphModel } from '../src/graph/index';
import { ExportEngine } from '../src/retrieval/export';
import { QueryEngine } from '../src/retrieval/query';
import { Parser } from '../src/parser/index';

/** Every language should produce a connected map: calls between symbols and links between files. */
describe('Cross-file links by language', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-lang-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const build = async (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    return new GraphBuilder().buildFromRepository(dir, ['**'], []);
  };
  const links = (graph: GraphModel, type: string) => graph.getEdges()
    .filter((edge) => edge.type === type)
    .map((edge) => [edge.from, edge.to].map((id) => {
      const node = graph.getNode(id)!;
      return node.type === 'file' || node.type === 'module' ? node.name : node.fullName;
    }).join(' -> '));

  const cases: Array<[string, Record<string, string>, string[], string[]]> = [
    ['Python', {
      'app/main.py': 'from .store import Store\nfrom . import util\nimport os\n\n@route\ndef handler():\n    s = Store()\n    util.log()\n    os.log()\n    return s.save_all()\n',
      'app/store.py': 'class Base:\n    def close_all(self):\n        pass\n\nclass Store(Base):\n    @property\n    def path(self):\n        return self.save_all()\n    def save_all(self):\n        super().close_all()\n',
      'app/util.py': 'def log():\n    pass\n',
    }, [
      'app/main.py#handler -> app/store.py#Store',
      'app/main.py#handler -> app/store.py#Store.save_all',
      'app/main.py#handler -> app/util.py#log',
      'app/store.py#Store.path -> app/store.py#Store.save_all',
      'app/store.py#Store.save_all -> app/store.py#Base.close_all',
    ], ['app/main.py -> app/store.py', 'app/main.py -> app/util.py']],
    ['Go', {
      'go.mod': 'module example.com/shop\n',
      'main.go': 'package main\n\nimport (\n\t"fmt"\n\t"example.com/shop/cart"\n)\n\nfunc main() {\n\tfmt.Total()\n\tcart.Total()\n}\n',
      'cart/cart.go': 'package cart\n\ntype Cart struct{}\n\nfunc Total() int { return helper() }\n\nfunc (c *Cart) Sum() int { return c.each() }\n\nfunc (c *Cart) each() int { return 0 }\n',
      'cart/helper.go': 'package cart\n\nfunc helper() int { return 1 }\n',
    }, [
      'cart/cart.go#Cart.Sum -> cart/cart.go#Cart.each',
      'cart/cart.go#Total -> cart/helper.go#helper',
      'main.go#main -> cart/cart.go#Total',
    ], ['main.go -> cart/cart.go']],
    ['Java', {
      'src/com/acme/App.java': 'package com.acme;\n\nimport com.acme.db.Repo;\nimport java.util.List;\n\npublic class App {\n  void start() {\n    prepare();\n    new Repo().loadAll();\n  }\n  void prepare() {}\n}\n',
      'src/com/acme/db/Repo.java': 'package com.acme.db;\n\npublic class Repo {\n  public void loadAll() {}\n}\n',
    }, [
      'src/com/acme/App.java#App.start -> src/com/acme/App.java#App.prepare',
      'src/com/acme/App.java#App.start -> src/com/acme/db/Repo.java#Repo',
      'src/com/acme/App.java#App.start -> src/com/acme/db/Repo.java#Repo.loadAll',
    ], ['src/com/acme/App.java -> src/com/acme/db/Repo.java']],
    ['Rust', {
      'Cargo.toml': '[package]\nname = "shop"\n',
      'src/main.rs': 'mod store;\nuse crate::store::Store;\n\nfn main() {\n    let s = Store::create();\n    s.flush_all();\n}\n',
      'src/store.rs': 'pub struct Store;\n\nimpl Store {\n    pub fn create() -> Store { Store }\n    pub fn flush_all(&self) { self.sync() }\n    fn sync(&self) {}\n}\n',
    }, [
      'src/main.rs#main -> src/store.rs#Store.create',
      'src/main.rs#main -> src/store.rs#Store.flush_all',
      'src/store.rs#Store.flush_all -> src/store.rs#Store.sync',
    ], ['src/main.rs -> src/store.rs']],
    ['C', {
      'main.c': '#include "util.h"\n#include <stdio.h>\n\nint main(void) {\n  return add(1, 2);\n}\n',
      'util.h': 'int add(int a, int b);\n',
      'util.c': '#include "util.h"\n\nint add(int a, int b) {\n  return a + b;\n}\n',
    }, ['main.c#main -> util.c#add'], ['main.c -> util.h', 'util.c -> util.h']],
    ['Ruby', {
      'lib/app.rb': "require_relative 'store'\n\nclass App\n  def run_all\n    Store.new.persist\n    finish\n  end\n\n  def finish\n  end\nend\n",
      'lib/store.rb': 'class Store\n  def persist\n  end\nend\n',
    }, [
      'lib/app.rb#App.run_all -> lib/app.rb#App.finish',
      'lib/app.rb#App.run_all -> lib/store.rb#Store',
      'lib/app.rb#App.run_all -> lib/store.rb#Store.persist',
    ], ['lib/app.rb -> lib/store.rb']],
    ['PHP', {
      'src/App.php': '<?php\nnamespace Acme;\nuse Acme\\Db\\Repo;\n\nclass App {\n  function start() {\n    $this->prepare();\n    Repo::loadAll();\n  }\n  function prepare() {}\n}\n',
      'src/Db/Repo.php': '<?php\nnamespace Acme\\Db;\n\nclass Repo {\n  static function loadAll() {}\n}\n',
    }, [
      'src/App.php#App.start -> src/App.php#App.prepare',
      'src/App.php#App.start -> src/Db/Repo.php#Repo.loadAll',
    ], ['src/App.php -> src/Db/Repo.php']],
    ['C#', {
      'App.cs': 'using System;\n\nclass App {\n  void Start() {\n    Prepare();\n    new Repo().LoadAll();\n  }\n  void Prepare() {}\n}\n',
      'Repo.cs': 'public class Repo {\n  public void LoadAll() {}\n}\n',
    }, ['App.cs#App.Start -> App.cs#App.Prepare', 'App.cs#App.Start -> Repo.cs#Repo', 'App.cs#App.Start -> Repo.cs#Repo.LoadAll'], []],
  ];

  it.each(cases)('%s', async (_language, files, calls, imports) => {
    const graph = await build(files);
    expect(links(graph, 'CALLS').sort()).toEqual(calls);
    const fileNames = new Set(graph.getNodes().filter((node) => node.type === 'file').map((node) => node.name));
    expect([...new Set(links(graph, 'IMPORTS'))].filter((link) => fileNames.has(link.split(' -> ')[1])).sort()).toEqual(imports);
  });

  it('follows renamed base classes and delegation, and ignores built-ins', async () => {
    const graph = await build({
      'core.ts': 'export default class Core {\n  addAll() {}\n  find() {}\n  parse() {}\n  toLowerCase() {}\n}\n',
      'main.ts': "import Base from './core';\nexport class Main extends Base {\n  core = new Base();\n  start(text: string) { this.addAll(); JSON.parse(text); text.toLowerCase(); }\n  find() { return this.core.find(); }\n}\n",
    });
    const calls = links(graph, 'CALLS');
    expect(calls).toContain('main.ts#Main.start -> core.ts#Core.addAll');
    expect(calls.filter((call) => /parse|toLowerCase|Main.find$/.test(call.split(' -> ')[1]))).toEqual([]);
  });

  it('uses written types to find the right method', async () => {
    const graph = await build({
      'types.ts': 'export interface Cxt { gen: Gen }\nexport class Gen { add() {} close() {} }\nexport class Other { add() {} close() {} }\nexport function make(): Gen { return new Gen(); }\n',
      'use.ts': "import { Cxt, Gen, make } from './types';\nexport class Job {\n  constructor(private gen: Gen) {}\n  viaField() { this.gen.add(); }\n}\nexport function viaParam(cxt: Cxt) { cxt.gen.close(); }\nexport function viaDestructuring({ gen }: Cxt) { gen.add(); }\nexport function viaReturn() { const g = make(); g.close(); }\nexport function notOurs(list: string[], add: () => void) { list.add(); add(); }\n",
      'srv/a.go': 'package srv\n\ntype Header map[string]string\n\nfunc (h Header) Set(k string) {}\n\ntype Request struct{ Header Header }\n\nfunc NewRequest() (*Request, error) { return nil, nil }\n\ntype Wrapped struct{ *Request }\n\nfunc (r *Request) Close() {}\n',
      'srv/b.go': 'package srv\n\ntype Cache struct{}\n\nfunc (c *Cache) Set(k string) {}\n\nfunc handle(r *Request, w Wrapped) {\n\tr.Header.Set("a")\n\tw.Close()\n\tq, _ := NewRequest()\n\tq.Close()\n}\n',
      'py/s.py': 'class Conn:\n    def send(self):\n        pass\n\nclass Fake:\n    def send(self):\n        pass\n\nclass Client:\n    def __init__(self, conn: Conn):\n        self.conn = None\n        self.conn = conn\n    def go(self):\n        self.conn.send()\n',
    });
    const calls = links(graph, 'CALLS');
    for (const expected of [
      'use.ts#Job.viaField -> types.ts#Gen.add', 'use.ts#viaParam -> types.ts#Gen.close', 'use.ts#viaDestructuring -> types.ts#Gen.add',
      'use.ts#viaReturn -> types.ts#Gen.close', 'srv/b.go#handle -> srv/a.go#Header.Set', 'srv/b.go#handle -> srv/a.go#Request.Close',
      'py/s.py#Client.go -> py/s.py#Conn.send',
    ]) expect(calls).toContain(expected);
    expect(calls.filter((call) => /Other|Fake|Cache|^use.ts#notOurs/.test(call))).toEqual([]);
  });

  it('finds template tags, namespace functions and super()', async () => {
    const graph = await build({
      'lib.ts': 'export function sql(parts: TemplateStringsArray) { return parts; }\nexport namespace util {\n  export const clean = (x: string) => trim(x);\n  export function trim(x: string) { return x; }\n}\nexport class Base { constructor() {} }\n',
      'app.ts': "import { sql, util, Base } from './lib';\nexport function query() { return sql`select 1`; }\nexport function tidy() { return util.clean('a'); }\nexport class App extends Base { constructor() { super(); } }\n",
    });
    expect(links(graph, 'CALLS').sort()).toEqual([
      'app.ts#App -> lib.ts#Base', 'app.ts#query -> lib.ts#sql', 'app.ts#tidy -> lib.ts#util.clean', 'lib.ts#util.clean -> lib.ts#util.trim',
    ]);
  });

  it('treats fn.call() and fn.apply() as calls to fn', async () => {
    const graph = await build({
      'a.ts': 'function compile(this: unknown, x: number) { return x; }\nexport class Ajv { add() { return compile.call(this, 1); } }\nexport function all(xs: number[]) { return compile.apply(null, [xs[0]]); }\n',
    });
    expect(links(graph, 'CALLS').sort()).toEqual(['a.ts#Ajv.add -> a.ts#compile', 'a.ts#all -> a.ts#compile']);
  });

  it('leaves ambiguous calls unresolved instead of guessing', async () => {
    const graph = await build({
      'a.py': 'class A:\n    def render(self):\n        pass\n',
      'b.py': 'class B:\n    def render(self):\n        pass\n',
      'sub/c.py': 'def go(x):\n    x.render()\n',
    });
    expect(links(graph, 'CALLS')).toEqual([]);
  });

  it('parses files over 32 KB and files with syntax errors', async () => {
    const big = `${'# padding line\n'.repeat(3000)}def big():\n    pass\n`;
    fs.writeFileSync(path.join(dir, 'big.py'), big);
    fs.writeFileSync(path.join(dir, 'broken.py'), 'def fine():\n    pass\n\ndef broken(:\n');
    expect(Parser.parseFile(path.join(dir, 'big.py')).symbols.map((symbol) => symbol.name)).toEqual(['big']);
    expect(Parser.parseFile(path.join(dir, 'broken.py')).symbols.map((symbol) => symbol.name)).toContain('fine');
  });

  it('fits AI exports in the token budget with functions and the calls between them', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) {
      files[`pkg/mod${i}.py`] = `from .mod${(i + 1) % 40} import work${(i + 1) % 40}\n\ndef work${i}():\n    work${(i + 1) % 40}()\n`;
    }
    const graph = await build(files);
    const project = { name: 'x', root: dir, language: 'python', fileCount: 40, symbolCount: 40, edgeCount: 1, createdAt: 0, updatedAt: 0 };
    const bundle = new ExportEngine(graph, project, dir).exportForAI(new QueryEngine(graph).getProjectOverview(), undefined, undefined, 2000);
    const json = JSON.stringify(bundle);
    expect(json.length / 4).toBeLessThanOrEqual(2000);
    expect(json).not.toContain(`${dir}/pkg`);
    expect(bundle.nodes.some((node) => node.type === 'function')).toBe(true);
    expect(bundle.edges.some((edge) => edge.type === 'CALLS')).toBe(true);
  });

  describe('visibility in Rust, Java and C#', () => {
    const method = (graph: GraphModel, name: string) => graph.getNodes().find((node) => node.name === name && node.type === 'method')!;
    const dead = (graph: GraphModel) => graph.getNodes().filter((node) => node.metadata?.isDead).map((node) => node.name).sort();
    const entryPoints = (graph: GraphModel) => graph.getEdgesByType('ENTRY_POINT').map((edge) => graph.getNode(edge.to)!)
      .filter((node) => node.type !== 'file').map((node) => node.fullName);

    // Each library calls something, so methods without callers are candidates for dead code.
    const libraries: Array<[string, string, string]> = [
      ['Rust', 'src/lib.rs', 'pub struct Queue;\n\nimpl Queue {\n    pub fn open_one(&self) { helper() }\n    fn hidden_one(&self) { helper() }\n}\n\nimpl Drop for Queue {\n    fn drop(&mut self) { helper() }\n}\n\nfn helper() {}\n'],
      ['Java', 'src/Queue.java', 'package acme;\n\npublic class Queue {\n  public void open_one() { helper(); }\n  private void hidden_one() { helper(); }\n  private void helper() {}\n}\n\npublic interface Port {\n  void drop();\n}\n'],
      ['C#', 'Queue.cs', 'namespace Acme {\n  public class Queue {\n    public void open_one() { helper(); }\n    private void hidden_one() { helper(); }\n    private void helper() {}\n  }\n  public interface Port {\n    void drop();\n  }\n}\n'],
    ];

    it.each(libraries)('%s: only private methods can be dead', async (_language, file, content) => {
      const graph = await build({ [file]: content });
      expect(['open_one', 'hidden_one', 'drop'].map((name) => method(graph, name).metadata?.exported)).toEqual([true, false, true]);
      expect(dead(graph)).toEqual(['hidden_one']);
      // A method is reached through its type, so it is not an export someone forgot to import.
      expect(new QueryEngine(graph).findDeadExports().filter((node) => node.type === 'method')).toEqual([]);
    });

    it('reads C# modifiers, return types and Main', async () => {
      const graph = await build({ 'Program.cs': 'public class Program {\n  static async Task<int> Main(string[] args) { return 0; }\n  public static string Name() { return ""; }\n}\nclass Inner {}\n' });
      expect(method(graph, 'Name').metadata).toMatchObject({ modifiers: ['public', 'static'], isStatic: true, returnType: 'string' });
      expect(method(graph, 'Main').metadata?.returnType).toBe('Task<int>');
      expect(graph.getNodes().filter((node) => node.type === 'class').map((node) => [node.name, node.metadata?.exported])).toEqual([['Program', true], ['Inner', false]]);
      expect(entryPoints(graph)).toEqual(['Program.cs#Program.Main']);
      expect(dead(graph)).not.toContain('Main');
    });

    it('reads the Java package, main and static imports', async () => {
      const graph = await build({
        'src/com/acme/App.java': 'package com.acme;\n\nimport static com.acme.Util.twice;\n\npublic class App {\n  public static void main(String[] args) { twice(2); }\n}\n',
        'src/com/acme/Util.java': 'package com.acme;\n\npublic class Util {\n  public static int twice(int a) { return a * 2; }\n}\n',
        'src/One.java': 'package one;\n\nclass One {}\n',
      });
      const packages = graph.getNodes().filter((node) => node.type === 'class').map((node) => [node.name, node.metadata?.packageName]);
      expect(Object.fromEntries(packages)).toEqual({ App: 'com.acme', Util: 'com.acme', One: 'one' });
      expect(entryPoints(graph)).toEqual(['src/com/acme/App.java#App.main']);
      expect(links(graph, 'CALLS')).toEqual(['src/com/acme/App.java#App.main -> src/com/acme/Util.java#Util.twice']);
    });
  });

  it('fits CBv2 exports in the token budget, most important first, and says they were cut', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) files[`pkg/mod${i}.py`] = `from .core import used_everywhere\n\ndef work${i}():\n    used_everywhere()\n`;
    files['pkg/core.py'] = 'def used_everywhere():\n    pass\n';
    const graph = await build(files);
    const project = { name: 'x', root: dir, language: 'python', fileCount: 41, symbolCount: 41, edgeCount: 1, createdAt: 0, updatedAt: 0 };
    const all = { nodes: graph.getNodes(), edges: graph.getEdges(), truncated: false };
    const cut = new ExportEngine(graph, project, dir).exportCBv2(all, 2000);
    expect(JSON.stringify(cut).length / 4).toBeLessThanOrEqual(2000);
    expect(cut.n.filter((node) => node[1] !== 1 && node[1] !== 0)[0][2]).toBe('used_everywhere');
    expect(cut.truncated).toBe(true);

    const whole = new ExportEngine(graph, project, dir).exportCBv2(all, 1_000_000);
    expect(whole.n).toHaveLength(all.nodes.length);
    expect(whole).not.toHaveProperty('truncated');
  });
});
