import fs from 'node:fs';
import path from 'node:path';
import { allClaims } from './knowledge.mjs';
import { iso } from './storage.mjs';
import { adapterFor, isSourceLink } from './sources/index.mjs';

export const text = value => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[\[\]<>`*_|$]/g, ch => '\\' + ch);
export function addReport(knowledge, state, config, { force = false, now = iso() } = {}) {
  const last = knowledge.reports.at(-1);
  if (!force && last && Date.parse(now) - Date.parse(last.at) < config.reportEveryDays * 86400000) return false;
  const covered = new Set(knowledge.reports.flatMap(r => r.updateIds));
  const updates = knowledge.updates.filter(u => !covered.has(u.id));
  const gaps = Object.values(state.items || {}).filter(v => ['failed', 'no-captions', 'unavailable'].includes(v.status)).map(v => ({ id: v.id, title: v.title, reason: v.reason }));
  if (state.discoveryGap) gaps.push({ title: 'Discovery window gap', reason: 'A discovery run found no previously seen upload in its window. Some uploads may be missing. This warning persists until the gap is investigated and state.discoveryGap is explicitly cleared.' });
  if (state.runWarning) gaps.push({ title: 'Update deferred', reason: state.runWarning });
  knowledge.reports.push({ id: now.replace(/:/g, '').replace('.', '-'), at: now, from: last?.at || state.initializedAt || now, updateIds: updates.map(u => u.id), gaps, corpusItems: Object.keys(knowledge.episodes).length, baseline: !last || updates.some(u => u.baseline) });
  return true;
}

export function renderPublication(knowledge, state, config) {
  const adapter = adapterFor(config), files = {}, claims = new Map(allClaims(knowledge).map(c => [c.id, c]));
  const cite = ids => [...new Set(ids)].map(id => {
    const c = claims.get(id);
    if (!c) throw new Error(`Unknown citation: ${id}`);
    return `[${text(c.speaker)}, ${c.published || 'date unknown'}, ${adapter.locatorLabel(c.start)}](${adapter.citeUrl(c.url, c.start)})`;
  }).join('; ');
  const block = b => `${text(b.text)} ${cite(b.refs)}`;
  const concepts = Object.values(knowledge.concepts).sort((a, b) => a.title.localeCompare(b.title));
  const episodes = Object.values(knowledge.episodes).sort((a, b) => (b.published || '').localeCompare(a.published || '') || a.id.localeCompare(b.id));
  const topicList = concepts.map(c => `- [${text(c.title)}](concepts/${c.id}.md)`).join('\n');
  const intro = `This folder records what these sources say. Claims retain speaker attribution and dates; independent verification is outside this ingestion workflow.\n\n${text(config.scopeNote)}`;
  for (const e of episodes) {
    files[`episodes/${e.id}.md`] = [
      `# ${text(e.title)}`, '', `Published: ${e.published || 'unknown'} · Ingested: ${e.extractedAt}`, '', `[Watch the episode](${e.url}) · [Transcript](../raw/${e.id}.md) · [Channel index](../index.md)`, '',
      text(e.summary), '', ...(e.skipReason ? [`Excluded from concept synthesis: ${text(e.skipReason)}`, ''] : []),
      '## Claims and evidence', '', ...e.claims.flatMap(c => [
        `### ${text(c.id.split(':').at(-1))}: ${text(c.topicTitle)}`, '', `${text(c.speaker)} · ${c.kind} · [Concept](../concepts/${c.topic}.md)`, '', text(c.statement), '',
        `Evidence excerpt: "${text(c.quote)}" ${cite([c.id])}`, ''
      ])
    ].join('\n') + '\n';
  }
  for (const c of concepts) {
    const sourceIds = [...new Set(c.evidenceIds.map(id => claims.get(id).videoId))];
    files[`concepts/${c.id}.md`] = [
      `# ${text(c.title)}`, '', `Updated: ${c.updatedAt} · ${sourceIds.length} contributing ${sourceIds.length === 1 ? 'episode' : 'episodes'}`, '', '[Channel index](../index.md)', '',
      ...c.overview.flatMap(b => [block(b), '']),
      ...(c.guidance.length ? ['## Guidance stated in the sources', '', ...c.guidance.map(b => `- ${block(b)}`), ''] : []),
      ...(c.patterns.length ? ['## Methods', '', ...c.patterns.flatMap(p => [`### ${text(p.name)}`, '', ...p.steps.map((s, i) => `${i + 1}. ${text(s)}`), '', cite(p.refs), ''])] : []),
      ...(c.disagreements.length ? ['## Disagreements and qualifications', '', ...c.disagreements.flatMap(b => [block(b), ''])] : []),
      '## Sources', '', ...sourceIds.map(id => `- [${text(knowledge.episodes[id].title)}](../episodes/${id}.md), ${knowledge.episodes[id].published || 'date unknown'}`), ''
    ].join('\n');
  }
  // One guidance item per topic first, then remaining items; short enough to scan.
  const guidance = [...concepts.map(c => ({ c, b: c.guidance[0] || c.overview[0] })), ...concepts.flatMap(c => c.guidance.slice(1).map(b => ({ c, b })))];
  files['cheatsheet.md'] = [
    `# ${text(config.name)} cheatsheet`, '', intro, '', 'A compact selection of source-attributed guidance and topic summaries. News and opinions retain source dates. The concept pages hold the full discussion and qualifications.', '',
    ...guidance.slice(0, 12).map(({ c, b }) => `- ${block(b)} [Details](concepts/${c.id}.md)`),
    ...(!guidance.length ? ['No reference items have been extracted from this sample.'] : []), '',
    `Showing ${Math.min(12, guidance.length)} of ${guidance.length} quick-reference items.`, '', '## All topics', '', topicList || 'No topics yet.', ''
  ].join('\n');
  files['patterns.md'] = [`# ${text(config.name)} patterns`, '', intro, '',
    ...concepts.filter(c => c.patterns.length).flatMap(c => [`## ${text(c.title)}`, '', `[Concept](concepts/${c.id}.md)`, '', ...c.patterns.flatMap(p => [`### ${text(p.name)}`, '', ...p.steps.map((s, i) => `${i + 1}. ${text(s)}`), '', cite(p.refs), ''])]),
    ...(!concepts.some(c => c.patterns.length) ? ['No reusable methods were taught in the processed sample.', ''] : [])
  ].join('\n');
  const terms = concepts.flatMap(c => c.terms.map(t => ({ ...t, topic: c.id }))).sort((a, b) => a.term.localeCompare(b.term));
  const termGroups = new Map();
  for (const term of terms) { const key = term.term.toLowerCase().trim(); if (!termGroups.has(key)) termGroups.set(key, []); termGroups.get(key).push(term); }
  files['glossary.md'] = [`# ${text(config.name)} glossary`, '', 'Definitions retain source context. Different meanings remain separate and attributed.', '',
    ...[...termGroups.values()].flatMap(group => [`## ${text(group[0].term)}`, '', ...group.map(t => `- ${text(t.definition)} ${cite(t.refs)} [Concept](concepts/${t.topic}.md)`), '']), ...(!terms.length ? ['No terms extracted yet.', ''] : [])
  ].join('\n');
  for (const report of knowledge.reports) {
    const updates = knowledge.updates.filter(u => report.updateIds.includes(u.id));
    const delta = updates.flatMap(u => u.changes);
    files[`reports/${report.id}.md`] = [
      `# ${text(config.name)} update`, '', `Period: ${report.from} to ${report.at}`, '',
      report.baseline ? `This is the baseline report for a limited recent sample (${report.corpusItems} processed episodes). "New" means newly added to this corpus; it does not establish novelty across the channel's history.` : `Changes are compared with the previously collected corpus. Coverage at this report: ${report.corpusItems} episodes.`, '',
      '## Episodes processed', '', ...updates.flatMap(u => u.episodes).map(id => `- [${text(knowledge.episodes[id].title)}](../episodes/${id}.md), published ${knowledge.episodes[id].published || 'unknown'}`),
      ...(!updates.length ? ['No episodes were added in this reporting period.'] : []), '',
      '## What changed', '', ...['new', 'refinement', 'repeated', 'contradiction', 'supersession'].flatMap(kind => {
        const selected = delta.filter(c => c.kind === kind);
        return !selected.length ? [] : [`### ${{ new: 'Added to the corpus', refinement: 'Refinements', repeated: 'Repeated material', contradiction: 'Contradictions', supersession: 'Explicit revisions' }[kind]}`, '', ...selected.map(c => `- ${text(c.explanation)} ${cite([c.claim, ...c.prior])} [Topic](../concepts/${c.topic}.md)`), ''];
      }), ...(!delta.length ? ['No concept changes in this period.', ''] : []),
      '## Coverage and gaps', '', `The initial scope is ${config.bootstrapItems} recent long-form uploads, followed by new uploads. Shorts and live streams are outside this pilot.`, '',
      ...report.gaps.map(g => `- ${g.id ? `[${text(g.title)}](${adapter.itemUrl(g.id)})` : text(g.title)}: ${text(g.reason)}`), ...(!report.gaps.length ? ['No fetch failures recorded for the selected scope.'] : []), '',
      '[Current knowledge](../index.md) · [Cheatsheet](../cheatsheet.md) · [Patterns](../patterns.md) · [Glossary](../glossary.md)', ''
    ].join('\n');
  }
  const latest = knowledge.reports.at(-1);
  const pending = Object.values(state.items || {}).filter(v => !knowledge.episodes[v.id] && ['pending', 'failed', 'no-captions'].includes(v.status)).length;
  files['index.md'] = [
    `# ${text(config.name)}`, '', `[${adapter.linkLabel}](${config.url})`, '', intro, '',
    `Coverage: ${episodes.length} episodes, ${concepts.length} concepts. Initial sample: ${config.bootstrapItems} newest long-form uploads at setup; subsequent updates include new uploads. ${pending} selected videos remain unprocessed.`, '',
    `Configured ingestion interval: ${config.ingestEveryHours} hours. Report interval: ${config.reportEveryDays} days. These settings require the shared scheduler to be running.`, '',
    ...(latest ? [`[Latest report](reports/${latest.id}.md)`, ''] : []),
    '[Cheatsheet](cheatsheet.md) · [Patterns](patterns.md) · [Glossary](glossary.md)', '',
    '## For an agent', '', 'Start with this topic map. Read relevant concept pages, then follow episode links to timestamped evidence. Attribute opinions and health claims to their speakers. Check publication dates for news. Consult reports to explain changes over time. The raw directory holds immutable transcripts, and .pipeline holds cached evidence and processing state.', '',
    '## Topics', '', topicList || 'No concepts published yet.', '',
    '## Episodes', '', ...episodes.map(e => `- ${e.published || 'unknown'}: [${text(e.title)}](episodes/${e.id}.md)`), '',
    '## Reports', '', ...knowledge.reports.toReversed().map(r => `- [${r.at}](reports/${r.id}.md)`), ''
  ].join('\n');
  files['.pipeline/knowledge.json'] = JSON.stringify(knowledge, null, 2) + '\n';
  return files;
}

export function validateLinks(stage, files, sourceDir) {
  for (const [file, content] of Object.entries(files)) {
    if (!file.endsWith('.md')) continue;
    for (const match of content.matchAll(/(?<!\\)\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (isSourceLink(target)) continue;
      if (/^[a-z]+:/i.test(target)) throw new Error(`Unexpected external link in ${file}`);
      const rel = path.normalize(path.join(path.dirname(file), target.split('#')[0]));
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Link escapes source folder: ${file}`);
      if (!(rel in files) && !fs.existsSync(path.join(sourceDir, rel))) throw new Error(`Broken link ${file} -> ${target}`);
    }
  }
}
