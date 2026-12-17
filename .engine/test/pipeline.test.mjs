import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runSource, syncSource, processSource, validateSource, activeFetchBlock, jitter } from '../src/pipeline.mjs';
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

const ids = n => Array.from({ length: n }, (_, i) => String.fromCharCode(97 + i).repeat(11));
const rateLimitedAfter = (deps, okCount, message = "ERROR: Unable to download video subtitles for 'en-orig': HTTP Error 429: Too Many Requests") => {
  let n = 0;
  return { ...deps, fetch: async (dir, v, ...rest) => { if (n++ >= okCount) throw Object.assign(new Error(message), { code: 'RATE_LIMITED' }); return deps.fetch(dir, v, ...rest); } };
};
test('a rate limit keeps queued items pending, records a shared cooldown, and the next run after it continues', async t => {
  const { dir, settings, config } = setup(t), log = () => {};
  writeJson(path.join(dir, 'source.json'), { ...config, bootstrapItems: 4 });
  const base = fixtureDeps(ids(4), fakeAsk);
  const first = await syncSource(dir, settings, { commit: false, log, now: '2026-12-16T10:00:00.000Z' }, rateLimitedAfter(base, 1));
  assert.deepEqual([first.status, first.fetched, first.waiting, first.haltAll], ['rate-limited', 1, 3, true]);
  assert.equal(first.until, '2026-12-16T16:00:00.000Z', 'default cooldown is 6 hours');
  const state = readJson(path.join(dir, '.pipeline/state.json'));
  assert.deepEqual(Object.values(state.items).map(v => v.status), ['pending', 'pending', 'pending', 'pending'], 'no item is marked failed');
  assert(Object.values(state.items).every(v => !v.retryAt && !v.reason));
  assert.equal(state.lastError, undefined);
  assert.equal(activeFetchBlock(settings, '2026-12-16T11:00:00.000Z').kind, 'rate-limited');
  let fetches = 0;
  const counting = { ...base, discover: async (...a) => { fetches++; return base.discover(...a); }, fetch: async (...a) => { fetches++; return base.fetch(...a); } };
  const during = await syncSource(dir, settings, { commit: false, log, dueOnly: true, now: '2026-12-16T12:00:00.000Z' }, counting);
  assert.deepEqual([during.status, fetches], ['rate-limited', 0], 'no request reaches YouTube during the cooldown');
  const after = await syncSource(dir, settings, { commit: false, log, dueOnly: true, now: '2026-12-16T16:00:01.000Z' }, counting);
  assert.deepEqual([after.status, after.fetched, after.ready, after.waiting], ['synced', 3, 4, 0], 'the source stayed due and resumes after the cooldown');
  assert.equal(activeFetchBlock(settings, '2026-12-16T16:00:02.000Z'), null);
  assert.equal(fs.existsSync(path.join(settings.runtimeDir, 'fetch-block.json')), false, 'a clean sync clears the block');
});
test('the cooldown applies to every source, and --force ignores it', async t => {
  const { root, dir, settings, config } = setup(t), log = () => {};
  const other = path.join(root, 'other');
  writeJson(path.join(other, 'source.json'), { ...config, slug: 'other', url: 'https://www.youtube.com/@other' });
  await syncSource(dir, settings, { commit: false, log, now: '2026-12-16T10:00:00.000Z' }, rateLimitedAfter(fixtureDeps(ids(2), fakeAsk), 0));
  const blocked = await syncSource(other, settings, { commit: false, log, now: '2026-12-16T10:05:00.000Z' }, fixtureDeps(ids(2), fakeAsk));
  assert.equal(blocked.status, 'rate-limited');
  const forced = await syncSource(other, settings, { commit: false, log, force: true, now: '2026-12-16T10:06:00.000Z' }, fixtureDeps(ids(2), fakeAsk));
  assert.deepEqual([forced.status, forced.fetched], ['synced', 2]);
});
test('a bot check or a rate-limited discovery is a rate-limited state, not a failed sync', async t => {
  const { dir, settings } = setup(t), log = () => {};
  const base = fixtureDeps(ids(2), fakeAsk);
  const bot = await syncSource(dir, settings, { commit: false, log, now: '2026-12-16T10:00:00.000Z' }, rateLimitedAfter(base, 0, 'ERROR: [youtube] x: Sign in to confirm you’re not a bot.'));
  assert.deepEqual([bot.status, readJson(path.join(settings.runtimeDir, 'fetch-block.json')).kind], ['rate-limited', 'bot-check']);
  fs.rmSync(path.join(settings.runtimeDir, 'fetch-block.json'));
  const disc = await syncSource(dir, settings, { commit: false, log, now: '2026-12-17T10:00:00.000Z' }, { ...base, discover: async () => { throw new Error('yt-dlp exited 1: ERROR: HTTP Error 429: Too Many Requests'); } });
  assert.deepEqual([disc.status, disc.haltAll], ['rate-limited', true]);
  assert.equal(readJson(path.join(dir, '.pipeline/state.json')).lastError, undefined);
});
test('a run fetches at most maxFetchesPerRun transcripts and leaves the rest for the next run', async t => {
  const { dir, settings, config } = setup(t), log = () => {};
  writeJson(path.join(dir, 'source.json'), { ...config, bootstrapItems: 5 });
  const s = { ...settings, maxFetchesPerRun: 2 };
  const first = await syncSource(dir, s, { commit: false, log, now: '2026-12-16T10:00:00.000Z' }, fixtureDeps(ids(5), fakeAsk));
  assert.deepEqual([first.status, first.fetched, first.waiting, first.ready], ['synced', 2, 3, 2]);
  const second = await syncSource(dir, s, { commit: false, log, now: '2026-12-17T10:00:00.000Z' }, fixtureDeps(ids(5), fakeAsk));
  assert.deepEqual([second.fetched, second.waiting, second.ready], [2, 1, 4]);
});
test('the delay between fetches is jittered between 50% and 150% and is not spent before the first fetch', async t => {
  assert.deepEqual([jitter(1000, () => 0), jitter(1000, () => 0.5), jitter(1000, () => 0.999)], [500, 1000, 1499]);
  const { dir, settings, config } = setup(t), waits = [];
  writeJson(path.join(dir, 'source.json'), { ...config, bootstrapItems: 3 });
  const r = await syncSource(dir, { ...settings, downloadDelaySeconds: 2 }, { commit: false, log: () => {} }, { ...fixtureDeps(ids(3), fakeAsk), sleep: async ms => { waits.push(ms); } });
  assert.equal(r.fetched, 3);
  assert.equal(waits.length, 2);
  assert(waits.every(ms => ms >= 1000 && ms <= 3000));
});

test('citations dropped during synthesis are logged and recorded in last-run.json, and the publication stays valid', async t => {
  const { dir, settings, config } = setup(t), lines = [];
  writeJson(path.join(dir, 'source.json'), { ...config, bootstrapItems: 2 });
  // Synthesis always adds a guidance block that cites a claim outside the concept's evidence.
  // Correction prompts append text after the Groups JSON; the fixture answers from the original request.
  const stray = async p => { const r = await fakeAsk(p.split('\nYour ')[0]); if (p.includes('Groups: ')) for (const c of r.concepts) c.guidance.push({ text: 'Unsupported advice.', refs: ['zzzzzzzzzzz:c9'] }); return r; };
  const deps = fixtureDeps(ids(2), stray);
  await syncSource(dir, settings, { commit: false, log: () => {} }, deps);
  const result = await processSource(dir, settings, { commit: false, log: l => lines.push(l) }, deps);
  assert.deepEqual([result.status, result.added], ['ok', 2]);
  assert.equal(result.droppedCitations.length, 1);
  assert.deepEqual(result.droppedCitations[0].claimIds, ['zzzzzzzzzzz:c9']);
  assert.equal(result.droppedCitations[0].droppedStatements[0].text, 'Unsupported advice.');
  assert.deepEqual([...result.droppedCitations[0].episodes].sort(), ids(2).sort());
  assert.deepEqual(readJson(path.join(dir, '.pipeline/last-run.json')).droppedCitations, result.droppedCitations);
  assert(lines.some(l => /dropped out-of-scope citations in evidence-comparison: zzzzzzzzzzz:c9; removed 1 statement/.test(l)));
  assert.equal(validateSource(dir).errors, 0);
});
