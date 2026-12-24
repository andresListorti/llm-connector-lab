import { collect } from '../errors.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byokTransport } from './byok.ts';
import { TransportError } from '../types.ts';

const key = 'test-credential';
const request = { provider: 'openai' as const, path: '/v1/responses', headers: {}, body: {} };
test('credentials use official hosts, protected headers and no redirects', async () => {
  for (const [provider, host, header, value] of [
    ['openai', 'api.openai.com', 'authorization', `Bearer ${key}`],
    ['anthropic', 'api.anthropic.com', 'x-api-key', key],
    ['gemini', 'generativelanguage.googleapis.com', 'x-goog-api-key', key],
  ] as const) {
    const transport = byokTransport({ provider, apiKey: key, fetch: async (url, init) => {
      assert.equal(new URL(String(url)).host, host);
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get(header), value);
      return new Response('ok');
    } });
    assert.equal(new TextDecoder().decode((await collect(await transport({ ...request, provider }, new AbortController().signal)))[0]), 'ok');
    for (const path of ['//evil.test/x', '/\\evil.test', '@evil.test']) {
      await assert.rejects(transport({ ...request, provider, path }, new AbortController().signal));
    }
    await assert.rejects(transport({ ...request, provider: provider === 'openai' ? 'gemini' : 'openai' }, new AbortController().signal));
  }
});
test('all failures redact credentials without a cause and map status', async () => {
  for (const [status, code] of [[401, 'auth'], [403, 'auth'], [429, 'rate-limit'], [500, 'overloaded'], [400, 'invalid-request']] as const) {
    const transport = byokTransport({ provider: 'openai', apiKey: key, fetch: async () => new Response(JSON.stringify({ error: { message: key + 'x'.repeat(600) } }), { status }) });
    await assert.rejects(transport(request, new AbortController().signal), (error: unknown) => {
      assert.ok(error instanceof TransportError);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.message.length, 500);
      assert.ok(!String(error).includes(key));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  const transport = byokTransport({ provider: 'openai', apiKey: key, fetch: async () => { throw new Error(key); } });
  await assert.rejects(transport(request, new AbortController().signal), { message: '[redacted]' });
});
test('abort stops even a stalled body and body errors are redacted', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController();
    const transport = byokTransport({ provider: 'openai', apiKey: key, fetch: async () => new Response(new ReadableStream({ start(c) { if (!abort) c.error(new Error(key)); } })) });
    const stream = await transport(request, controller.signal);
    const pending = collect(stream);
    if (abort) controller.abort(new Error(key));
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!String(error).includes(key));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});
import '../../test/noNetwork.ts';

const overloaded = { name: 'TransportError', code: 'overloaded', status: 0 };
const aborted = { name: 'TransportError', code: 'invalid-request', status: 0 };

test('a dropped network is overloaded, an abort and a refused request are not', async () => {
  const signal = new AbortController().signal;
  const down = byokTransport({ provider: 'openai', apiKey: key, fetch: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(down(request, signal), overloaded);
  await assert.rejects(down(request, AbortSignal.abort()), aborted);
  // Never sent, so trying another model would not help.
  await assert.rejects(down({ ...request, path: '//evil.test/x' }, signal), aborted);
  await assert.rejects(down({ ...request, provider: 'gemini' }, signal), aborted);
  const badKey = byokTransport({ provider: 'openai', apiKey: 'bad\nkey', fetch: async () => new Response('unreachable') });
  await assert.rejects(badKey(request, signal), aborted);

  for (const abort of [false, true]) {
    const controller = new AbortController();
    const body = new ReadableStream({ start(c) { if (!abort) c.error(new Error('reset')); } });
    const transport = byokTransport({ provider: 'openai', apiKey: key, fetch: async () => new Response(body) });
    const pending = collect(await transport(request, controller.signal));
    if (abort) controller.abort();
    await assert.rejects(pending, abort ? aborted : overloaded);
  }
});
