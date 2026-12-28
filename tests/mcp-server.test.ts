import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupCLI } from '../src/cli/cli';
import { indexCommand } from '../src/cli/commands/index';
import { exportCommand } from '../src/cli/commands/export';
import { initCommand } from '../src/cli/commands/init';
import { queryCommand } from '../src/cli/commands/query';
import { InvariantDetector } from '../src/graph/invariants';
import { SQLiteStorage } from '../src/storage/index';
import { CodeBrainMCPServer } from '../src/mcp/server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getDbPath, logger } from '../src/utils/index';

describe('MCP server and export command', () => {
  let dir: string;
  const servers: any[] = [];
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  };
  const start = (): any => {
    const server = new CodeBrainMCPServer();
    servers.push(server);
    return server;
  };
  const text = (result: any): string => result.content[0].text;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-mcp-server-')));
    write('.codebrainrc.json', '{"enableAnalytics": false}');
    write('src/auth/login.ts', 'export class LoginForm {}\nexport function login() { return new LoginForm(); }\n');
    write('src/shop/cart.ts', 'export class Cart {}\n');
  });

  afterEach(() => {
    for (const server of servers.splice(0)) for (const { storage } of server.storageCache.values()) storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds code with and without an edge type', async () => {
    await indexCommand(dir);
    const names = async (filter: object) => text(await start().handleQueryPattern({ project_path: dir, node_types: ['class'], ...filter }));
    const called = await names({ has_edge_type: 'CALLS' });
    expect(called).toContain('LoginForm');
    expect(called).not.toContain('Cart');
    const uncalled = await names({ not_edge_type: 'CALLS' });
    expect(uncalled).toContain('Cart');
    expect(uncalled).not.toContain('LoginForm');
  });

  it('answers from the new index after clean and index', async () => {
    await indexCommand(dir);
    const server = start();
    const search = async (query: string) => text(await server.handleSearchSymbols({ project_path: dir, query }));
    expect(await search('Cart')).toContain('Cart:1-1');

    fs.rmSync(path.dirname(getDbPath(dir)), { recursive: true });
    await expect(search('Cart')).rejects.toThrow('not indexed yet');
    expect(fs.existsSync(getDbPath(dir))).toBe(false);

    write('src/shop/cart.ts', 'export class Basket {}\n');
    await indexCommand(dir);
    expect(await search('Cart')).not.toContain('Cart:1-1');
    expect(await search('Basket')).toContain('Basket:1-1');
  });

  it('answers an assistant with the code as it is now', async () => {
    const [near, far] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    await start().server.connect(far);
    await client.connect(near);
    const ask = (name: string, args: object = {}): any => client.callTool({ name, arguments: { project_path: dir, ...args } });

    const notIndexed = await ask('find_dead_exports');
    expect(notIndexed.isError).toBe(true);
    expect(text(notIndexed)).toContain('not indexed yet');

    await indexCommand(dir);
    write('src/shop/pay.ts', "import { login } from '../auth/login.js';\nexport function pay() { return login(); }\n");
    const [callers, found] = await Promise.all([ask('find_callers', { symbol: 'login' }), ask('search_symbols', { query: 'pay' })]);
    expect(text(callers)).toContain('pay:2');
    expect(text(found)).toContain('pay:2-2');
    await client.close();
  });

  it('refuses a query it cannot answer instead of finding nothing', async () => {
    await expect(queryCommand(dir, { type: 'dead-exports' })).rejects.toThrow('not indexed yet');
    await indexCommand(dir);
    await expect(queryCommand(dir, { type: 'callers', symbol: 'missing' })).rejects.toThrow('Symbol not found: missing');
    await expect(queryCommand(dir, { type: 'bogus' as any })).rejects.toThrow('Unknown query type');
    await expect(queryCommand(dir, { type: 'callers', symbol: 'login' })).resolves.toBeUndefined();
  });

  it('reports an import cycle once, for a file that is in it', async () => {
    write('src/a.ts', "import { b } from './b.js';\nexport const a = () => b();\n");
    write('src/b.ts', "import { a } from './a.js';\nexport const b = () => a();\n");
    write('src/0-outside.ts', "import { a } from './a.js';\na();\n");
    // Every layer imports both files of the next one: 2^30 paths, but only 60 files.
    for (let i = 0; i < 30; i++) for (const side of ['l', 'r']) {
      write(`src/deep/${side}${i}.ts`, i === 29 ? 'export const x = 1;\n' : `import './l${i + 1}.js';\nimport './r${i + 1}.js';\n`);
    }
    await indexCommand(dir);
    const storage = new SQLiteStorage(getDbPath(dir));
    const cycles = new InvariantDetector(storage.loadGraph(dir)).checkInvariants().warnings.filter((v) => v.ruleId === 'no-circular-deps');
    storage.close();
    expect(cycles).toHaveLength(1);
    expect(cycles[0].node.name).toMatch(/^src\/[ab]\.ts$/);
  });

  it('filters pattern queries by namespace', async () => {
    await indexCommand(dir);
    const server = start();
    const classes = async (namespace?: string) => [...text(await server.handleQueryPattern({ project_path: dir, node_types: ['class'], namespace })).matchAll(/(\w+):\d/g)].map((match) => match[1]).sort();
    expect(await classes()).toEqual(['Cart', 'LoginForm']);
    for (const namespace of ['src/auth', 'src/auth/', 'src/auth/**', 'src/a*', '**/auth', '**/login.ts', 'src.auth']) {
      expect([namespace, await classes(namespace)]).toEqual([namespace, ['LoginForm']]);
    }
    expect(await classes('src/au')).toEqual([]);
  });

  it('exports a folder from the command line and over MCP', async () => {
    await indexCommand(dir);
    const names = (bundle: string) => JSON.parse(bundle).nodes.map((node: any) => node.name).sort();
    const expected = ['LoginForm', 'login', 'src/auth/login.ts'];
    expect(names(await exportCommand(dir, 'ai', 'src/auth', undefined, undefined, false, undefined, true))).toEqual(expected);
    expect(names(await exportCommand(dir, 'json', 'src/auth/', undefined, undefined, false, undefined, true))).toEqual(expected);
    const server = start();
    expect(names(text(await server.handleGetGraphExport({ project_path: dir, focus: 'src/auth' })))).toEqual(expected);
    expect(JSON.parse(text(await server.handleGetGraphExportCBv2({ project_path: dir, focus: 'src/auth' }))).n.map((node: any) => node[2]).sort()).toEqual(expected);
  });

  it('has no export --model option, since it never did anything', async () => {
    const command = setupCLI().commands.find((item) => item.name() === 'export')!;
    expect(command.options.map((option) => option.long)).not.toContain('--model');
    command.exitOverride().configureOutput({ writeErr: () => undefined });
    await expect(command.parseAsync(['--model', 'gpt-4'], { from: 'user' })).rejects.toThrow("unknown option '--model'");
  });

  it('says what is wrong with an unreadable config', async () => {
    write('.codebrainrc.json', '{ not json');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    await initCommand(dir, path.join(dir, 'db', 'graph.db'));
    expect(warn.mock.calls.flat().join(' ')).toMatch(/\.codebrainrc\.json.*JSON/);
    warn.mockRestore();
  });
});
