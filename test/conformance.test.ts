import './noNetwork.ts';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import * as lab from '../src/index.ts';
import type { Connector, ProviderId } from '../src/types.ts';

type Normal =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; call: { id: number; name: string; args: Record<string, unknown> } }
  | { type: 'finish'; reason: string }
  | { type: 'error'; code: string };

const connectors: [ProviderId, Connector][] = [['openai', lab.openai], ['anthropic', lab.anthropic], ['gemini', lab.gemini]];

async function normalized(connector: Connector, bytes: Uint8Array, size: number): Promise<Normal[]> {
  const source = (async function* () {
    for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
  })();
  const result: Normal[] = [];
  let calls = 0;
  for await (const event of connector.parse(source)) {
    const last = result.at(-1);
    if (event.type === 'text' && last?.type === 'text') last.text += event.text;
    else if (event.type === 'text') result.push({ type: 'text', text: event.text });
    else if (event.type === 'tool-call') result.push({ type: 'tool-call', call: { ...event.call, id: ++calls } });
    else if (event.type === 'finish') result.push({ type: 'finish', reason: event.reason });
    else result.push({ type: 'error', code: event.code });
  }
  return result;
}

const order = (id: number, orderId: string): Normal => ({ type: 'tool-call', call: { id, name: 'get_order', args: { id: orderId } } });
const stories: Record<string, Normal[]> = {
  text: [{ type: 'text', text: 'Hello, world.' }, { type: 'finish', reason: 'stop' }],
  'one-tool': [{ type: 'text', text: 'Let me check.' }, order(1, 'A-17'), { type: 'finish', reason: 'tool-calls' }],
  'parallel-tools': [order(1, 'A-17'), order(2, 'B-42'), { type: 'finish', reason: 'tool-calls' }],
  'cut-args': [{ type: 'finish', reason: 'length' }],
  error: [{ type: 'text', text: 'Hel' }, { type: 'error', code: 'overloaded' }],
  structured: [{ type: 'text', text: '{"status":"shipped","items":2}' }, { type: 'finish', reason: 'stop' }],
};

/** Server-sent events written from docs/wire; `event:` repeats `type` where the provider has one. */
const sse = (...events: Record<string, unknown>[]) => new TextEncoder().encode(
  events.map(event => `${typeof event.type === 'string' ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`).join(''),
);

// A call the provider reports as complete, whose arguments are not a JSON object.
const badArguments: Record<ProviderId, Uint8Array> = {
  openai: sse(
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_order', arguments: '{"id":' } },
    { type: 'response.completed', response: {} },
  ),
  anthropic: sse(
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_order', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"id":' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  ),
  gemini: sse({ candidates: [{ content: { parts: [{ functionCall: { name: 'get_order', args: '{"id":' } }] }, finishReason: 'STOP' }] }),
};

for (const [id, connector] of connectors) {
  for (const [name, expected] of Object.entries(stories)) {
    test(`${id}: ${name} tells the shared story`, async () => {
      const bytes = await readFile(new URL(`../fixtures/${id}/${name}.sse`, import.meta.url));
      assert.deepEqual(await normalized(connector, bytes, bytes.length), expected);
      assert.deepEqual(await normalized(connector, bytes, 1), expected);
    });
  }
  test(`${id}: unreadable arguments on a completed call are bad-stream, never a call`, async () => {
    const bytes = badArguments[id];
    assert.deepEqual(await normalized(connector, bytes, bytes.length), [{ type: 'error', code: 'bad-stream' }]);
  });
}

test('anthropic: a tool block that never closes is bad-stream, never a call', async () => {
  const bytes = sse(
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_order', input: {} } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  );
  assert.deepEqual(await normalized(lab.anthropic, bytes, bytes.length), [{ type: 'error', code: 'bad-stream' }]);
});

test('the public entry point exports every connector in src/connectors', async () => {
  const files = await readdir(new URL('../src/connectors/', import.meta.url));
  const ids = files.filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts')).map(file => file.slice(0, -3));
  const exported = lab as Record<string, unknown>;
  for (const id of ids) assert.equal((exported[id] as Connector | undefined)?.id, id, `src/index.ts must export ${id}`);
  for (const name of ['runTools', 'mcpTools', 'fixtureTransport', 'localTransport', 'byokTransport', 'TransportError']) {
    assert.equal(typeof exported[name], 'function', name);
  }
});
