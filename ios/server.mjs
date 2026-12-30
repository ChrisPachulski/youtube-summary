// iPhone door: a Shortcut opens /s?u=<youtube link>&k=<token>; the page refreshes until the summary is ready.
// Runs on the NAS, bound to its Tailscale address only. prompt.mjs is a copy of extension/prompt.js.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { buildDocument } from './prompt.mjs';

const HOST = process.env.YT_HOST;
const PORT = Number(process.env.YT_PORT || 8788);
const WORK = new URL('./work/', import.meta.url).pathname;
const CLAUDE = process.env.YT_CLAUDE || '/usr/local/bin/claude';
const MODEL = process.env.YT_MODEL || 'sonnet';
const CLIENTS = [
  { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82' },
  { clientName: 'ANDROID_VR', clientVersion: '1.65.10', deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L' },
];
const MAX_RUNNING = 2;
const KEEP_MS = 24 * 3600 * 1000;
const jobs = new Map();

export function videoId(text) {
  const m = String(text || '').match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|shorts\/|live\/|embed\/))([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/);
  return m ? m[1] : null;
}

export async function fetchVideo(id) {
  const errors = [];
  for (const client of CLIENTS) {
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ context: { client: { ...client, hl: 'en' } }, videoId: id }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const player = await res.json();
      const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      const track = tracks.find((t) => t.kind !== 'asr' && t.languageCode?.startsWith('en'))
        || tracks.find((t) => t.languageCode?.startsWith('en')) || tracks[0];
      if (!track) throw new Error((player?.playabilityStatus?.status || 'no status') + ', no captions');
      const url = new URL(track.baseUrl);
      url.searchParams.set('fmt', 'json3');
      const cap = await (await fetch(url, { signal: AbortSignal.timeout(20000) })).json();
      const transcript = (cap.events || []).map((e) => (e.segs || []).map((s) => s.utf8).join('')).join(' ').replace(/\s+/g, ' ').trim();
      if (!transcript) throw new Error('caption track has no text');
      const d = player.videoDetails || {};
      return { videoId: id, url: 'https://www.youtube.com/watch?v=' + id, title: d.title, channel: d.author,
        durationSec: Number(d.lengthSeconds) || 0, description: d.shortDescription, transcript };
    } catch (err) {
      errors.push(client.clientName + ': ' + err.message);
    }
  }
  throw new Error('No transcript found (' + errors.join('; ') + ')');
}

// The transcript is untrusted text, so the only tool the session has is web search.
export function ask(document) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: '/root' };
    const child = spawn(CLAUDE, ['-p', 'Follow the Task section of the document on stdin.', '--model', MODEL,
      '--tools', 'WebSearch', '--allowedTools=WebSearch', '--strict-mcp-config', '--setting-sources', '',
      '--no-session-persistence'], { cwd: WORK, env, timeout: 600000 });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 && out.trim() ? resolve(out.trim()) : reject(new Error('claude exit ' + code + ': ' + (err || out).slice(-400)))));
    child.stdin.end(document);
  });
}

function start(id) {
  const old = jobs.get(id);
  if (old && !old.error && Date.now() - old.at < KEEP_MS) return old;
  const running = [...jobs.values()].filter((j) => !j.text && !j.error).length;
  if (running >= MAX_RUNNING) return { error: 'Two summaries are already running. Try again in a minute.' };
  const job = { at: Date.now() };
  jobs.set(id, job);
  fetchVideo(id)
    .then((video) => ask(buildDocument(video, 5)))
    .then((text) => (job.text = text))
    .catch((e) => { job.error = e.message; console.error(id, e.message); });
  return job;
}

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function page(res, status, body, refresh) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'
    + (refresh ? '<meta http-equiv="refresh" content="5">' : '')
    + '<title>Summary</title><style>:root{color-scheme:light dark}body{font:18px/1.5 -apple-system,sans-serif;margin:20px;white-space:pre-wrap;overflow-wrap:anywhere}</style>'
    + body);
}

function handle(token, req, res) {
  const url = new URL(req.url, 'http://x');
  const key = Buffer.from(url.searchParams.get('k') || '');
  const want = Buffer.from(token);
  if (url.pathname !== '/s' || key.length !== want.length || !timingSafeEqual(key, want)) return page(res, 404, 'Not found');
  const id = videoId(url.searchParams.get('u'));
  if (!id) return page(res, 400, 'That was not a YouTube video link.');
  const job = start(id);
  if (job.error) return page(res, 502, esc(job.error) + '\n\nReload to try again.');
  if (job.text) return page(res, 200, esc(job.text).replace(/https?:\/\/[^\s\]\),]+/g, (u) => '<a href="' + u + '">' + u + '</a>'));
  return page(res, 200, 'Summarizing and fact-checking… ' + Math.round((Date.now() - job.at) / 1000) + 's\nThis page updates by itself.', true);
}

if (HOST) {
  const token = readFileSync(new URL('./token', import.meta.url), 'utf8').trim();
  mkdirSync(WORK, { recursive: true });
  http.createServer((req, res) => handle(token, req, res)).listen(PORT, HOST, () => console.log('yt-phone on ' + HOST + ':' + PORT));
}
