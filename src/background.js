/*
 * Quiz Answer Assistant – background service worker.
 * Talks to the OpenAI API (Responses, or Chat Completions where needed) with the user's key.
 */
'use strict';

importScripts('models.js'); // AQXModels

const DEFAULTS = {
  apiKey: '',
  model: 'gpt-6.2-sol',
  baseUrl: 'https://api.openai.com/v1',
  reasoningEffort: '',        // '' = don't send
  extraInstructions: '',
  referenceLookup: true,      // NetAcad questions: search itexamanswers.net and give the model what it finds
};

const SYSTEM_PROMPT = `You are an expert tutor answering questions from an online quiz (Moodle).
You receive ONE question as JSON. Important fields:
- "type": question type, "text": the question (gaps are marked [[N]], images as [image N]; tables are in Markdown),
- the available choices ("options", "items", "stems", "gaps", "markers", "dropZones"),
- "answerFormat": the EXACT shape the answer value must have.
Attached images (if any) are given in the order of their index.

Think carefully about the subject matter, then reply with ONLY a JSON object:
{"answer": <value in the shape described by answerFormat>, "explanation": "<1-2 short sentences in the language of the question>", "confidence": <number 0..1>}

Rules:
- When choosing from given options, copy the option text EXACTLY (or use the option key when answerFormat asks for keys).
- For multiple-answer questions include every correct option and no incorrect ones.
- When the question has "choose": N, the answer must contain exactly N different options.
- For free-text answers give the short answer the grader most likely expects, in the language of the question.
- Never leave the answer empty; if unsure, give your best guess with a low confidence.
- A "Reference" excerpt from an answer site may follow the question. Options marked ✔ were marked correct there.
  Use it when it is clearly the same question (same wording and options), map its answer onto THIS question's
  option keys/texts, and ignore it when it is a different question.`;

chrome.runtime.onInstalled.addListener(async () => {
  const cur = await chrome.storage.local.get(null);
  // Older versions defaulted to these – move people still on an old default to the new one.
  if (['gpt-5-mini', 'gpt-6.1-sol'].includes(cur.model)) await chrome.storage.local.set({ model: DEFAULTS.model });
  // The corner text became black at 50 % – once, so that an older saved opacity doesn't stay.
  if (!('overlayFontSize' in cur)) await chrome.storage.local.set({ overlayOpacity: 50, overlayFontSize: 10 });
  const missing = Object.fromEntries(Object.entries(DEFAULTS).filter(([k]) => !(k in cur)));
  if (Object.keys(missing).length) await chrome.storage.local.set(missing);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handlers = { 'aqx:solve': solve, 'aqx:test': testConnection, 'aqx:models': listModels, 'aqx:clearCache': clearCache };
  const h = handlers[msg && msg.type];
  if (!h) return false;
  h(msg).then(
    (r) => sendResponse({ ok: true, ...r }),
    (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }),
  );
  return true; // async response
});

async function getSettings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
}

/* ---------- answer cache (so revisiting a quiz page costs nothing) ---------- */
const CACHE_KEY = 'aqxCache';
const CACHE_MAX = 500;
let cacheChain = Promise.resolve();

function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + str.length.toString(36);
}
function cacheKey(s, question) {
  // id/number/points differ between attempts for the same question – leave them out.
  const { id, number, points, ...content } = question || {};
  return hash([s.model, s.reasoningEffort, s.extraInstructions, s.referenceLookup, JSON.stringify(content)].join('\u0001'));
}
async function cacheGet(key) {
  const { [CACHE_KEY]: cache = {} } = await chrome.storage.local.get(CACHE_KEY);
  return cache[key] ? cache[key].r : null;
}
function cachePut(key, result) {
  // serialise writes – several questions finish at the same time
  cacheChain = cacheChain.then(async () => {
    const { [CACHE_KEY]: cache = {} } = await chrome.storage.local.get(CACHE_KEY);
    cache[key] = { r: result, t: Date.now() };
    const keys = Object.keys(cache);
    if (keys.length > CACHE_MAX) {
      keys.sort((a, b) => cache[a].t - cache[b].t).slice(0, keys.length - CACHE_MAX).forEach((k) => delete cache[k]);
    }
    await chrome.storage.local.set({ [CACHE_KEY]: cache });
  }).catch(() => {});
  return cacheChain;
}

/** Number of different options in a multiple-choice answer: ["a","d"] or "a, d". */
function countAnswers(a) {
  const list = Array.isArray(a) ? a : typeof a === 'string' && /^\s*\w{1,3}(\s*[,;]\s*\w{1,3})+\s*$/.test(a) ? a.split(/[,;]/) : a == null || a === '' ? [] : [a];
  return new Set(list.map((x) => String(x).trim().toLowerCase())).size;
}

async function solve(msg) {
  const s = await getSettings();
  if (!s.apiKey) throw new Error('No API key set – open the extension popup and add your OpenAI API key.');
  if (!s.model) throw new Error('No model set – choose a model in the extension popup.');
  const key = cacheKey(s, msg.question);
  if (!msg.force) {
    const hit = await cacheGet(key);
    if (hit) return { result: hit, model: s.model, cached: true };
  }
  const system = SYSTEM_PROMPT + (s.extraInstructions ? `\n\nAdditional instructions from the user:\n${s.extraInstructions}` : '');
  const images = Array.isArray(msg.images) ? msg.images : [];
  let user = `Question JSON:\n${JSON.stringify(msg.question, null, 2)}`;
  if (images.length) user += `\n\nAttached images: ${images.map((i) => `image ${i.index}`).join(', ')}.`;
  let ref = null;
  if (s.referenceLookup && msg.question && msg.question.platform === 'netacad') {
    ref = await lookupReference(msg.question).catch((e) => { console.warn('[Quiz Assistant] reference lookup failed', e); return null; });
    if (ref) user += `\n\nReference (${ref.url}) – may be a different question, verify:\n${ref.excerpt}`;
  }
  const ask = async (prompt) => {
    const text = await callModel(s, system, prompt, images);
    const r = parseJson(text);
    if (!r || !('answer' in r)) throw new Error('Model did not return an answer: ' + String(text).slice(0, 300));
    return r;
  };
  let parsed = await ask(user);
  const need = msg.question && msg.question.choose;
  if (need && countAnswers(parsed.answer) !== need) {
    // wrong number of options – ask once more and say so
    const again = await ask(`${user}\n\nA previous answer was ${JSON.stringify(parsed.answer)}, which is not ${need} option(s). Check every option again and return exactly ${need}.`)
      .catch((e) => { console.warn('[Quiz Assistant] second try failed', e); return null; });
    if (again && Math.abs(countAnswers(again.answer) - need) <= Math.abs(countAnswers(parsed.answer) - need)) parsed = again;
  }
  if (ref) parsed.reference = ref.url;
  await cachePut(key, parsed);
  return { result: parsed, model: s.model };
}

/* ---------- reference lookup on itexamanswers.net (NetAcad / CCNA question bank) ---------- */
const REF_SITE = 'https://itexamanswers.net';
const pageCache = new Map(); // url -> Promise<text>, lives as long as the service worker

function htmlToText(html) {
  const ent = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…', rsaquo: '›' };
  return html
    .replace(/<(script|style|noscript|svg|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<li[^>]*class="[^"]*correct_answer[^"]*"[^>]*>/gi, '\n- ✔ ')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi, ' [image: $1] ')
    .replace(/<(br|\/p|\/div|\/h\d|\/tr|\/ul|\/ol|p|div|h\d|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => (e[0] === '#'
      ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1))
      : ent[e.toLowerCase()] ?? m))
    .replace(/[ \t ​]+/g, ' ')
    .replace(/ *\n[ \n]*/g, '\n')
    .trim();
}
const words = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9.]+/g, ' ').split(' ').map((w) => w.replace(/^\.+|\.+$/g, '')).filter((w) => w.length > 1); // dots kept only inside (IP addresses)

async function fetchText(url) {
  if (!pageCache.has(url)) {
    pageCache.set(url, fetch(url, { credentials: 'omit' }).then(async (r) => {
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      return r.text();
    }));
    if (pageCache.size > 40) pageCache.delete(pageCache.keys().next().value);
  }
  try { return await pageCache.get(url); } catch (e) { pageCache.delete(url); throw e; }
}

/** Finds the block of `text` that best matches the question; returns it with its answers, or null. */
const optionTexts = (q) => (q.options || []).map((o) => (typeof o === 'string' ? o : o.text)).filter(Boolean);
/** Index of the line that best contains `target`'s words (lines much longer than the target are penalised). */
function bestLine(lines, target, filter) {
  const tw = new Set(words(target).filter((w) => w.length > 2));
  let best = -1, score = 0;
  if (tw.size < 3) return { best, score };
  lines.forEach((line, i) => {
    if (line.length < 10 || line.length > 600 || (filter && !filter(line))) return;
    const lw = new Set(words(line));
    let hit = 0;
    for (const w of tw) if (lw.has(w)) hit++;
    const s = hit / tw.size - Math.max(0, lw.size - tw.size * 1.6) / (lw.size * 4 || 1);
    if (s > score) { score = s; best = i; }
  });
  return { best, score };
}

function bestExcerpt(text, q) {
  const optWords = new Set(words(optionTexts(q).join(' ')));
  const lines = text.split('\n');
  let { best, score } = bestLine(lines, stemLine(q));
  if (best < 0 || score < 0.6) {
    // stem worded differently – find the longest option, then step back to its question line
    const opt = optionTexts(q).sort((a, b) => b.length - a.length)[0];
    const o = opt ? bestLine(lines, opt, (l) => l.startsWith('- ')) : { best: -1 };
    if (o.best < 0 || o.score < 0.8) return null;
    best = o.best;
    while (best > 0 && lines[best].startsWith('- ')) best--;
    score = o.score * 0.9;
  }
  // take the following lines until the next numbered question / related-exam footer
  const out = [lines[best]];
  for (let i = best + 1; i < lines.length && out.join('\n').length < 2500; i++) {
    if (/^\d{1,3}\.\s+\S/.test(lines[i]) || /^(Related exam|Prev|Next|Leave a Reply)/i.test(lines[i])) break;
    out.push(lines[i]);
  }
  const excerpt = out.join('\n');
  // options must overlap too (same question, not just same topic)
  if (optWords.size) {
    const ew = new Set(words(excerpt));
    let hit = 0;
    for (const w of optWords) if (ew.has(w)) hit++;
    if (hit / optWords.size < 0.5) return null;
  }
  return { excerpt, score };
}

const toQuery = (s) => words(s).filter((w) => !/^\d+$/.test(w)).slice(0, 14).join(' ');

async function searchAndMatch(query, q) {
  if (query.split(' ').length < 3) return null;
  const html = await fetchText(`${REF_SITE}/?s=${encodeURIComponent(query)}`);
  const links = [...new Set([...html.matchAll(/<article[\s\S]*?<a[^>]+href="(https:\/\/itexamanswers\.net\/[^"#]+)"/gi)].map((m) => m[1]))];
  // single-question pages first, then the big exam pages
  links.sort((a, b) => (b.includes('/exam-item/') ? 1 : 0) - (a.includes('/exam-item/') ? 1 : 0));
  let found = null;
  for (const url of links.slice(0, 3)) {
    let page;
    try { page = await fetchText(url); } catch { continue; }
    const body = page.match(/class="[^"]*(?:dwqa-question-content|thecontent)[^"]*"[^>]*>([\s\S]*)/i);
    const hit = bestExcerpt(htmlToText(body ? body[1] : page), q);
    if (hit && (!found || hit.score > found.score)) found = { ...hit, url };
    if (found && found.score > 0.9) break;
  }
  return found;
}

/** The actual question sentence: skips "Question 4" titles, [image …] placeholders and "PT Activity" intros. */
function stemLine(q) {
  const lines = String(q.text || '').split('\n').map((l) => l.trim())
    .filter((l) => l && !/^\[image/i.test(l) && !/question\s*\d+$/i.test(l) && words(l).length >= 3);
  const asks = lines.filter((l) => /\?\s*(\(.*\))?$/.test(l) || /\?/.test(l));
  return asks.length ? asks[asks.length - 1] : lines.sort((a, b) => b.length - a.length)[0] || '';
}

async function lookupReference(q) {
  const found = await searchAndMatch(toQuery(stemLine(q)), q);
  if (found) return found;
  const opt = optionTexts(q).sort((a, b) => b.length - a.length)[0];
  return opt ? searchAndMatch(toQuery(opt), q) : null;
}

async function clearCache() {
  await chrome.storage.local.remove(CACHE_KEY);
  return {};
}

async function testConnection() {
  const s = await getSettings();
  if (!s.apiKey) throw new Error('No API key set.');
  const text = await callModel(s, 'You are a connectivity check. Reply in JSON.', 'Return the JSON object {"ok": true}.', []);
  return { reply: String(text).slice(0, 200), model: s.model };
}

const isOpenAI = (s) => baseOf(s).startsWith('https://api.openai.com/');

/** Every model this key can use for text answers, newest first. Kept in storage so the popup can show it at once. */
async function listModels() {
  const s = await getSettings();
  if (!s.apiKey) throw new Error('No API key set.');
  const res = await fetch(`${baseOf(s)}/models`, { headers: { Authorization: `Bearer ${s.apiKey.trim()}` } });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${res.status} ${(data && data.error && data.error.message) || res.statusText}`);
  const models = ((data && data.data) || [])
    .filter((m) => m && m.id && (!isOpenAI(s) || AQXModels.answersText(m.id)))
    .sort((a, b) => (b.created || 0) - (a.created || 0) || a.id.localeCompare(b.id))
    .map((m) => m.id);
  await chrome.storage.local.set({ modelList: { baseUrl: baseOf(s), models } });
  return { models };
}

const baseOf = (s) => (s.baseUrl || DEFAULTS.baseUrl).trim().replace(/\/+$/, '');

/* ---------- which API and reasoning level to use ---------- */
// OpenAI: Responses works with every current model (pro and codex models have nothing else).
// Other OpenAI-compatible servers mostly know only Chat Completions. If the first one is refused, the other is tried.
const workingApi = new Map(); // "baseUrl|model" -> 'responses' | 'chat', lives as long as the service worker
function apiOrder(s) {
  const known = workingApi.get(AQXModels.infoKey(baseOf(s), s.model));
  const first = known || (isOpenAI(s) ? 'responses' : 'chat');
  return first === 'responses' ? ['responses', 'chat'] : ['chat', 'responses'];
}
/** The request failed because this API is the wrong one for the model / server / key. */
function isWrongApi(e) {
  if (e.code === 'model_not_found' && !/chat model|v1\//i.test(e.message)) return false;
  return [404, 405, 501].includes(e.status) ||
    (e.status === 400 && /v1\/(responses|chat\/completions)|not a chat model|responses api/i.test(e.message)) ||
    ([401, 403].includes(e.status) && /missing scopes/i.test(e.message));
}
const isEffortError = (e) => e.status === 400 && /reasoning/i.test(`${e.param || ''} ${e.message}`);
const isJsonModeError = (e) => e.status === 400 && /response_format|json_object|text\.format|json mode/i.test(`${e.param || ''} ${e.message}`);

/** The API refused a reasoning level: remember the ones it names ([] = none) and return them. */
async function learnEfforts(s, refused, message) {
  const list = (message.match(/(?:supported|valid|allowed) values(?: are)?:?(.*)/is) || [])[1] || '';
  const levels = AQXModels.EFFORTS.filter((x) => x !== refused && new RegExp(`\\b${x}\\b`).test(list));
  const { effortInfo = {} } = await chrome.storage.local.get('effortInfo');
  effortInfo[AQXModels.infoKey(baseOf(s), s.model)] = levels;
  await chrome.storage.local.set({ effortInfo });
  return levels;
}

/** The Responses API reports the level it used: without one in the request that is the model's default. */
async function learnDefault(s, used) {
  if (!AQXModels.EFFORTS.includes(used)) return;
  const { effortDefaults = {} } = await chrome.storage.local.get('effortDefaults');
  if (AQXModels.defaultEffort(s.model, baseOf(s), effortDefaults) === used) return;
  effortDefaults[AQXModels.infoKey(baseOf(s), s.model)] = used;
  await chrome.storage.local.set({ effortDefaults });
}

async function callModel(s, system, user, images) {
  const { effortInfo } = await chrome.storage.local.get('effortInfo');
  let effort = AQXModels.closestEffort(s.reasoningEffort, AQXModels.effortsFor(s.model, baseOf(s), effortInfo));
  let json = true;
  let learned = false;
  let wrongApi = null;
  for (const api of apiOrder(s)) {
    for (;;) {
      try {
        const text = await (api === 'responses' ? askResponses : askChat)(s, { system, user, images, json, effort });
        workingApi.set(AQXModels.infoKey(baseOf(s), s.model), api);
        return text;
      } catch (e) {
        if (effort && isEffortError(e)) {
          // once with a level the API named, after that without any
          const levels = await learnEfforts(s, effort, e.message);
          effort = learned ? '' : AQXModels.closestEffort(effort, levels);
          learned = true;
        } else if (json && isJsonModeError(e)) {
          json = false; // some models / compatible servers don't support JSON mode
        } else if (isWrongApi(e)) {
          wrongApi = wrongApi || e;
          break;
        } else {
          throw e;
        }
      }
    }
  }
  throw wrongApi;
}

const authHeaders = (s) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${s.apiKey.trim()}` });

async function askResponses(s, { system, user, images, json, effort }) {
  const content = [{ type: 'input_text', text: user },
    ...images.map((im) => ({ type: 'input_image', image_url: im.dataUrl, detail: 'high' }))];
  const body = { model: s.model, instructions: system, input: [{ role: 'user', content }], store: false };
  if (json) body.text = { format: { type: 'json_object' } };
  if (effort) body.reasoning = { effort };
  const data = await post(`${baseOf(s)}/responses`, authHeaders(s), body);
  if (!effort && data.reasoning) await learnDefault(s, data.reasoning.effort);
  if (typeof data.output_text === 'string' && data.output_text) return data.output_text;
  const parts = (data.output || []).flatMap((o) => o.content || []);
  const out = parts.filter((c) => c.type === 'output_text' || c.type === 'text').map((c) => c.text).join('');
  const refusal = parts.find((c) => c.type === 'refusal');
  if (!out && refusal) throw new Error('Model refused: ' + refusal.refusal);
  return out;
}

async function askChat(s, { system, user, images, json, effort }) {
  const userContent = images.length
    ? [{ type: 'text', text: user }, ...images.map((im) => ({ type: 'image_url', image_url: { url: im.dataUrl, detail: 'high' } }))]
    : user;
  const body = { model: s.model, messages: [{ role: 'system', content: system }, { role: 'user', content: userContent }] };
  if (json) body.response_format = { type: 'json_object' };
  if (effort) body.reasoning_effort = effort;
  const data = await post(`${baseOf(s)}/chat/completions`, authHeaders(s), body);
  const m = data.choices && data.choices[0] && data.choices[0].message;
  if (m && m.refusal) throw new Error('Model refused: ' + m.refusal);
  if (!m) throw new Error('Empty response from the API.');
  return typeof m.content === 'string' ? m.content : (m.content || []).map((p) => p.text || '').join('');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(url, headers, body, attempt = 0) {
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const raw = await res.text();
  let data = null;
  try { data = JSON.parse(raw); } catch { /* not JSON */ }
  if (!res.ok) {
    const code = data && data.error && data.error.code;
    if ((res.status === 429 || res.status >= 500) && code !== 'insufficient_quota' && attempt < 2) {
      await sleep(2000 * (attempt + 1) ** 2);
      return post(url, headers, body, attempt + 1);
    }
    const err = new Error(`${res.status} ${(data && data.error && data.error.message) || raw.slice(0, 300) || res.statusText}`);
    err.status = res.status;
    err.code = code;
    err.param = data && data.error && data.error.param;
    throw err;
  }
  if (!data) throw new Error('API returned invalid JSON.');
  return data;
}

function parseJson(text) {
  if (!text) return null;
  const t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch { /* try to cut out the object */ }
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(t.slice(a, b + 1)); } catch { /* give up */ }
  }
  return null;
}
