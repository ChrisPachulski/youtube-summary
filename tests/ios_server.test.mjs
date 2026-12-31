// The NAS copy keeps prompt.js and routes.js beside the server as .mjs files, so the test lays the two out the same way.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'ios-server-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const root = new URL('..', import.meta.url);
copyFileSync(new URL('ios/server.mjs', root), join(dir, 'server.mjs'));
copyFileSync(new URL('extension/prompt.js', root), join(dir, 'prompt.mjs'));
copyFileSync(new URL('extension/routes.js', root), join(dir, 'routes.mjs'));
const { answersOf, describe, handoff, question, step, summaryHtml, LINK_MAX } = await import(pathToFileURL(join(dir, 'server.mjs')));

const video = (transcript) => ({ videoId: 'abcdefghijk', url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'T', channel: 'C', transcript });

const q = (out) => new URL(out.url).searchParams;

test('a short video goes whole into the app link', () => {
  for (const [state, start] of [['claude~5~sonnet', 'claude://claude.ai/new?model=claude-sonnet-'], ['chatgpt~5', 'https://chatgpt.com/?q=']]) {
    const out = handoff(answersOf(state), video('short words'), 'http://page');
    assert.ok(out.url.startsWith(start));
    assert.match(q(out).get('q'), /exactly 5 bullet points[\s\S]*short words/);
    assert.equal(out.clip, undefined);
    assert.doesNotMatch(out.url.split('?')[1], /\./, 'a dot here makes iOS see another site');
  }
});

test('version, length and custom prompt reach the link', () => {
  const claude = handoff(answersOf('claude~10~opus'), video('x'), 'http://page');
  assert.match(q(claude).get('model'), /^claude-opus-\d/);
  assert.match(q(claude).get('q'), /exactly 10 bullet points/);
  const gpt = handoff(answersOf('chatgpt~custom'), video('x'), 'http://page', 'Only the jokes');
  assert.match(q(gpt).get('q'), /^Only the jokes/);
});

test('a long video keeps the task in the link and puts the transcript on the clipboard', () => {
  const out = handoff(answersOf('claude~5~opus'), video('word '.repeat(20000)), 'http://page');
  assert.ok(out.url.length < LINK_MAX);
  assert.match(q(out).get('q'), /exactly 5 bullet points/);
  assert.match(out.clip, /word word/);
});

test('Claude at Default is sent whole by the app action, however long', () => {
  const out = handoff(answersOf('claude~5~'), video('word '.repeat(20000)), 'http://page');
  assert.deepEqual(Object.keys(out), ['send']);
  assert.match(out.send, /exactly 5 bullet points[\s\S]*word word/);
});

test('Gemini gets everything through the share sheet; the web choice opens the page', () => {
  const g = handoff(answersOf('gemini~5'), video('short words'), 'http://page');
  assert.deepEqual(Object.keys(g), ['share']);
  assert.match(g.share, /^Ignore the line above[\s\S]*exactly 5 bullet points[\s\S]*short words/);
  assert.deepEqual(handoff(answersOf('web~5~~'), video('x'), 'http://page'), { url: 'http://page' });
});

// Walks the menu the way the Shortcut does.
function walk(picks, last) {
  let round = step('', '', last);
  for (const pick of picks) {
    assert.ok(round.menu.includes(pick), pick + ' not in ' + round.menu);
    round = step(round.state, pick, last);
  }
  return round;
}

test('the menu asks for assistant, length, version and, where it applies, effort', () => {
  assert.deepEqual(walk([]).menu, ['Claude', 'ChatGPT', 'Gemini', 'Web page']);
  assert.deepEqual(walk(['Claude', '10 bullets', 'Opus 5.6 (fact-checked, you tap send)']).answers, ['claude', '10', 'opus']);
  assert.deepEqual(walk(['Claude', '5 bullets', 'Default (sends itself, no fact-check)']).answers, ['claude', '5', '']);
  assert.deepEqual(walk(['ChatGPT', '5 bullets']).answers, ['chatgpt', '5']);
  assert.deepEqual(walk(['Gemini', 'Custom prompt']).answers, ['gemini', 'custom']);
  assert.deepEqual(walk(['Web page', '5 bullets', 'Sonnet 5.6', 'High']).answers, ['web', '5', 'sonnet', 'high']);
});

test('the last run is one tap away', () => {
  const first = walk([], 'claude~10~opus').menu[0];
  assert.equal(first, 'Again: Claude, Opus 5.6, 10 bullets');
  assert.deepEqual(walk([first], 'claude~10~opus').answers, ['claude', '10', 'opus']);
  assert.equal(describe(answersOf('web~5~~high')), 'Web page, High effort, 5 bullets');
});

test('a made-up state starts over', () => {
  for (const bad of ['constructor', 'claude~7', 'claude~5~--dangerous', 'web~5~opus~high~x']) assert.deepEqual(answersOf(bad), []);
  assert.equal(question(answersOf('claude~5~')), null);
});

test('the page splits claim from verdict and turns markdown links into named links', () => {
  const html = summaryHtml('Title, Channel\n\n- Point: it is fast. [Accurate: 0.2s is the [own figure](https://a.example/x); see https://www.b.example/y]\n- He likes it. [No claim]\nChecked with web search on 2026-12-31.', 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.match(html, /<h1>Title, Channel<\/h1><ol><li><p><b>Point:<\/b> it is fast\.<\/p>/);
  assert.match(html, /class="check accurate"><strong>Accurate<\/strong> 0\.2s is the <a href="https:\/\/a\.example\/x">own figure<\/a>; see <a href="https:\/\/www\.b\.example\/y">b\.example<\/a>/);
  assert.match(html, /class="check no-claim"><strong>No claim<\/strong><\/p>/);
  assert.match(html, /<\/ol><p class="note">Checked with/);
});

test('model text cannot add markup or a script link', () => {
  const html = summaryHtml('<img src=x>\n- <script>1</script> [x](javascript:alert(1)) [y](https://e.example/"onclick=1)', 'https://v');
  assert.doesNotMatch(html, /<img|<script|href="javascript|"onclick/);
});
