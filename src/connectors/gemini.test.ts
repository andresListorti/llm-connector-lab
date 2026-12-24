import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gemini } from './gemini.ts';
import { TransportError } from '../types.ts';
import type { ChatInput, StreamEvent } from '../types.ts';

const fixtureNames = ['text', 'one-tool', 'parallel-tools', 'cut-args', 'error', 'structured'] as const;
const base: ChatInput = { model: 'gemini-2.5-flash', system: '', messages: [], tools: [], maxOutputTokens: 256 };
const bytes = (value: string) => new TextEncoder().encode(value);
async function* oneByteAtATime(value: Uint8Array) { for (const byte of value) yield Uint8Array.of(byte); }
async function collect(source: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> { const result: StreamEvent[] = []; for await (const event of source) result.push(event); return result; }
async function events(data: Uint8Array): Promise<StreamEvent[]> { return collect(gemini.parse((async function* () { yield data; })())); }

const expected: Record<(typeof fixtureNames)[number], StreamEvent[]> = {
  text: [{ type: 'text', text: 'Hello, ' }, { type: 'text', text: 'world.' }, { type: 'finish', reason: 'stop', replay: { provider: 'gemini', items: [{ text: 'Hello, ' }, { text: 'world.' }] } }],
  'one-tool': [{ type: 'text', text: 'Let me check.' }, { type: 'tool-call', call: { id: 'A-17-call', name: 'get_order', args: { id: 'A-17' } } }, { type: 'finish', reason: 'tool-calls', replay: { provider: 'gemini', items: [{ text: 'Let me check.' }, { functionCall: { id: 'A-17-call', name: 'get_order', args: { id: 'A-17' } } }] } }],
  'parallel-tools': [{ type: 'tool-call', call: { id: 'A-17-call', name: 'get_order', args: { id: 'A-17' } } }, { type: 'tool-call', call: { id: 'B-42-call', name: 'get_order', args: { id: 'B-42' } } }, { type: 'finish', reason: 'tool-calls', replay: { provider: 'gemini', items: [{ functionCall: { id: 'A-17-call', name: 'get_order', args: { id: 'A-17' } } }, { functionCall: { id: 'B-42-call', name: 'get_order', args: { id: 'B-42' } } }] } }],
  'cut-args': [{ type: 'finish', reason: 'length', replay: { provider: 'gemini', items: [] } }],
  error: [{ type: 'text', text: 'Hel' }, { type: 'error', code: 'overloaded', message: 'synthetic overload' }],
  structured: [{ type: 'text', text: '{"status":"shipped",' }, { type: 'text', text: '"items":2}' }, { type: 'finish', reason: 'stop', replay: { provider: 'gemini', items: [{ text: '{"status":"shipped",' }, { text: '"items":2}' }] } }],
};

for (const name of fixtureNames) test(`Gemini fixture ${name} yields exact events whole and bytewise`, async () => {
  const raw = await readFile(new URL(`../../fixtures/gemini/${name}.sse`, import.meta.url));
  assert.deepEqual(await events(raw), expected[name]);
  assert.deepEqual(await collect(gemini.parse(oneByteAtATime(raw))), expected[name]);
});

test('buildRequest maps conversation, schema, tool results and signed replay exactly', () => {
  const input: ChatInput = { ...base, system: 'Be exact.', tools: [{ name: 'get_order', description: 'Find order', inputSchema: { type: 'object' } }], outputSchema: { type: 'object' }, messages: [
    { role: 'user', text: 'Start' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'one', name: 'get_order', args: { id: 'A-17' } }, { id: 'two', name: 'get_order', args: { id: 'B-42' } }] },
    { role: 'tool', callId: 'one', name: 'get_order', text: 'found', isError: false },
    { role: 'tool', callId: 'two', name: 'get_order', text: 'failed', isError: true },
    { role: 'user', text: 'Continue' },
    { role: 'assistant', text: '', toolCalls: [], replay: { provider: 'gemini', items: [{ text: 'thought', thought: true, thoughtSignature: 'sig-a' }, { functionCall: { name: 'get_order', args: { id: 'C-3' } }, thoughtSignature: 'sig-b' }] } },
  ] };
  assert.deepEqual(gemini.buildRequest(input), { provider: 'gemini', path: '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse', headers: { 'content-type': 'application/json' }, body: {
    systemInstruction: { parts: [{ text: 'Be exact.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Start' }] },
      { role: 'model', parts: [{ functionCall: { id: 'one', name: 'get_order', args: { id: 'A-17' } }, thoughtSignature: 'skip_thought_signature_validator' }, { functionCall: { id: 'two', name: 'get_order', args: { id: 'B-42' } } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'one', name: 'get_order', response: { output: 'found' } } }, { functionResponse: { id: 'two', name: 'get_order', response: { error: 'failed' } } }] },
      { role: 'user', parts: [{ text: 'Continue' }] },
      { role: 'model', parts: [{ text: 'thought', thought: true, thoughtSignature: 'sig-a' }, { functionCall: { name: 'get_order', args: { id: 'C-3' } }, thoughtSignature: 'sig-b' }] },
    ],
    tools: [{ functionDeclarations: [{ name: 'get_order', description: 'Find order', parametersJsonSchema: { type: 'object' } }] }],
    generationConfig: { maxOutputTokens: 256, responseMimeType: 'application/json', responseJsonSchema: { type: 'object' } },
  } });
});

test('missing call ids are synthetic only in emitted calls, never replay or functionResponse', async () => {
  const wire = 'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_order","args":{"id":"A"}}},{"functionCall":{"name":"get_order","args":{"id":"B"}}}]},"finishReason":"STOP"}]}\n\n';
  const parsed = await events(bytes(wire));
  const idsOf = (source: StreamEvent[]) => source.flatMap(event => event.type === 'tool-call' ? [event.call.id] : []);
  const ids = [...idsOf(parsed), ...idsOf(await events(bytes(wire)))];
  assert.equal(new Set(ids).size, 4, 'ids must differ inside a stream and between streams');
  for (const id of ids) assert.match(id, /^gemini-call-[0-9a-f]{8}-[0-9a-f-]{27}$/);
  assert.deepEqual((parsed.at(-1) as Extract<StreamEvent, { type: 'finish' }>).replay.items, [{ functionCall: { name: 'get_order', args: { id: 'A' } } }, { functionCall: { name: 'get_order', args: { id: 'B' } } }]);
  const request = gemini.buildRequest({ ...base, messages: [{ role: 'tool', callId: 'gemini-call-1', name: 'get_order', text: 'ok', isError: false }] });
  assert.deepEqual((request.body as { contents: unknown[] }).contents, [{ role: 'user', parts: [{ functionResponse: { name: 'get_order', response: { output: 'ok' } } }] }]);
});

test('thought parts are not emitted as text; prompt blocks, cut streams and post-finish usage are handled', async () => {
  assert.deepEqual(await events(bytes('data: {"candidates":[{"content":{"parts":[{"text":"secret thought","thought":true,"thoughtSignature":"x"},{"text":"visible"}]},"finishReason":"STOP"}]}\n\n')), [
    { type: 'text', text: 'visible' }, { type: 'finish', reason: 'stop', replay: { provider: 'gemini', items: [{ text: 'secret thought', thought: true, thoughtSignature: 'x' }, { text: 'visible' }] } },
  ]);
  assert.deepEqual(await events(bytes('data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n')), [{ type: 'finish', reason: 'filtered', replay: { provider: 'gemini', items: [] } }]);
  assert.deepEqual(await events(bytes('data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\n')), [{ type: 'text', text: 'partial' }, { type: 'error', code: 'cut-off', message: 'Stream ended before finishReason' }]);
  assert.deepEqual(await events(bytes('data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_order","args":{}}}]},"finishReason":"SAFETY"}]}\n\ndata: {"usageMetadata":{"totalTokenCount":2}}\n\n')), [{ type: 'finish', reason: 'filtered', replay: { provider: 'gemini', items: [] } }]);
});

test('a turn that did not ask for tools keeps no functionCall in replay, and an empty turn is not sent', async () => {
  const cut = await events(bytes('data: {"candidates":[{"content":{"parts":[{"text":"Wait"},{"functionCall":{"name":"get_order","args":{}}}]},"finishReason":"MAX_TOKENS"}]}\n\n'));
  assert.deepEqual(cut.at(-1), { type: 'finish', reason: 'length', replay: { provider: 'gemini', items: [{ text: 'Wait' }] } });
  const request = gemini.buildRequest({ ...base, messages: [
    { role: 'user', text: 'One' },
    { role: 'assistant', text: '', toolCalls: [], replay: { provider: 'gemini', items: [] } },
    { role: 'assistant', text: '', toolCalls: [] },
    { role: 'user', text: 'Two' },
  ] });
  assert.deepEqual((request.body as { contents: unknown[] }).contents, [{ role: 'user', parts: [{ text: 'One' }] }, { role: 'user', parts: [{ text: 'Two' }] }]);
});

test('a rebuilt call with a made up id is sent without it', () => {
  const request = gemini.buildRequest({ ...base, messages: [{ role: 'assistant', text: 'Hm', toolCalls: [{ id: 'gemini-call-x', name: 'get_order', args: {} }] }] });
  assert.deepEqual((request.body as { contents: unknown[] }).contents, [
    { role: 'model', parts: [{ text: 'Hm' }, { functionCall: { name: 'get_order', args: {} }, thoughtSignature: 'skip_thought_signature_validator' }] },
  ]);
});

test('a failed read ends in an error event, with the code of a TransportError', async () => {
  const start = 'data: {"candidates":[{"content":{"parts":[{"text":"Hel"}]}}]}\n\n';
  for (const [thrown, expectedError] of [
    [new TransportError('overloaded', 0, 'x'.repeat(600)), { type: 'error', code: 'overloaded', message: 'x'.repeat(500) }],
    [new TypeError('boom'), { type: 'error', code: 'bad-stream', message: 'Could not read stream' }],
  ] as const) {
    const source = (async function* () { yield bytes(start); throw thrown; })();
    assert.deepEqual(await collect(gemini.parse(source)), [{ type: 'text', text: 'Hel' }, expectedError]);
  }
});
