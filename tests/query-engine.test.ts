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
});
