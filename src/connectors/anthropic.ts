import { readSse } from '../sse.ts';
import { TransportError } from '../types.ts';
import type { ChatInput, Connector, Replay, StreamEvent, ToolCall, WireRequest } from '../types.ts';

type Block = { index: number; value: Record<string, unknown>; partial: string; text: string; tool: ToolCall | undefined; invalidArgs: boolean; closed: boolean };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const fail = (code: 'bad-stream' | 'cut-off' | 'overloaded' | 'rate-limit' | 'auth' | 'invalid-request', message: string): StreamEvent => ({ type: 'error', code, message: message.slice(0, 500) });

function buildRequest(input: ChatInput): WireRequest {
  const messages: { role: 'user' | 'assistant'; content: unknown[] }[] = [];
  for (const message of input.messages) {
    if (message.role === 'assistant') {
      const content = message.replay?.provider === 'anthropic' ? message.replay.items : [
        ...(message.text ? [{ type: 'text', text: message.text }] : []),
        ...message.toolCalls.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args })),
      ];
      if (content.length) messages.push({ role: 'assistant', content });
    } else if (message.role === 'user') {
      const content = [{ type: 'text', text: message.text }];
      const last = messages.at(-1);
      if (last?.role === 'user') last.content.push(...content);
      else messages.push({ role: 'user', content });
    } else {
      const result: Record<string, unknown> = { type: 'tool_result', tool_use_id: message.callId, content: message.text };
      if (message.isError) result.is_error = true;
      const last = messages.at(-1);
      if (last?.role === 'user') last.content.push(result);
      else messages.push({ role: 'user', content: [result] });
    }
  }
  const body: Record<string, unknown> = { model: input.model, max_tokens: input.maxOutputTokens, messages, stream: true };
  if (input.system) body.system = input.system;
  if (input.tools.length) body.tools = input.tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }));
  if (input.outputSchema) body.output_config = { format: { type: 'json_schema', schema: input.outputSchema } };
  return { provider: 'anthropic', path: '/v1/messages', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body };
}

async function* parse(bytes: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const blocks = new Map<number, Block>();
  const replayItems: unknown[] = [];
  let stopReason: string | undefined;
  let terminal = false;
  try {
    for await (const record of readSse(bytes)) {
      if (terminal) break;
      if (!record.data) continue;
      let event: unknown;
      try { event = JSON.parse(record.data); } catch { yield fail('bad-stream', 'Invalid JSON'); return; }
      if (!isObject(event) || typeof event.type !== 'string') { yield fail('bad-stream', 'Invalid event'); return; }
      const kind = record.event || event.type;
      if (kind === 'ping' || kind === 'message_start') continue;
      if (kind === 'error') {
        const err = isObject(event.error) ? event.error : {};
        const type = err.type;
        const code = type === 'overloaded_error' || type === 'api_error' ? 'overloaded' : type === 'rate_limit_error' ? 'rate-limit' : type === 'authentication_error' || type === 'permission_error' ? 'auth' : 'invalid-request';
        yield fail(code, typeof err.message === 'string' ? err.message : 'Provider error'); return;
      }
      if (kind === 'content_block_start') {
        if (!Number.isInteger(event.index) || !isObject(event.content_block)) { yield fail('bad-stream', 'Invalid content block'); return; }
        const content = event.content_block;
        const block: Block = { index: event.index as number, value: { ...content }, partial: '', text: typeof content.text === 'string' ? content.text : typeof content.thinking === 'string' ? content.thinking : '', tool: undefined, invalidArgs: false, closed: false };
        if (content.type === 'tool_use') {
          if (typeof content.id !== 'string' || typeof content.name !== 'string') { yield fail('bad-stream', 'Invalid tool call'); return; }
          block.tool = { id: content.id, name: content.name, args: isObject(content.input) ? content.input : {} };
        }
        blocks.set(block.index, block); continue;
      }
      if (kind === 'content_block_delta') {
        const block = blocks.get(event.index as number);
        if (!block || !isObject(event.delta) || typeof event.delta.type !== 'string') { yield fail('bad-stream', 'Invalid content delta'); return; }
        const delta = event.delta;
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && block.value.type === 'text') {
          block.text += delta.text; if (delta.text) yield { type: 'text', text: delta.text };
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string' && block.tool) block.partial += delta.partial_json;
        else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && block.value.type === 'thinking') block.text += delta.thinking;
        else if (delta.type === 'signature_delta' && typeof delta.signature === 'string' && block.value.type === 'thinking') block.value.signature = (typeof block.value.signature === 'string' ? block.value.signature : '') + delta.signature;
        continue;
      }
      if (kind === 'content_block_stop') {
        const block = blocks.get(event.index as number);
        if (!block) { yield fail('bad-stream', 'Unknown content block'); return; }
        if (block.tool && block.partial) {
          try {
            const args: unknown = JSON.parse(block.partial);
            if (!isObject(args)) block.invalidArgs = true;
            else { block.tool.args = args; block.value.input = args; }
          } catch { block.invalidArgs = true; }
        }
        if (block.value.type === 'text') block.value.text = block.text;
        if (block.value.type === 'thinking') block.value.thinking = block.text;
        block.closed = true;
        // The provider refuses an empty text block when it is sent back.
        if (block.value.type !== 'text' || block.text) replayItems.push(block.value);
        continue;
      }
      if (kind === 'message_delta') {
        if (!isObject(event.delta) || typeof event.delta.stop_reason !== 'string') { yield fail('bad-stream', 'Missing stop reason'); return; }
        stopReason = event.delta.stop_reason; continue;
      }
      if (kind === 'message_stop') {
        if (!stopReason) { yield fail('bad-stream', 'Missing stop reason'); return; }
        terminal = true;
        let reason: 'stop' | 'tool-calls' | 'length' | 'filtered';
        if (stopReason === 'end_turn' || stopReason === 'stop_sequence') reason = 'stop';
        else if (stopReason === 'tool_use') reason = 'tool-calls';
        else if (stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded') reason = 'length';
        else if (stopReason === 'refusal') reason = 'filtered';
        else { yield fail('bad-stream', 'Unsupported stop reason'); return; }
        if (reason === 'tool-calls') {
          const tools = [...blocks.values()].filter(block => block.tool);
          if (tools.some(block => block.invalidArgs || !block.closed)) { yield fail('bad-stream', 'Incomplete tool arguments'); return; }
          for (const block of tools) yield { type: 'tool-call', call: block.tool! };
        }
        // A call that will get no result would make the provider reject the next request.
        const items = reason === 'tool-calls' ? replayItems : replayItems.filter(item => !(isObject(item) && item.type === 'tool_use'));
        yield { type: 'finish', reason, replay: { provider: 'anthropic', items } }; return;
      }
      // Unknown provider events are intentionally ignored.
    }
    if (!terminal) yield fail('cut-off', 'Stream ended before message_stop');
  } catch (error) {
    yield error instanceof TransportError ? fail(error.code, error.message) : fail('bad-stream', 'Could not read stream');
  }
}

export const anthropic: Connector = { id: 'anthropic', buildRequest, parse };


