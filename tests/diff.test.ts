import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { diffCommand } from '../src/cli/commands/diff';
import { indexCommand } from '../src/cli/commands/index';
import { initCommand } from '../src/cli/commands/init';
import { updateCommand } from '../src/cli/commands/update';

describe('diff', () => {
  let dir: string;
  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-diff-')));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function same() { return 1; }\nexport function edited() { return 1; }\nexport function gone() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'b.py'), 'def steady():\n    return 1\n\ndef tuned():\n    return 1\n');
    await initCommand(dir);
    await indexCommand(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function diff(options = {}): Promise<{ names: string[]; removed: string[] } | undefined> {
    const print = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await diffCommand(dir, { format: 'json', ...options });
    const output = print.mock.calls[0]?.[0];
    print.mockRestore();
    if (output === undefined) return undefined;
    const { nodes, removed } = JSON.parse(output);
    return { names: nodes.map((node: any) => node.name).sort(), removed };
  }

  it('shows what changed in the files since the last index, and nothing after an update', async () => {
    expect(await diff()).toBeUndefined();

    fs.writeFileSync(path.join(dir, 'a.ts'), '// moved down\nexport function same() { return 1; }\nexport function edited() { return 2; }\nexport function added() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'b.py'), 'def steady():\n    return 1\n\ndef tuned():\n    return 2\n');
    const changes = await diff();
    expect(changes?.names).toEqual(['a.ts', 'added', 'b.py', 'edited', 'tuned']);
    expect(changes?.removed).toHaveLength(1);
    expect(changes?.removed[0]).toContain('gone');
    expect(await diff()).toEqual(changes); // looking does not update the index

    await updateCommand(dir);
    expect(await diff()).toBeUndefined();
    expect((await diff({ since: 1 }))?.names).toContain('same');
  });

  it('rejects a time it cannot read', async () => {
    await expect(diffCommand(dir, { since: 'yesterday' })).rejects.toThrow('milliseconds');
  });
});
