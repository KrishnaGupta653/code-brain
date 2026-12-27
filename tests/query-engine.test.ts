import { GraphModel, createGraphEdge, createGraphNode } from '../src/graph/model';
import { QueryEngine } from '../src/retrieval/query';

describe('QueryEngine', () => {
  const chain = (length: number, closed: boolean) => {
    const graph = new GraphModel();
    for (let i = 0; i < length; i++) {
      graph.addNode(createGraphNode(`n${i}`, 'function', `f${i}`, { file: '/x/a.ts', startLine: i + 1, endLine: i + 1, startCol: 1, endCol: 1 }, `a.ts#f${i}`));
    }
    for (let i = 0; i < length - (closed ? 0 : 1); i++) {
      graph.addEdge(createGraphEdge(`e${i}`, 'CALLS', `n${i}`, `n${(i + 1) % length}`, true));
    }
    return new QueryEngine(graph);
  };

  it('finds cycles in call chains too deep for recursion', () => {
    expect(chain(20000, true).findCycles().map((cycle) => cycle.length)).toEqual([20000]);
    expect(chain(20000, false).findCycles()).toEqual([]);
  });

  it('finds a path between two symbols by name', () => {
    expect(chain(4, false).findPath('f0', 'f3')?.map((node) => node.name)).toEqual(['f0', 'f1', 'f2', 'f3']);
  });

  it('treats a folder as all the files under it', () => {
    const graph = new GraphModel();
    const add = (id: string, type: 'file' | 'function' | 'module', name: string, file: string) =>
      graph.addNode(createGraphNode(id, type, name, { file: `/x/${file}`, startLine: 1, endLine: 1, startCol: 1, endCol: 1 }, type === 'file' ? `/x/${file}` : `${file}#${name}`));
    add('f1', 'file', 'src/auth/login.ts', 'src/auth/login.ts');
    add('f2', 'file', 'src/auth/deep/token.ts', 'src/auth/deep/token.ts');
    add('f3', 'file', 'src/authors.ts', 'src/authors.ts');
    add('s1', 'function', 'login', 'src/auth/login.ts');
    add('s3', 'function', 'authors', 'src/authors.ts');
    add('m1', 'module', 'src/auth', 'src/authors.ts');
    graph.addEdge(createGraphEdge('e1', 'DEFINES', 'f1', 's1', true));
    graph.addEdge(createGraphEdge('e2', 'CALLS', 's3', 's1', true));
    const engine = new QueryEngine(graph, undefined, '/x');

    for (const folder of ['src/auth', 'src/auth/', './src/auth', '/x/src/auth']) {
      const result = engine.findFolder(folder);
      expect(result?.nodes.map((node) => node.id).sort()).toEqual(['f1', 'f2', 's1']);
      expect(result?.edges.map((edge) => edge.id)).toEqual(['e1']);
    }
    expect(engine.findFolder('src/auth/login.ts')).toBeNull();
    expect(engine.findFolder('src/aut')).toBeNull();
    expect(engine.findFolder('login')).toBeNull();
  });
});
