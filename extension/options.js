// The Settings page: what Default stands for, per assistant. Every change saves at once.

import { cleanChoice, defaultKeys, EFFORT_NAMES, effortChoices, modelChoices, PROVIDER_NAMES, PROVIDERS } from './routes.js';

const saved = document.getElementById('saved');
const selects = Object.fromEntries(PROVIDERS.map((p) => [p, { model: document.getElementById(`default-model-${p}`), effort: document.getElementById(`default-effort-${p}`) }]));
let detection = null;

function option(value, text) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = text;
  return o;
}

function show(provider) {
  const found = detection?.detect;
  const { model, effort } = detection?.defaults?.[provider] || {};
  const { model: modelSelect, effort: effortSelect } = selects[provider];
  modelSelect.replaceChildren(option('', 'Not set'), ...modelChoices(provider, found).map((m) => option(m.id, m.name)));
  modelSelect.value = model || '';
  effortSelect.replaceChildren(option('', 'Not set'), ...effortChoices(provider, found, model).map((e) => option(e, EFFORT_NAMES[e])));
  effortSelect.value = effort || '';
}

async function save(provider) {
  const { model, effort } = selects[provider];
  const next = cleanChoice(provider, detection?.detect, { model: model.value, effort: effort.value });
  const keys = defaultKeys(provider);
  try {
    await chrome.storage.local.set({ [keys.model]: next.model || '', [keys.effort]: next.effort || '' });
    detection = { ...detection, defaults: { ...detection?.defaults, [provider]: next } };
    saved.className = 'saved';
    saved.textContent = `${PROVIDER_NAMES[provider]} default saved.`;
  } catch (err) {
    saved.className = 'saved error';
    saved.textContent = `Not saved: ${err.message}. Try again.`;
  }
  show(provider);
}

for (const provider of PROVIDERS) {
  Object.values(selects[provider]).forEach((s) => { s.disabled = true; s.addEventListener('change', () => save(provider)); });
}
detection = await chrome.runtime.sendMessage({ type: 'detect' }).catch(() => null);
for (const provider of PROVIDERS) {
  show(provider);
  Object.values(selects[provider]).forEach((s) => { s.disabled = false; });
}
