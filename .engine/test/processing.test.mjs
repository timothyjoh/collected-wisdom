import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { syncSource } from '../src/pipeline.mjs';
import { scheduledProcessing, scheduledSettings, SCHEDULED_DEFAULTS } from '../src/processing.mjs';
import { recordSpend, spentOn, localDay } from '../src/spend.mjs';
import { modelCaller } from '../src/model.mjs';
import { readJson, writeJson, write, lock } from '../src/storage.mjs';
import { setup, transcript, fakeAsk } from './helpers.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.mjs');
const quiet = { commit: false, log: () => {} };
const ids = n => Array.from({ length: n }, (_, i) => String.fromCharCode(97 + i).repeat(11));
const deps = (videoIds, ask) => ({ discover: async () => ({ identity: 'UCexample', items: videoIds.map(id => ({ id, title: id })) }), fetch: async (dir, v) => { const tr = transcript(v.id); writeJson(path.join(dir, '.pipeline/transcripts', `${v.id}.json`), tr); write(path.join(dir, 'raw', `${v.id}.md`), 'Transcript'); return tr; }, ask });
// Two synced sources with `count` items ready in each; `ask` counts model calls and charges `cost` dollars for each.
async function ready(t, count, { cost = 0, now } = {}) {
  const env = setup(t), calls = { n: 0 };
  const ask = async p => { calls.n++; recordSpend(env.settings, cost, now); return fakeAsk(p); };
  const second = path.join(env.root, 'second');
  writeJson(path.join(env.dir, 'source.json'), { ...env.config, bootstrapItems: count });
  writeJson(path.join(second, 'source.json'), { ...env.config, slug: 'second', name: 'Second', bootstrapItems: count });
  const d = deps(ids(count), ask);
  for (const dir of [env.dir, second]) await syncSource(dir, env.settings, quiet, d);
  return { ...env, dirs: [env.dir, second], calls, d };
}

test('scheduled processing defaults: on, $10 a day, 10 items a run; bad values are refused', () => {
  assert.deepEqual(SCHEDULED_DEFAULTS, { enabled: true, dailySpendCapUsd: 10, maxItemsPerRun: 10 });
  assert.deepEqual(scheduledSettings({}), SCHEDULED_DEFAULTS);
  assert.deepEqual(scheduledSettings({ scheduledProcessing: { maxItemsPerRun: 3 } }), { ...SCHEDULED_DEFAULTS, maxItemsPerRun: 3 });
  assert.throws(() => scheduledSettings({ scheduledProcessing: { enabled: 'no' } }), /enabled/);
  assert.throws(() => scheduledSettings({ scheduledProcessing: { dailySpendCapUsd: -1 } }), /dailySpendCapUsd/);
  assert.throws(() => scheduledSettings({ scheduledProcessing: { maxItemsPerRun: 0 } }), /maxItemsPerRun/);
});

test('the switch turns scheduled processing off: no model call, and the skip is recorded', async t => {
  const { dirs, settings, calls } = await ready(t, 2);
  const r = await scheduledProcessing(dirs, { ...settings, scheduledProcessing: { enabled: false } }, quiet, { ask: fakeAsk });
  assert.deepEqual([r.status, r.processed, r.ready, calls.n], ['disabled', 0, 4, 0]);
  assert.equal(readJson(path.join(settings.runtimeDir, 'scheduled-processing.json')).status, 'disabled');
});

test('one scheduled run processes at most maxItemsPerRun items across all sources; the next run takes the rest', async t => {
  const { dirs, settings, d } = await ready(t, 3);
  const guarded = { ...settings, scheduledProcessing: { maxItemsPerRun: 4 } };
  const first = await scheduledProcessing(dirs, guarded, quiet, d);
  assert.deepEqual([first.status, first.planned, first.processed, first.ready], ['ok', 4, 4, 2]);
  assert.deepEqual(first.sources.map(s => [s.slug, s.added]), [['example', 3], ['second', 1]]);
  const second = await scheduledProcessing(dirs, guarded, quiet, d);
  assert.deepEqual([second.status, second.processed, second.ready], ['ok', 2, 0]);
  const third = await scheduledProcessing(dirs, guarded, quiet, d);
  assert.deepEqual([third.status, third.processed], ['nothing-ready', 0]);
});

test('a reached daily cap skips the run with no model call and records why', async t => {
  const now = '2026-12-17T15:00:00.000Z';
  const { dirs, settings, calls } = await ready(t, 2, { now });
  recordSpend(settings, 10.5, now);
  const r = await scheduledProcessing(dirs, settings, { ...quiet, now });
  assert.deepEqual([r.status, r.processed, r.ready, calls.n, r.spentToday], ['cap-reached', 0, 4, 0, 10.5]);
  assert.match(r.note, /\$10\.50 of the \$10\.00 daily cap/);
  assert.equal(readJson(path.join(settings.runtimeDir, 'scheduled-processing.json')).status, 'cap-reached');
});

test('the cap stops a run between model calls, keeps finished work, and the next day continues', async t => {
  const today = '2026-12-17T15:00:00.000Z', tomorrow = '2026-12-18T15:00:00.000Z';
  const env = await ready(t, 3, { cost: 1, now: today });
  const settings = { ...env.settings, batchSize: 2, scheduledProcessing: { dailySpendCapUsd: 4 } };
  const first = await scheduledProcessing(env.dirs, settings, { ...quiet, now: today }, env.d);
  assert.equal(first.status, 'cap-reached');
  assert.equal(env.calls.n, 4, 'no call starts after $4 is spent');
  assert.equal(spentOn(settings, today), 4);
  assert(first.processed < first.planned);
  assert.match(first.note, /resumes on the next day/);
  const before = env.calls.n;
  const again = await scheduledProcessing(env.dirs, settings, { ...quiet, now: today }, env.d);
  assert.deepEqual([again.status, env.calls.n], ['cap-reached', before], 'the same day stays skipped');
  // A new day has its own budget. Each call still costs $1, so lift the cap enough to finish.
  const next = await scheduledProcessing(env.dirs, { ...settings, scheduledProcessing: { dailySpendCapUsd: 100 } }, { ...quiet, now: tomorrow }, { ...env.d, ask: async p => { env.calls.n++; recordSpend(settings, 1, tomorrow); return fakeAsk(p); } });
  assert.equal(next.status, 'ok');
  assert.equal(first.processed + next.processed, 6);
  assert.equal(next.ready, 0);
});

test('the spend ledger takes the cost figure from the Claude CLI envelope, also for a failed call', async t => {
  const { root, settings } = setup(t), bin = path.join(root, 'fake-claude');
  const envelope = { type: 'result', subtype: 'success', is_error: false, result: '{"ok":true}', total_cost_usd: 0.42 };
  write(bin, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify(envelope)}'\n`); fs.chmodSync(bin, 0o755);
  const previous = process.env.CLAUDE_BIN; process.env.CLAUDE_BIN = bin;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_BIN; else process.env.CLAUDE_BIN = previous; });
  const ask = modelCaller(settings, root);
  assert.deepEqual(await ask('Extract'), { ok: true });
  assert.equal(spentOn(settings), 0.42);
  write(bin, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify({ ...envelope, is_error: true, subtype: 'error_during_execution', total_cost_usd: 0.08 })}'\n`); fs.chmodSync(bin, 0o755);
  await assert.rejects(ask('Extract'), { code: 'MODEL_UNAVAILABLE' });
  const day = readJson(path.join(settings.runtimeDir, 'spend.json')).days[localDay()];
  assert.deepEqual(day, { usd: 0.5, calls: 2 });
  write(bin, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify({ ...envelope, is_error: true, subtype: 'error_max_turns', total_cost_usd: 0.1 })}'\nexit 1\n`); fs.chmodSync(bin, 0o755);
  await assert.rejects(ask('Extract'), { code: 'MODEL_UNAVAILABLE' });
  assert.equal(spentOn(settings), 0.6, 'a non-zero exit with an envelope is charged too');
});

test('the lock stops the scheduled job while another updater runs, and a manual update while the job runs', async t => {
  const { root } = setup(t), run = promisify(execFile), release = lock(root);
  for (const args of [['due'], ['update', '--yes']]) {
    await assert.rejects(run(process.execPath, [cli, ...args, '--root', root, '--no-commit']), e => /Another updater is running \(PID \d+\)/.test(e.stderr));
  }
  release();
  assert(!fs.existsSync(path.join(root, '.collected-wisdom.lock')));
});
