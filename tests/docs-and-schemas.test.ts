import fs from 'fs';
import os from 'os';
import path from 'path';
import { APIBuilder } from '../src/graph/api-builder';
import { DocumentationBuilder } from '../src/graph/documentation-builder';
import { GraphBuilder, GraphModel } from '../src/graph/index';

const DOC = '# Title\nUses `helper`.\n';
const OPENAPI = 'openapi: 3.0.0\ninfo: {title: T, version: "1"}\npaths:\n  /users:\n    get:\n      operationId: listUsers\n      responses: {"200": {description: ok}}\n';
const GRAPHQL = 'type Query { getUser(id: ID!): User }\ntype User { id: ID! }\n';

describe('Documentation and API schemas', () => {
  let dir: string;
  const write = (files: Record<string, string>): void => {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  };
  const writeAll = (names: string[], content: string): void => write(Object.fromEntries(names.map((name) => [name, content])));

  /** Files that became documentation or schema nodes. */
  const found = async (kind: 'doc' | 'api-schema', exclude?: string[]): Promise<string[]> => {
    const builder = new GraphBuilder();
    const graph = await builder.buildFromRepository(dir, ['**'], exclude);
    await (kind === 'doc' ? builder.addDocumentation() : builder.addAPISchemas());
    return [...new Set(graph.getNodes().filter((node) => node.type === kind).map((node) => path.relative(dir, node.location!.file)))].sort();
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-docs-'));
    write({ 'app.ts': 'export function helper() {}\n' });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds documentation at every depth of a docs folder', async () => {
    const wanted = ['NOTES.md', 'docs/top.md', 'docs/guide/deep.md', 'docs/a/b/c/deeper.md', 'documentation/x.mdx', 'packages/one/README.md', 'packages/one/docs/use.md'];
    writeAll([...wanted, 'src/scratch.md'], DOC);
    expect(await found('doc')).toEqual([...wanted].sort());
  });

  it('finds API schemas in the root and at every depth', async () => {
    const openapi = ['openapi.yaml', 'api/swagger.yml', 'services/users/v1/openapi.yaml'];
    const graphql = ['schema.graphql', 'packages/web/src/user.gql'];
    writeAll([...openapi, 'services/config.yaml'], OPENAPI);
    writeAll([...graphql, 'packages/web/src/user.test.graphql'], GRAPHQL);
    expect(await found('api-schema')).toEqual([...openapi, ...graphql].sort());
  });

  it('skips folders by their whole name, and those the project excludes', async () => {
    const docs = ['builder/README.md', 'distributed/docs/a.md', '.github/CONTRIBUTING.md', 'latest/README.md'];
    writeAll([...docs, 'build/README.md', 'pkg/dist/README.md', '.git/README.md', 'pkg/node_modules/x/README.md', 'vendor/README.md'], DOC);
    expect(await found('doc', ['vendor'])).toEqual([...docs].sort());

    const schemas = ['builder/openapi.yaml', 'latest/openapi.yaml', 'contest/v1/openapi.yaml'];
    writeAll([...schemas, 'build/openapi.yaml', 'pkg/test/openapi.yaml', 'pkg/tests/openapi.yaml', 'pkg/__tests__/openapi.yaml', 'pkg/testdata/openapi.yaml', 'pkg/node_modules/x/openapi.yaml', 'vendor/openapi.yaml'], OPENAPI);
    expect(await found('api-schema', ['vendor'])).toEqual([...schemas].sort());
  });

  it('counts only what was documented or implemented as coverage', async () => {
    write({
      'app.ts': 'export interface Shape { go(): void }\nexport class Circle implements Shape { go() {} }\nexport class Square implements Shape { go() {} }\nexport function listUsers() {}\n',
      'openapi.yaml': OPENAPI,
      'schema.graphql': GRAPHQL,
      'README.md': '# Title\nSee Makefile and `Circle`.\n',
      'Makefile': 'all:\n',
    });
    const builder = new GraphBuilder();
    const graph: GraphModel = await builder.buildFromRepository(dir);
    await builder.addAPISchemas();
    // One of the two operations has a handler; the classes implementing Shape are not handlers.
    expect(new APIBuilder(graph, dir).getStats()).toMatchObject({ linkedHandlers: 1, coverage: 50 });

    await builder.addDocumentation();
    const documented = graph.getEdgesByType('DOCUMENTS').map((edge) => graph.getNode(edge.to)!.name).sort();
    expect(documented).toEqual(['Circle', 'Makefile']);
    expect(new DocumentationBuilder(graph, dir).getStats().linkedSymbols).toBe(1);
  });
});
