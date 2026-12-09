import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../storage.mjs';
import youtube from './youtube.mjs';

// An adapter supplies: type, linkLabel, externalLink, validateConfig(config, dir), discover(config, window),
// fetchItem(dir, item, config), locatorLabel(start), citeUrl(url, start), itemUrl(id), classifyFailure(error).
const adapters = { youtube };
export const adapterFor = config => adapters[config.type];
export const isSourceLink = target => Object.values(adapters).some(a => a.externalLink.test(target));
export function sourceConfig(dir) {
  const c = readJson(path.join(dir, 'source.json'));
  if (!c || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(c.slug) || path.basename(dir) !== c.slug) throw new Error(`Invalid source slug in ${dir}`);
  if (!adapters[c.type]) throw new Error(`Unknown source type in ${dir}: ${c.type}`);
  adapters[c.type].validateConfig(c, dir);
  if (!['teaching', 'news', 'mixed'].includes(c.focus) || typeof c.enabled !== 'boolean' || typeof c.name !== 'string') throw new Error(`Invalid source settings in ${dir}`);
  for (const k of ['ingestEveryHours', 'reportEveryDays', 'bootstrapItems', 'discoveryWindow']) {
    if (!Number.isFinite(c[k]) || c[k] <= 0) throw new Error(`Invalid ${k} in ${dir}`);
  }
  if (c.bootstrapItems > c.discoveryWindow) throw new Error('bootstrapItems exceeds discoveryWindow');
  return c;
}
export function sourceDirs(root) {
  return fs.readdirSync(root, { withFileTypes: true }).filter(x => x.isDirectory() && fs.existsSync(path.join(root, x.name, 'source.json'))).map(x => path.join(root, x.name)).sort();
}
