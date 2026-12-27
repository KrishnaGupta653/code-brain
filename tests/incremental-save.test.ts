import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initCommand } from '../src/cli/commands/init';
import { indexCommand } from '../src/cli/commands/index';
import { updateCommand } from '../src/cli/commands/update';
import { SQLiteStorage } from '../src/storage/index';
import { getDbPath, hashFile } from '../src/utils/index';
import { Parser } from '../src/parser/index';

const FILES: Record<string, string> = {
  'src/store.ts': 'export class Store {\n  save() { return this.check(); }\n  check() { return 1; }\n}\n',
  'src/app.ts': "import { Store } from './store.js';\nexport function run() { return new Store().save(); }\n",
  'lib/tool.py': 'def helper():\n    return 1\n\ndef main():\n    return helper()\n',
};

describe('Incremental updates', () => {
  let dir: string;
  let dbPath: string;

  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  };
  /** Everything stored about the graph except timestamps. */
  const contents = () => {
    const db = new Database(dbPath, { readonly: true });
    const rows = (sql: string) => db.prepare(sql).all().map((row) => {
      const { created_at, updated_at, ...rest } = row as Record<string, unknown>;
      return rest;
    });
    const result = {
      nodes: rows('SELECT * FROM nodes ORDER BY id'),
      edges: rows('SELECT * FROM edges ORDER BY id'),
      search: rows('SELECT node_id, name, full_name, summary, file_path FROM nodes_fts ORDER BY node_id'),
      files: rows('SELECT path, hash FROM files ORDER BY path'),
    };
    db.close();
    return result;
  };
  const nodeId = (name: string) => {
    const storage = new SQLiteStorage(dbPath);
    const node = storage.loadGraph(dir).getNodes().find((item) => item.name === name && item.type !== 'module');
    storage.close();
    return node!.id;
  };

  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-inc-')));
    Object.entries(FILES).forEach(([name, content]) => write(name, content));
    await initCommand(dir);
    dbPath = getDbPath(dir);
    await indexCommand(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('ends up identical to a clean index after edits, additions, renames and deletions', async () => {
    write('src/store.ts', `// moved down\n\n${FILES['src/store.ts'].replace('return 1', 'return extra()')}\nfunction extra() { return 2; }\n`);
    write('src/added.ts', "import { run } from './app.js';\nexport const go = () => run();\n");
    fs.renameSync(path.join(dir, 'lib/tool.py'), path.join(dir, 'lib/renamed.py'));
    await updateCommand(dir);
    const updated = contents();

    fs.rmSync(path.join(dir, '.codebrain'), { recursive: true });
    await initCommand(dir);
    await indexCommand(dir);
    expect(updated).toEqual(contents());
    expect(updated.search).toHaveLength(updated.nodes.length);
  });

  it('gives the same result when unchanged files come from the parse cache', async () => {
    const parseCache = new Map();
    await indexCommand(dir, { parseCache });
    write('src/added.ts', "import { run } from './app.js';\nexport const go = () => run();\n");
    fs.rmSync(path.join(dir, 'lib/tool.py'));
    await indexCommand(dir, { parseCache });
    const cached = contents();
    expect([...parseCache.keys()].some((file) => file.endsWith('tool.py'))).toBe(false);

    fs.rmSync(path.join(dir, '.codebrain'), { recursive: true });
    await initCommand(dir);
    await indexCommand(dir);
    expect(cached).toEqual(contents());
  });

  it('writes nothing when nothing changed, and only marks edited code as changed', async () => {
    const updatedSince = (time: number) => {
      const db = new Database(dbPath, { readonly: true });
      const names = db.prepare('SELECT name FROM nodes WHERE updated_at > ? ORDER BY name').all(time).map((row) => (row as { name: string }).name);
      db.close();
      return names;
    };
    const indexed = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await indexCommand(dir);
    expect(updatedSince(indexed)).toEqual([]);

    write('lib/tool.py', `# a new first line\n${FILES['lib/tool.py'].replace('return 1', 'return 2')}`);
    await updateCommand(dir);
    expect(updatedSince(indexed)).toEqual(['helper', 'lib/tool.py']);
  });

  it('keeps AI summaries and embeddings of code that did not change', async () => {
    const ids = { helper: nodeId('helper'), main: nodeId('main'), run: nodeId('run') };
    let storage = new SQLiteStorage(dbPath);
    for (const id of Object.values(ids)) {
      storage.saveEmbeddings([{ nodeId: id, embedding: new Float32Array(3), model: 'test', version: 1 }]);
    }
    storage.close();

    write('lib/tool.py', `# a new first line\n${FILES['lib/tool.py'].replace('return 1', 'return 2')}`);
    await updateCommand(dir);

    const db = new Database(dbPath, { readonly: true });
    const kept = db.prepare('SELECT node_id FROM embeddings').all().map((row) => (row as { node_id: string }).node_id);
    db.close();
    expect(kept.sort()).toEqual([ids.main, ids.run].sort());
  });

  it('hashes files the way the parsers do, so unchanged files are recognised', () => {
    for (const name of [...Object.keys(FILES), '.codebrainrc.json']) {
      const file = path.join(dir, name);
      expect(hashFile(file)).toBe(Parser.parseFile(file).hash);
    }
  });
});
