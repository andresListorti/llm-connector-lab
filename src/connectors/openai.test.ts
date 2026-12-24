import '../../test/noNetwork.ts';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { TransportError } from '../types.ts';
import type { ChatInput, FinishReason, Message, StreamEvent } from '../types.ts';
import { openai } from './openai.ts';

async function* chunks(bytes: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
}
async function events(source: AsyncIterable<Uint8Array>): Promise<StreamEvent[]> {
  const result: StreamEvent[] = [];
  for await (const event of openai.parse(source)) result.push(event);
  return result;
}
const encode = (...list: unknown[]) => new TextEncoder().encode(list.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
const parsed = (...list: unknown[]) => events(chunks(encode(...list), 1));

const message = (text: string) => ({ type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
const functionCall = (n: number, args: string, status = 'completed') => ({ type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: 'get_order', arguments: args, status });
const done = (output_index: number, item: unknown) => ({ type: 'response.output_item.done', output_index, item });
const completed = { type: 'response.completed', response: {} };
const incomplete = (reason: string) => ({ type: 'response.incomplete', response: { incomplete_details: { reason } } });
const finish = (reason: FinishReason, ...items: unknown[]): StreamEvent => ({ type: 'finish', reason, replay: { provider: 'openai', items } });
const toolCall = (n: number, args: Record<string, unknown>): StreamEvent => ({ type: 'tool-call', call: { id: `call_${n}`, name: 'get_order', args } });
const failure = (code: Extract<StreamEvent, { type: 'error' }>['code'], text: string): StreamEvent => ({ type: 'error', code, message: text });

const a17 = '{"id":"A-17"}';
const b42 = '{"id":"B-42"}';
const fixtures: Record<string, StreamEvent[]> = {
  text: [{ type: 'text', text: 'Hello, ' }, { type: 'text', text: 'world.' }, finish('stop', message('Hello, world.'))],
  'one-tool': [{ type: 'text', text: 'Let me check.' }, toolCall(1, { id: 'A-17' }), finish('tool-calls', message('Let me check.'), functionCall(1, a17))],
  'parallel-tools': [toolCall(1, { id: 'A-17' }), toolCall(2, { id: 'B-42' }), finish('tool-calls', functionCall(1, a17), functionCall(2, b42))],
  'cut-args': [finish('length')],
  error: [{ type: 'text', text: 'Hel' }, failure('overloaded', 'busy')],
  structured: [{ type: 'text', text: '{"status":' }, { type: 'text', text: '"shipped","items":2}' }, finish('stop', message('{"status":"shipped","items":2}'))],
};
for (const [name, expected] of Object.entries(fixtures)) test(`${name} fixture parses exactly whole and bytewise`, async () => {
  const bytes = new Uint8Array(await readFile(new URL(`../../fixtures/openai/${name}.sse`, import.meta.url)));
  assert.deepEqual(await events(chunks(bytes, bytes.length)), expected);
  assert.deepEqual(await events(chunks(bytes, 1)), expected);
});

const base: ChatInput = { model: 'gpt-test', system: '', messages: [], tools: [], maxOutputTokens: 321 };
const inputOf = (...messages: Message[]) => (openai.buildRequest({ ...base, messages }).body as { input: unknown[] }).input;

test('buildRequest sends a whole conversation', () => {
  const sealed = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'sealed' };
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
  const request = openai.buildRequest({
    ...base, system: 'Rules', outputSchema: schema,
    tools: [{ name: 'get_order', description: 'Lookup', inputSchema: { type: 'object' } }],
    messages: [
      { role: 'user', text: 'Where is A-17?' },
      { role: 'assistant', text: 'ignored', toolCalls: [], replay: { provider: 'openai', items: [sealed, functionCall(1, a17)] } },
      { role: 'tool', callId: 'call_1', name: 'get_order', text: 'shipped', isError: false },
      { role: 'assistant', text: 'Checking B-42', toolCalls: [{ id: 'call_2', name: 'get_order', args: { id: 'B-42' } }] },
      { role: 'tool', callId: 'call_2', name: 'get_order', text: 'no such order', isError: true },
    ],
  });
  assert.deepEqual(request, {
    provider: 'openai', path: '/v1/responses', headers: { 'content-type': 'application/json' },
    body: {
      model: 'gpt-test', instructions: 'Rules', max_output_tokens: 321, stream: true, store: false,
      tools: [{ type: 'function', name: 'get_order', description: 'Lookup', parameters: { type: 'object' }, strict: false }],
      text: { format: { type: 'json_schema', name: 'answer', strict: true, schema } },
      input: [
        { role: 'user', content: 'Where is A-17?' },
        sealed,
        functionCall(1, a17),
        { type: 'function_call_output', call_id: 'call_1', output: 'shipped' },
        { role: 'assistant', content: 'Checking B-42' },
        { type: 'function_call', call_id: 'call_2', name: 'get_order', arguments: b42 },
        { type: 'function_call_output', call_id: 'call_2', output: 'Tool error: no such order' },
      ],
    },
  });
});

test('buildRequest leaves out empty instructions, tools and output format', () => {
  assert.deepEqual(openai.buildRequest(base).body, { model: 'gpt-test', max_output_tokens: 321, stream: true, store: false, input: [] });
});

test('reasoning without encrypted_content is not sent back', () => {
  const kept = { type: 'reasoning', id: 'rs_2', encrypted_content: 'sealed' };
  const items = [{ type: 'reasoning', id: 'rs_0' }, { type: 'reasoning', id: 'rs_1', encrypted_content: null }, kept, message('Hi')];
  assert.deepEqual(inputOf({ role: 'assistant', text: 'Hi', toolCalls: [], replay: { provider: 'openai', items } }), [kept, message('Hi')]);
});

test('an assistant turn with no items adds nothing', () => {
  assert.deepEqual(inputOf(
    { role: 'assistant', text: '', toolCalls: [] },
    { role: 'assistant', text: 'unused', toolCalls: [], replay: { provider: 'openai', items: [{ type: 'reasoning', id: 'rs_0' }] } },
  ), []);
});

test('another provider\'s replay is rebuilt from text and calls', () => {
  assert.deepEqual(inputOf({ role: 'assistant', text: 'Hi', toolCalls: [], replay: { provider: 'gemini', items: [{ text: 'Hi' }] } }), [{ role: 'assistant', content: 'Hi' }]);
});

test('calls and replay items follow output_index, and the call id is call_id', async () => {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [] };
  assert.deepEqual(await parsed(done(2, functionCall(2, b42)), done(0, reasoning), done(1, functionCall(1, a17)), completed), [
    toolCall(1, { id: 'A-17' }), toolCall(2, { id: 'B-42' }), finish('tool-calls', reasoning, functionCall(1, a17), functionCall(2, b42)),
  ]);
});

test('a refusal is text, ends as filtered and drops any call', async () => {
  const refusal = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'refusal', refusal: 'No.' }] };
  assert.deepEqual(await parsed({ type: 'response.refusal.delta', delta: 'No.' }, done(0, refusal), done(1, functionCall(1, a17)), completed), [
    { type: 'text', text: 'No.' }, finish('filtered', refusal),
  ]);
});

test('an incomplete response is length or filtered, with no call, not even in the replay', async () => {
  for (const [why, reason] of [['max_output_tokens', 'length'], ['content_filter', 'filtered']] as const) {
    assert.deepEqual(await parsed(done(0, message('Hi')), done(1, functionCall(1, a17)), incomplete(why)), [finish(reason, message('Hi'))]);
  }
  assert.deepEqual(await parsed(incomplete('other')), [failure('bad-stream', 'Unsupported incomplete reason')]);
});

test('arguments must be a JSON object; an empty string means no arguments', async () => {
  for (const args of ['{"id":', '[1]', '"A-17"', 'null', '  ']) {
    assert.deepEqual(await parsed(done(0, functionCall(1, a17)), done(1, functionCall(2, args)), completed), [failure('bad-stream', 'Invalid tool arguments')], args);
  }
  assert.deepEqual(await parsed(done(0, functionCall(1, '')), completed), [toolCall(1, {}), finish('tool-calls', functionCall(1, ''))]);
});

test('a call that was announced but never completed is bad-stream', async () => {
  const added = { type: 'response.output_item.added', output_index: 0, item: functionCall(1, '', 'in_progress') };
  assert.deepEqual(await parsed(added, completed), [failure('bad-stream', 'Incomplete tool call')]);
});

test('failed and error events map to our codes, keeping the message', async () => {
  const codes = [['rate_limit_exceeded', 'rate-limit'], ['server_error', 'overloaded'], ['server_is_overloaded', 'overloaded'], ['invalid_prompt', 'invalid-request']] as const;
  for (const [code, mapped] of codes) {
    const expected = [failure(mapped, 'why')];
    assert.deepEqual(await parsed({ type: 'response.failed', response: { error: { code, message: 'why' } } }), expected);
    assert.deepEqual(await parsed({ type: 'error', code, message: 'why' }), expected);
  }
  assert.deepEqual(await parsed({ type: 'error', code: 'server_error', message: 'x'.repeat(600) }), [failure('overloaded', 'x'.repeat(500))]);
});

test('empty deltas, reasoning and unknown events emit nothing, and nothing follows the end', async () => {
  assert.deepEqual(await parsed(
    { type: 'response.output_text.delta', delta: '' },
    { type: 'response.reasoning_summary_text.delta', delta: 'thinking' },
    { type: 'response.future_event' },
    completed,
    { type: 'response.output_text.delta', delta: 'late' },
  ), [finish('stop')]);
});

test('a stream without a terminal event is cut-off, with no call', async () => {
  assert.deepEqual(await parsed(done(0, functionCall(1, a17))), [failure('cut-off', 'Stream ended before the response finished')]);
});

test('data that is not JSON or lacks a needed field is bad-stream', async () => {
  assert.deepEqual(await events(chunks(new TextEncoder().encode('data: nope\n\n'), 1)), [failure('bad-stream', 'Invalid JSON')]);
  const broken = [
    [], {}, { type: 'response.output_text.delta' }, { type: 'response.output_item.done', item: message('Hi') },
    { type: 'response.output_item.done', output_index: 0 }, done(0, { type: 'function_call', call_id: 'c', name: 'n' }),
    done(0, { type: 'function_call', name: 'n', arguments: '{}' }), { type: 'response.incomplete' },
  ];
  for (const event of broken) {
    const got = await parsed(event, completed);
    assert.deepEqual(got.map(e => e.type === 'error' ? e.code : e.type), ['bad-stream'], JSON.stringify(event));
  }
});

async function* failing(error: Error, ...list: unknown[]): AsyncIterable<Uint8Array> {
  yield encode(...list);
  throw error;
}

test('a TransportError while reading keeps its own code and message; other failures are bad-stream', async () => {
  const delta = { type: 'response.output_text.delta', delta: 'Hel' };
  assert.deepEqual(await events(failing(new TransportError('rate-limit', 429, 'y'.repeat(600)), delta)), [{ type: 'text', text: 'Hel' }, failure('rate-limit', 'y'.repeat(500))]);
  assert.deepEqual(await events(failing(new Error('socket'))), [failure('bad-stream', 'Could not read stream')]);
});

test('a failure while closing the stream adds no second ending', async () => {
  const source = (async function* () {
    try {
      yield encode(completed);
      yield encode(completed);
    } finally {
      throw new TransportError('overloaded', 0, 'close failed');
    }
  })();
  assert.deepEqual(await events(source), [finish('stop')]);
});

test('a cut turn leaves out the reasoning whose item never arrived or was left out', async () => {
  const reasoning = (id: string) => ({ type: 'reasoning', id, summary: [], encrypted_content: 'synthetic' });
  const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Hi' }] };
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_order', arguments: '{}' };
  const items = [reasoning('rs_1'), message, reasoning('rs_2'), call, reasoning('rs_3')];
  const stream = [
    ...items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  const events = [];
  for await (const event of openai.parse((async function* () { yield new TextEncoder().encode(stream); })())) events.push(event);
  assert.deepEqual(events, [{ type: 'finish', reason: 'length', replay: { provider: 'openai', items: [reasoning('rs_1'), message] } }]);
});
