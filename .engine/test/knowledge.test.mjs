import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { validateExtraction, validateConcepts, emptyKnowledge, foldIn, synthesize, retainSourcedMethods, topicCatalog, fitCatalog, extract, CATALOG_SCOPE_CHARS, CORRECTION_RESERVE_CHARS } from '../src/knowledge.mjs';
import { setup, transcript, extractionValue, conceptResult, fakeAsk } from './helpers.mjs';

test('fabricated evidence fails; unique exact evidence can correct a timestamp', () => {
  const value = extractionValue(); value.claims[0].quote = 'This quotation never appeared anywhere';
  assert.throws(() => validateExtraction(value, transcript()), /does not match/);
  const valid = extractionValue(); valid.claims[0].start = 999;
  const result = validateExtraction(valid, transcript());
  assert.equal(result.claims[0].start, 0); assert.equal(result.claims[0].originalStart, 999);
});
test('unknown citations and unsupported revision labels fail validation', () => {
  const groups = [{ id: 'topic', newClaimIds: ['new:c1'], evidence: [{ id: 'new:c1', speaker: 'B' }, { id: 'old:c1', speaker: 'A' }] }];
  const result = conceptResult(groups); result.concepts[0].overview[0].refs = ['missing:c1'];
  assert.throws(() => validateConcepts(result, groups), /Unknown/);
  const revision = conceptResult(groups); revision.concepts[0].changes[0].kind = 'supersession';
  assert.throws(() => validateConcepts(revision, groups), /explicit revision/);
  revision.concepts[0].changes[0].explicitRevision = true;
  assert.throws(() => validateConcepts(revision, groups), /different speaker/);
  groups[0].evidence[0].speaker = 'A';
  groups[0].evidence[0].published = '2026-09-01';
  groups[0].evidence[1].published = '2026-09-10';
  assert.throws(() => validateConcepts(revision, groups), /older publication/);
});
test('evidence may cross an artificial paragraph boundary without changing its words', () => {
  const tr = transcript();
  tr.paragraphs = [{ start: 0, text: 'Compare the evidence before' }, { start: 30, text: 'changing a decision. Context matters.' }];
  const result = validateExtraction(extractionValue(), tr);
  assert.equal(result.claims[0].start, 0);
});
test('fold-in preserves old evidence and compares the next episode against it', async () => {
  const first = await foldIn(emptyKnowledge(), [validateExtraction(extractionValue(), transcript())], fakeAsk);
  const next = await foldIn(first, [validateExtraction(extractionValue(), transcript('bbbbbbbbbbb'))], fakeAsk);
  assert.equal(first.concepts['evidence-comparison'].evidenceIds.length, 1);
  assert.equal(next.concepts['evidence-comparison'].evidenceIds.length, 2);
  assert.equal(next.updates[1].changes[0].kind, 'refinement');
  assert.equal(next.updates[1].changes[0].prior[0], 'aaaaaaaaaaa:c1');
});
test('baseline comparison is established without accepting invented historical relationships', async () => {
  const group = { id: 'topic', evidence: [{ id: 'v:c1', statement: 'A source statement.' }], newClaimIds: ['v:c1'] };
  const ask = async () => { const r = conceptResult([group]); r.concepts[0].changes = [{ claim: 'v:c1', kind: 'refinement', prior: ['nonexistent'], explanation: 'Invented past relationship.' }]; return r; };
  const result = await synthesize([group], ask);
  assert.equal(result[0].changes[0].kind, 'new');
  assert.deepEqual(result[0].changes[0].prior, []);
  assert.equal(result[0].changes[0].explanation, 'A source statement.');
});
test('a synthesis defect other than out-of-scope citations gets one correction attempt and never a third call', async () => {
  const group = { id: 'topic', evidence: [{ id: 'v:c1', statement: 'Source statement.' }], newClaimIds: ['v:c1'] };
  let calls = 0;
  const result = await synthesize([group], async () => { calls++; const r = conceptResult([group]); if (calls === 1) r.concepts[0].overview[0].refs = []; return r; });
  assert.equal(calls, 2); assert.equal(result[0].id, 'topic');
  calls = 0;
  await assert.rejects(() => synthesize([group], async () => { calls++; return { concepts: [] }; }), /omitted/);
  assert.equal(calls, 2);
});
test('news-only evidence cannot become invented procedural guidance', async () => {
  const e = validateExtraction(extractionValue(), transcript()); e.claims[0].kind = 'news';
  const k = await foldIn(emptyKnowledge(), [e], fakeAsk);
  assert.equal(k.concepts['evidence-comparison'].guidance.length, 1);
  retainSourcedMethods(k);
  assert.equal(k.concepts['evidence-comparison'].guidance.length, 0);
  assert.equal(k.concepts['evidence-comparison'].overview.length, 1);
});
test('a new topic can detect a repeated claim already stored under another topic', async () => {
  const first = await foldIn(emptyKnowledge(), [validateExtraction(extractionValue(), transcript())], fakeAsk);
  const value = extractionValue(); value.claims[0].topic = 'decision-methods'; value.claims[0].topicTitle = 'Decision methods';
  const next = await foldIn(first, [validateExtraction(value, transcript('bbbbbbbbbbb'))], fakeAsk);
  assert.equal(next.updates[1].changes[0].kind, 'refinement');
  assert(next.concepts['decision-methods'].evidenceIds.includes('aaaaaaaaaaa:c1'));
  assert(next.updates[1].comparisons[0].evidenceIds.includes('aaaaaaaaaaa:c1'));
});

// Out-of-scope citations: a claim ID that exists elsewhere but is not in this concept's group evidence.
const scopedGroup = () => ({ id: 'topic', evidence: [{ id: 'v:c1', statement: 'Source statement.' }], newClaimIds: ['v:c1'] });
const citing = (group, { overview = ['v:c1'], guidance = null } = {}) => {
  const r = conceptResult([group]);
  r.concepts[0].overview = [{ text: 'Speaker One compares evidence.', refs: overview }];
  if (guidance) r.concepts[0].guidance = [{ text: 'Speaker One recommends a step.', refs: guidance }];
  return r;
};
test('out-of-scope citations get a second correction that names the stray IDs and the allowed IDs', async () => {
  const group = scopedGroup(), prompts = [], dropped = [];
  const result = await synthesize([group], async p => { prompts.push(p); return prompts.length < 3 ? citing(group, { overview: ['v:c1', 'other:c9'] }) : citing(group); }, dropped);
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /topic: remove \["other:c9"\]; allowed IDs are \["v:c1"\]/);
  assert.deepEqual(result[0].overview[0].refs, ['v:c1']);
  assert.deepEqual(dropped, [], 'nothing is dropped when the correction succeeds');
});
test('out-of-scope citations that survive both corrections are dropped, with any statement they leave unsupported', async () => {
  const group = scopedGroup(), dropped = [];
  let calls = 0;
  const result = await synthesize([group], async () => { calls++; return citing(group, { overview: ['v:c1', 'other:c9'], guidance: ['other:c8'] }); }, dropped);
  assert.equal(calls, 3);
  assert.deepEqual(result[0].overview.map(b => b.refs), [['v:c1']], 'the supported statement keeps its valid citation');
  assert.deepEqual(result[0].guidance, [], 'a statement with no remaining citation is removed');
  assert.deepEqual(dropped, [{ concept: 'topic', claimIds: ['other:c9', 'other:c8'], droppedStatements: [{ field: 'guidance', text: 'Speaker One recommends a step.' }] }]);
});
test('a concept left with no supported overview after dropping citations rejects the batch', async () => {
  const group = scopedGroup(), dropped = [];
  await assert.rejects(() => synthesize([group], async () => citing(group, { overview: ['other:c9'] }), dropped), /still invalid after dropping out-of-scope citations: Concept needs a cited overview/);
  assert.deepEqual(dropped, [], 'a rejected batch records no drops');
});

// A catalog with `n` topics, each with a full-length scope. Topic 'relevant' shares words with the fixture transcript.
const bigCatalog = n => [{ id: 'relevant', title: 'Evidence comparison', scope: 'Compare the evidence before changing a decision; careful analysis.' }, ...Array.from({ length: n }, (_, i) => ({ id: `t${i}`, title: `Unrelated topic ${i}`, scope: 'x'.repeat(CATALOG_SCOPE_CHARS) }))];
test('the topic catalog carries each title and at most 200 characters of its summary', () => {
  const k = emptyKnowledge();
  k.concepts.long = { id: 'long', title: 'Long topic', overview: [{ text: 'a'.repeat(900), refs: ['v:c1'] }, { text: 'b'.repeat(900), refs: ['v:c1'] }] };
  const [entry] = topicCatalog(k);
  assert.deepEqual([entry.id, entry.title, entry.scope.length], ['long', 'Long topic', CATALOG_SCOPE_CHARS]);
});
test('fitCatalog keeps the whole catalog when it fits and trims step by step when it does not', () => {
  const tr = transcript(), topics = bigCatalog(50), size = x => JSON.stringify(x).length;
  assert.equal(fitCatalog(topics, tr, size(topics)).level, 'full');
  const scoped = fitCatalog(topics, tr, size(topics) - 500);
  assert.equal(scoped.level, 'relevant-scopes');
  assert.equal(scoped.topics[0].id, 'relevant', 'the most relevant topic comes first and keeps its scope');
  assert.ok(scoped.topics[0].scope);
  assert.equal(scoped.topics.length, topics.length, 'no topic is lost while titles still fit');
  assert(size(scoped.topics) <= size(topics) - 500);
  const titlesBudget = size(topics.map(t => ({ id: t.id, title: t.title })));
  const titles = fitCatalog(topics, tr, titlesBudget);
  assert.deepEqual([titles.level, titles.topics.length], ['titles', topics.length]);
  assert(titles.topics.every(t => !('scope' in t)));
  const few = fitCatalog(topics, tr, 400);
  assert.equal(few.level, 'relevant-titles');
  assert.equal(few.topics[0].id, 'relevant', 'the least relevant topics are dropped first');
  assert(size(few.topics) <= 400 && few.dropped > 0);
});
test('an extraction whose catalog would overflow maxPromptChars is trimmed and sent, not deferred', async () => {
  const maxChars = 150000, topics = bigCatalog(700), tr = transcript();
  assert(JSON.stringify(topics).length > maxChars, 'the untrimmed catalog alone is over the limit');
  let sent = null;
  const episode = await extract(tr, topics, async p => { sent = p; return extractionValue(); }, 'Test scope', maxChars);
  assert.equal(episode.claims.length, 1);
  assert(sent.length <= maxChars - CORRECTION_RESERVE_CHARS, `prompt ${sent.length} leaves room for a correction`);
  assert.match(sent, /"id":"relevant","title":"Evidence comparison","scope":"Compare the evidence/);
  let unlimited = null;
  await extract(tr, bigCatalog(3), async p => { unlimited = p; return extractionValue(); }, 'Test scope');
  assert.match(unlimited, /"id":"t2","title":"Unrelated topic 2","scope":"x/, 'without a limit the catalog is sent whole');
});
