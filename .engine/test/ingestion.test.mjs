import test from 'node:test';
import assert from 'node:assert/strict';
import { registerDiscovery, pendingItems, queueBackfill } from '../src/queue.mjs';
import { vttParagraphs } from '../src/sources/youtube.mjs';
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
