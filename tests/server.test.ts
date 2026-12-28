import { jest } from '@jest/globals';
import AdmZip from 'adm-zip';
import fs from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';
import { Server } from 'http';
import { PassThrough } from 'stream';
import { initCommand } from '../src/cli/commands/init';
import { indexCommand } from '../src/cli/commands/index';
import { createGraphServer } from '../src/server/index';

describe('Graph server API', () => {
  let testDir: string;
  let serverObj: { server: Server; wss: any; broadcast: (message: unknown) => void } | null = null;
  let baseUrl = '';

  beforeEach(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-server-'));
    const srcDir = path.join(testDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, 'main.ts'),
      `
      export function helper() {
        return 1;
      }

      export function main() {
        return helper();
      }
    `
    );

    await initCommand(testDir);
    await indexCommand(testDir);
    serverObj = await createGraphServer(testDir, 0);
    const address = serverObj.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP test server');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (serverObj) {
      await new Promise<void>(resolve => serverObj!.server.close(() => resolve()));
      serverObj.wss.close();
      serverObj = null;
    }
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('tells the VS Code extension where code is', async () => {
    const get = async (url: string) => (await fetch(baseUrl + url)).json();
    const file = path.join(testDir, 'src', 'main.ts');
    const inFile = await get(`/api/search?file=${encodeURIComponent(file)}`);
    expect(inFile.map((node: any) => node.name)).toEqual(expect.arrayContaining(['helper', 'main']));
    expect(await get(`/api/search?file=${encodeURIComponent('/other/main.ts')}`)).toEqual([]);

    const { callers } = await get('/api/query/callers?symbol=helper');
    expect(callers).toMatchObject([{ name: 'main', location: { file, startLine: 6, endLine: 8 } }]);
    expect(callers[0].location).not.toHaveProperty('text');
    for (const { location } of [...(await get('/api/analyze/dead-code')).nodes, ...(await get('/api/analyze/bridges')).nodes]) {
      expect(location.startLine).toBeGreaterThan(0);
    }
  });

  it('should expose rich graph, node, path, analytics, and source APIs', async () => {
    // Request level 2 for full detail
    const graphResponse = await fetch(`${baseUrl}/api/graph?level=2`);
    expect(graphResponse.ok).toBe(true);
    const graphPayload = await graphResponse.json();
    expect(graphPayload.nodes.length).toBeGreaterThan(0);
    expect(graphPayload.analytics.health.nodeCount).toBe(graphPayload.stats.nodeCount);

    const mainNode = graphPayload.nodes.find((node: { name: string }) => node.name === 'main');
    const helperNode = graphPayload.nodes.find((node: { name: string }) => node.name === 'helper');
    expect(mainNode).toBeDefined();
    expect(helperNode).toBeDefined();

    const nodeResponse = await fetch(`${baseUrl}/api/node/${encodeURIComponent(mainNode.id)}`);
    expect(nodeResponse.ok).toBe(true);
    const nodePayload = await nodeResponse.json();
    expect(nodePayload.vscodeUri).toContain('vscode://file/');
    expect(nodePayload.relationSummary).toBeDefined();
    expect(nodePayload.sourcePreview.file).toContain('main.ts');

    const sourceParams = new URLSearchParams({
      file: nodePayload.sourcePreview.file,
      startLine: String(nodePayload.sourcePreview.startLine),
      endLine: String(nodePayload.sourcePreview.endLine)
    });
    const sourceResponse = await fetch(`${baseUrl}/api/source?${sourceParams}`);
    expect(sourceResponse.ok).toBe(true);
    const sourcePayload = await sourceResponse.json();
    expect(sourcePayload.lines.some((line: { highlighted: boolean }) => line.highlighted)).toBe(true);

    const pathResponse = await fetch(
      `${baseUrl}/api/path?from=${encodeURIComponent(mainNode.id)}&to=${encodeURIComponent(helperNode.id)}`
    );
    expect(pathResponse.ok).toBe(true);
    const pathPayload = await pathResponse.json();
    expect(pathPayload.path.length).toBeGreaterThanOrEqual(2);
    expect(pathPayload.edges.length).toBeGreaterThanOrEqual(1);

    const analyticsResponse = await fetch(`${baseUrl}/api/analytics`);
    expect(analyticsResponse.ok).toBe(true);
    const analyticsPayload = await analyticsResponse.json();
    expect(analyticsPayload.hubs.length).toBeGreaterThan(0);
  });

  it('should report file line counts, search symbols, and trace impact by node ID', async () => {
    const graph = await (await fetch(`${baseUrl}/api/graph?level=1`)).json();
    const mainFile = graph.nodes.find((node: { name: string }) => node.name === 'src/main.ts');
    expect(mainFile.metadata.lineCount).toBe(8);
    expect(graph.nodes.some((node: { fullName?: string }) => node.fullName?.startsWith('unresolved:'))).toBe(false);

    const results = await (await fetch(`${baseUrl}/api/search?q=helper`)).json();
    const helper = results.find((node: { name: string; type: string }) => node.name === 'helper' && node.type === 'function');
    expect(helper.file).toContain('main.ts');
    expect(helper.degree).toBeGreaterThan(0);

    const impact = await (await fetch(`${baseUrl}/api/query/impact-full?target=${helper.id}`)).json();
    expect(impact.target.id).toBe(helper.id);
    expect(impact.directImpact.map((node: { name: string }) => node.name)).toContain('main');

    const invariants = await (await fetch(`${baseUrl}/api/analyze/invariants`)).json();
    expect(invariants.counts).toEqual(expect.objectContaining({ errors: expect.any(Number) }));
  });

  it('should answer unknown API addresses with a JSON 404', async () => {
    for (const [method, url] of [
      ['GET', '/api/nope'],
      ['GET', '/api/graph/nope?level=1'],
      ['GET', '/api/repo/init'], // POST only
      ['POST', '/api/nope'],
    ]) {
      const response = await fetch(`${baseUrl}${url}`, { method });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'API endpoint not found' });
    }
  });

  /** A fake GitHub: like the real one, it redirects first and answers 404 for a missing branch after that. */
  const fakeGitHub = (branches: string[]) => {
    const asked: string[] = [];
    jest.spyOn(https, 'get').mockImplementation(((url: string, _options: unknown, onResponse: (response: unknown) => void) => {
      const response = Object.assign(new PassThrough(), { statusCode: 302, headers: { location: `${url}?redirected` } as object });
      if (url.endsWith('?redirected')) {
        const branch = url.match(/heads\/(.+)\.zip/)![1];
        asked.push(branch);
        response.statusCode = branches.includes(branch) ? 200 : 404;
        const zip = new AdmZip();
        zip.addFile(`demo-${branch}/remote.ts`, Buffer.from(
          'export function remoteHelper() { return 1; }\nexport function remoteMain() { return remoteHelper(); }\n'));
        response.write(zip.toBuffer());
      }
      setImmediate(() => { onResponse(response); response.end(); });
      return { on: jest.fn() };
    }) as any);
    return asked;
  };
  const analyzeRepo = (body: object) => fetch(`${baseUrl}/api/analyze`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it('should try master when no branch is given and main does not exist', async () => {
    const asked = fakeGitHub(['master']);
    expect((await analyzeRepo({ repo: 'octo/demo' })).status).toBe(200);
    expect(asked).toEqual(['main', 'master']);

    asked.length = 0;
    expect((await analyzeRepo({ repo: 'octo/demo', branch: 'dev' })).status).toBe(500);
    expect(asked).toEqual(['dev']);
  });

  it('should search the loaded GitHub repository, then the project again', async () => {
    const names = async (q: string) =>
      (await (await fetch(`${baseUrl}/api/search?q=${q}`)).json()).map((node: { name: string }) => node.name);
    fakeGitHub(['main']);
    expect((await analyzeRepo({ repo: 'octo/demo' })).status).toBe(200);
    expect(await names('remoteHelper')).toContain('remoteHelper');
    expect(await names('helper')).not.toContain('helper');
    const impact = await fetch(`${baseUrl}/api/query/impact-full?target=remoteHelper`);
    expect(impact.status).toBe(200);
    expect((await impact.json()).directImpact.map((node: { name: string }) => node.name)).toContain('remoteMain');

    await fetch(`${baseUrl}/api/repo/init`, { method: 'POST' });
    expect(await names('helper')).toContain('helper');
    expect(await names('remoteHelper')).toEqual([]);
  });

  it('should open community 0', async () => {
    const { communities } = await (await fetch(`${baseUrl}/api/analytics`)).json();
    const response = await (await fetch(`${baseUrl}/api/graph?community=0`)).json();
    expect(response.stats.communityId).toBe(0);
    expect(response.nodes.map((node: { id: string }) => node.id).sort()).toEqual([...communities[0].nodeIds].sort());
  });

  it('should answer malformed requests with a short JSON error', async () => {
    const badJson = await fetch(`${baseUrl}/api/analyze`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope',
    });
    const badEncoding = await fetch(`${baseUrl}/api/node/%E0%A4%A`);
    for (const response of [badJson, badEncoding]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Malformed request: check the JSON body and the URL encoding' });
    }
  });

  it('should only allow scripts and styles from its own origin', async () => {
    const policy = (await fetch(`${baseUrl}/api/stats`)).headers.get('content-security-policy');
    expect(policy).toContain("script-src 'self' 'unsafe-inline';");
    expect(policy).toContain("style-src 'self' 'unsafe-inline';");
  });

  it('should reject source reads outside the project root', async () => {
    const outsideFile = path.join(testDir, '..', 'outside.ts');
    const response = await fetch(
      `${baseUrl}/api/source?file=${encodeURIComponent(outsideFile)}&startLine=1&endLine=1`
    );
    expect(response.status).toBe(403);
  });
});
