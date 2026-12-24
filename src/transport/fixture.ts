import { readFile } from 'node:fs/promises';
import type { Transport } from '../types.ts';

export function fixtureTransport(path: string | URL, chunkSize = 65536): Transport {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new Error('chunkSize must be a positive integer');
  return async (_request, signal) => {
    const bytes = await readFile(path, { signal });
    return (async function* () {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        signal.throwIfAborted();
        yield bytes.subarray(i, i + chunkSize);
      }
    })();
  };
}
