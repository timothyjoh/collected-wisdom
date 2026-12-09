import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJson } from '../src/storage.mjs';

export function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collected-wisdom-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'example');
  const config = { slug: 'example', type: 'youtube', name: 'Example', url: 'https://www.youtube.com/@example', focus: 'mixed', enabled: true, ingestEveryHours: 24, reportEveryDays: 7, bootstrapItems: 2, discoveryWindow: 10, scopeNote: 'Test source claims' };
  writeJson(path.join(dir, 'source.json'), config);
  return { root, dir, config, settings: { runtimeDir: path.join(root, '.runtime'), projectDir: root, model: 'fixture', batchSize: 5, maxPromptChars: 150000, downloadDelaySeconds: 0 } };
}
export function transcript(id = 'aaaaaaaaaaa') {
  return { id, title: `Episode ${id}`, source: 'Example', identity: 'UCexample', url: `https://www.youtube.com/watch?v=${id}`, published: '2026-09-01', paragraphs: [{ start: 0, text: 'Speaker One: Compare the evidence before changing a decision. This is a useful method for careful analysis.' }, { start: 60, text: 'Speaker Two disagrees with the first speaker and says context matters more than a generic rule.' }] };
}
export function extractionValue() {
  return { summary: 'Speaker One discusses evidence.', claims: [{ id: 'c1', topic: 'evidence-comparison', topicTitle: 'Evidence comparison', speaker: 'Speaker One', kind: 'method', statement: 'Speaker One recommends comparing evidence before a decision.', start: 0, quote: 'Compare the evidence before changing a decision' }] };
}
export function conceptResult(groups) {
  return { concepts: groups.map(g => {
    const latest = g.newClaimIds[0], old = g.evidence.find(c => !g.newClaimIds.includes(c.id));
    return { id: g.id, title: 'Evidence comparison', overview: [{ text: 'Speaker One compares evidence.', refs: [latest] }], guidance: [{ text: 'Speaker One recommends comparing evidence before deciding.', refs: [latest] }], patterns: [], terms: [{ term: 'Evidence', definition: 'Material used to assess a claim.', refs: [latest] }], disagreements: [], changes: g.newClaimIds.map(claim => ({ claim, kind: old ? 'refinement' : 'new', explanation: old ? 'The later episode adds context to the earlier method.' : 'The method enters this corpus.', prior: old ? [old.id] : [], explicitRevision: false })) };
  }) };
}
export function fakeAsk(prompt) {
  if (prompt.includes('Comparison: ')) {
    const data = JSON.parse(prompt.split('Comparison: ').at(-1));
    return Promise.resolve({ changes: data.incoming.map(c => ({ claim: c.id, kind: data.historical.length ? 'refinement' : 'new', explanation: 'The later episode adds context to the earlier method.', prior: data.historical.length ? [data.historical[0].id] : [], explicitRevision: false })) });
  }
  if (prompt.includes('Groups: ')) return Promise.resolve(conceptResult(JSON.parse(prompt.split('Groups: ').at(-1))));
  return Promise.resolve(extractionValue());
}
