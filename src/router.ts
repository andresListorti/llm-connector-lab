import type { ChatInput, Connector, ConnectorErrorCode, ProviderId, StreamEvent, Transport } from './types.ts';
import { TransportError } from './types.ts';
import type { ModelEntry } from './catalog.ts';

export interface FallbackItem {
  entry: ModelEntry;
  event: StreamEvent;
}

export interface FallbackOptions {
  entries: readonly ModelEntry[];
  connectors: Partial<Record<ProviderId, Connector>>;
  transports: Partial<Record<ProviderId, Transport>>;
  input: Omit<ChatInput, 'model'>;
  signal: AbortSignal;
}

const retryable = new Set<ConnectorErrorCode>(['rate-limit', 'overloaded']);
const emptyEntry: ModelEntry = { provider: 'openai', model: '', tier: 'fast', tools: false, structured: false, contextTokens: 0 };

function errorEvent(error: unknown): StreamEvent {
  if (error instanceof TransportError) return { type: 'error', code: error.code, message: error.message.slice(0, 500) };
  return {
    type: 'error',
    code: 'invalid-request',
    message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
  };
}

export async function* streamWithFallback(options: FallbackOptions): AsyncIterable<FallbackItem> {
  const candidates = options.entries.flatMap((entry) => {
    const connector = options.connectors[entry.provider];
    const transport = options.transports[entry.provider];
    return connector && transport ? [{ entry, connector, transport }] : [];
  });
  if (candidates.length === 0) {
    yield { entry: options.entries[0] ?? emptyEntry, event: { type: 'error', code: 'invalid-request', message: 'No usable model entries were provided' } };
    return;
  }

  for (let index = 0; index < candidates.length; index++) {
    const { entry, connector, transport } = candidates[index]!;
    if (options.signal.aborted) {
      yield { entry, event: errorEvent(new Error('Request aborted')) };
      return;
    }

    let visible = false;
    try {
      const request = connector.buildRequest({ ...options.input, model: entry.model });
      const bytes = await transport(request, options.signal);
      let retry = false;
      for await (const event of connector.parse(bytes)) {
        if (options.signal.aborted) {
          yield { entry, event: errorEvent(new Error('Request aborted')) };
          return;
        }
        if (event.type === 'error') {
          if (!visible && retryable.has(event.code) && index < candidates.length - 1) {
            retry = true;
            break;
          }
          yield { entry, event };
          return;
        }
        if (event.type === 'text' || event.type === 'tool-call') visible = true;
        yield { entry, event };
        if (event.type === 'finish') return;
      }
      if (retry) continue;
      yield { entry, event: { type: 'error', code: 'bad-stream', message: 'Connector ended without a terminal event' } };
      return;
    } catch (error) {
      const event = errorEvent(error);
      if (!options.signal.aborted && !visible && event.type === 'error' && retryable.has(event.code) && index < candidates.length - 1) continue;
      yield { entry, event };
      return;
    }
  }
}
