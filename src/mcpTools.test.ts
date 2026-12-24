import '../test/noNetwork.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { anthropic } from './connectors/anthropic.ts';
import { gemini } from './connectors/gemini.ts';
import { mcpTools } from './mcpTools.ts';
import { runTools } from './runTools.ts';
import type { RunToolsEvent } from './runTools.ts';
import { fixtureTransport } from './transport/fixture.ts';
import type { Connector, ProviderId, Transport, WireRequest } from './types.ts';

const schema = { type: 'object' as const, properties: { id: { type: 'string' } }, required: ['id'] };
const getOrder: Tool = { name: 'get_order', description: 'Look up an order', inputSchema: schema };

async function connect(t: TestContext, pages: Tool[][], call: (name: string, args: unknown) => CallToolResult): Promise<Client> {
  const server = new Server({ name: 'orders', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async request => {
    const page = Number(request.params?.cursor ?? 0);
    return { tools: pages[page]!, ...(page + 1 < pages.length ? { nextCursor: String(page + 1) } : {}) };
  });
  server.setRequestHandler(CallToolRequestSchema, async request => call(request.params.name, request.params.arguments));
  const client = new Client({ name: 'lab', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(() => client.close());
  return client;
}

test('reads every page of the tool list', async t => {
  const client = await connect(t, [[getOrder], [{ name: 'ping', inputSchema: { type: 'object' } }]], () => ({ content: [] }));
  const { tools } = await mcpTools(client);
  assert.deepEqual(tools, [
    { name: 'get_order', description: 'Look up an order', inputSchema: schema },
    { name: 'ping', description: '', inputSchema: { type: 'object' } },
  ]);
});

test('joins text parts, names what it leaves out and carries isError', async t => {
  const seen: unknown[] = [];
  const client = await connect(t, [[getOrder]], (name, args) => {
    seen.push([name, args]);
    return {
      isError: seen.length === 2,
      content: [{ type: 'text', text: 'first' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: 'second' }],
    };
  });
  const { callTool } = await mcpTools(client);
  const call = { id: '1', name: 'get_order', args: { id: 'A-17' } };
  const signal = new AbortController().signal;
  assert.deepEqual(await callTool(call, signal), { text: 'first\n[image left out]\nsecond', isError: false });
  assert.deepEqual(await callTool(call, signal), { text: 'first\n[image left out]\nsecond', isError: true });
  assert.deepEqual(seen[0], ['get_order', { id: 'A-17' }]);
});

const output = 'Order A-17: shipped';
// The part of the second request that carries the result, as [actual, expected] in each provider's own shape.
const sentResult: Record<ProviderId, (body: any, callId: string) => [unknown, unknown]> = {
  openai: (body, callId) => [body.input.at(-1), { type: 'function_call_output', call_id: callId, output }],
  anthropic: (body, callId) => [body.messages.at(-1), { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: output }] }],
  gemini: (body, callId) => [body.contents.at(-1), { role: 'user', parts: [{ functionResponse: { id: callId, name: 'get_order', response: { output } } }] }],
};

const openaiUrl = new URL('./connectors/openai.ts', import.meta.url);
const openai: Connector | undefined = existsSync(openaiUrl) ? (await import(openaiUrl.href)).openai : undefined;
const connectors: [ProviderId, Connector | undefined][] = [['openai', openai], ['anthropic', anthropic], ['gemini', gemini]];

for (const [id, connector] of connectors) {
  const skip = connector ? false : `src/connectors/${id}.ts is not in this branch`;
  test(`${id}: full loop with a tool from an MCP server`, { skip }, async t => {
    const seen: unknown[] = [];
    const client = await connect(t, [[getOrder]], (name, args) => {
      seen.push([name, args]);
      return { content: [{ type: 'text', text: output }] };
    });
    const { tools, callTool } = await mcpTools(client);
    const requests: WireRequest[] = [];
    const turns = ['one-tool', 'text'].map(name => fixtureTransport(new URL(`../fixtures/${id}/${name}.sse`, import.meta.url), 7));
    const transport: Transport = (request, signal) => {
      requests.push(request);
      return turns[requests.length - 1]!(request, signal);
    };
    const events: RunToolsEvent[] = [];
    for await (const event of runTools({
      connector: connector!, transport, callTool, maxSteps: 4, signal: new AbortController().signal,
      input: { model: 'test-model', system: '', maxOutputTokens: 100, tools, messages: [{ role: 'user', text: 'Where is A-17?' }] },
    })) events.push(event);

    assert.deepEqual(seen, [['get_order', { id: 'A-17' }]]);
    assert.equal(requests.length, 2);
    const asked = events.find(event => event.type === 'tool-call');
    assert.ok(asked?.type === 'tool-call');
    const [actual, expected] = sentResult[id](requests[1]!.body, asked.call.id);
    assert.deepEqual(actual, expected);
    const last = events.at(-1);
    assert.ok(last?.type === 'done');
    assert.equal(last.reason, 'stop');
    assert.deepEqual(last.messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(events.flatMap(event => event.type === 'text' ? [event.text] : []).join(''), 'Let me check.Hello, world.');
  });
}
