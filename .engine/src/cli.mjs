#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson, lock, recover } from './storage.mjs';
import { sourceDirs, sourceConfig, adapterFor } from './sources/index.mjs';
import { syncSource, reportSource, readyFor, validateSource, activeFetchBlock } from './pipeline.mjs';
import { queueBackfill } from './queue.mjs';
import { planQueue, processPlan, scheduledProcessing, lastScheduledReport } from './processing.mjs';
import { spentOn } from './spend.mjs';

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const settings = { ...readJson(path.join(projectDir, 'settings.json')), projectDir, runtimeDir: path.join(projectDir, '.runtime') };
const args = process.argv.slice(2), action = args.shift() || 'help';
const take = flag => { const i = args.indexOf(flag); if (i < 0) return null; const value = args[i + 1]; if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`); args.splice(i, 2); return value; };
const flag = name => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
try {
  const root = path.resolve(take('--root') || path.resolve(projectDir, settings.dataRoot));
  const limitText = take('--limit'), limit = limitText === null ? null : Number(limitText);
  if (limit !== null && (!Number.isInteger(limit) || limit <= 0 || limit > 100)) throw new Error('--limit must be between 1 and 100');
  const options = { limit, report: flag('--report'), force: flag('--force'), commit: !flag('--no-commit'), yes: flag('--yes') };
  if (action === 'help' || action === '--help') {
    console.log('collected-wisdom update [source] [--limit N] [--yes] [--report]   (sync, show the queue, then process after agreement)\ncollected-wisdom sync [source]   (fetch new transcripts; no model calls)\ncollected-wisdom due   (scheduled job: sync, process up to the guards in settings.json scheduledProcessing, reports)\ncollected-wisdom report [source]\ncollected-wisdom retry <source> [video-id]\ncollected-wisdom backfill <source> --limit N\ncollected-wisdom status\ncollected-wisdom validate [source]\ncollected-wisdom search <words>\ncollected-wisdom quotes [file]   (verify quotations in a draft answer; reads stdin without a file)\ncollected-wisdom schedule install|status|remove\n\nOptions: --root PATH, --no-commit, --yes (process without asking), --force (include disabled source; ignore a YouTube cooldown). Only backfill expands the archive scope; it queues older uploads for the next update.');
  } else if (action === 'schedule') {
    const { schedule } = await import('./schedule.mjs');
    console.log(await schedule(args[0] || 'status', projectDir));
  } else {
    const release = lock(root);
    try {
      const quotesFile = action === 'quotes' ? args.shift() : null;
      const slug = ['search', 'quotes'].includes(action) ? null : args.shift();
      const retryId = action === 'retry' ? args.shift() : null;
      let dirs = sourceDirs(root);
      if (action === 'due') dirs.sort((a, b) => (Date.parse(readJson(path.join(a, '.pipeline/state.json'), {}).lastSuccessAt) || 0) - (Date.parse(readJson(path.join(b, '.pipeline/state.json'), {}).lastSuccessAt) || 0));
      if (slug) { dirs = dirs.filter(d => path.basename(d) === slug); if (!dirs.length) throw new Error(`Unknown source ${slug}`); }
      if (action !== 'search' && args.length) throw new Error(`Unknown arguments: ${args.join(' ')}`);
      for (const dir of dirs) recover(dir);
      if (action === 'retry') {
        if (!slug) throw new Error('Supply a source slug to retry');
        for (const dir of dirs) {
          const file = path.join(dir, '.pipeline/state.json'), state = readJson(file, { items: {} });
          let count = 0;
          if (retryId && !state.items[retryId]) throw new Error(`Item is not in this source's catalog: ${retryId}`);
          for (const v of Object.values(state.items)) if ((!retryId || retryId === v.id) && ['failed', 'no-captions', 'unavailable'].includes(v.status)) { v.status = 'pending'; delete v.retryAt; delete v.reason; count++; }
          writeJson(file, state); console.log(`Queued ${count} videos. Run update ${slug} to retry them.`);
        }
      } else if (action === 'backfill') {
        if (!slug) throw new Error('Supply a source slug to backfill');
        if (!limit) throw new Error('Supply --limit N for the number of older videos to queue');
        for (const dir of dirs) {
          const config = sourceConfig(dir), file = path.join(dir, '.pipeline/state.json'), state = readJson(file, { items: {} });
          if (!state.initializedAt) throw new Error(`Run update ${slug} once before backfilling`);
          const catalog = await adapterFor(config).discover(config, Object.keys(state.items).length + limit, settings);
          if (state.identity && state.identity !== catalog.identity) throw new Error('Source identity changed; refusing to mix sources');
          const queued = queueBackfill(state, catalog.items, limit);
          writeJson(file, state);
          for (const v of queued) console.log(`${v.id} ${v.title}`);
          console.log(`Queued ${queued.length} older items. Run update ${slug} to fetch and process them.`);
        }
      } else if (['update', 'sync', 'due', 'report'].includes(action)) {
        const base = { force: options.force, commit: options.commit };
        const guarded = async (dir, work) => { try { return await work(); } catch (e) { console.error(`${path.basename(dir)}: ${e.message}`); process.exitCode = 1; return null; } };
        // Step 1, no model calls: discover new items and fetch their transcripts.
        if (action !== 'report') for (const dir of dirs) {
          const r = await guarded(dir, () => syncSource(dir, settings, { ...base, dueOnly: action === 'due' }));
          if (!r) continue;
          console.log(`${r.slug}: ${r.status}${['disabled', 'rate-limited'].includes(r.status) ? '' : `, ${r.fetched} new transcripts, ${r.ready} items ready for processing`}${r.waiting ? `, ${r.waiting} still waiting for a transcript` : ''}${r.error ? ` (${r.error})` : ''}`);
          if (r.status === 'sync-failed') process.exitCode = 1;
          // A rate limit is an expected state for an unattended job, not an error: the items stay queued.
          if (r.haltAll) { console.log(`YouTube is limiting downloads. Sync stopped for all sources; queued items stay pending, and the first run after ${r.until} continues.`); break; }
        }
        if (action === 'update') {
          // Step 2: show the queue and wait for agreement before any model call.
          const plan = planQueue(dirs, limit ?? Infinity);
          const total = plan.reduce((n, p) => n + p.take.length, 0);
          if (!total) console.log('Nothing is waiting for processing.');
          else {
            console.log(`\n${total} items are ready for model processing${limit ? ` (limited to ${limit})` : ''}:`);
            for (const p of plan) {
              console.log(`  ${p.slug}: ${p.take.length}`);
              for (const v of p.take.slice(0, 10)) console.log(`    - ${v.title}`);
              if (p.take.length > 10) console.log(`    ... and ${p.take.length - 10} more`);
            }
            console.log(`Each item uses one extraction call. Each batch of ${settings.batchSize} adds synthesis and comparison calls. Every finished batch is saved, so an interrupted run continues from where it stopped.`);
            let go = options.yes;
            if (!go && process.stdin.isTTY && process.stdout.isTTY) {
              const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
              go = /^y(es)?$/i.test((await rl.question(`Process these ${total} items now? [y/N] `)).trim()); rl.close();
            }
            if (!go) console.log(`Not started. Run the same command with --yes to process these ${total} items.`);
            else {
              for (const result of await processPlan(plan, dirs, settings, { ...base, report: options.report })) {
                console.log(JSON.stringify(result, null, 2));
                if (result.status !== 'ok') process.exitCode = 1;
                if (result.haltAll) console.log(`Paused: the model is unavailable. Finished batches are saved. Run update again to continue with the remaining items.`);
              }
            }
          }
        }
        if (action === 'due') {
          // Step 2 for the scheduled job: process without asking, inside the guards (switch, daily spend cap, items per run).
          const r = await scheduledProcessing(dirs, settings, base);
          console.log(`${r.at} scheduled processing: ${r.status}, ${r.processed} processed${r.planned ? ` of ${r.planned} planned` : ''}, ${r.ready} still ready, $${(r.spentThisRun ?? 0).toFixed(2)} this run, $${(r.spentToday ?? spentOn(settings)).toFixed(2)} of $${r.cap.toFixed(2)} today${r.note ? `. ${r.note}` : ''}`);
          for (const s of r.sources || []) console.log(`  ${s.slug}: ${s.status}, ${s.added} added, ${s.remaining ?? '?'} remaining${s.error ? ` (${s.error})` : ''}`);
          if (['partial'].includes(r.status)) process.exitCode = 1;
        }
        // Reports are rendered from published updates and make no model calls.
        if (action === 'report' || action === 'due' || (action === 'update' && options.report)) for (const dir of dirs) {
          const r = await guarded(dir, () => reportSource(dir, settings, { ...base, force: action === 'report' || options.report }));
          if (r?.report) console.log(`${r.slug}: ${r.report}`);
        }
      } else if (action === 'validate') {
        for (const dir of dirs) console.log(JSON.stringify(validateSource(dir)));
      } else if (action === 'status') {
        const block = activeFetchBlock(settings);
        if (block) console.log(JSON.stringify({ fetchBlocked: block.kind, since: block.at, until: block.until, source: block.source }));
        const last = lastScheduledReport(settings);
        console.log(JSON.stringify({ spentToday: spentOn(settings), scheduledProcessing: settings.scheduledProcessing, lastScheduledRun: last && { at: last.at, status: last.status, processed: last.processed, spentThisRun: last.spentThisRun, note: last.note } }));
        for (const dir of dirs) {
          const c = sourceConfig(dir), s = readJson(path.join(dir, '.pipeline/state.json'), {}), k = readJson(path.join(dir, '.pipeline/knowledge.json'), { episodes: {}, concepts: {}, reports: [] });
          console.log(JSON.stringify({ source: c.slug, enabled: c.enabled, episodes: Object.keys(k.episodes).length, concepts: Object.keys(k.concepts).length, lastAttempt: s.lastAttemptAt, lastSuccess: s.lastSuccessAt, lastError: s.lastError, discoveryGap: s.discoveryGap, pending: Object.values(s.items || {}).filter(v => ['pending', 'failed', 'no-captions'].includes(v.status)).length, readyForProcessing: readyFor(dir).items.length, warning: s.runWarning, report: k.reports.at(-1)?.at }));
        }
      } else if (action === 'quotes') {
        const { loadTranscripts, checkQuotes } = await import('./quotes.mjs');
        const results = checkQuotes(fs.readFileSync(quotesFile || 0, 'utf8'), loadTranscripts(dirs));
        for (const r of results) console.log(`${r.status.toUpperCase().padEnd(10)} ${r.quote.slice(0, 140)}${r.file ? `  <- ${r.file}` : ''}`);
        const bad = results.filter(r => ['miss', 'unbalanced'].includes(r.status)).length;
        console.log(`${results.filter(r => r.status === 'ok').length} verified, ${bad} not found in any transcript, ${results.filter(r => r.status === 'skipped').length} skipped (under 4 words).`);
        if (bad) process.exitCode = 1;
      } else if (action === 'search') {
        const terms = args.join(' ').toLowerCase().split(/\s+/).filter(Boolean);
        if (!terms.length || terms.some(t => t.startsWith('--'))) throw new Error('Supply search words');
        let matches = 0;
        searchFiles: for (const dir of dirs) for (const section of ['concepts', 'episodes', 'reports']) {
          const base = path.join(dir, section);
          if (!fs.existsSync(base)) continue;
          for (const file of fs.readdirSync(base).filter(f => f.endsWith('.md'))) {
            const full = path.join(base, file), content = fs.readFileSync(full, 'utf8');
            if (terms.every(term => content.toLowerCase().includes(term))) { console.log(`${full}\n${content.split('\n')[0]}\n`); matches++; }
            if (matches >= 30) break searchFiles;
          }
          if (matches >= 30) break;
        }
        console.log(`${matches} matching pages (maximum 30).`);
      } else throw new Error(`Unknown command ${action}`);
    } finally { release(); }
  }
} catch (e) { console.error(e.message); process.exitCode = 1; }
