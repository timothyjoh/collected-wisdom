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

const FETCH_BLOCKED = /429|Sign in to confirm/i;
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

// Makes no model calls: discovers the catalog and fetches a transcript for every queued item.
export async function syncSource(dir, settings, options = {}, deps = {}) {
  recover(dir);
  const { config, stateFile, state, knowledge } = load(dir), adapter = adapterFor(config);
  const log = options.log || console.log, now = options.now || iso();
  if (!config.enabled && !options.force) return { slug: config.slug, status: 'disabled' };
  const due = !state.lastAttemptAt || Date.parse(now) - Date.parse(state.lastAttemptAt) >= config.ingestEveryHours * 3600000;
  if (options.dueOnly && !due) return { slug: config.slug, status: 'not-due', fetched: 0, ready: readyItems(dir, state, knowledge, now).length };
  for (const v of Object.values(state.items)) if (v.status === 'failed' && adapter.classifyFailure({ message: v.reason || '' }) === 'unavailable') v.status = 'unavailable';
  state.lastAttemptAt = now; writeJson(stateFile, state);
  let fetched = 0, failure = null;
  try {
    const catalog = await (deps.discover || adapter.discover)(config);
    if (state.identity && state.identity !== catalog.identity) throw new Error('Source identity changed; refusing to mix sources');
    state.identity = catalog.identity;
    registerDiscovery(state, catalog.items, config, now); writeJson(stateFile, state);
    for (const v of pendingItems(state, knowledge, now).filter(v => !fs.existsSync(transcriptFile(dir, v.id)))) {
      log(`${config.slug}: fetching ${v.id} ${v.title}`);
      try {
        await (deps.fetch || adapter.fetchItem)(dir, v, config);
        fetched++; v.status = 'pending'; delete v.reason; delete v.retryAt;
      } catch (error) {
        if (FETCH_BLOCKED.test(error.message)) throw error;
        deferItem(v, error, adapter.classifyFailure(error), now);
        log(`Deferred: ${v.reason}`);
      }
      writeJson(stateFile, state);
      if (!deps.fetch) await sleep(settings.downloadDelaySeconds * 1000);
    }
    state.lastSuccessAt = iso(); delete state.lastError;
  } catch (error) { failure = error; state.lastError = error.message; log(`${config.slug}: sync stopped: ${error.message}`); }
  publishState(dir, knowledge, state, config, deps);
  if (options.commit !== false) await commitSource(dir, `Sync ${config.slug} sources`);
  return { slug: config.slug, status: failure ? 'sync-failed' : 'synced', fetched, ready: readyItems(dir, state, knowledge, now).length, error: failure?.message, haltAll: !!failure && FETCH_BLOCKED.test(failure.message) };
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
            episode = await extract(transcript, topicCatalog(knowledge, episodes), ask, config.scopeNote);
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
        const next = await foldIn(knowledge, episodes, ask, settings.maxPromptChars);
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
  const result = { slug: config.slug, status: !failure ? 'ok' : paused ? 'paused' : 'deferred', added, remaining: readyItems(dir, state, knowledge, now).length, episodes: Object.keys(knowledge.episodes).length, concepts: Object.keys(knowledge.concepts).length, report: reportAdded ? `reports/${knowledge.reports.at(-1).id}.md` : null, error: failure?.message, haltAll: paused };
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
