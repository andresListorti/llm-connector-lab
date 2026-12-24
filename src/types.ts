export type ProviderId = 'openai' | 'anthropic' | 'gemini';

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/**
 * What a provider wants back, unchanged, on the next request: Gemini parts with
 * their thoughtSignature, Anthropic content blocks with signed thinking, OpenAI
 * output items. A connector uses it only when `provider` is its own id, and
 * otherwise rebuilds the turn from `text` and `toolCalls`.
 */
export interface Replay {
  provider: ProviderId;
  items: unknown[];
}

export type Message =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[]; replay?: Replay }
  | { role: 'tool'; callId: string; name: string; text: string; isError: boolean };

export interface ChatInput {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolDef[];
  maxOutputTokens: number;
  /** JSON Schema the final answer must follow. */
  outputSchema?: Record<string, unknown>;
}

/** A request without credentials: the transport adds the key. */
export interface WireRequest {
  provider: ProviderId;
  /** Path and query on the provider's host, starting with "/". */
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export type ConnectorErrorCode =
  | 'auth'
  | 'rate-limit'
  | 'overloaded'
  | 'invalid-request'
  | 'bad-stream'
  | 'cut-off';

export type FinishReason = 'stop' | 'tool-calls' | 'length' | 'filtered';

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; call: ToolCall }
  | { type: 'finish'; reason: FinishReason; replay: Replay }
  | { type: 'error'; code: ConnectorErrorCode; message: string };

export interface Connector {
  id: ProviderId;
  buildRequest(input: ChatInput): WireRequest;
  /** Ends with exactly one `finish` or one `error`, and nothing after it. */
  parse(bytes: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent>;
}

/** Rejects with a TransportError when the provider answers with a non-2xx status. */
export type Transport = (
  request: WireRequest,
  signal: AbortSignal,
) => Promise<AsyncIterable<Uint8Array>>;

export class TransportError extends Error {
  readonly code: ConnectorErrorCode;
  readonly status: number;

  constructor(code: ConnectorErrorCode, status: number, message: string) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    this.status = status;
  }
}
