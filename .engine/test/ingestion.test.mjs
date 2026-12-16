import test from 'node:test';
import assert from 'node:assert/strict';
import { registerDiscovery, pendingItems, queueBackfill } from '../src/queue.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vttParagraphs, fetchTranscript, withBackoff, ytdlpCommonArgs, blockKind } from '../src/sources/youtube.mjs';
import { checkQuotes } from '../src/quotes.mjs';

test('bootstrap scope does not expand backward on repeated discovery; new uploads enter queue', () => {
  const c = { bootstrapItems: 2, discoveryWindow: 4 };
  const state = registerDiscovery({}, ['a', 'b', 'c', 'd'].map(id => ({ id })), c, '2026-09-01T00:00:00Z');
  assert.equal(state.items.c.status, 'outside-bootstrap');
  assert.deepEqual(pendingItems(state, { episodes: {} }).map(x => x.id), ['b', 'a']);
  registerDiscovery(state, ['x', 'a', 'b', 'c'].map(id => ({ id })), c);
  assert.equal(state.items.x.status, 'pending');
  assert.equal(state.items.c.status, 'outside-bootstrap');
  assert.equal(state.discoveryGap, false);
  assert.deepEqual(pendingItems(state, { episodes: { a: {}, b: {} } }).map(x => x.id), ['x']);
});
test('missing overlap is reported and retry time is respected', () => {
  const state = { initializedAt: '2026-09-01', items: { old: { id: 'old', status: 'failed', retryAt: '2026-09-20' } } };
  registerDiscovery(state, [{ id: 'x' }, { id: 'y' }], { discoveryWindow: 2 });
  assert.equal(state.discoveryGap, true);
  registerDiscovery(state, [{ id: 'x' }, { id: 'y' }], { discoveryWindow: 2 });
  assert.equal(state.discoveryGap, true, 'a later overlap must not erase an unresolved gap');
  assert(!pendingItems(state, { episodes: {} }, '2026-09-16').some(v => v.id === 'old'));
  assert(pendingItems(state, { episodes: {} }, '2026-09-21').some(v => v.id === 'old'));
});
test('rolling VTT captions do not duplicate previous words', () => {
  const input = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello world\n\n00:00:02.000 --> 00:00:03.000\nHello world again\n\n00:00:03.000 --> 00:00:04.000\nHello world again\nNew words here\n';
  assert.deepEqual(vttParagraphs(input), [{ start: 1, text: 'Hello world again New words here' }]);
});
test('backfill queues older uploads beyond the bootstrap sample without touching processed videos', () => {
  const c = { bootstrapItems: 2, discoveryWindow: 3 };
  const state = registerDiscovery({}, ['a', 'b', 'c'].map(id => ({ id })), c, '2026-09-01T00:00:00Z');
  state.items.a.status = state.items.b.status = 'processed';
  const queued = queueBackfill(state, ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({ id, live: id === 'd' })), 2, '2026-09-16T00:00:00Z');
  assert.deepEqual(queued.map(v => v.id), ['c', 'e']);
  assert.equal(state.items.d.status, 'excluded');
  assert.equal(state.items.f, undefined);
  assert.equal(state.items.a.status, 'processed');
  assert.deepEqual(pendingItems(state, { episodes: { a: {}, b: {} } }).map(x => x.id), ['e', 'c']);
  registerDiscovery(state, ['x', 'a', 'b'].map(id => ({ id })), c);
  assert.deepEqual(pendingItems(state, { episodes: { a: {}, b: {} } }).map(x => x.id), ['x', 'e', 'c']);
});
test('quotation check accepts verbatim text and rejects invented, reordered, or cross-transcript quotes', () => {
  const squash = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const transcripts = [{ file: 'a/raw/1.md', text: squash("Hopefully we can control AI once it's improving itself. Because once that happens, its improvement is exponential. This is super intelligence.") }, { file: 'a/raw/2.md', text: squash('A completely different episode about coffee timing.') }];
  const status = answer => checkQuotes(answer, transcripts).map(r => r.status);
  assert.deepEqual(status('He said "once that happens, its improvement is exponential" and “its improvement is exponential. This is superintelligence.”'), ['ok', 'ok']);
  assert.deepEqual(status('He said "we can control AI … its improvement is exponential".'), ['ok']);
  assert.deepEqual(status('He said "its improvement is exponential ... we can control AI".'), ['miss'], 'fragments out of order');
  assert.deepEqual(status('He said "once self-improvement takes hold, its improvement is exponential".'), ['miss'], 'invented lead-in');
  assert.deepEqual(status('He said "its improvement is exponential ... about coffee timing".'), ['miss'], 'fragments from different transcripts');
  assert.deepEqual(status('The "hugging face" incident and an "unclosed quote that keeps going'), ['skipped', 'unbalanced']);
});

// A fake yt-dlp: the plain `en` automatic track is a machine translation and fails with HTTP 429,
// as YouTube does now. Original-language automatic captions and manual subtitles succeed.
const fakeYtdlp = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const a = process.argv.slice(2), val = f => a[a.indexOf(f) + 1];
const seen = fs.existsSync(process.env.FAKE_LOG) ? fs.readFileSync(process.env.FAKE_LOG, 'utf8').split('\\n').filter(Boolean).length : 0;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\\n');
if (seen < Number(process.env.FAKE_RATE_LIMIT || 0)) { console.error("ERROR: Unable to download video subtitles for 'en-orig': HTTP Error 429: Too Many Requests"); process.exit(1); }
const out = val('-o'), id = 'vvvvvvvvvvv', file = ext => out.replace('%(id)s', id).replace('%(ext)s', ext);
const manual = JSON.parse(process.env.FAKE_MANUAL), auto = JSON.parse(process.env.FAKE_AUTO);
if (a.includes('--write-info-json')) fs.writeFileSync(file('info.json'), JSON.stringify({ title: 'T', channel_id: 'UCx', upload_date: '20261201', duration: 60, subtitles: Object.fromEntries(manual.map(l => [l, []])) }));
for (const lang of (val('--sub-langs') || '').split(',').filter(Boolean)) {
  const isManual = a.includes('--write-subs') && manual.includes(lang), isAuto = a.includes('--write-auto-subs') && auto.includes(lang);
  if (!isManual && a.includes('--write-auto-subs') && lang === 'en') { console.error("ERROR: Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests"); process.exit(1); }
  if (isManual || isAuto) fs.writeFileSync(file(lang + '.vtt'), 'WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\n' + (isManual ? 'manual words' : 'automatic words') + '\\n');
}
`;
async function fetchWith(t, { manual = [], auto = ['en-orig'], rateLimit = 0, settings = { rateLimitBackoffSeconds: 0 }, deps = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-ytdlp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'yt-dlp'), log = path.join(root, 'calls.log');
  fs.writeFileSync(bin, fakeYtdlp, { mode: 0o755 });
  const saved = { ...process.env };
  Object.assign(process.env, { YTDLP_BIN: bin, FAKE_LOG: log, FAKE_MANUAL: JSON.stringify(manual), FAKE_AUTO: JSON.stringify(auto), FAKE_RATE_LIMIT: String(rateLimit) });
  t.after(() => { for (const k of ['YTDLP_BIN', 'FAKE_LOG', 'FAKE_MANUAL', 'FAKE_AUTO', 'FAKE_RATE_LIMIT']) if (k in saved) process.env[k] = saved[k]; else delete process.env[k]; });
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  try { return { transcript: await fetchTranscript(path.join(root, 'src'), { id: 'vvvvvvvvvvv' }, { name: 'Example' }, settings, deps), calls: calls() }; }
  catch (error) { return { error, calls: calls() }; }
}
const requestsTranslatedEn = calls => calls.some(a => a.includes('--write-auto-subs') && a[a.indexOf('--sub-langs') + 1].split(',').includes('en'));
test('transcripts use original-language captions and never request the rate-limited translated track', async t => {
  const { transcript, calls, error } = await fetchWith(t, {});
  assert.equal(error, undefined);
  assert.equal(transcript.paragraphs[0].text, 'automatic words');
  assert.equal(calls.length, 1);
  assert.equal(requestsTranslatedEn(calls), false);
});
test('manual English subtitles are preferred and fetched without automatic tracks', async t => {
  const { transcript, calls } = await fetchWith(t, { manual: ['en-US'] });
  assert.equal(transcript.paragraphs[0].text, 'manual words');
  assert.equal(calls.length, 2);
  assert.equal(requestsTranslatedEn(calls), false);
});
test('a video without English captions is reported as no-captions', async t => {
  const { error } = await fetchWith(t, { auto: [] });
  assert.equal(error.code, 'NO_CAPTIONS');
});

test('a rate-limited caption request is retried with growing, jittered waits', async t => {
  const waits = [];
  const { transcript, calls } = await fetchWith(t, { rateLimit: 2, settings: { rateLimitRetries: 2, rateLimitBackoffSeconds: 10 }, deps: { sleep: async ms => { waits.push(ms); }, random: () => 0.5 } });
  assert.equal(transcript.paragraphs[0].text, 'automatic words');
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [10000, 20000]);
});
test('a rate limit that outlasts the retries is reported as RATE_LIMITED, not as a video failure', async t => {
  const { error, calls } = await fetchWith(t, { rateLimit: 9, settings: { rateLimitRetries: 1, rateLimitBackoffSeconds: 0 } });
  assert.equal(error.code, 'RATE_LIMITED');
  assert.equal(error.block, 'rate-limited');
  assert.equal(calls.length, 2);
});
test('backoff waits stay within 75% to 125% of the exponential step; bot checks and other errors are not retried', async t => {
  const waits = [], wait = async ms => { waits.push(ms); };
  let n = 0;
  await assert.rejects(withBackoff(async () => { n++; throw new Error('HTTP Error 429: Too Many Requests'); }, { rateLimitRetries: 3, rateLimitBackoffSeconds: 4 }, { sleep: wait, random: () => 0.999 }), { code: 'RATE_LIMITED' });
  assert.equal(n, 4);
  waits.forEach((ms, i) => { const base = 4000 * 2 ** i; assert(ms >= base * 0.75 && ms <= base * 1.25, `wait ${ms} for step ${i}`); });
  n = 0;
  await assert.rejects(withBackoff(async () => { n++; throw new Error('ERROR: Sign in to confirm you’re not a bot'); }, { rateLimitRetries: 3 }, { sleep: wait }), { code: 'RATE_LIMITED', block: 'bot-check' });
  assert.equal(n, 1);
  n = 0;
  await assert.rejects(withBackoff(async () => { n++; throw new Error('Video unavailable'); }, {}, { sleep: wait }), e => e.code === undefined);
  assert.equal(n, 1);
  assert.deepEqual([blockKind('HTTP Error 429: Too Many Requests'), blockKind('Sign in to confirm you’re not a bot'), blockKind('Private video')], ['rate-limited', 'bot-check', null]);
});
test('every yt-dlp call is throttled; cookies are off unless a setting or environment variable names them', async t => {
  const saved = { b: process.env.CW_COOKIES_FROM_BROWSER, f: process.env.CW_COOKIES_FILE };
  delete process.env.CW_COOKIES_FROM_BROWSER; delete process.env.CW_COOKIES_FILE;
  t.after(() => { for (const [k, v] of [['CW_COOKIES_FROM_BROWSER', saved.b], ['CW_COOKIES_FILE', saved.f]]) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const defaults = ytdlpCommonArgs({});
  assert.deepEqual(defaults, ['--sleep-requests', '1', '--sleep-subtitles', '3']);
  assert.deepEqual(ytdlpCommonArgs({ sleepRequestsSeconds: 0, sleepSubtitlesSeconds: 0, cookiesFile: '/tmp/c.txt' }), ['--cookies', '/tmp/c.txt']);
  assert.deepEqual(ytdlpCommonArgs({ cookiesFromBrowser: 'brave' }).slice(-2), ['--cookies-from-browser', 'brave']);
  process.env.CW_COOKIES_FROM_BROWSER = 'chrome:Profile 1';
  assert.deepEqual(ytdlpCommonArgs({ cookiesFromBrowser: 'brave' }).slice(-2), ['--cookies-from-browser', 'chrome:Profile 1'], 'the environment overrides settings.json');
  delete process.env.CW_COOKIES_FROM_BROWSER;
  const { calls } = await fetchWith(t, {});
  assert(calls.every(a => a.includes('--sleep-requests') && a.includes('--sleep-subtitles')));
  assert(calls.every(a => !a.includes('--cookies-from-browser') && !a.includes('--cookies')));
});
