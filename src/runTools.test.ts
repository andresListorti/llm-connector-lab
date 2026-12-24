import assert from 'node:assert/strict';
import test from 'node:test';
import { runTools } from './runTools.ts';
import type { CallTool, RunToolsEvent } from './runTools.ts';
import { TransportError } from './types.ts';
import type { ChatInput, Connector, Message, Replay, StreamEvent, ToolCall, Transport } from './types.ts';

const input: ChatInput = {
  model: 'm', system: 's', maxOutputTokens: 100,
  messages: [{ role: 'user', text: 'Where is my order?' }],
  tools: [{ name: 'get_order', description: 'Find', inputSchema: { type: 'object' } }],
};
const user = input.messages[0]!;
const replay = (n: number): Replay => ({ provider: 'openai', items: [n] });
const call = (id: string, name = 'get_order'): ToolCall => ({ id, name, args: { id } });
const toolCall = (id: string, name?: string): StreamEvent => ({ type: 'tool-call', call: call(id, name) });
const text = (value: string): StreamEvent => ({ type: 'text', text: value });
const finish = (reason: 'stop' | 'tool-calls' | 'length' | 'filtered', n = 1): StreamEvent => ({ type: 'finish', reason, replay: replay(n) });
const ok: CallTool = async c => ({ text: `ok ${c.id}`, isError: false });
const assistant = (value: string, toolCalls: ToolCall[], n: number): Message => ({ role: 'assistant', text: value, toolCalls, replay: replay(n) });
const result = (id: string, value: string, isError = false, name = 'get_order'): Message => ({ role: 'tool', callId: id, name, text: value, isError });

/** A connector that plays one scripted turn per request and records what it was asked. */
function scripted(...turns: StreamEvent[][]) {
  const seen: Message[][] = [];
  const connector: Connector = {
    id: 'openai',
    buildRequest(request) {
      seen.push(structuredClone(request.messages));
      return { provider: 'openai', path: '/x', headers: {}, body: {} };
    },
    async *parse() {
      yield* turns[Math.min(seen.length, turns.length) - 1]!;
    },
  };
  const transport: Transport = async () => (async function* () {})();
  return { connector, transport, seen };
}

type Options = Parameters<typeof runTools>[0];
async function run(model: ReturnType<typeof scripted>, options: Partial<Options> = {}, onEvent?: (event: RunToolsEvent) => void): Promise<RunToolsEvent[]> {
  const events: RunToolsEvent[] = [];
  const source = runTools({ connector: model.connector, transport: model.transport, input, callTool: ok, maxSteps: 5, signal: new AbortController().signal, ...options });
  for await (const event of source) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
}
const done = (events: RunToolsEvent[]) => {
  const last = events.at(-1);
  assert.ok(last?.type === 'done');
  return last;
};

test('runs calls in order, sends results back and keeps replay', async () => {
  const model = scripted([text('Let me '), text('check.'), toolCall('a'), toolCall('b'), finish('tool-calls', 1)], [text('Done'), finish('stop', 2)]);
  const order: string[] = [];
  const callTool: CallTool = async c => {
    order.push(`start ${c.id}`);
    await new Promise(resolve => setImmediate(resolve));
    order.push(`end ${c.id}`);
    return { text: `ok ${c.id}`, isError: false };
  };
  const events = await run(model, { callTool });
  const history = [user, assistant('Let me check.', [call('a'), call('b')], 1), result('a', 'ok a'), result('b', 'ok b')];
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b']);
  assert.deepEqual(model.seen, [[user], history]);
  assert.deepEqual(events, [
    text('Let me '), text('check.'), toolCall('a'), toolCall('b'), finish('tool-calls', 1),
    { type: 'tool-result', call: call('a'), text: 'ok a', isError: false },
    { type: 'tool-result', call: call('b'), text: 'ok b', isError: false },
    text('Done'), finish('stop', 2),
    { type: 'done', reason: 'stop', messages: [...history, assistant('Done', [], 2)] },
  ]);
  assert.equal(input.messages.length, 1);
});

test('a tool that throws gives isError and the loop goes on', async () => {
  const model = scripted([toolCall('a'), toolCall('b'), finish('tool-calls')], [finish('stop', 2)]);
  const callTool: CallTool = async c => {
    if (c.id === 'a') throw new Error('database down');
    return { text: 'ok b', isError: false };
  };
  const events = await run(model, { callTool });
  assert.deepEqual(model.seen[1]!.slice(2), [result('a', 'database down', true), result('b', 'ok b')]);
  assert.equal(done(events).reason, 'stop');
});

test('a tool that was not offered is refused and never reaches callTool', async () => {
  const model = scripted([toolCall('a', 'delete_all'), finish('tool-calls')], [finish('stop', 2)]);
  const called: ToolCall[] = [];
  const callTool: CallTool = async c => { called.push(c); return { text: '', isError: false }; };
  await run(model, { callTool });
  assert.deepEqual(called, []);
  assert.deepEqual(model.seen[1]!.slice(2), [result('a', 'Tool "delete_all" was not offered', true, 'delete_all')]);
});

test('stops at maxSteps with every call answered', async () => {
  const model = scripted([toolCall('a'), finish('tool-calls')]);
  const events = await run(model, { maxSteps: 3 });
  assert.equal(model.seen.length, 3);
  assert.equal(done(events).reason, 'max-steps');
  assert.deepEqual(done(events).messages.at(-1), result('a', 'ok a'));
  assert.equal(done(events).messages.length, 7);
});

for (const reason of ['length', 'filtered'] as const) {
  test(`${reason} ends the loop with that reason`, async () => {
    const events = await run(scripted([text('par'), finish(reason)]));
    assert.deepEqual(done(events), { type: 'done', reason, messages: [user, assistant('par', [], 1)] });
  });
}

test('an error event ends the loop and leaves the unfinished turn out', async () => {
  const events = await run(scripted([text('Hel'), { type: 'error', code: 'overloaded', message: 'busy' }]));
  assert.deepEqual(events, [text('Hel'), { type: 'error', code: 'overloaded', message: 'busy' }, { type: 'done', reason: 'error', messages: [user] }]);
});

test('a TransportError becomes an error event', async () => {
  const transport: Transport = async () => { throw new TransportError('rate-limit', 429, 'slow down'); };
  const events = await run(scripted([]), { transport });
  assert.deepEqual(events, [{ type: 'error', code: 'rate-limit', message: 'slow down' }, { type: 'done', reason: 'error', messages: [user] }]);
});

test('an error that is not a TransportError is not hidden', async () => {
  const transport: Transport = async () => { throw new TypeError('bug'); };
  await assert.rejects(run(scripted([]), { transport }), /bug/);
});

test('a stream without a terminal event, or tool-calls without calls, is bad-stream', async () => {
  for (const turn of [[text('x')], [finish('tool-calls')]]) {
    const model = scripted(turn);
    const events = await run(model);
    const error = events.at(-2);
    assert.ok(error?.type === 'error');
    assert.equal(error.code, 'bad-stream');
    assert.equal(done(events).reason, 'error');
    assert.equal(model.seen.length, 1);
  }
});

test('an abort before the start sends no request', async () => {
  const model = scripted([finish('stop')]);
  const events = await run(model, { signal: AbortSignal.abort() });
  assert.equal(model.seen.length, 0);
  assert.deepEqual(events, [{ type: 'done', reason: 'error', messages: [user] }]);
});

test('an abort during a tool starts no other tool and no other request', async () => {
  const model = scripted([toolCall('a'), toolCall('b'), finish('tool-calls')]);
  const controller = new AbortController();
  const started: string[] = [];
  // Never settles: the loop must not wait for a tool that ignores its signal.
  const callTool: CallTool = c => { started.push(c.id); controller.abort(); return new Promise(() => {}); };
  const events = await run(model, { callTool, signal: controller.signal });
  assert.deepEqual(started, ['a']);
  assert.equal(model.seen.length, 1);
  assert.equal(done(events).reason, 'error');
  assert.deepEqual(done(events).messages.slice(2), [result('a', 'Aborted', true), result('b', 'Aborted', true)]);
});

test('an abort while the consumer holds the finish event starts no tool', async () => {
  const controller = new AbortController();
  const started: string[] = [];
  const callTool: CallTool = async c => { started.push(c.id); return { text: '', isError: false }; };
  const events = await run(scripted([toolCall('a'), finish('tool-calls')]), { callTool, signal: controller.signal }, event => {
    if (event.type === 'finish') controller.abort();
  });
  assert.deepEqual(started, []);
  assert.equal(done(events).reason, 'error');
});

test('an abort mid-stream ends without the connector error it causes', async () => {
  const controller = new AbortController();
  const model = scripted([text('a'), { type: 'error', code: 'bad-stream', message: 'Could not read stream' }]);
  const events = await run(model, { signal: controller.signal }, () => controller.abort());
  assert.deepEqual(events, [text('a'), { type: 'done', reason: 'error', messages: [user] }]);
});
