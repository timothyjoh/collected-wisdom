import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { validateExtraction, validateConcepts, emptyKnowledge, foldIn, synthesize, retainSourcedMethods } from '../src/knowledge.mjs';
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
test('invalid synthesis gets one correction attempt and never a third call', async () => {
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
