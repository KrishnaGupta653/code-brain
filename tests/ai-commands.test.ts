import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { chatCommand, codeContext, streamedJson } from '../src/cli/commands/chat';
import { indexCommand } from '../src/cli/commands/index';
import { initCommand } from '../src/cli/commands/init';
import { createGraphNode, GraphModel } from '../src/graph/model';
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

  describe('chat', () => {
    let dir: string;
    const saved = { ...process.env };
    beforeEach(async () => {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-chat-')));
      fs.writeFileSync(path.join(dir, 'a.ts'), 'export function parseCookie(line: string) {\n  return line.split(";");\n}\n');
      await initCommand(dir);
      await indexCommand(dir);
      process.env.ANTHROPIC_API_KEY = process.env.OPENAI_API_KEY = 'test';
    });
    afterEach(() => {
      process.env = { ...saved };
      fs.rmSync(dir, { recursive: true, force: true });
      jest.restoreAllMocks();
    });

    const replies = {
      anthropic: 'data: {"type":"content_block_delta","delta":{"text":"By line."}}\n',
      openai: 'data: {"choices":[{"delta":{"role":"assistant"}}]}\ndata: {"choices":[{"delta":{"content":"By line."}}]}\ndata: [DONE]\n',
      ollama: '{"message":{"content":"By line."}}\n{"done":true,"message":{"content":""}}\n',
    };
    it.each(['anthropic', 'openai', 'ollama'] as const)('sends %s the code a plain question is about', async (provider) => {
      let body: any;
      global.fetch = jest.fn(async (_url: any, init: any) => {
        body = JSON.parse(init.body);
        return new Response(replies[provider]);
      }) as any;
      const print = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      await chatCommand(dir, 'how are cookies parsed?', { provider, json: true });
      expect(body.messages.at(-1).content).toContain('--- a.ts (function parseCookie)\n1: export function parseCookie(line: string) {\n2:   return line.split(";");');
      expect(JSON.parse(print.mock.calls[0][0])).toMatchObject({ provider, answer: 'By line.', files: ['a.ts'] });
    });

    it('reports an error or an empty reply instead of printing nothing', async () => {
      const reply = (text: string) => { global.fetch = jest.fn(async () => new Response(text)) as any; };
      reply('data: {"type":"error","error":{"message":"Overloaded"}}\n');
      await expect(chatCommand(dir, 'how are cookies parsed?', { provider: 'anthropic' })).rejects.toThrow('Overloaded');
      reply('data: {"type":"message_stop"}\n');
      await expect(chatCommand(dir, 'how are cookies parsed?', { provider: 'anthropic' })).rejects.toThrow('no answer');
    });
  });

  it('fits the code it sends into the limit, without repeating a method of a class', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-brain-context-'));
    const file = path.join(dir, 'a.ts');
    fs.writeFileSync(file, Array.from({ length: 300 }, (_, i) => `line${i + 1}`).join('\n'));
    const node = (name: string, type: any, startLine: number, endLine: number) =>
      createGraphNode(name, type, name, { file, startLine, endLine, startCol: 1, endCol: 1 });
    const nodes = [node('Small', 'class', 1, 10), node('method', 'method', 3, 5), node('Huge', 'class', 20, 299), node('last', 'function', 300, 300)];
    const { text } = codeContext(nodes, [], new GraphModel(), dir, 100_000);
    expect(text).not.toContain('(method method)');
    expect(text).toContain('139: line139\n... cut, continues to line 299');
    const short = codeContext(nodes, [], new GraphModel(), dir, 250).text;
    expect(short).toContain('(function last)');
    expect(short).not.toContain('Huge');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
