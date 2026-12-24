import { collect } from '../errors.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureTransport } from './fixture.ts';
test('fixture transport returns exact bytes and honors chunk size', async () => {
  const url = new URL('../sse.test.ts', import.meta.url);
  const request = { provider: 'openai' as const, path: '/', headers: {}, body: {} };
  const chunks = await collect(await fixtureTransport(url, 1)(request, new AbortController().signal));
  assert.ok(chunks.every(c => c.length === 1));
  const { readFile } = await import('node:fs/promises');
  assert.deepEqual(Buffer.concat(chunks), await readFile(url));
  assert.throws(() => fixtureTransport(url, 0));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(async () => collect(await fixtureTransport(url)(request, controller.signal)));
});
import '../../test/noNetwork.ts';
