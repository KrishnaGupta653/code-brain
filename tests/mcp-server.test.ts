import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupCLI } from '../src/cli/cli';
import { indexCommand } from '../src/cli/commands/index';
import { exportCommand } from '../src/cli/commands/export';
import { initCommand } from '../src/cli/commands/init';
import { CodeBrainMCPServer } from '../src/mcp/server';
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
    expect(await search('Cart')).toBe('None found.');

    fs.rmSync(path.dirname(getDbPath(dir)), { recursive: true });
    write('src/shop/cart.ts', 'export class Basket {}\n');
    await indexCommand(dir);
    expect(await search('Cart')).not.toContain('Cart:1-1');
    expect(await search('Basket')).toContain('Basket:1-1');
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
