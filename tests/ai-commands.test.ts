import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { chatCommand, streamedJson } from '../src/cli/commands/chat';
import { indexCommand } from '../src/cli/commands/index';
import { initCommand } from '../src/cli/commands/init';
import { AnthropicClient } from '../src/llm/index';

describe('AI commands', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  it('sends each summary request once, however many run in parallel', async () => {
    const sent: any[] = [];
    global.fetch = jest.fn(async (_url: any, init: any) => {
      sent.push(JSON.parse(init.body));
      // Current models put their thinking before the answer.
      return new Response(JSON.stringify({
        content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"summary":"Stores data","purpose":"Storage"}' }],
        usage: { output_tokens: 9 },
      }));
    }) as any;
    const requests = ['a', 'b', 'c', 'd'].map((moduleName) => ({ moduleName, moduleType: 'file' as const }));
    const summaries = await new AnthropicClient({ apiKey: 'test' }).generateBatchSummaries(requests, 3);
    expect(sent).toHaveLength(4);
    expect(sent[0]).not.toHaveProperty('temperature'); // rejected by current models
    expect(summaries.get('d')?.summary).toBe('Stores data');
  });

  it('keeps text that is split across network chunks', async () => {
    const bytes = new TextEncoder().encode('event: x\ndata: {"text":"héllo"}\n\ndata: {"text":" world"}\ndata: [DONE]\n');
    async function* chunks() { for (let i = 0; i < bytes.length; i += 7) yield bytes.slice(i, i + 7); }
    let text = '';
    for await (const message of streamedJson(chunks())) text += message.text;
    expect(text).toBe('héllo world');
  });

  it('gives the model the code a plain question is about', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-chat-')));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function parseCookie(line: string) { return line; }\n');
    await initCommand(dir);
    await indexCommand(dir);
    const key = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test';
    let prompt = '';
    global.fetch = jest.fn(async (_url: any, init: any) => {
      prompt = JSON.parse(init.body).messages[0].content;
      return new Response('data: {"type":"message_stop"}\n');
    }) as any;
    try {
      await chatCommand(dir, 'how are cookies parsed?', { provider: 'anthropic' });
    } finally {
      if (key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = key;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(prompt).toContain('parseCookie');
  });
});
