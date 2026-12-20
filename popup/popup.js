'use strict';

const DEFAULTS = {
  apiKey: '', model: 'gpt-6.2-sol', baseUrl: 'https://api.openai.com/v1',
  reasoningEffort: '', extraInstructions: '',
  sendImages: true, referenceLookup: true, autoFill: false, autoSolve: true, showOverlay: true,
  answerDots: false, answerDotsMoodle: false, overlayOffset: 10, overlayOpacity: 50, overlayFontSize: 10,
};
const $ = (id) => document.getElementById(id);
const msgEl = $('msg');
const pageEl = $('pageStatus');

function say(el, text, cls) {
  el.textContent = text;
  el.className = 'muted' + (cls ? ' ' + cls : '');
}

/** Value next to a slider and the filled part of its track. */
function showRange(el) {
  document.querySelector(`output[for=${el.id}]`).textContent = el.value + (el.dataset.unit || '%');
  el.style.setProperty('--at', `${((el.value - el.min) / (el.max - el.min)) * 100}%`);
}

async function load() {
  const s = await chrome.storage.local.get(DEFAULTS);
  for (const [k, v] of Object.entries(s)) {
    const el = $(k);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
    if (el.type === 'range') showRange(el);
  }
  const { modelList } = await chrome.storage.local.get({ modelList: null });
  await loadEffortInfo();
  showModels(modelList && modelList.baseUrl === currentBase() ? modelList.models : []);
  showEfforts();
}

/* ---------- model and reasoning dropdowns ---------- */
let effortInfo = {}; // reasoning levels and defaults the API reported (see src/models.js)
let effortDefaults = {};
async function loadEffortInfo() {
  ({ effortInfo, effortDefaults } = await chrome.storage.local.get({ effortInfo: {}, effortDefaults: {} }));
}
const currentBase = () => ($('baseUrl').value.trim() || DEFAULTS.baseUrl).replace(/\/+$/, '');

const modelDd = new Dropdown($('modelDd'), $('model'), {
  labelId: 'modelLabel',
  onChange: (model) => {
    showEfforts();
    chrome.storage.local.set({ model, reasoningEffort: $('reasoningEffort').value });
  },
});
const effortDd = new Dropdown($('effortDd'), $('reasoningEffort'), {
  labelId: 'effortLabel',
  onChange: (reasoningEffort) => chrome.storage.local.set({ reasoningEffort }),
});

function showModels(models, note = 'Enter your API key to load the models.') {
  const plain = models.filter((m) => !AQXModels.isSnapshot(m));
  const dated = models.filter((m) => AQXModels.isSnapshot(m));
  modelDd.setOptions([
    ...plain.map((m) => ({ value: m, label: m })),
    ...dated.map((m) => ({ value: m, label: m, group: 'Dated versions' })),
  ], note);
}

const EFFORT_LABELS = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

/** Only the levels the chosen model has; a level it doesn't have moves to the closest one. */
function showEfforts() {
  const levels = AQXModels.effortsFor($('model').value, currentBase(), effortInfo);
  $('reasoningEffort').value = AQXModels.closestEffort($('reasoningEffort').value, levels);
  const def = EFFORT_LABELS[AQXModels.defaultEffort($('model').value, currentBase(), effortDefaults)];
  effortDd.setOptions([{ value: '', label: def ? `Model default (${def})` : 'Model default' }, ...levels.map((e) => ({ value: e, label: EFFORT_LABELS[e] }))]);
  effortDd.sync(levels.length ? '' : 'Not available for this model');
}

/** Ask the API which models this key can use (background worker, saved settings). */
async function refreshModels() {
  const r = await chrome.runtime.sendMessage({ type: 'aqx:models' });
  if (!r || !r.ok) {
    const error = (r && r.error) || 'No response';
    if (!modelDd.options.length) showModels([], 'The models could not be loaded.');
    throw new Error(`Could not load the models: ${error}`);
  }
  showModels(r.models, 'No models found for this key.');
  if (r.models.length && !r.models.includes($('model').value)) {
    throw new Error(`${$('model').value || 'No model'} is not available for this key – choose another model.`);
  }
}

$('apiKey').addEventListener('change', async () => {
  const apiKey = $('apiKey').value.trim();
  await chrome.storage.local.set({ apiKey });
  if (!apiKey) { showModels([]); return; }
  say(msgEl, 'Loading models…');
  try {
    await refreshModels();
    say(msgEl, `Key saved, ${modelDd.options.length} models available.`, 'ok');
  } catch (err) { say(msgEl, err.message, 'err'); }
});

function readForm() {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) {
    const el = $(k);
    if (!el) continue;
    out[k] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? el.valueAsNumber : el.value.trim();
  }
  if (!out.baseUrl) out.baseUrl = DEFAULTS.baseUrl;
  return out;
}

/** Make sure the extension may call a non-OpenAI base URL (asked once per origin). */
async function ensureHostPermission(baseUrl) {
  let origin;
  try { origin = new URL(baseUrl).origin; } catch { throw new Error('Base URL is not a valid URL.'); }
  if (origin === 'https://api.openai.com') return true;
  const pattern = origin + '/*';
  if (await chrome.permissions.contains({ origins: [pattern] })) return true;
  return chrome.permissions.request({ origins: [pattern] });
}

async function save() {
  const s = readForm();
  const granted = await ensureHostPermission(s.baseUrl);
  await chrome.storage.local.set(s);
  showEfforts();
  say(msgEl, granted ? 'Saved.' : 'Saved, but access to the base URL was not granted.', granted ? 'ok' : 'err');
}

$('settings').addEventListener('submit', (e) => {
  e.preventDefault();
  save()
    .then(() => $('apiKey').value && refreshModels())
    .catch((err) => say(msgEl, err.message, 'err'));
});

// Save switches immediately so the page reacts at once.
document.querySelectorAll('input[type=checkbox]').forEach((el) => {
  el.addEventListener('change', () => chrome.storage.local.set({ [el.id]: el.checked }));
});

// Sliders: the page follows while dragging.
document.querySelectorAll('input[type=range]').forEach((el) => {
  el.addEventListener('input', () => {
    showRange(el);
    chrome.storage.local.set({ [el.id]: el.valueAsNumber });
  });
});

$('test').addEventListener('click', async () => {
  try {
    await save();
    say(msgEl, 'Testing…');
    const r = await chrome.runtime.sendMessage({ type: 'aqx:test' });
    if (r && r.ok) say(msgEl, `OK – ${r.model} replied: ${r.reply}`, 'ok');
    else say(msgEl, (r && r.error) || 'No response', 'err');
    await loadEffortInfo(); // the test may have learned the levels or the default
    showEfforts();
  } catch (err) { say(msgEl, err.message, 'err'); }
});

$('clearCache').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'aqx:clearCache' });
  say(msgEl, r && r.ok ? 'Cached answers cleared.' : 'Could not clear the cache.', r && r.ok ? 'ok' : 'err');
});

/* ---------- tabs ---------- */
let modelsChecked = false; // the model list is refreshed once per popup, when the Connection tab opens
const tabs = [...document.querySelectorAll('[role=tab]')];

function showTab(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
  }
  if (tab.id === 'tab-connection' && !modelsChecked && $('apiKey').value) {
    modelsChecked = true;
    refreshModels().catch((err) => say(msgEl, err.message, 'err'));
  }
}

tabs.forEach((t, i) => {
  t.addEventListener('click', () => showTab(t));
  t.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = tabs[(i + step + tabs.length) % tabs.length];
    showTab(next);
    next.focus();
  });
});

/* ---------- page actions ---------- */
async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

/** Frame ids of the tab where the assistant is running (NetAcad puts the course into an iframe). */
async function assistantFrames(tabId) {
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => !!window.__aqxContentLoaded });
    return res.filter((r) => r.result).map((r) => r.frameId);
  } catch {
    return [];
  }
}

/** Sends msg to every frame running the assistant (injecting it first if needed) and merges the replies. */
async function tabMessage(msg, inject = true) {
  const tab = await activeTab();
  if (!tab || !tab.id) throw new Error('No active tab.');
  let frames = await assistantFrames(tab.id);
  if (!frames.length && inject) {
    // Content script not present yet (page outside the default URL patterns) – inject it.
    const target = { tabId: tab.id, allFrames: true };
    await chrome.scripting.insertCSS({ target, files: ['src/content.css'] });
    await chrome.scripting.executeScript({ target, files: ['src/extractor.js', 'src/content.js'] });
    await new Promise((r) => setTimeout(r, 150));
    frames = await assistantFrames(tab.id);
  }
  if (!frames.length) throw new Error('The page did not respond.');
  const replies = (await Promise.all(frames.map((frameId) =>
    chrome.tabs.sendMessage(tab.id, msg, { frameId }).catch(() => null)))).filter((r) => r && r.ok);
  if (!replies.length) throw new Error('The page did not respond.');
  return {
    ok: true,
    count: replies.reduce((n, r) => n + (r.count || 0), 0),
    answered: replies.reduce((n, r) => n + (r.answered || 0), 0),
    filled: replies.reduce((n, r) => n + (r.filled || 0), 0),
    json: replies.some((r) => r.json)
      ? {
        ...replies.find((r) => r.json).json,
        questions: replies.flatMap((r) => (r.json ? r.json.questions : [])),
        screen: replies.map((r) => r.json && r.json.screen).filter(Boolean), // open-question diagnostics, one per frame
      }
      : undefined,
  };
}

function action(id, msg, done) {
  $(id).addEventListener('click', async () => {
    try {
      await done(await tabMessage(msg));
    } catch (err) { say(pageEl, err.message, 'err'); }
  });
}

/** Reads the question/answer counts from the page into the two boxes. */
async function refreshCounts() {
  const r = await tabMessage({ type: 'aqx:ping' }, false);
  $('countQuestions').textContent = r.count;
  $('countAnswered').textContent = r.answered;
  return r;
}

/** Answers arrive one by one after "Solve all" – keep the counts current until they are all in (max. 2 min). */
let countTimer = 0;
function followProgress(until = Date.now() + 120000) {
  clearTimeout(countTimer);
  countTimer = setTimeout(async () => {
    try {
      const r = await refreshCounts();
      if (r.answered < r.count && Date.now() < until) followProgress(until);
    } catch { /* page navigated away */ }
  }, 1000);
}

action('solve', { type: 'aqx:solveAll' }, (r) => {
  $('countQuestions').textContent = r.count;
  if (r.count) followProgress();
  say(pageEl, r.count ? `Solving ${r.count} question(s)… answers appear on the page shortly.` : 'No questions found on this page.', r.count ? 'ok' : 'err');
});
action('retry', { type: 'aqx:retry' }, (r) => {
  if (r.count) followProgress();
  say(pageEl, r.count ? `Asking again for ${r.count} question(s)…` : 'No question to retry on this page.', r.count ? 'ok' : 'err');
});
action('fill', { type: 'aqx:fillAll' }, (r) => say(pageEl, `Filled ${r.filled} answer(s).`, 'ok'));
action('toggle', { type: 'aqx:toggleOverlay' }, () => say(pageEl, 'Toggled the answer list.'));
action('copy', { type: 'aqx:getJson' }, async (r) => {
  await navigator.clipboard.writeText(JSON.stringify(r.json, null, 2));
  say(pageEl, `Copied JSON with ${r.json.questions.length} question(s).`, 'ok');
});

(async () => {
  await load();
  try {
    const r = await refreshCounts();
    say(pageEl, r.count ? 'Questions found and ready to solve.' : 'No questions found on this page.');
    if (r.answered < r.count) followProgress(); // auto-solve may already be running
  } catch {
    say(pageEl, 'Not a recognised quiz page – the buttons will inject the assistant anyway.');
  }
})();
