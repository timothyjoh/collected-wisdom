import fs from 'node:fs';
import path from 'node:path';
import { command, iso, write, writeJson, readJson } from '../storage.mjs';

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

export async function discover(config, window = config.discoveryWindow) {
  const { stdout } = await command(process.env.YTDLP_BIN || 'yt-dlp', ['--ignore-config', '--flat-playlist', '--playlist-end', String(window), '--dump-single-json', '--quiet', '--no-warnings', `${config.url}/videos`]);
  const catalog = JSON.parse(stdout);
  if (!catalog.channel_id || !Array.isArray(catalog.entries)) throw new Error('YouTube returned an invalid channel catalog');
  return { identity: catalog.channel_id, items: catalog.entries.filter(v => /^[\w-]{11}$/.test(v.id)).map(v => ({ id: v.id, title: v.title, live: v.live_status === 'is_live' || v.live_status === 'is_upcoming', duration: v.duration })) };
}
export async function fetchTranscript(dir, video, config) {
  const cache = path.join(dir, '.pipeline/transcripts', `${video.id}.json`);
  const existing = readJson(cache);
  if (existing) return existing;
  const temp = path.join(dir, '.pipeline/tmp', video.id);
  fs.mkdirSync(temp, { recursive: true });
  try {
    await command(process.env.YTDLP_BIN || 'yt-dlp', ['--ignore-config', '--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', 'en,en-orig', '--sub-format', 'vtt', '--write-info-json', '--no-playlist', '--no-progress', '--quiet', '--no-warnings', '--retries', '2', '--socket-timeout', '25', '-o', path.join(temp, '%(id)s.%(ext)s'), `https://www.youtube.com/watch?v=${video.id}`]);
    const meta = readJson(path.join(temp, `${video.id}.info.json`));
    if (!meta) throw new Error('Missing video metadata');
    const captions = fs.readdirSync(temp).filter(x => x.endsWith('.vtt')).sort((a, b) => Number(a.includes('orig')) - Number(b.includes('orig')));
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
  classifyFailure: error => error.code === 'NO_CAPTIONS' ? 'no-captions' : /members-only|Join this channel to get access/.test(error.message) ? 'unavailable' : 'failed'
};
