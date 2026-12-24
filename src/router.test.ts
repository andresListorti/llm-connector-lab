import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Connector, ConnectorErrorCode, ProviderId, StreamEvent, Transport, WireRequest } from './types.ts';
import { TransportError } from './types.ts';
import { chooseModels, exampleCatalog } from './catalog.ts';
import type { ModelEntry } from './catalog.ts';
import { streamWithFallback } from './router.ts';

function entry(provider: ProviderId, model: string, tier: ModelEntry['tier'] = 'fast'): ModelEntry {
  return { provider, model, tier, tools: true, structured: true, contextTokens: 1000 };
}

function connector(id: ProviderId, events: StreamEvent[]): Connector {
  return {
    id,
    buildRequest(input) { return { provider: id, path: '/', headers: {}, body: input }; },
    async *parse() { yield* events; },
  };
}

const input = { system: '', messages: [{ role: 'user' as const, text: 'Hi' }], tools: [], maxOutputTokens: 10 };
const terminalError = (code: ConnectorErrorCode): StreamEvent => ({ type: 'error', code, message: code });
const finish: StreamEvent = { type: 'finish', reason: 'stop', replay: { provider: 'openai', items: [] } };

 test('example catalog contains two synthetic choices per provider', () => {
  assert.equal(exampleCatalog.length, 6);
  assert.deepEqual(exampleCatalog.map(({ provider, model }) => `${provider}:${model}`).sort(), [
    'anthropic:example-fast', 'anthropic:example-strong', 'gemini:example-fast', 'gemini:example-strong', 'openai:example-fast', 'openai:example-strong',
  ]);
});

test('chooseModels filters capability and context, then prioritizes requested tier stably', () => {
  const catalog = [entry('openai', 'fast-a'), entry('gemini', 'strong-a', 'strong'), { ...entry('anthropic', 'no-tools'), tools: false }, { ...entry('gemini', 'too-small'), contextTokens: 4 }, entry('anthropic', 'fast-b')];
  const selected = chooseModels({ tier: 'strong', tools: true, structured: false, inputTokens: 5 }, catalog);
  assert.deepEqual(selected.map(({ model }) => model), ['strong-a', 'fast-a', 'fast-b']);
});

test('streamWithFallback tries the next model for transient transport failure', async () => {
  const first = entry('openai', 'a');
  const second = entry('gemini', 'b');
  const attempted: string[] = [];
  const connectors = { openai: connector('openai', [finish]), gemini: connector('gemini', [finish]) };
  const transports: Partial<Record<ProviderId, Transport>> = {
    openai: async () => { attempted.push('a'); throw new TransportError('rate-limit', 429, 'busy'); },
    gemini: async () => { attempted.push('b'); return (async function* () { yield new Uint8Array(); })(); },
  };
  const output = [];
  for await (const event of streamWithFallback({ entries: [first, second], connectors, transports, input, signal: new AbortController().signal })) output.push(event);
  assert.deepEqual(attempted, ['a', 'b']);
  assert.deepEqual(output, [{ entry: second, event: finish }]);
});

test('streamWithFallback retries yielded transient errors only before visible output', async () => {
  const first = entry('openai', 'a');
  const second = entry('gemini', 'b');
  const transports: Partial<Record<ProviderId, Transport>> = { openai: async () => (async function* () { yield new Uint8Array(); })(), gemini: async () => (async function* () { yield new Uint8Array(); })() };
  const result = [];
  for await (const item of streamWithFallback({ entries: [first, second], connectors: { openai: connector('openai', [terminalError('overloaded')]), gemini: connector('gemini', [finish]) }, transports, input, signal: new AbortController().signal })) result.push(item);
  assert.deepEqual(result, [{ entry: second, event: finish }]);

  const partial = [];
  const visible = { type: 'text', text: 'already sent' } as const;
  for await (const item of streamWithFallback({ entries: [first, second], connectors: { openai: connector('openai', [visible, terminalError('rate-limit')]), gemini: connector('gemini', [finish]) }, transports, input, signal: new AbortController().signal })) partial.push(item);
  assert.deepEqual(partial, [{ entry: first, event: visible }, { entry: first, event: terminalError('rate-limit') }]);
});

test('streamWithFallback yields one invalid-request error for empty or unavailable entries', async () => {
  const result = [];
  for await (const item of streamWithFallback({ entries: [], connectors: {}, transports: {}, input, signal: new AbortController().signal })) result.push(item);
  assert.equal(result.length, 1);
  assert.equal(result[0]?.event.type, 'error');
  if (result[0]?.event.type === 'error') assert.equal(result[0].event.code, 'invalid-request');
});

test('streamWithFallback does not fall back after abort', async () => {
  const controller = new AbortController();
  const first = entry('openai', 'a');
  const second = entry('gemini', 'b');
  let called = 0;
  const transport: Transport = async (_request: WireRequest, signal) => {
    called++;
    controller.abort();
    signal.throwIfAborted();
    return (async function* () { yield new Uint8Array(); })();
  };
  const events = [];
  for await (const item of streamWithFallback({ entries: [first, second], connectors: { openai: connector('openai', [finish]), gemini: connector('gemini', [finish]) }, transports: { openai: transport, gemini: transport }, input, signal: controller.signal })) events.push(item);
  assert.equal(called, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.event.type, 'error');
});


test('streamWithFallback never retries after a tool call and yields the final transient failure', async () => {
  const first = entry('openai', 'a');
  const second = entry('gemini', 'b');
  const transports: Partial<Record<ProviderId, Transport>> = {
    openai: async () => (async function* () { yield new Uint8Array(); })(),
    gemini: async () => { throw new TransportError('overloaded', 503, 'last busy'); },
  };
  const toolEvent: StreamEvent = { type: 'tool-call', call: { id: 'c1', name: 'lookup', args: {} } };
  const afterTool = [];
  for await (const item of streamWithFallback({ entries: [first, second], connectors: { openai: connector('openai', [toolEvent, terminalError('overloaded')]), gemini: connector('gemini', [finish]) }, transports, input, signal: new AbortController().signal })) afterTool.push(item);
  assert.deepEqual(afterTool, [{ entry: first, event: toolEvent }, { entry: first, event: terminalError('overloaded') }]);

  const finalFailure = [];
  for await (const item of streamWithFallback({ entries: [second], connectors: { gemini: connector('gemini', [finish]) }, transports, input, signal: new AbortController().signal })) finalFailure.push(item);
  assert.deepEqual(finalFailure, [{ entry: second, event: { type: 'error', code: 'overloaded', message: 'last busy' } }]);
});
