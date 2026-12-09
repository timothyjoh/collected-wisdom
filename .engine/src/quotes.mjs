import fs from 'node:fs';
import path from 'node:path';

// Captions split and join words unpredictably ("super intelligence"), so matching ignores spacing.
const squash = s => s.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9]+/g, '');
export function loadTranscripts(dirs) {
  return dirs.flatMap(dir => {
    const raw = path.join(dir, 'raw');
    if (!fs.existsSync(raw)) return [];
    return fs.readdirSync(raw).filter(f => f.endsWith('.md')).map(f => ({ file: path.join(path.basename(dir), 'raw', f), text: squash(fs.readFileSync(path.join(raw, f), 'utf8').replace(/\*\*\[[\d:]+\]\*\*/g, ' ')) }));
  });
}
// A quotation passes when its fragments (split at ellipses) all occur in one transcript, in order.
export function checkQuotes(answer, transcripts, minWords = 4) {
  const text = answer.replace(/[“”]/g, '"'), marks = [...text.matchAll(/"/g)].map(m => m.index), results = [];
  for (let i = 0; i + 1 < marks.length; i += 2) {
    const quote = text.slice(marks[i] + 1, marks[i + 1]).replace(/\s+/g, ' ').trim();
    if (quote.split(' ').length < minWords) { results.push({ quote, status: 'skipped' }); continue; }
    const parts = quote.split(/…|\.{3}/).map(squash).filter(Boolean);
    const found = transcripts.find(t => { let at = 0; return parts.every(p => { const j = t.text.indexOf(p, at); if (j < 0) return false; at = j + p.length; return true; }); });
    results.push({ quote, status: found ? 'ok' : 'miss', file: found?.file });
  }
  if (marks.length % 2) results.push({ quote: text.slice(marks.at(-1) + 1, marks.at(-1) + 80), status: 'unbalanced' });
  return results;
}
