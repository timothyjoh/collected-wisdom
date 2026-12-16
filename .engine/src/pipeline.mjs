import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, write, iso, sleep, recover, publish, command } from './storage.mjs';
import { sourceConfig, sourceDirs, adapterFor } from './sources/index.mjs';
import { registerDiscovery, pendingItems } from './queue.mjs';
import { modelCaller } from './model.mjs';
import { emptyKnowledge, extract, topicCatalog, foldIn, validateExtraction, allClaims, retainSourcedMethods } from './knowledge.mjs';
import { renderPublication, addReport, validateLinks, text } from './render.mjs';

export async function commitSource(dir, message) {
  const root = path.dirname(dir), slug = path.basename(dir);
  if (!fs.existsSync(path.join(root, '.git'))) return;
  await command('git', ['add', '--', slug, 'index.md'], { cwd: root });
  const { stdout } = await command('git', ['diff', '--cached', '--name-only', '--', slug, 'index.md'], { cwd: root });
  if (stdout.trim()) await command('git', ['commit', '--only', '-m', message || `Update ${slug} knowledge`, '--', slug, 'index.md'], { cwd: root });
}
export function refreshRoot(root) {
  write(path.join(root, 'index.md'), ['# Collected wisdom', '', 'Independent source collections maintained by the shared updater. Pick the source whose topics match the question, open its index for the episode map, follow concepts to evidence, and read dated reports for changes.', '', ...sourceDirs(root).map(dir => {
    const c = sourceConfig(dir), d = { name: path.basename(dir) };
    const k = readJson(path.join(dir, '.pipeline/knowledge.json'), emptyKnowledge());
    const topics = Object.values(k.concepts).sort((a, b) => a.title.localeCompare(b.title)).map(t => `[${text(t.title)}](${d.name}/concepts/${t.id}.md)`);
    return [`## [${text(c.name)}](${d.name}/index.md)`, '', `Focus: ${c.focus}. ${text(c.scopeNote)}`, '', `Topics: ${topics.join(' · ') || 'none yet'}`, ''].join('\n');
  })].join('\n'));
}

const FETCH_BLOCKED = /HTTP Error 429|Too Many Requests|Sign in to confirm/i;
const isBlocked = error => error.code === 'RATE_LIMITED' || FETCH_BLOCKED.test(error.message || '');
export const FETCH_RUN_DEFAULTS = { maxFetchesPerRun: 25, rateLimitCooldownHours: 6 };
const runSetting = (settings, key) => settings[key] ?? FETCH_RUN_DEFAULTS[key];
// The provider block is shared by all sources: YouTube rate-limits the machine, not one channel.
const blockFile = settings => settings.runtimeDir ? path.join(settings.runtimeDir, 'fetch-block.json') : null;
export function activeFetchBlock(settings, now = iso()) {
  const file = blockFile(settings), block = file && readJson(file);
  return block && block.until > now ? block : null;
}
// Spreads requests so they do not arrive at a fixed rhythm: 50% to 150% of the configured delay.
export const jitter = (ms, random = Math.random) => Math.round(ms * (0.5 + random()));
const transcriptFile = (dir, id) => path.join(dir, '.pipeline/transcripts', `${id}.json`);
const load = dir => ({ config: sourceConfig(dir), stateFile: path.join(dir, '.pipeline/state.json'), state: readJson(path.join(dir, '.pipeline/state.json'), { items: {} }), knowledge: readJson(path.join(dir, '.pipeline/knowledge.json'), emptyKnowledge()) });
const deferItem = (v, error, status, now) => Object.assign(v, { status, reason: error.message.slice(0, 1600), attemptedAt: now, retryAt: new Date(Date.parse(now) + 86400000).toISOString() });

// Queued items whose transcript is already on disk: the work that needs model calls.
export function readyItems(dir, state, knowledge, now = iso()) {
  return pendingItems(state, knowledge, now).filter(v => fs.existsSync(transcriptFile(dir, v.id)));
}
export function reportDue(knowledge, config, now = iso()) {
  const last = knowledge.reports.at(-1);
  return !last || Date.parse(now) - Date.parse(last.at) >= config.reportEveryDays * 86400000;
}
function publishState(dir, knowledge, state, config, deps, report = null) {
  const reportAdded = report ? addReport(knowledge, state, config, { force: report.force, now: iso() }) : false;
  publish(dir, renderPublication(knowledge, state, config), (stage, staged) => validateLinks(stage, staged, dir), deps.afterWrite);
  writeJson(path.join(dir, '.pipeline/state.json'), state);
  refreshRoot(path.dirname(dir));
  return reportAdded;
}

// Makes no model calls: discovers the catalog and fetches transcripts for queued items, at most
// maxFetchesPerRun per run. When YouTube rate-limits or bot-checks the machine, the items stay pending,
// a shared cooldown is recorded in the runtime folder, and later runs skip YouTube until it ends.
export async function syncSource(dir, settings, options = {}, deps = {}) {
  recover(dir);
  const { config, stateFile, state, knowledge } = load(dir), adapter = adapterFor(config);
  const log = options.log || console.log, now = options.now || iso();
  if (!config.enabled && !options.force) return { slug: config.slug, status: 'disabled' };
  const due = !state.lastAttemptAt || Date.parse(now) - Date.parse(state.lastAttemptAt) >= config.ingestEveryHours * 3600000;
  if (options.dueOnly && !due) return { slug: config.slug, status: 'not-due', fetched: 0, ready: readyItems(dir, state, knowledge, now).length };
  const cooling = activeFetchBlock(settings, now);
  if (cooling && !options.force) {
    // lastAttemptAt is not changed, so the source stays due and the first run after the cooldown syncs it.
    return { slug: config.slug, status: 'rate-limited', fetched: 0, ready: readyItems(dir, state, knowledge, now).length, waiting: pendingItems(state, knowledge, now).filter(v => !fs.existsSync(transcriptFile(dir, v.id))).length, until: cooling.until, error: `YouTube ${cooling.kind} since ${cooling.at}; fetching resumes after ${cooling.until}`, haltAll: true };
  }
  for (const v of Object.values(state.items)) if (v.status === 'failed' && adapter.classifyFailure({ message: v.reason || '' }) === 'unavailable') v.status = 'unavailable';
  const previousAttempt = state.lastAttemptAt;
  state.lastAttemptAt = now; writeJson(stateFile, state);
  const cap = runSetting(settings, 'maxFetchesPerRun'), pause = deps.sleep || sleep;
  let fetched = 0, attempts = 0, failure = null, blocked = null, waiting = 0;
  try {
    const catalog = await (deps.discover || adapter.discover)(config, undefined, settings);
    if (state.identity && state.identity !== catalog.identity) throw new Error('Source identity changed; refusing to mix sources');
    state.identity = catalog.identity;
    registerDiscovery(state, catalog.items, config, now); writeJson(stateFile, state);
    const queue = pendingItems(state, knowledge, now).filter(v => !fs.existsSync(transcriptFile(dir, v.id)));
    for (const v of queue) {
      if (attempts >= cap) { log(`${config.slug}: reached maxFetchesPerRun (${cap}); the rest wait for the next run`); break; }
      if (attempts && settings.downloadDelaySeconds > 0) await pause(jitter(settings.downloadDelaySeconds * 1000));
      attempts++;
      log(`${config.slug}: fetching ${v.id} ${v.title}`);
      try {
        await (deps.fetch || adapter.fetchItem)(dir, v, config, settings);
        fetched++; v.status = 'pending'; delete v.reason; delete v.retryAt;
      } catch (error) {
        // A rate limit says nothing about this video: leave it pending and stop asking YouTube.
        if (isBlocked(error)) { blocked = error; break; }
        deferItem(v, error, adapter.classifyFailure(error), now);
        log(`Deferred: ${v.reason}`);
      }
      writeJson(stateFile, state);
    }
    waiting = queue.filter(v => !fs.existsSync(transcriptFile(dir, v.id)) && v.status === 'pending').length;
    state.lastSuccessAt = iso(); delete state.lastError;
  } catch (error) {
    if (isBlocked(error)) blocked = error;
    else { failure = error; state.lastError = error.message; log(`${config.slug}: sync stopped: ${error.message}`); }
  }
  const file = blockFile(settings);
  if (blocked) {
    const kind = adapter.blockKind?.(blocked.message) || 'rate-limited';
    const until = new Date(Date.parse(now) + runSetting(settings, 'rateLimitCooldownHours') * 3600000).toISOString();
    if (file) writeJson(file, { kind, at: now, until, source: config.slug, reason: blocked.message.slice(0, 600) });
    state.fetchBlocked = { kind, at: now, until };
    // Keep the source due, so the first scheduled run after the cooldown fetches the rest.
    if (previousAttempt) state.lastAttemptAt = previousAttempt; else delete state.lastAttemptAt;
    log(`${config.slug}: YouTube ${kind}; ${fetched} fetched, queued items stay pending until ${until}`);
  } else {
    delete state.fetchBlocked;
    if (file && !failure && attempts) fs.rmSync(file, { force: true });
  }
  publishState(dir, knowledge, state, config, deps);
  if (options.commit !== false) await commitSource(dir, `Sync ${config.slug} sources`);
  const status = blocked ? 'rate-limited' : failure ? 'sync-failed' : 'synced';
  return { slug: config.slug, status, fetched, waiting, ready: readyItems(dir, state, knowledge, now).length, until: state.fetchBlocked?.until, error: blocked ? `YouTube ${state.fetchBlocked.kind}: ${blocked.message.slice(0, 300)}` : failure?.message, haltAll: !!blocked };
}

// Model work. Each batch is extracted, synthesized, published, and committed before the next one starts,
// so an interrupted run keeps every finished batch and the next run continues with the rest.
export async function processSource(dir, settings, options = {}, deps = {}) {
  recover(dir);
  const { config, stateFile, state, knowledge: initial } = load(dir);
  const log = options.log || console.log, now = options.now || iso();
  if (!Number.isInteger(settings.batchSize) || settings.batchSize <= 0) throw new Error('Invalid batchSize setting');
  const ask = deps.ask || modelCaller(settings, settings.projectDir);
  const queue = readyItems(dir, state, initial, now).slice(0, options.limit ?? Infinity);
  const progress = options.progress || { done: 0, total: queue.length };
  let knowledge = initial, added = 0, failure = null;
  const droppedCitations = [];
  for (let i = 0; i < queue.length && !failure; i += settings.batchSize) {
    const episodes = [];
    try {
      for (const v of queue.slice(i, i + settings.batchSize)) {
        log(`[${++progress.done}/${progress.total}] ${config.slug}: ${v.title}`);
        try {
          const transcript = readJson(transcriptFile(dir, v.id));
          if (transcript.identity !== state.identity) throw new Error('Item belongs to a different source');
          const cache = path.join(dir, '.pipeline/extractions', `${v.id}.json`);
          let episode = readJson(cache);
          if (episode) {
            // Recheck cached quotations against the immutable transcript on every fold-in.
            validateExtraction({ ...episode, claims: episode.claims.map(c => ({ ...c, id: c.id.split(':').at(-1) })) }, transcript);
          } else {
            episode = await extract(transcript, topicCatalog(knowledge, episodes), ask, config.scopeNote, settings.maxPromptChars);
            writeJson(cache, episode);
          }
          episodes.push(episode);
        } catch (error) {
          if (error.code === 'MODEL_UNAVAILABLE') throw error;
          deferItem(v, error, 'failed', now);
          log(`Deferred: ${v.reason}`);
        }
        writeJson(stateFile, state);
      }
      if (episodes.length) {
        log(`${config.slug}: comparing ${episodes.length} episodes with ${Object.keys(knowledge.episodes).length} published episodes`);
        const dropped = [];
        const next = await foldIn(knowledge, episodes, ask, settings.maxPromptChars, dropped);
        for (const d of dropped) {
          log(`${config.slug}: dropped out-of-scope citations in ${d.concept}: ${d.claimIds.join(', ')}${d.droppedStatements.length ? `; removed ${d.droppedStatements.length} statement(s) left without a citation` : ''}`);
          droppedCitations.push({ ...d, episodes: episodes.map(e => e.id) });
        }
        retainSourcedMethods(next);
        for (const id of Object.keys(next.episodes)) if (state.items[id]) state.items[id].status = 'processed';
        publishState(dir, next, state, config, deps);
        if (options.commit !== false) await commitSource(dir);
        knowledge = next; added += episodes.length;
      }
    } catch (error) { failure = error; log(`${config.slug}: stopped: ${error.message}`); }
  }
  // A failed batch publishes none of its claims. Its extraction caches survive for the next run.
  if (failure) state.runWarning = failure.message; else delete state.runWarning;
  if (knowledge === initial) { knowledge = structuredClone(initial); retainSourcedMethods(knowledge); }
  const reportAdded = publishState(dir, knowledge, state, config, deps, { force: options.report === true });
  const paused = failure?.code === 'MODEL_UNAVAILABLE';
  const result = { slug: config.slug, status: !failure ? 'ok' : paused ? 'paused' : 'deferred', added, remaining: readyItems(dir, state, knowledge, now).length, episodes: Object.keys(knowledge.episodes).length, concepts: Object.keys(knowledge.concepts).length, report: reportAdded ? `reports/${knowledge.reports.at(-1).id}.md` : null, droppedCitations, error: failure?.message, haltAll: paused };
  writeJson(path.join(dir, '.pipeline/last-run.json'), { ...result, at: iso() });
  if (options.commit !== false) await commitSource(dir);
  return result;
}

// Makes no model calls: writes a report from updates that are already published.
export async function reportSource(dir, settings, options = {}, deps = {}) {
  recover(dir);
  const { config, state, knowledge } = load(dir);
  if (!options.force && !reportDue(knowledge, config)) return { slug: config.slug, report: null };
  const added = publishState(dir, knowledge, state, config, deps, { force: options.force === true });
  if (options.commit !== false) await commitSource(dir);
  return { slug: config.slug, report: added ? `reports/${knowledge.reports.at(-1).id}.md` : null };
}
export function readyFor(dir) {
  const { config, state, knowledge } = load(dir);
  return { slug: config.slug, items: config.enabled ? readyItems(dir, state, knowledge) : [] };
}

export async function runSource(dir, settings, options = {}, deps = {}) {
  const synced = await syncSource(dir, settings, options, deps);
  if (synced.status === 'disabled') return synced;
  const processed = await processSource(dir, settings, options, deps);
  return { ...processed, fetched: synced.fetched, error: processed.error || synced.error };
}

export function validateSource(dir) {
  recover(dir);
  const config = sourceConfig(dir), state = readJson(path.join(dir, '.pipeline/state.json'), { items: {} });
  const k = readJson(path.join(dir, '.pipeline/knowledge.json'), emptyKnowledge());
  const ids = new Set(allClaims(k).map(c => c.id));
  for (const e of Object.values(k.episodes)) {
    const transcript = readJson(path.join(dir, '.pipeline/transcripts', `${e.id}.json`));
    if (!transcript) throw new Error(`Missing transcript ${e.id}`);
    validateExtraction({ ...e, claims: e.claims.map(c => ({ ...c, id: c.id.split(':').at(-1) })) }, transcript);
  }
  for (const c of Object.values(k.concepts)) {
    for (const id of c.evidenceIds) if (!ids.has(id)) throw new Error(`Broken evidence ${id}`);
    for (const block of [...c.overview, ...c.guidance, ...c.disagreements, ...c.patterns, ...c.terms]) if (!block.refs.length || block.refs.some(id => !c.evidenceIds.includes(id))) throw new Error(`Broken concept citation ${c.id}`);
  }
  const files = renderPublication(k, state, config);
  const actual = {};
  for (const [file, expected] of Object.entries(files)) {
    if (!fs.existsSync(path.join(dir, file))) throw new Error(`Missing published file ${file}`);
    actual[file] = fs.readFileSync(path.join(dir, file), 'utf8');
    if (actual[file] !== expected) throw new Error(`Published file differs from validated knowledge: ${file}`);
  }
  validateLinks(dir, actual, dir);
  return { slug: config.slug, episodes: Object.keys(k.episodes).length, concepts: Object.keys(k.concepts).length, claims: ids.size, errors: 0 };
}
