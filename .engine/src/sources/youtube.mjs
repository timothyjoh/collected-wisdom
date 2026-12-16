import fs from 'node:fs';
import path from 'node:path';
import { command, iso, write, writeJson, readJson, sleep } from '../storage.mjs';

// Fetch defaults for unattended runs. settings.json can override each one.
export const FETCH_DEFAULTS = { sleepRequestsSeconds: 1, sleepSubtitlesSeconds: 3, rateLimitRetries: 2, rateLimitBackoffSeconds: 60, cookiesFromBrowser: null, cookiesFile: null };
export const fetchSettings = (settings = {}) => {
  const s = { ...FETCH_DEFAULTS };
  for (const k of Object.keys(FETCH_DEFAULTS)) if (settings[k] !== undefined) s[k] = settings[k];
  // The environment overrides settings.json, so cookies can be enabled for one run without a file change.
  if (process.env.CW_COOKIES_FROM_BROWSER) s.cookiesFromBrowser = process.env.CW_COOKIES_FROM_BROWSER;
  if (process.env.CW_COOKIES_FILE) s.cookiesFile = process.env.CW_COOKIES_FILE;
  return s;
};
// Throttling and optional cookies for every yt-dlp call. Cookies are off unless a setting or env var names them.
export function ytdlpCommonArgs(settings = {}) {
  const s = fetchSettings(settings), args = [];
  if (s.sleepRequestsSeconds > 0) args.push('--sleep-requests', String(s.sleepRequestsSeconds));
  if (s.sleepSubtitlesSeconds > 0) args.push('--sleep-subtitles', String(s.sleepSubtitlesSeconds));
  if (s.cookiesFromBrowser) args.push('--cookies-from-browser', String(s.cookiesFromBrowser));
  else if (s.cookiesFile) args.push('--cookies', String(s.cookiesFile));
  return args;
}
// 'rate-limited' for HTTP 429, 'bot-check' for YouTube's sign-in check, otherwise null.
export const blockKind = message => /HTTP Error 429|Too Many Requests/i.test(message || '') ? 'rate-limited' : /Sign in to confirm/i.test(message || '') ? 'bot-check' : null;
const blocked = error => Object.assign(error, { code: 'RATE_LIMITED', block: blockKind(error.message) });
// Retries a call that YouTube rate-limited, with exponential backoff and jitter. A bot check is not retried:
// waiting a few minutes does not clear it. When the retries run out the error carries code RATE_LIMITED.
export async function withBackoff(call, settings = {}, deps = {}) {
  const s = fetchSettings(settings), wait = deps.sleep || sleep, random = deps.random || Math.random;
  for (let attempt = 0; ; attempt++) {
    try { return await call(); } catch (error) {
      const kind = blockKind(error.message);
      if (!kind) throw error;
      if (kind === 'bot-check' || attempt >= s.rateLimitRetries) throw blocked(error);
      const base = s.rateLimitBackoffSeconds * 1000 * 2 ** attempt;
      await wait(Math.round(base * (0.75 + random() * 0.5)));
    }
  }
}

export const timestamp = s => `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
export function vttParagraphs(vtt, words = 65) {
  const cues = [];
  let previous = '';
  for (const block of vtt.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) continue;
    const parts = lines[i].split('-->')[0].trim().split(':').map(Number);
    const start = parts.reduce((a, b) => a * 60 + b, 0);
    if (!Number.isFinite(start)) continue;
    for (const raw of lines.slice(i + 1)) {
      let text = raw.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
      if (!text || /^\[(music|applause|laughter)\]$/i.test(text) || text === previous) continue;
      // Rolling captions can extend the previous line; emit only their new words.
      if (text.startsWith(previous + ' ') && previous) {
        const full = text; text = text.slice(previous.length).trim(); previous = full;
      } else previous = text;
      cues.push({ start: Math.floor(start), text });
    }
  }
  const paragraphs = [];
  let buf = [], start = 0;
  for (const cue of cues) {
    if (!buf.length) start = cue.start;
    buf.push(cue.text);
    if (buf.join(' ').split(/\s+/).length >= words) { paragraphs.push({ start, text: buf.join(' ') }); buf = []; }
  }
  if (buf.length) paragraphs.push({ start, text: buf.join(' ') });
  return paragraphs;
}

export async function discover(config, window = config.discoveryWindow, settings = {}) {
  const { stdout } = await withBackoff(() => command(process.env.YTDLP_BIN || 'yt-dlp', ['--ignore-config', ...ytdlpCommonArgs(settings), '--flat-playlist', '--playlist-end', String(window), '--dump-single-json', '--quiet', '--no-warnings', `${config.url}/videos`]), settings);
  const catalog = JSON.parse(stdout);
  if (!catalog.channel_id || !Array.isArray(catalog.entries)) throw new Error('YouTube returned an invalid channel catalog');
  return { identity: catalog.channel_id, items: catalog.entries.filter(v => /^[\w-]{11}$/.test(v.id)).map(v => ({ id: v.id, title: v.title, live: v.live_status === 'is_live' || v.live_status === 'is_upcoming', duration: v.duration })) };
}
export async function fetchTranscript(dir, video, config, settings = {}, deps = {}) {
  const cache = path.join(dir, '.pipeline/transcripts', `${video.id}.json`);
  const existing = readJson(cache);
  if (existing) return existing;
  const temp = path.join(dir, '.pipeline/tmp', video.id);
  fs.mkdirSync(temp, { recursive: true });
  const out = path.join(temp, '%(id)s.%(ext)s'), url = `https://www.youtube.com/watch?v=${video.id}`;
  const common = ytdlpCommonArgs(settings);
  const ytdlp = args => withBackoff(() => command(process.env.YTDLP_BIN || 'yt-dlp', ['--ignore-config', '--skip-download', ...common, ...args, '--sub-format', 'vtt', '--no-playlist', '--no-progress', '--quiet', '--no-warnings', '--retries', '2', '--socket-timeout', '25', '-o', out, url]), settings, deps);
  try {
    // Request only the original-language automatic captions. YouTube serves the plain `en`
    // automatic track as a machine translation, and translated tracks are rate-limited (HTTP 429).
    await ytdlp(['--write-info-json', '--no-write-subs', '--write-auto-subs', '--sub-langs', 'en-orig']);
    const meta = readJson(path.join(temp, `${video.id}.info.json`));
    if (!meta) throw new Error('Missing video metadata');
    // Manual subtitles are not rate-limited and are more accurate; fetch one when it exists.
    const manual = Object.keys(meta.subtitles || {}).sort().find(k => /^en(-[A-Za-z]+)?$/.test(k));
    if (manual) { try { await ytdlp(['--write-subs', '--no-write-auto-subs', '--sub-langs', manual]); } catch (e) { if (e.code === 'RATE_LIMITED' || !fs.existsSync(path.join(temp, `${video.id}.en-orig.vtt`))) throw e; } }
    const captions = [manual, 'en-orig'].filter(Boolean).map(lang => `${video.id}.${lang}.vtt`).filter(f => fs.existsSync(path.join(temp, f)));
    if (!captions.length) throw Object.assign(new Error('No English captions available'), { code: 'NO_CAPTIONS' });
    const paragraphs = vttParagraphs(fs.readFileSync(path.join(temp, captions[0]), 'utf8'));
    if (!paragraphs.length) throw new Error('Caption file had no readable transcript');
    const d = meta.upload_date;
    const published = /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : null;
    const transcript = { id: video.id, title: meta.title, source: config.name, identity: meta.channel_id, published, duration: meta.duration, fetchedAt: iso(), url: `https://www.youtube.com/watch?v=${video.id}`, paragraphs };
    write(path.join(dir, 'raw', `${video.id}.md`), `# ${meta.title}\n\nSource: ${transcript.url}\n\nPublished: ${published || 'unknown'} · Captured: ${transcript.fetchedAt}\n\n` + paragraphs.map(p => `**[${timestamp(p.start)}]** ${p.text}`).join('\n\n') + '\n');
    writeJson(cache, transcript);
    return transcript;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

export default {
  type: 'youtube',
  linkLabel: 'YouTube channel',
  externalLink: /^https:\/\/www\.youtube\.com\//,
  validateConfig(c, dir) { if (!/^https:\/\/www\.youtube\.com\/@[A-Za-z0-9_.-]+$/.test(c.url)) throw new Error(`Invalid YouTube handle URL in ${dir}`); },
  discover,
  fetchItem: fetchTranscript,
  locatorLabel: timestamp,
  citeUrl: (url, start) => `${url}&t=${start}s`,
  itemUrl: id => `https://www.youtube.com/watch?v=${id}`,
  blockKind,
  classifyFailure: error => error.code === 'NO_CAPTIONS' ? 'no-captions' : /members-only|Join this channel to get access/.test(error.message) ? 'unavailable' : 'failed'
};
