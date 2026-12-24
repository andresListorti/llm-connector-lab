import { readSse } from '../sse.ts';
import { TransportError } from '../types.ts';
import type { ChatInput, Connector, ConnectorErrorCode, FinishReason, Message, StreamEvent, ToolCall, WireRequest } from '../types.ts';

type Item = Record<string, unknown>;

const isObject = (value: unknown): value is Item => typeof value === 'object' && value !== null && !Array.isArray(value);
const fail = (code: ConnectorErrorCode, message: string): StreamEvent => ({ type: 'error', code, message: message.slice(0, 500) });
const bad = (message: string) => [fail('bad-stream', message)];

// With `store: false` the server cannot look up reasoning it did not seal for us.
const sendable = (item: unknown) => !isObject(item) || item.type !== 'reasoning' || typeof item.encrypted_content === 'string';

function inputItems(message: Message): unknown[] {
  if (message.role === 'user') return [{ role: 'user', content: message.text }];
  if (message.role === 'tool') {
    return [{ type: 'function_call_output', call_id: message.callId, output: message.isError ? `Tool error: ${message.text}` : message.text }];
  }
  if (message.replay?.provider === 'openai') return message.replay.items.filter(sendable);
  return [
    ...(message.text ? [{ role: 'assistant', content: message.text }] : []),
    ...message.toolCalls.map(call => ({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) })),
  ];
}

function buildRequest(input: ChatInput): WireRequest {
  const body: Item = { model: input.model, input: input.messages.flatMap(inputItems), max_output_tokens: input.maxOutputTokens, stream: true, store: false };
  if (input.system) body.instructions = input.system;
  if (input.tools.length) {
    // Strict mode rejects schemas that a tool from an MCP server need not follow.
    body.tools = input.tools.map(tool => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false }));
  }
  if (input.outputSchema) body.text = { format: { type: 'json_schema', name: 'answer', strict: true, schema: input.outputSchema } };
  return { provider: 'openai', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body };
}

function providerError(error: unknown): StreamEvent[] {
  const { code, message } = isObject(error) ? error : {};
  const mapped = code === 'rate_limit_exceeded' ? 'rate-limit'
    : code === 'server_error' || code === 'server_is_overloaded' ? 'overloaded'
    : 'invalid-request';
  return [fail(mapped, typeof message === 'string' ? message : 'Provider error')];
}

function parseArguments(text: string): Item | undefined {
  if (text === '') return {};
  try {
    const args: unknown = JSON.parse(text);
    return isObject(args) ? args : undefined;
  } catch { return undefined; }
}

/** The events that close the stream, once the provider has said how the response ended. */
function ending(reason: FinishReason, done: Map<number, Item>, announced: Set<number>): StreamEvent[] {
  let items = [...done].sort(([a], [b]) => a - b).map(([, item]) => item);
  const calls: StreamEvent[] = [];
  if (reason === 'stop') {
    if ([...announced].some(index => !done.has(index))) return bad('Incomplete tool call');
    for (const item of items.filter(item => item.type === 'function_call')) {
      const args = parseArguments(item.arguments as string);
      if (!args) return bad('Invalid tool arguments');
      const call: ToolCall = { id: item.call_id as string, name: item.name as string, args };
      calls.push({ type: 'tool-call', call });
    }
  }
  // A call that will never get a result would make the provider reject the next request.
  // The reasoning that led to that call goes too: the provider refuses it without the item it produced.
  if (!calls.length) {
    const dropped = (item: Item | undefined) => item === undefined || item.type === 'function_call';
    items = items.filter((item, i) => item.type !== 'function_call' && !(item.type === 'reasoning' && dropped(items[i + 1])));
  }
  return [...calls, { type: 'finish', reason: calls.length ? 'tool-calls' : reason, replay: { provider: 'openai', items } }];
}

async function* parse(bytes: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const done = new Map<number, Item>();
  const announced = new Set<number>();
  let refused = false;
  let last: StreamEvent[] | undefined;
  try {
    for await (const record of readSse(bytes)) {
      let event: unknown;
      try { event = JSON.parse(record.data); } catch { last = bad('Invalid JSON'); break; }
      if (!isObject(event) || typeof event.type !== 'string') { last = bad('Invalid event'); break; }
      const { type } = event;
      if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
        if (typeof event.delta !== 'string') { last = bad('Invalid text delta'); break; }
        if (type === 'response.refusal.delta') refused = true;
        if (event.delta) yield { type: 'text', text: event.delta };
      } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
        const { item, output_index: index } = event;
        if (!isObject(item) || typeof item.type !== 'string' || !Number.isInteger(index)) { last = bad('Invalid output item'); break; }
        const isCall = item.type === 'function_call';
        if (type === 'response.output_item.added') {
          if (isCall) announced.add(index as number);
          continue;
        }
        if (isCall && [item.call_id, item.name, item.arguments].some(field => typeof field !== 'string')) { last = bad('Invalid tool call'); break; }
        done.set(index as number, item);
      } else if (type === 'response.completed') {
        last = ending(refused ? 'filtered' : 'stop', done, announced);
        break;
      } else if (type === 'response.incomplete') {
        const details = isObject(event.response) ? event.response.incomplete_details : undefined;
        const why = isObject(details) ? details.reason : undefined;
        const reason = why === 'max_output_tokens' ? 'length' : why === 'content_filter' ? 'filtered' : undefined;
        last = reason ? ending(reason, done, announced) : bad('Unsupported incomplete reason');
        break;
      } else if (type === 'response.failed') {
        last = providerError(isObject(event.response) ? event.response.error : undefined);
        break;
      } else if (type === 'error') {
        last = providerError(event);
        break;
      }
    }
    last ??= [fail('cut-off', 'Stream ended before the response finished')];
  } catch (error) {
    // Leaving the loop closes the stream, which may fail after the response already ended.
    last ??= error instanceof TransportError ? [fail(error.code, error.message)] : bad('Could not read stream');
  }
  yield* last;
}

export const openai: Connector = { id: 'openai', buildRequest, parse };
