import { collect } from './errors.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSse } from './sse.ts';

test('SSE framing survives every byte boundary', async () => {
  const bytes = new TextEncoder().encode('\ufeff: comment\r\nevent: text\rdata: hé\r\ndata: world\n\nid: ignored\ndata:\n\ndata: dropped');
  async function* chunks(size: number) {
    for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
  }
  const expected = [{ event: 'text', data: 'hé\nworld' }, { data: '' }];
  assert.deepEqual(await collect(readSse(chunks(bytes.length))), expected);
  assert.deepEqual(await collect(readSse(chunks(1))), expected);
});
import '../test/noNetwork.ts';
