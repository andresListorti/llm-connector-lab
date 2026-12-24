import { readSse } from '../sse.ts';
import { TransportError } from '../types.ts';
import type { ChatInput, Connector, ConnectorErrorCode, FinishReason, StreamEvent, ToolCall, WireRequest } from '../types.ts';

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

function mapError(status: unknown): ConnectorErrorCode {
  if (status === 'RESOURCE_EXHAUSTED') return 'rate-limit';
  if (status === 'UNAVAILABLE' || status === 'INTERNAL') return 'overloaded';
  if (status === 'UNAUTHENTICATED' || status === 'PERMISSION_DENIED') return 'auth';
  return 'invalid-request';
}

function buildRequest(input: ChatInput): WireRequest {
  const contents: JsonObject[] = [];
  for (let i = 0; i < input.messages.length;) {
    const message = input.messages[i]!;
    if (message.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: message.text }] });
      i++;
    } else if (message.role === 'tool') {
      const parts: JsonObject[] = [];
      while (i < input.messages.length && input.messages[i]!.role === 'tool') {
        const result = input.messages[i] as Extract<(typeof input.messages)[number], { role: 'tool' }>;
        const functionResponse: JsonObject = { name: result.name, response: result.isError ? { error: result.text } : { output: result.text } };
        if (!result.callId.startsWith('gemini-call-')) functionResponse.id = result.callId;
        parts.push({ functionResponse });
        i++;
      }
      contents.push({ role: 'user', parts });
    } else {
      const parts: JsonObject[] = message.replay?.provider === 'gemini'
        ? message.replay.items as JsonObject[]
        : [
            ...(message.text ? [{ text: message.text }] : []),
            ...message.toolCalls.map((call, index) => ({
              functionCall: { ...(call.id.startsWith('gemini-call-') ? {} : { id: call.id }), name: call.name, args: call.args },
              // Gemini 3 rejects an unsigned call; Google documents this value for calls it did not make.
              ...(index === 0 ? { thoughtSignature: 'skip_thought_signature_validator' } : {}),
            })),
          ];
      if (parts.length) contents.push({ role: 'model', parts });
      i++;
    }
  }

  const generationConfig: JsonObject = { maxOutputTokens: input.maxOutputTokens };
  if (input.outputSchema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseJsonSchema = input.outputSchema;
  }
  const body: JsonObject = { contents, generationConfig };
  if (input.system) body.systemInstruction = { parts: [{ text: input.system }] };
  if (input.tools.length) body.tools = [{ functionDeclarations: input.tools.map(tool => ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.inputSchema })) }];
  return {
    provider: 'gemini',
    path: `/v1beta/models/${encodeURIComponent(input.model)}:streamGenerateContent?alt=sse`,
    headers: { 'content-type': 'application/json' },
    body,
  };
}

async function* read(bytes: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  const replayItems: JsonObject[] = [];
  const calls: ToolCall[] = [];
  let finishReason: FinishReason | undefined;
  let finished = false;

  for await (const frame of readSse(bytes)) {
    let payload: unknown;
    try { payload = JSON.parse(frame.data); } catch {
      yield { type: 'error', code: 'bad-stream', message: 'Invalid JSON in Gemini stream' }; return;
    }
    if (!isObject(payload)) { yield { type: 'error', code: 'bad-stream', message: 'Invalid Gemini stream data' }; return; }
    if (finished) continue;
    if (isObject(payload.error)) {
      const message = typeof payload.error.message === 'string' ? payload.error.message.slice(0, 500) : 'Gemini request failed';
      yield { type: 'error', code: mapError(payload.error.status), message }; return;
    }
    if (isObject(payload.promptFeedback) && typeof payload.promptFeedback.blockReason === 'string') {
      finishReason = 'filtered';
      finished = true;
      continue;
    }
    if (!Array.isArray(payload.candidates)) {
      yield { type: 'error', code: 'bad-stream', message: 'Gemini response has no candidates' }; return;
    }
    const candidate = payload.candidates[0];
    if (!isObject(candidate)) { yield { type: 'error', code: 'bad-stream', message: 'Gemini response has no candidate' }; return; }
    if (isObject(candidate.content) && Array.isArray(candidate.content.parts)) {
      for (const rawPart of candidate.content.parts) {
        if (!isObject(rawPart)) { yield { type: 'error', code: 'bad-stream', message: 'Invalid Gemini content part' }; return; }
        const part = rawPart;
        replayItems.push(part);
        if (typeof part.text === 'string' && part.thought !== true && part.text.length) yield { type: 'text', text: part.text };
        if (isObject(part.functionCall)) {
          const fn = part.functionCall;
          if (typeof fn.name !== 'string') { yield { type: 'error', code: 'bad-stream', message: 'Gemini function call has no name' }; return; }
          const args = fn.args === undefined ? {} : fn.args;
          if (!isObject(args)) { yield { type: 'error', code: 'bad-stream', message: 'Gemini function arguments are not an object' }; return; }
          // Random, so that ids stay unique across turns: another provider may receive the whole history.
          calls.push({ id: typeof fn.id === 'string' ? fn.id : `gemini-call-${crypto.randomUUID()}`, name: fn.name, args });
        }
      }
    }
    if (typeof candidate.finishReason === 'string') {
      const reason = candidate.finishReason;
      if (reason === 'STOP') finishReason = calls.length ? 'tool-calls' : 'stop';
      else if (reason === 'MAX_TOKENS') finishReason = 'length';
      else if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'LANGUAGE'].includes(reason)) finishReason = 'filtered';
      else { yield { type: 'error', code: 'bad-stream', message: `Unsupported Gemini finish reason: ${reason}` }; return; }
      finished = true;
    }
  }

  if (!finished || !finishReason) { yield { type: 'error', code: 'cut-off', message: 'Stream ended before finishReason' }; return; }
  if (finishReason === 'tool-calls') for (const call of calls) yield { type: 'tool-call', call };
  // A call that will get no result would make the provider reject the next request.
  const items = finishReason === 'tool-calls' ? replayItems : replayItems.filter(part => !isObject(part.functionCall));
  yield { type: 'finish', reason: finishReason, replay: { provider: 'gemini', items } };
}

async function* parse(bytes: AsyncIterable<Uint8Array>): AsyncIterable<StreamEvent> {
  try {
    yield* read(bytes);
  } catch (error) {
    yield error instanceof TransportError
      ? { type: 'error', code: error.code, message: error.message.slice(0, 500) }
      : { type: 'error', code: 'bad-stream', message: 'Could not read stream' };
  }
}

export const gemini: Connector = { id: 'gemini', buildRequest, parse };
