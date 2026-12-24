import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { anthropic } from './anthropic.ts';
import { TransportError } from '../types.ts';
import type { ChatInput, StreamEvent } from '../types.ts';

const fixtureNames = ['text', 'one-tool', 'parallel-tools', 'cut-args', 'error', 'structured'] as const;
async function* chunks(bytes: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
}
async function events(source: AsyncIterable<Uint8Array>): Promise<StreamEvent[]> {
  const result: StreamEvent[] = [];
  for await (const event of anthropic.parse(source)) result.push(event);
  return result;
}
const replay = { provider: 'anthropic' as const, items: [
  { type: 'thinking', thinking: 'because', signature: 'signed' },
  { type: 'text', text: 'Earlier' },
] };
const expected: Record<typeof fixtureNames[number], StreamEvent[]> = {
  text: [{ type: 'text', text: 'Hello, ' }, { type: 'text', text: 'world.' }, { type: 'finish', reason: 'stop', replay: { provider: 'anthropic', items: [{ type: 'text', text: 'Hello, ' }, { type: 'text', text: 'world.' }] } }],
  'one-tool': [{ type: 'text', text: 'Let me check.' }, { type: 'tool-call', call: { id: 'toolu_1', name: 'get_order', args: { id: 'A-17' } } }, { type: 'finish', reason: 'tool-calls', replay: { provider: 'anthropic', items: [{ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id: 'toolu_1', name: 'get_order', input: { id: 'A-17' } }] } }],
  'parallel-tools': [{ type: 'tool-call', call: { id: 'toolu_1', name: 'get_order', args: { id: 'A-17' } } }, { type: 'tool-call', call: { id: 'toolu_2', name: 'get_order', args: { id: 'B-42' } } }, { type: 'finish', reason: 'tool-calls', replay: { provider: 'anthropic', items: [{ type: 'tool_use', id: 'toolu_1', name: 'get_order', input: { id: 'A-17' } }, { type: 'tool_use', id: 'toolu_2', name: 'get_order', input: { id: 'B-42' } }] } }],
  'cut-args': [{ type: 'finish', reason: 'length', replay: { provider: 'anthropic', items: [] } }],
  error: [{ type: 'text', text: 'Hel' }, { type: 'error', code: 'overloaded', message: 'busy' }],
  structured: [{ type: 'text', text: '{"status":' }, { type: 'text', text: '"shipped","items":2}' }, { type: 'finish', reason: 'stop', replay: { provider: 'anthropic', items: [{ type: 'text', text: '{"status":"shipped","items":2}' }] } }],
};
for (const name of fixtureNames) test(`${name} fixture parses exactly whole and bytewise`, async () => {
  const bytes = new Uint8Array(await readFile(new URL(`../../fixtures/anthropic/${name}.sse`, import.meta.url)));
  assert.deepEqual(await events(chunks(bytes, bytes.length)), expected[name]);
  assert.deepEqual(await events(chunks(bytes, 1)), expected[name]);
});

test('buildRequest groups tool results and preserves signed replay', () => {
  const input: ChatInput = {
    model: 'claude-test', system: 'Rules', maxOutputTokens: 321, tools: [{ name: 'get_order', description: 'Lookup', inputSchema: { type: 'object' } }],
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    messages: [
      { role: 'assistant', text: 'Calling', toolCalls: [
        { id: 'a', name: 'get_order', args: { id: 'A' } }, { id: 'b', name: 'get_order', args: { id: 'B' } },
      ] },
      { role: 'tool', callId: 'a', name: 'get_order', text: 'first', isError: false },
      { role: 'tool', callId: 'b', name: 'get_order', text: 'failed', isError: true },
      { role: 'user', text: 'Next question' },
      { role: 'assistant', text: '', toolCalls: [], replay },
    ],
  };
  assert.deepEqual(anthropic.buildRequest(input), {
    provider: 'anthropic', path: '/v1/messages', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: { model: 'claude-test', max_tokens: 321, system: 'Rules', stream: true,
      tools: [{ name: 'get_order', description: 'Lookup', input_schema: { type: 'object' } }],
      output_config: { format: { type: 'json_schema', schema: input.outputSchema } },
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: 'Calling' }, { type: 'tool_use', id: 'a', name: 'get_order', input: { id: 'A' } }, { type: 'tool_use', id: 'b', name: 'get_order', input: { id: 'B' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'first' }, { type: 'tool_result', tool_use_id: 'b', content: 'failed', is_error: true }, { type: 'text', text: 'Next question' }] },
        { role: 'assistant', content: replay.items },
      ],
    },
  });
});

test('thinking deltas form a signed replay block and never become text', async () => {
  const sse = ': sample\nevent: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"reason"}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
  const got = await events(chunks(new TextEncoder().encode(sse), 1));
  assert.deepEqual(got, [{ type: 'finish', reason: 'stop', replay: { provider: 'anthropic', items: [{ type: 'thinking', thinking: 'reason', signature: 'sig' }] } }]);
  assert.equal(got[0]?.type, 'finish');
  if (got[0]?.type !== 'finish') assert.fail('expected finish');
  const request = anthropic.buildRequest({ model: 'm', system: '', messages: [{ role: 'assistant', text: '', toolCalls: [], replay: got[0].replay }], tools: [], maxOutputTokens: 10 });
  assert.deepEqual((request.body as { messages: unknown[] }).messages, [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'reason', signature: 'sig' }] }]);
});

test('cut stream, invalid JSON, and refusal suppress pending calls', async () => {
  const incomplete = 'event: message_start\ndata: {"type":"message_start"}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"x","name":"get_order","input":{}}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n';
  assert.deepEqual(await events(chunks(new TextEncoder().encode(incomplete), 1)), [{ type: 'error', code: 'cut-off', message: 'Stream ended before message_stop' }]);
  assert.deepEqual(await events(chunks(new TextEncoder().encode('event: message_start\ndata: nope\n\n'), 1)), [{ type: 'error', code: 'bad-stream', message: 'Invalid JSON' }]);
  const refusal = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"x","name":"get_order","input":{}}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
  assert.deepEqual(await events(chunks(new TextEncoder().encode(refusal), 1)), [{ type: 'finish', reason: 'filtered', replay: { provider: 'anthropic', items: [] } }]);
});

test('an assistant turn with nothing to send is skipped and the user turns around it merge', () => {
  const request = anthropic.buildRequest({ model: 'm', system: '', tools: [], maxOutputTokens: 10, messages: [
    { role: 'user', text: 'One' },
    { role: 'assistant', text: '', toolCalls: [], replay: { provider: 'anthropic', items: [] } },
    { role: 'assistant', text: '', toolCalls: [] },
    { role: 'user', text: 'Two' },
  ] });
  assert.deepEqual((request.body as { messages: unknown[] }).messages, [{ role: 'user', content: [{ type: 'text', text: 'One' }, { type: 'text', text: 'Two' }] }]);
});

test('a failed read ends in an error event, with the code of a TransportError', async () => {
  const start = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n';
  for (const [thrown, expectedError] of [
    [new TransportError('overloaded', 0, 'x'.repeat(600)), { type: 'error', code: 'overloaded', message: 'x'.repeat(500) }],
    [new TypeError('boom'), { type: 'error', code: 'bad-stream', message: 'Could not read stream' }],
  ] as const) {
    const source = (async function* () { yield new TextEncoder().encode(start); throw thrown; })();
    assert.deepEqual(await events(source), [{ type: 'text', text: 'Hel' }, expectedError]);
  }
});


test('ping and unknown events are ignored', async () => {
  const sse = 'event: ping\ndata: {"type":"ping"}\n\nevent: future_event\ndata: {"type":"future_event","extra":true}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
  assert.deepEqual(await events(chunks(new TextEncoder().encode(sse), 1)), [{ type: 'finish', reason: 'stop', replay: { provider: 'anthropic', items: [] } }]);
});

test('an empty text block is not kept for the next request', async () => {
  const stream = [
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
    { type: 'message_stop' },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  const events = [];
  for await (const event of anthropic.parse((async function* () { yield new TextEncoder().encode(stream); })())) events.push(event);
  assert.deepEqual(events, [{ type: 'finish', reason: 'length', replay: { provider: 'anthropic', items: [] } }]);
});
