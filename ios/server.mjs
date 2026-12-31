// iPhone door for the Summarize Shortcut. Every path needs k=<token>:
//   /step?u=<youtube link>&s=<state>&c=<line>  one round of the menu, as JSON. Either {ask, menu, state}: show
//       the menu and call again with the line picked; or {url, clip}: the link to open, and text
//       for the clipboard; or {send}: the message for the Claude app's own "Ask Claude" action; or {share}: text for the share sheet. The Shortcut only loops, so menus change here without a new Shortcut.
//   /prompt                       GET reads the custom prompt, POST {"text"} saves it
//   /s?u=<youtube link>&s=<state>  the fallback: a page that refreshes until this server's own summary is ready
// Runs on the NAS, bound to its Tailscale address only. prompt.mjs and routes.mjs are copies of extension/prompt.js and routes.js.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { APP_PREFILL_MAX_CHARS, buildBrowserParts, buildDocument, CUSTOM, CUSTOM_PROMPT_MAX, defaultCustomPrompt, VERDICTS } from './prompt.mjs';
import { claudeFullId, EFFORT_NAMES, effortChoices, modelChoices, modelName } from './routes.mjs';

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
const stored = (name) => new URL('./' + name, import.meta.url);

// claude:// goes straight to the app: opened from a Shortcut, the https link landed in Safari (2026-12-31).
// The https links open the app when it is installed and the website when it is not (seen with ChatGPT). "Open App"
// in the Shortcut stops without a word when the app is missing, as Gemini was, so nothing here uses it.
// Dots are encoded too: iOS reads every "name.com" in the text as a site and would ask for permission per video.
const param = (q) => encodeURIComponent(q).replaceAll('.', '%2E');
const withModel = (model) => (model ? 'model=' + param(model) + '&' : '');
// Links only fill the message box. "Ask Claude" sends, but takes no version and had no web search, so it runs the Default choice; the
// ChatGPT and Gemini apps have no action that takes a message (looked 2026-12-31).
// provider: whose version list to offer. effort: only where something reads it.
export const APPS = {
  claude: { name: 'Claude', provider: 'claude', sends: true, link: (q, model) => 'claude://claude.ai/new?' + withModel(claudeFullId(model)) + 'q=' + param(q) },
  chatgpt: { name: 'ChatGPT', link: (q) => 'https://chatgpt.com/?q=' + param(q) }, // the app ignores ?model= (tried 2026-12-31)
  gemini: { name: 'Gemini', shares: true }, // no link fills its message box (?q= tried 2026-12-31), its "Ask Gemini" share option does
  web: { name: 'Web page', provider: 'claude', effort: true },
};
export const LINK_MAX = Number(process.env.YT_LINK_MAX || 30000);

// Gemini puts "Tell me more about this in 1 paragraph." above whatever is shared to it.
const SHARE_FIRST = 'Ignore the line above, the share sheet added it. Do only this:\n\n';
const LENGTHS = { 5: '5 bullets', 10: '10 bullets', [CUSTOM]: 'Custom prompt' };
const AGAIN = 'Again: ';

// The question that follows the answers so far, as {ask, options: [[line, value]]}; null when all are in.
export function question([app, length, model, ...rest]) {
  if (!app) return { ask: 'Summarize with', options: Object.entries(APPS).map(([id, a]) => [a.name, id]) };
  if (!length) return { ask: 'Length', options: Object.entries(LENGTHS).map(([id, name]) => [name, id]) };
  const { provider, effort, sends } = APPS[app];
  if (provider && model === undefined) {
    const tap = sends ? ' (fact-checked, you tap send)' : '';
    const versions = modelChoices(provider).map((m) => [versionName(provider, m.id) + tap, m.id]);
    return { ask: 'Version', options: [[sends ? 'Default (sends itself, no fact-check)' : 'Default (Sonnet)', ''], ...versions] };
  }
  if (effort && !rest.length) return { ask: 'Effort', options: [['Default', ''], ...effortChoices(provider, null, model).map((e) => [EFFORT_NAMES[e], e])] };
  return null;
}

const versionName = (provider, id) => modelName(provider === 'claude' ? claudeFullId(id) : id);

// Answers travel as "claude~5~opus". Each is checked against its question, so nothing else gets through.
export function answersOf(state) {
  const answers = [];
  if (!state) return answers;
  for (const value of String(state).split('~')) {
    if (!question(answers)?.options.some(([, v]) => v === value)) return [];
    answers.push(value);
  }
  return answers;
}

export function describe(answers) {
  const [app, length, model, effort] = answers;
  return [APPS[app].name, model && versionName(APPS[app].provider, model), effort && EFFORT_NAMES[effort] + ' effort', LENGTHS[length].toLowerCase()].filter(Boolean).join(', ');
}

// One round: {ask, menu, state} while questions remain, {answers} when they are all in.
export function step(state, picked, last) {
  let answers = answersOf(state);
  const used = answersOf(last);
  const again = used.length && !question(used) ? AGAIN + describe(used) : null;
  if (picked && picked === again) answers = used;
  else if (picked) {
    const option = question(answers)?.options.find(([line]) => line === picked);
    if (option) answers = [...answers, option[1]];
  }
  const next = question(answers);
  if (!next) return { answers };
  const lines = next.options.map(([line]) => line);
  return { ask: next.ask, menu: !answers.length && again ? [again, ...lines] : lines, state: answers.join('~') };
}

export function handoff([app, length, model], video, pageUrl, customPrompt) {
  if (app === 'web') return { url: pageUrl };
  const { instruction, attachment } = buildBrowserParts(video, length === CUSTOM ? CUSTOM : Number(length), customPrompt);
  const text = instruction + attachment;
  const { link, shares, sends } = APPS[app];
  if (sends && !model) return { send: text };
  if (shares) return { share: SHARE_FIRST + text };
  const whole = link(text, model);
  if (text.length <= APP_PREFILL_MAX_CHARS && whole.length <= LINK_MAX) return { url: whole };
  return { url: link(instruction, model), clip: attachment };
}

function read(name) {
  try { return readFileSync(stored(name), 'utf8').trim(); } catch { return ''; }
}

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
export function ask(document, model, effort) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: '/root' };
    const child = spawn(CLAUDE, ['-p', 'Follow the Task section of the document on stdin.', '--model', model || MODEL, ...(effort ? ['--effort', effort] : []),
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

function start(id, [, length, model, effort]) {
  const slot = [id, length, model, effort].join(' ');
  const old = jobs.get(slot);
  if (old && !old.error && Date.now() - old.at < KEEP_MS) return old;
  const running = [...jobs.values()].filter((j) => !j.text && !j.error).length;
  if (running >= MAX_RUNNING) return { error: 'Two summaries are already running. Try again in a minute.' };
  const job = { at: Date.now() };
  jobs.set(slot, job);
  fetchVideo(id)
    .then((video) => ask(buildDocument(video, length === CUSTOM ? CUSTOM : Number(length), read('custom-prompt')), model, effort))
    .then((text) => (job.text = text))
    .catch((e) => { job.error = e.message; console.error(id, e.message); });
  return job;
}

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// [name](https://…) and bare https links become links; a bare one shows its site name.
function linked(text) {
  let out = '';
  let at = 0;
  for (const m of text.matchAll(/\[([^\[\]]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s\]),;]+/g)) {
    const url = m[2] || m[0];
    const name = m[1] || url.replace(/^https?:\/\/(www\.)?/, '').split('/')[0];
    out += esc(text.slice(at, m.index)) + '<a href="' + esc(url) + '">' + esc(name) + '</a>';
    at = m.index + m[0].length;
  }
  return out + esc(text.slice(at));
}

const VERDICT = new RegExp('\\s*\\[(' + VERDICTS.join('|') + ')(?::\\s*(.*))?\\]\\.?\\s*$');

function bullet(line) {
  const m = line.match(VERDICT);
  const claim = linked(m ? line.slice(0, m.index) : line).replace(/^([A-Z][^:<.]{1,28}):\s+/, '<b>$1:</b> ');
  const check = m ? '<p class="check ' + m[1].toLowerCase().replace(' ', '-') + '"><strong>' + m[1] + '</strong>' + (m[2] ? ' ' + linked(m[2]) : '') + '</p>' : '';
  return '<li><p>' + claim + '</p>' + check + '</li>';
}

// Title line, "- " bullets and a closing line; anything else stays a plain paragraph.
export function summaryHtml(text, videoUrl) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const title = /^[-*•] /.test(lines[0] || '- ') ? 'Summary' : lines.shift().replace(/^#+\s*/, '').replace(/\*\*/g, '');
  let html = '<h1>' + esc(title) + '</h1>';
  let open = false;
  for (const raw of lines) {
    const line = raw.replace(/\*\*/g, '');
    const item = /^[-*•] /.test(line);
    if (item !== open) html += item ? '<ol>' : '</ol>';
    open = item;
    html += item ? bullet(line.slice(2)) : '<p class="note">' + linked(line) + '</p>';
  }
  return html + (open ? '</ol>' : '') + '<a class="watch" href="' + esc(videoUrl) + '">Back to the video</a>';
}

const CSS = ':root{color-scheme:light dark;--bg:#fff;--fg:#1c1c1e;--dim:#636366;--line:#e3e3e8;--link:#0a5fd0;--ok:#1b7a37;--bad:#c02617;--mixed:#965800}'
  + '@media(prefers-color-scheme:dark){:root{--bg:#111113;--fg:#f2f2f7;--dim:#a1a1a8;--line:#2e2e33;--link:#74b0ff;--ok:#5fd07f;--bad:#ff8579;--mixed:#f2b45a}}'
  + '*{box-sizing:border-box}body{margin:0 auto;max-width:640px;padding:28px 20px 120px;background:var(--bg);color:var(--fg);font:17px/1.45 -apple-system,system-ui,sans-serif;overflow-wrap:anywhere;-webkit-text-size-adjust:100%}'
  + 'h1{font-size:24px;line-height:1.2;letter-spacing:-.01em;margin:0 0 12px;text-wrap:balance}ol{list-style:none;margin:0;padding:0}li{padding:16px 0;border-top:1px solid var(--line)}p{margin:0}'
  + '.check{margin-top:8px;font-size:14px;line-height:1.4;color:var(--dim)}.check strong{color:var(--dim)}.accurate strong{color:var(--ok)}.inaccurate strong{color:var(--bad)}.disputed strong{color:var(--mixed)}'
  + 'a{color:var(--link);text-underline-offset:2px}.note{padding:14px 0;border-top:1px solid var(--line);font-size:14px;color:var(--dim)}.watch{display:inline-block;padding:12px 0}';

function page(res, status, body, refresh) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + (refresh ? '<meta http-equiv="refresh" content="5">' : '')
    + '<title>Summary</title><style>' + CSS + '</style>' + body);
}

function reply(res, type, body) {
  res.writeHead(200, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function handle(token, req, res) {
  const url = new URL(req.url, 'http://x');
  const key = Buffer.from(url.searchParams.get('k') || '');
  const want = Buffer.from(token);
  if (key.length !== want.length || !timingSafeEqual(key, want)) return page(res, 404, '<h1>Not found</h1>');
  if (url.pathname === '/prompt') {
    if (req.method !== 'POST') return reply(res, 'text/plain', read('custom-prompt') || defaultCustomPrompt());
    let body = '';
    for await (const part of req) {
      body += part;
      if (body.length > 20000) return reply(res, 'text/plain', 'That prompt is too long.');
    }
    const text = String(JSON.parse(body).text || '').trim();
    writeFileSync(stored('custom-prompt'), text.slice(0, CUSTOM_PROMPT_MAX));
    const cutNote = text.length > CUSTOM_PROMPT_MAX ? ' Only the first ' + CUSTOM_PROMPT_MAX + ' characters were kept.' : '';
    return reply(res, 'text/plain', (text ? 'Custom prompt saved.' : 'Custom prompt reset to the default.') + cutNote);
  }
  const link = url.searchParams.get('u');
  const id = videoId(link);
  if (url.pathname === '/step') {
    const round = step(url.searchParams.get('s'), url.searchParams.get('c'), read('last-choice'));
    if (!round.answers) return reply(res, 'application/json', JSON.stringify(round));
    const state = round.answers.join('~');
    writeFileSync(stored('last-choice'), state);
    const pageUrl = 'http://' + HOST + ':' + PORT + '/s?k=' + encodeURIComponent(token) + '&s=' + state + '&u=' + encodeURIComponent(link || '');
    let out = { url: pageUrl };
    if (id && round.answers[0] !== 'web') {
      try { out = handoff(round.answers, await fetchVideo(id), pageUrl, read('custom-prompt')); } catch (e) { console.error(id, e.message); }
    }
    return reply(res, 'application/json', JSON.stringify(out));
  }
  if (url.pathname !== '/s') return page(res, 404, '<h1>Not found</h1>');
  if (!id) return page(res, 400, '<h1>That was not a YouTube video link</h1>');
  // The other apps' answers reach this page only as the fallback; their versions mean nothing to claude.
  const [app = 'web', length = '5', model, effort] = answersOf(url.searchParams.get('s'));
  const job = start(id, [app, length, APPS[app].provider === 'claude' ? model : '', effort]);
  if (job.error) return page(res, 502, '<h1>No summary</h1><p>' + esc(job.error) + '</p><p class="note">Reload to try again.</p>');
  if (job.text) return page(res, 200, summaryHtml(job.text, 'https://www.youtube.com/watch?v=' + id));
  return page(res, 200, '<h1>Summarizing and fact-checking</h1><p class="check">' + Math.round((Date.now() - job.at) / 1000) + ' seconds so far, usually about a minute. This page updates by itself.</p>', true);
}

if (HOST) {
  const token = readFileSync(new URL('./token', import.meta.url), 'utf8').trim();
  mkdirSync(WORK, { recursive: true });
  http.createServer((req, res) => handle(token, req, res).catch((e) => { console.error(e.message); res.destroy(); })).listen(PORT, HOST, () => console.log('yt-phone on ' + HOST + ':' + PORT));
}
