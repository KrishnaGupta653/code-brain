import fs from 'fs';
import os from 'os';
import path from 'path';
import { GraphBuilder } from '../src/graph/index';
import { GraphModel } from '../src/graph/model';
import { ContextAssembler } from '../src/retrieval/context-assembler';

describe('Choosing code for a task', () => {
  let dir: string;
  let graph: GraphModel;

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-context-')));
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    };
    write('http/cookie.go', 'package http\n\nfunc ParseCookie(line string) { trim(line) }\n\nfunc trim(s string) {}\n');
    write('http/sniff.go', 'package http\n\n// Guesses the content type of a response from its first bytes.\nfunc Detect(data []byte) {}\n');
    write('http/cookie_test.go', 'package http\n\nfunc TestParseCookie() { ParseCookie("a") }\n');
    write('http/other.go', `package http\n\n${Array.from({ length: 30 }, (_, i) => `func Unrelated${i}() {}\n`).join('\n')}`);
    write('py/store.py', 'def flush_all():\n    """Write pending records to disk."""\n    pass\n');
    graph = await new GraphBuilder().buildFromRepository(dir);
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const find = async (task: string, extra = {}) =>
    (await new ContextAssembler(graph).assemble({ task, maxTokens: 8000, ...extra })).nodes.map((node) => node.name);

  it('matches words in any form, not pieces of the folder path', async () => {
    const names = await find('how are cookies parsed');
    expect(names[0]).toBe('ParseCookie');
    expect(names).toContain('trim'); // called by it
    expect(names.indexOf('TestParseCookie')).toBeGreaterThan(0);
  });

  it('reads the comment that describes a function', async () => {
    expect((await find('where is the content type decided'))[0]).toBe('Detect');
    expect((await find('writing records to the disk'))[0]).toBe('flush_all');
  });

  it('puts tests first when asked about tests', async () => {
    expect((await find('add a test for cookie parsing')).slice(0, 2)).toContain('TestParseCookie');
  });

  it('honours focus and the token budget, and can find nothing', async () => {
    expect((await find('cookies', { focus: ['Unrelated7'] }))[0]).toBe('Unrelated7');
    expect(await find('cookies', { maxTokens: 12 })).toHaveLength(1);
    expect(await find('quantum teleportation')).toEqual([]);
  });
});
