import './noNetwork.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { anthropic } from '../src/connectors/anthropic.ts';
import { gemini } from '../src/connectors/gemini.ts';
import type { ChatInput, Connector, Message, ToolCall } from '../src/types.ts';

const tools = [{ name: 'get_order', description: 'Find order', inputSchema: { type: 'object' } }];
const input = (messages: Message[]): ChatInput => ({ model: 'm', system: '', messages, tools, maxOutputTokens: 64 });

/** Parses one tool turn and returns it as the assistant message and its calls. */
async function turn(connector: Connector, wire: string): Promise<{ message: Message; calls: ToolCall[] }> {
  const calls: ToolCall[] = [];
  let text = '';
  for await (const event of connector.parse((async function* () { yield new TextEncoder().encode(wire); })())) {
    if (event.type === 'text') text += event.text;
    if (event.type === 'tool-call') calls.push(event.call);
    if (event.type === 'finish') return { message: { role: 'assistant', text, toolCalls: calls, replay: event.replay }, calls };
  }
  throw new Error('No finish');
}
const answer = (call: ToolCall, text: string): Message => ({ role: 'tool', callId: call.id, name: call.name, text, isError: false });

test('two Gemini turns without ids can be continued by Anthropic', async () => {
  const wire = (id: string) => `data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_order","args":{"id":"${id}"}},"thoughtSignature":"sig"}]},"finishReason":"STOP"}]}\n\n`;
  const first = await turn(gemini, wire('A-17'));
  const second = await turn(gemini, wire('B-42'));
  const one = first.calls[0]!;
  const two = second.calls[0]!;
  assert.notEqual(one.id, two.id);
  assert.match(one.id, /^gemini-call-[A-Za-z0-9-]+$/);

  const request = anthropic.buildRequest(input([
    { role: 'user', text: 'Where are they?' }, first.message, answer(one, 'shipped'), second.message, answer(two, 'lost'),
  ]));
  assert.deepEqual(request.body, {
    model: 'm', max_tokens: 64, stream: true,
    tools: [{ name: 'get_order', description: 'Find order', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Where are they?' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: one.id, name: 'get_order', input: { id: 'A-17' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: one.id, content: 'shipped' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: two.id, name: 'get_order', input: { id: 'B-42' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: two.id, content: 'lost' }] },
    ],
  });
});

test('an Anthropic tool turn can be continued by Gemini', async () => {
  const sse = (...events: { type: string }[]) => events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  const use = (index: number, id: string, order: string) => [
    { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'get_order', input: {} } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ id: order }) } },
    { type: 'content_block_stop', index },
  ];
  const made = await turn(anthropic, sse(
    ...use(0, 'toolu_1', 'A-17'), ...use(1, 'toolu_2', 'B-42'),
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } } as { type: string },
    { type: 'message_stop' },
  ));

  const request = gemini.buildRequest(input([
    { role: 'user', text: 'Where are they?' }, made.message, answer(made.calls[0]!, 'shipped'), answer(made.calls[1]!, 'lost'),
  ]));
  assert.deepEqual(request.body, {
    contents: [
      { role: 'user', parts: [{ text: 'Where are they?' }] },
      { role: 'model', parts: [
        { functionCall: { id: 'toolu_1', name: 'get_order', args: { id: 'A-17' } }, thoughtSignature: 'skip_thought_signature_validator' },
        { functionCall: { id: 'toolu_2', name: 'get_order', args: { id: 'B-42' } } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { id: 'toolu_1', name: 'get_order', response: { output: 'shipped' } } },
        { functionResponse: { id: 'toolu_2', name: 'get_order', response: { output: 'lost' } } },
      ] },
    ],
    generationConfig: { maxOutputTokens: 64 },
    tools: [{ functionDeclarations: [{ name: 'get_order', description: 'Find order', parametersJsonSchema: { type: 'object' } }] }],
  });
});
