import path from 'node:path';
import { writeJson, readJson, iso } from './storage.mjs';
import { readyFor, processSource } from './pipeline.mjs';
import { modelCaller } from './model.mjs';
import { spentOn, localDay } from './spend.mjs';

// Guards for model work started by the scheduled job. settings.json `scheduledProcessing` overrides each one.
export const SCHEDULED_DEFAULTS = { enabled: true, dailySpendCapUsd: 10, maxItemsPerRun: 10 };
export function scheduledSettings(settings) {
  const s = { ...SCHEDULED_DEFAULTS, ...(settings.scheduledProcessing || {}) };
  if (typeof s.enabled !== 'boolean') throw new Error('scheduledProcessing.enabled must be true or false');
  if (!Number.isFinite(s.dailySpendCapUsd) || s.dailySpendCapUsd < 0) throw new Error('scheduledProcessing.dailySpendCapUsd must be a number of dollars, 0 or more');
  if (!Number.isInteger(s.maxItemsPerRun) || s.maxItemsPerRun < 1) throw new Error('scheduledProcessing.maxItemsPerRun must be a whole number, 1 or more');
  return s;
}

// The items each source will process, in source order, at most `limit` in all.
export function planQueue(dirs, limit = Infinity) {
  let remaining = limit;
  return dirs.map(readyFor).map(p => { const take = p.items.slice(0, Math.max(remaining, 0)); remaining -= take.length; return { ...p, take }; }).filter(p => p.take.length);
}

// Runs the same per-source processing as `update --yes`. Stops all sources when the model is unavailable.
export async function processPlan(plan, dirs, settings, options = {}, deps = {}) {
  const log = options.log || console.log, results = [];
  const progress = { done: 0, total: plan.reduce((n, p) => n + p.take.length, 0) };
  for (const p of plan) {
    const dir = dirs.find(d => path.basename(d) === p.slug);
    let result;
    try { result = await processSource(dir, settings, { ...options, limit: p.take.length, progress }, deps); }
    catch (e) { log(`${p.slug}: ${e.message}`); results.push({ slug: p.slug, status: 'error', added: 0, error: e.message }); continue; }
    results.push(result);
    if (result.haltAll) break;
  }
  return results;
}

const capError = (spent, cap, now) => Object.assign(new Error(`Daily spend cap reached: $${spent.toFixed(2)} of $${cap.toFixed(2)} spent on ${localDay(now)}`), { code: 'MODEL_UNAVAILABLE', spendCap: true });
// Refuses each model call once today's spend has reached the cap. The refusal pauses the run like a usage
// limit: finished batches stay published and finished extractions stay cached for the next day.
export function cappedAsk(ask, settings, cap, now = () => iso()) {
  return async prompt => {
    const spent = spentOn(settings, now());
    if (spent >= cap) throw capError(spent, cap, now());
    return ask(prompt);
  };
}

export const scheduledReportFile = settings => path.join(settings.runtimeDir, 'scheduled-processing.json');
export const lastScheduledReport = settings => settings.runtimeDir ? readJson(scheduledReportFile(settings), null) : null;

// The model step of the scheduled job. Each outcome, a skip included, is written to
// .runtime/scheduled-processing.json and returned for the scheduler log.
export async function scheduledProcessing(dirs, settings, options = {}, deps = {}) {
  const guard = scheduledSettings(settings), now = options.now || iso(), cap = guard.dailySpendCapUsd;
  const clock = options.now ? () => options.now : () => iso();
  const ready = () => dirs.map(readyFor).reduce((n, p) => n + p.items.length, 0);
  const record = r => {
    const out = { at: iso(), day: localDay(now), cap, maxItemsPerRun: guard.maxItemsPerRun, ...r };
    if (settings.runtimeDir) writeJson(scheduledReportFile(settings), out);
    return out;
  };
  if (!guard.enabled) return record({ status: 'disabled', processed: 0, ready: ready() });
  const spentBefore = spentOn(settings, now);
  if (spentBefore >= cap) return record({ status: 'cap-reached', processed: 0, ready: ready(), spentToday: spentBefore, note: `Skipped: $${spentBefore.toFixed(2)} of the $${cap.toFixed(2)} daily cap is spent. Processing resumes on the next day.` });
  const plan = planQueue(dirs, guard.maxItemsPerRun);
  if (!plan.length) return record({ status: 'nothing-ready', processed: 0, ready: 0, spentToday: spentBefore });
  const ask = cappedAsk(deps.ask || modelCaller(settings, settings.projectDir), settings, cap, clock);
  const results = await processPlan(plan, dirs, settings, options, { ...deps, ask });
  const spentToday = spentOn(settings, now), processed = results.reduce((n, r) => n + (r.added || 0), 0);
  const capped = results.some(r => /Daily spend cap reached/.test(r.error || ''));
  const status = capped ? 'cap-reached' : results.some(r => r.status === 'paused') ? 'paused' : results.some(r => r.status !== 'ok') ? 'partial' : 'ok';
  return record({
    status, planned: plan.reduce((n, p) => n + p.take.length, 0), processed, ready: ready(),
    spentThisRun: Math.round((spentToday - spentBefore) * 1e6) / 1e6, spentToday,
    sources: results.map(r => ({ slug: r.slug, status: r.status, added: r.added, remaining: r.remaining, error: r.error })),
    ...(capped ? { note: 'The daily cap was reached during this run. Processing resumes on the next day.' } : {})
  });
}
