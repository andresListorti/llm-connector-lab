import { TransportError } from './types.ts';

export async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

/** `final` marks a failure that trying again cannot cure: an abort, or a request that was never sent. */
export function transportError(status: number, body: string, key = '', final = false): TransportError {
  let message = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown };
    const candidate = parsed.error?.message ?? parsed.message;
    if (typeof candidate === 'string') message = candidate;
  } catch { /* Non-JSON error bodies are valid. */ }
  if (key) message = message.split(key).join('[redacted]');
  // Status 0 is a connection that failed or dropped.
  const code = status === 401 || status === 403 ? 'auth' : status === 429 ? 'rate-limit' : status >= 500 || (status === 0 && !final) ? 'overloaded' : 'invalid-request';
  return new TransportError(code, status, message.slice(0, 500));
}

export function safePath(path: string, base: string): URL {
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\s\u0000-\u001f]/u.test(path)) throw new Error('Invalid request path');
  const url = new URL(path, base);
  if (url.origin !== new URL(base).origin) throw new Error('Invalid request host');
  return url;
}

export async function* responseBytes(response: Response, signal: AbortSignal, key = ''): AsyncIterable<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) {
    if (signal.aborted) throw transportError(0, 'Request aborted', '', true);
    return;
  }
  let rejectAbort: (error: Error) => void = () => {};
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  void aborted.catch(() => {});
  const onAbort = () => { rejectAbort(new Error('Request aborted')); void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    while (true) {
      const result = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) throw new Error('Request aborted');
      if (result.done) break;
      yield result.value;
    }
  } catch (error) {
    throw transportError(0, error instanceof Error ? error.message : String(error), key, signal.aborted);
  } finally {
    signal.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
