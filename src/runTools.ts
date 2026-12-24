import { TransportError } from './types.ts';
import type { ChatInput, Connector, Message, StreamEvent, ToolCall, Transport } from './types.ts';

export interface ToolOutput {
  text: string;
  isError: boolean;
}

export type CallTool = (call: ToolCall, signal: AbortSignal) => Promise<ToolOutput>;

export type DoneReason = 'stop' | 'length' | 'filtered' | 'error' | 'max-steps';

export type RunToolsEvent =
  | StreamEvent
  | ({ type: 'tool-result'; call: ToolCall } & ToolOutput)
  | { type: 'done'; reason: DoneReason; messages: Message[] };

export interface RunToolsOptions {
  connector: Connector;
  transport: Transport;
  input: ChatInput;
  callTool: CallTool;
  /** Most model requests to make. */
  maxSteps: number;
  signal: AbortSignal;
}

export async function* runTools(options: RunToolsOptions): AsyncIterable<RunToolsEvent> {
  const { connector, transport, input, callTool, maxSteps, signal } = options;
  const messages = [...input.messages];
  const offered = new Set(input.tools.map(tool => tool.name));
  const done = (reason: DoneReason): RunToolsEvent => ({ type: 'done', reason, messages });

  for (let step = 0; step < maxSteps; step++) {
    if (signal.aborted) return yield done('error');
    let text = '';
    const calls: ToolCall[] = [];
    let end: Extract<StreamEvent, { type: 'finish' | 'error' }> | undefined;
    try {
      const bytes = await transport(connector.buildRequest({ ...input, messages }), signal);
      for await (const event of connector.parse(bytes)) {
        // A connector reports the read that the abort cut as its own error: drop it.
        if (signal.aborted) return yield done('error');
        if (event.type === 'text') text += event.text;
        else if (event.type === 'tool-call') calls.push(event.call);
        else end = event;
        yield event;
      }
    } catch (error) {
      if (signal.aborted) return yield done('error');
      if (!(error instanceof TransportError)) throw error;
      yield { type: 'error', code: error.code, message: error.message.slice(0, 500) };
      return yield done('error');
    }

    if (end?.type === 'error') return yield done('error');
    if (!end || (end.reason === 'tool-calls' && calls.length === 0)) {
      yield { type: 'error', code: 'bad-stream', message: end ? 'Finished for tool calls without any call' : 'Stream ended without finish or error' };
      return yield done('error');
    }
    messages.push({ role: 'assistant', text, toolCalls: calls, replay: end.replay });
    if (end.reason !== 'tool-calls') return yield done(end.reason);

    // Every call gets a result, even after an abort, so the history can be sent again.
    for (const call of calls) {
      const output = await runTool(call, offered, callTool, signal);
      messages.push({ role: 'tool', callId: call.id, name: call.name, ...output });
      yield { type: 'tool-result', call, ...output };
    }
  }
  yield done(signal.aborted ? 'error' : 'max-steps');
}

async function runTool(call: ToolCall, offered: Set<string>, callTool: CallTool, signal: AbortSignal): Promise<ToolOutput> {
  const aborted = { text: 'Aborted', isError: true };
  if (signal.aborted) return aborted;
  if (!offered.has(call.name)) return { text: `Tool "${call.name}" was not offered`, isError: true };

  let onAbort = () => {};
  const abort = new Promise<ToolOutput>(resolve => {
    onAbort = () => resolve(aborted);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([callTool(call, signal), abort]);
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error), isError: true };
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
