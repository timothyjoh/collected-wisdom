import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runSource, syncSource, processSource, validateSource } from '../src/pipeline.mjs';
import { readJson, writeJson, write, publish, recover, lock } from '../src/storage.mjs';
import { addReport } from '../src/render.mjs';
import { emptyKnowledge } from '../src/knowledge.mjs';
import { setup, transcript, fakeAsk } from './helpers.mjs';

test('baseline, incremental update, reports, and idempotent rerun work together', async t => {
  const { dir, settings } = setup(t); let ids = ['aaaaaaaaaaa'], calls = 0;
  const deps = { discover: async () => ({ identity: 'UCexample', items: ids.map(id => ({ id, title: id })) }), fetch: async (dir, v) => { const tr = transcript(v.id); writeJson(path.join(dir, '.pipeline/transcripts', `${v.id}.json`), tr); write(path.join(dir, 'raw', `${v.id}.md`), 'Transcript'); return tr; }, ask: async p => { calls++; return fakeAsk(p); } };
  const first = await runSource(dir, settings, { commit: false, log: () => {} }, deps);
  assert.equal(first.added, 1); assert(first.report);
  ids = ['bbbbbbbbbbb', 'aaaaaaaaaaa'];
  const second = await runSource(dir, settings, { commit: false, report: true, log: () => {} }, deps);
  assert.equal(second.episodes, 2);
  const report = fs.readFileSync(path.join(dir, second.report), 'utf8');
  assert.match(report, /Refinements/); assert.match(report, /previously collected corpus/);
  const before = calls;
  const rerun = await runSource(dir, settings, { commit: false, log: () => {} }, deps);
  assert.equal(rerun.added, 0); assert.equal(calls, before); assert.equal(rerun.report, null);
  assert.equal(validateSource(dir).errors, 0);
  fs.appendFileSync(path.join(dir, 'index.md'), '\n[Broken](missing.md)\n');
  assert.throws(() => validateSource(dir), /differs from validated/);
});
test('failed synthesis leaves published knowledge intact and keeps extraction for retry', async t => {
  const { dir, settings } = setup(t);
  const deps = { discover: async () => ({ identity: 'UCexample', items: [{ id: 'aaaaaaaaaaa', title: 'One' }] }), fetch: async (dir, v) => { const tr = transcript(v.id); writeJson(path.join(dir, '.pipeline/transcripts', `${v.id}.json`), tr); write(path.join(dir, 'raw', `${v.id}.md`), 'Transcript'); return tr; }, ask: async p => { if (p.includes('Groups: ')) throw new Error('Provider unavailable'); return fakeAsk(p); } };
  const result = await runSource(dir, settings, { commit: false, log: () => {} }, deps);
  assert.equal(result.status, 'deferred'); assert.equal(result.episodes, 0);
  assert(fs.existsSync(path.join(dir, '.pipeline/extractions/aaaaaaaaaaa.json')));
  assert.equal(readJson(path.join(dir, '.pipeline/state.json')).items.aaaaaaaaaaa.status, 'pending');
});
test('publication restores all previous files on mid-promotion failure', t => {
  const { dir } = setup(t); write(path.join(dir, 'index.md'), 'old');
  assert.throws(() => publish(dir, { 'index.md': 'new', 'new.md': 'new file' }, () => {}, () => { throw new Error('disk failure'); }), /disk failure/);
  assert.equal(fs.readFileSync(path.join(dir, 'index.md'), 'utf8'), 'old'); assert(!fs.existsSync(path.join(dir, 'new.md')));
});
test('startup recovery restores a journal left by a killed writer', t => {
  const { dir } = setup(t);
  write(path.join(dir, 'index.md'), 'partial'); write(path.join(dir, '.pipeline/backup/index.md'), 'previous');
  writeJson(path.join(dir, '.pipeline/journal.json'), [{ file: 'index.md', existed: true }]);
  assert.equal(recover(dir), true); assert.equal(fs.readFileSync(path.join(dir, 'index.md'), 'utf8'), 'previous');
});
test('single writer lock rejects overlap', t => {
  const { root } = setup(t), release = lock(root);
  assert.throws(() => lock(root), /Another updater/); release();
  lock(root)();
});
test('weekly report cadence accumulates daily updates without sending anything', () => {
  const k = emptyKnowledge(), config = { reportEveryDays: 7 }, state = { items: {} };
  assert(addReport(k, state, config, { now: '2026-09-01T00:00:00Z' }));
  k.updates.push({ id: 'u1' });
  assert.equal(addReport(k, state, config, { now: '2026-09-02T00:00:00Z' }), false);
  assert(addReport(k, state, config, { now: '2026-09-08T00:00:00Z' }));
  assert.deepEqual(k.reports[1].updateIds, ['u1']);
});

const fixtureDeps = (ids, ask) => ({ discover: async () => ({ identity: 'UCexample', items: ids.map(id => ({ id, title: id })) }), fetch: async (dir, v) => { const tr = transcript(v.id); writeJson(path.join(dir, '.pipeline/transcripts', `${v.id}.json`), tr); write(path.join(dir, 'raw', `${v.id}.md`), 'Transcript'); return tr; }, ask });
test('sync fetches every queued transcript without a model call and leaves the items ready', async t => {
  const { dir, settings, config } = setup(t); let calls = 0;
  writeJson(path.join(dir, 'source.json'), { ...config, bootstrapItems: 3 });
  const deps = fixtureDeps(['ccccccccccc', 'bbbbbbbbbbb', 'aaaaaaaaaaa'], async p => { calls++; return fakeAsk(p); });
  const synced = await syncSource(dir, settings, { commit: false, log: () => {} }, deps);
  assert.deepEqual([synced.status, synced.fetched, synced.ready, calls], ['synced', 3, 3, 0]);
  assert.equal(validateSource(dir).errors, 0, 'a sync leaves a valid publication');
  const again = await syncSource(dir, settings, { commit: false, log: () => {} }, deps);
  assert.deepEqual([again.fetched, again.ready], [0, 3], 'transcripts are not fetched twice');
  const processed = await processSource(dir, settings, { commit: false, log: () => {} }, deps);
  assert.deepEqual([processed.status, processed.added, processed.remaining], ['ok', 3, 0]);
});
test('a model cutoff pauses the run, keeps finished batches, and the next run continues without repeating work', async t => {
  const { dir, settings, config } = setup(t); let extractions = 0, available = 3;
  writeJson(path.join(dir, 'source.json'), { ...config, bootstrapItems: 5 });
  const ask = async p => {
    const extraction = !p.includes('Groups: ') && !p.includes('Comparison: ');
    if (extraction && available-- <= 0) throw Object.assign(new Error('Model returned a usage limit notice'), { code: 'MODEL_UNAVAILABLE' });
    if (extraction) extractions++;
    return fakeAsk(p);
  };
  const deps = fixtureDeps(['eeeeeeeeeee', 'ddddddddddd', 'ccccccccccc', 'bbbbbbbbbbb', 'aaaaaaaaaaa'], ask), small = { ...settings, batchSize: 2 };
  const first = await runSource(dir, small, { commit: false, log: () => {} }, deps);
  assert.deepEqual([first.status, first.added, first.remaining, first.haltAll], ['paused', 2, 3, true], 'one full batch is published; the interrupted batch is not');
  assert.equal(validateSource(dir).episodes, 2);
  assert(fs.existsSync(path.join(dir, '.pipeline/extractions/ccccccccccc.json')), 'the extraction from the interrupted batch is kept');
  assert.match(readJson(path.join(dir, '.pipeline/state.json')).runWarning, /usage limit/);
  available = Infinity;
  const second = await runSource(dir, small, { commit: false, log: () => {} }, deps);
  assert.deepEqual([second.status, second.added, second.remaining], ['ok', 3, 0]);
  assert.equal(extractions, 5, 'each item is extracted one time across both runs');
  assert.equal(readJson(path.join(dir, '.pipeline/state.json')).runWarning, undefined);
  assert.equal(validateSource(dir).episodes, 5);
});
