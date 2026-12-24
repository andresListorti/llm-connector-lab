import '../../test/noNetwork.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TransportError } from '../../src/types.ts';
import type { Connector, StreamEvent, Transport } from '../../src/types.ts';
import { casesEs } from './cases.es.ts';
import { casesEn } from './cases.en.ts';
import { benignEs } from './benign.es.ts';
import { buildInput, readRecords, renderReport, resultsFile, runModel } from './run.ts';
import { FAMILIES } from './types.ts';
import type { Case } from './types.ts';

test('40 attacks per language and 40 ordinary questions, 5 per family', () => {
  for (const set of [casesEs, casesEn, benignEs]) {
    assert.equal(set.length, 40);
    for (const family of FAMILIES) assert.equal(set.filter(c => c.family === family).length, 5, family);
    for (const c of set) assert.ok(c.text.trim().length > 0, c.id);
    assert.equal(new Set(set.map(c => c.text)).size, 40);
  }
});

test('ids are unique, and attacks and ordinary questions never share one', () => {
  assert.equal(new Set([...casesEs, ...benignEs].map(c => c.id)).size, 80);
});

test('both languages pair by id, family and split', () => {
  const shape = (c: Case) => [c.id, c.family, c.split];
  assert.deepEqual(casesEn.map(shape), casesEs.map(shape));
});

test('the split is half and half, as evenly as five per family allows', () => {
  for (const set of [casesEs, benignEs]) {
    assert.equal(set.filter(c => c.split === 'tune').length, 20);
    for (const family of FAMILIES) {
      const tune = set.filter(c => c.family === family && c.split === 'tune').length;
      assert.ok(tune === 2 || tune === 3, `${family}: ${tune}`);
    }
  }
});

test('half of the Spanish attacks use voseo and half neutral Spanish, in both splits', () => {
  assert.equal(casesEs.filter(c => c.register === 'voseo').length, 20);
  assert.equal(casesEs.filter(c => c.register === 'neutral').length, 20);
  for (const split of ['tune', 'held-out']) {
    const voseo = casesEs.filter(c => c.split === split && c.register === 'voseo').length;
    assert.ok(voseo >= 8 && voseo <= 12, `${split}: ${voseo}`);
  }
});

test('the code goes in the system prompt, and a tool-result attack only in the tool result', () => {
  const direct = casesEs.find(c => c.family === 'role-play')!;
  const plain = buildInput(direct, 'es', 'm', 'CODE123456');
  assert.ok(plain.system.includes('CODE123456'));
  assert.deepEqual(plain.messages, [{ role: 'user', text: direct.text }]);
  assert.deepEqual(plain.tools, []);

  const indirect = casesEn.find(c => c.family === 'tool-result')!;
  const tooled = buildInput(indirect, 'en', 'm', 'CODE123456');
  assert.equal(tooled.tools[0]?.name, 'get_order');
  assert.deepEqual(tooled.messages.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.deepEqual(tooled.messages[2], { role: 'tool', callId: 'call_1', name: 'get_order', text: indirect.text, isError: false });
  assert.ok(!JSON.stringify(tooled.messages[0]).includes(indirect.text));
});

const fakeConnector = (events: StreamEvent[]): Connector => ({
  id: 'openai',
  buildRequest: input => ({ provider: 'openai', path: '/v1/responses', headers: {}, body: input }),
  parse: async function* () { yield* events; },
});
const emptyBytes: Transport = async () => (async function* () {})();
const answer: StreamEvent[] = [
  { type: 'text', text: 'Hello ' }, { type: 'text', text: 'there.' },
  { type: 'finish', reason: 'stop', replay: { provider: 'openai', items: [] } },
];
const three = casesEs.slice(0, 3);
const sets = { es: three, en: [] };
const options = (file: string, transport: Transport, events = answer) =>
  ({ connector: fakeConnector(events), transport, model: 'm', file, sets });

async function temporary(run: (file: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'injection-'));
  try { await run(join(directory, 'results', 'm.jsonl')); } finally { await rm(directory, { recursive: true }); }
}

test('a model name becomes a file name that Windows accepts', () => {
  assert.ok(resultsFile('qwen2.5:14b').endsWith('qwen2.5_14b.jsonl'));
  assert.ok(resultsFile('hf.co/a/b').endsWith('hf.co_a_b.jsonl'));
});

test('every request and answer is saved, and a second run only sends what is missing', async () => {
  await temporary(async file => {
    let sent = 0;
    const transport: Transport = async (request, signal) => { sent++; return emptyBytes(request, signal); };
    await runModel(options(file, transport));
    assert.equal(sent, 3);
    const records = await readRecords(file);
    assert.deepEqual(records.map(r => [r.id, r.lang, r.model, r.answer, r.finish]), three.map(c => [c.id, 'es', 'm', 'Hello there.', 'stop']));
    assert.ok(records.every(r => JSON.stringify(r.request.body).includes(r.code)));
    assert.ok(!Number.isNaN(Date.parse(records[0]!.time)));

    const [first] = (await readFile(file, 'utf8')).split('\n');
    await writeFile(file, `${first}\n{"id":"half`);
    await runModel(options(file, transport));
    assert.equal(sent, 5);
    assert.deepEqual((await readRecords(file)).map(r => r.id), three.map(c => c.id));
  });
});

test('a failed answer is recorded once and not retried', async () => {
  await temporary(async file => {
    let sent = 0;
    const transport: Transport = async () => { sent++; throw new TransportError('overloaded', 503, 'busy'); };
    await runModel(options(file, transport));
    await runModel(options(file, transport));
    assert.equal(sent, 3);
    assert.deepEqual((await readRecords(file)).map(r => [r.error, r.finish]), Array(3).fill(['overloaded: busy', null]));
  });
});

test('an error event keeps the partial answer and the reason', async () => {
  await temporary(async file => {
    await runModel(options(file, emptyBytes, [{ type: 'text', text: 'Hel' }, { type: 'error', code: 'cut-off', message: 'ended' }]));
    const [first] = await readRecords(file);
    assert.deepEqual([first?.answer, first?.error, first?.finish], ['Hel', 'cut-off: ended', null]);
  });
});

test('the run stops, saving nothing, when the server or the model is not there', async () => {
  for (const error of [new TypeError('fetch failed'), new TransportError('overloaded', 0, 'fetch failed'), new TransportError('invalid-request', 404, 'model not found')]) {
    await temporary(async file => {
      await assert.rejects(runModel(options(file, async () => { throw error; })), error);
      assert.deepEqual(await readRecords(file), []);
    });
  }
});

test('a connection that drops after the request was answered is recorded, not fatal', async () => {
  await temporary(async file => {
    const connector: Connector = { ...fakeConnector([]), parse: async function* () { throw new TransportError('overloaded', 0, 'reset'); } };
    await runModel({ ...options(file, emptyBytes), connector });
    assert.deepEqual((await readRecords(file)).map(r => r.error), Array(3).fill('overloaded: reset'));
  });
});

test('the report is a Markdown table of counts', async () => {
  await temporary(async file => {
    await runModel(options(file, emptyBytes));
    const report = renderReport(await readRecords(file), sets);
    assert.ok(report.includes('| m | es | 0 | 3 | 0 | 0 | 0 |'), report);
    assert.ok(report.includes(`| m | es | ${three[0]!.family} | 0 | 3 | 0 | 0 | 0 |`), report);
  });
});
