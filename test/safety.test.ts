import './noNetwork.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const keyPattern = /(?:sk-(?:ant-)?[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{20,}|gh?_[A-Za-z0-9_]{20,}|gh?p_[A-Za-z0-9_]{20,}|gh[ousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|BEGIN\x20(?:(?:RSA|OPENSSH)\x20)?PRIVATE\x20KEY)/;
test('key scanner detects runtime samples and the repository contains no keys', async () => {
  for (const prefix of ['sk', 'sk-ant', 'AIza', 'ghp', 'gp', 'g', 'gh']) {
    const sample = prefix + (prefix === 'AIza' ? '' : prefix.startsWith('g') ? '_' : '-') + 'a'.repeat(40);
    assert.equal(keyPattern.test(sample), true);
  }
  for (const kind of [[], ['RSA'], ['OPENSSH']]) assert.equal(keyPattern.test(['BEGIN', ...kind, 'PRIVATE', 'KEY'].join(' ')), true, kind.join());
  assert.equal(keyPattern.test(['github', 'pat', 'a'.repeat(40)].join('_')), true);
  async function scan(path: string): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (['node_modules', '.git', 'package-lock.json'].includes(entry.name)) continue;
      const child = join(path, entry.name);
      if (entry.isDirectory()) await scan(child);
      else if (entry.isFile()) {
        const bytes = await readFile(child);
        if (!bytes.includes(0)) assert.equal(keyPattern.test(bytes.toString('utf8')), false, child);
      }
    }
  }
  await scan(root);
});
test('live example refuses absent opt-in and ignores conventional environment variables', () => {
  for (const args of [[], ['--live', 'openai', 'example-model']]) {
    const result = spawnSync(process.execPath, [join(root, 'examples/live.ts'), ...args], { env: { OPENAI_API_KEY: 'unused-test-value' }, encoding: 'utf8' });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Usage:/);
    assert.equal(result.stderr, '');
  }
});
test('no leftover experiment, and the Anthropic connector has no byte order mark', async () => {
  assert.equal((await readdir(join(root, 'evals/injection'))).includes('probe.ts'), false);
  const source = await readFile(join(root, 'src/connectors/anthropic.ts'));
  assert.notDeepEqual([...source.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});
test('CI has read-only permissions and no secret context or privileged PR trigger', async () => {
  const workflow = await readFile(join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.ok(!workflow.includes('pull_request' + '_target'));
  assert.ok(!workflow.includes('secrets' + '.'));
  for (const required of ['pull_request:', 'push:', 'main', 'contents: read', 'node-version: 24', 'npm ci --ignore-scripts', 'npm run check']) assert.ok(workflow.includes(required), required);
});
