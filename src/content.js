/*
 * Quiz Answer Assistant – content script.
 * - extracts questions (extractor.js), asks the background worker for answers
 * - shows a tiny answer list in the bottom-right corner ("1. a, b" / "5-2. text")
 * - optional auto-fill
 */
(() => {
  'use strict';
  if (window.__aqxContentLoaded) return;
  window.__aqxContentLoaded = true;

  const DEFAULTS = {
    apiKey: '', sendImages: true, autoFill: false, autoSolve: true,
    showOverlay: true, overlayHidden: false,
    answerDots: false, answerDotsMoodle: false, // mark the answer on the page: NetAcad / Moodle
    overlayOffset: 10, overlayOpacity: 50,      // corner list: distance from the bottom (% of the window); opacity (%) of list and dots
    overlayFontSize: 10,                        // corner list, px
  };
  // Pages where answering is still possible (not review.php) – auto-solve runs only here.
  // NetAcad (Adapt player) has no separate review page – every page with questions counts.
  const isAnswerPage = () => /\/mod\/quiz\/attempt\.php|\/question\/(bank\/previewquestion\/|preview\.php)/.test(location.pathname) ||
    window.AQX.isNetacadHost() || !!(state.ex && state.ex.page.platform === 'netacad');
  const settings = { ...DEFAULTS };
  const dotsOn = () => !!state.ex && (state.ex.page.platform === 'netacad' ? settings.answerDots : settings.answerDotsMoodle);
  const state = {
    ex: null,                 // last extraction
    results: new Map(),       // id -> { q, ctx, result, model }
    status: new Map(),        // id -> 'loading' | 'done' | 'error'
    errors: new Map(),
    overlay: null,
  };

  /* ---------------- helpers ---------------- */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const N = (s) => String(s ?? '').normalize('NFC').replace(/ /g, ' ').replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.,;:!?]+$/, '');
  const D = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
  const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
  const short = (s, n = 90) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

  function dice(a, b) {
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const m = new Map();
    for (let i = 0; i < a.length - 1; i++) { const g = a.substr(i, 2); m.set(g, (m.get(g) || 0) + 1); }
    let hit = 0;
    for (let i = 0; i < b.length - 1; i++) { const g = b.substr(i, 2); const c = m.get(g); if (c) { hit++; m.set(g, c - 1); } }
    return (2 * hit) / (a.length + b.length - 2);
  }

  /** Index of the candidate that best matches `wanted`, or -1. */
  function bestMatch(cands, wanted) {
    const w = N(wanted);
    if (!w) return -1;
    let i = cands.findIndex((c) => N(c) === w);
    if (i >= 0) return i;
    const wd = D(w);
    i = cands.findIndex((c) => D(N(c)) === wd);
    if (i >= 0) return i;
    let best = -1, score = 0;
    cands.forEach((c, k) => {
      const cd = D(N(c));
      if (!cd) return;
      let s = dice(cd, wd);
      if (cd.length >= 3 && wd.length >= 3 && (cd.includes(wd) || wd.includes(cd))) {
        s = Math.max(s, 0.6 + 0.4 * Math.min(cd.length, wd.length) / Math.max(cd.length, wd.length));
      }
      if (s > score) { score = s; best = k; }
    });
    if (score >= 0.5) return best;
    if (/^\d+$/.test(w) && !cands.some((c) => /^\d+$/.test(N(c)))) {
      const n = +w;
      if (n >= 1 && n <= cands.length) return n - 1;
    }
    return -1;
  }

  function toArr(a) {
    if (Array.isArray(a)) return a;
    if (a == null || a === '') return [];
    if (typeof a === 'string' && /^\s*[a-z0-9]{1,3}\s*([,;]\s*[a-z0-9]{1,3}\s*)+$/i.test(a)) return a.split(/[,;]/).map((s) => s.trim());
    return [a];
  }
  const keyOf = (v) => {
    const s = String(v ?? '').trim().toLowerCase();
    const m = s.match(/^([a-z]|\d{1,2}|[ivx]{1,4})[.)]?(\s|$)/);
    return m ? m[1] : s;
  };
  function findOption(options, v) {
    const k = keyOf(v);
    const byKey = options.find((o) => String(o.key).toLowerCase() === k);
    if (byKey) return byKey;
    const i = bestMatch(options.map((o) => o.text), v);
    return i >= 0 ? options[i] : null;
  }
  function toBool(a) {
    if (typeof a === 'boolean') return a;
    return /^(true|pravda|ano|yes|ja|wahr|vrai|1|správně|spravne|t)$/i.test(String(a).trim());
  }
  function getGap(a, n) {
    if (a == null) return undefined;
    if (Array.isArray(a)) return a[n - 1];
    if (typeof a !== 'object') return n === 1 ? a : undefined;
    for (const k of [String(n), `[[${n}]]`, `gap ${n}`, `gap${n}`, `zone ${n}`, `${n}.`]) if (k in a) return a[k];
    const k = Object.keys(a).find((key) => (key.match(/\d+/) || [])[0] === String(n));
    return k ? a[k] : undefined;
  }
  function orderingIndices(q, a) {
    const texts = q.items.map((it) => it.text);
    return toArr(a).map((v) => {
      if (typeof v === 'number' || /^\s*\d+\s*$/.test(String(v))) return Number(v);
      const i = bestMatch(texts, v);
      return i >= 0 ? i + 1 : NaN;
    }).filter((n) => n >= 1 && n <= q.items.length);
  }
  const fmtVal = (v) => (Array.isArray(v) ? v.join(', ') : v == null ? '?' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const pct = (v) => {
    const n = Number(v);
    if (!isFinite(n)) return '?';
    return (n <= 1 ? Math.round(n * 100) : Math.round(n)) + '%';
  };

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }

  /* ---------------- extraction ---------------- */
  /** Everything the answer depends on (not id/number) – if this changes, the stored answer is for another question. */
  const contentKey = (q) => JSON.stringify([q.type, q.text, q.options, q.stems, q.items, q.gaps, q.dropZones, q.markers]);
  /** A question the player has not finished drawing (no text / no choices yet) must not be sent to the model. */
  const isReady = (q) => !!(q.text && q.text.trim()) &&
    !(q.type === 'multichoice' && !(q.options && q.options.length && q.options.every((o) => o.text))) &&
    !(q.type === 'match' && !(q.stems && q.stems.length));

  function rescan() {
    state.ex = window.AQX.extract();
    state.sig = window.AQX.signature();
    // keep stored answers in step with the page: fresh number/text, or drop them if the question changed
    let dropped = false;
    for (const [id, r] of state.results) {
      const q = findQ(id);
      if (!q) continue;
      if (contentKey(q) === contentKey(r.q)) { r.q = q; continue; }
      if (!isReady(q)) { r.q = { ...r.q, number: q.number }; continue; } // being redrawn – keep the answer for now
      state.results.delete(id); state.status.delete(id); state.errors.delete(id);
      dropped = true;
    }
    renderOverlay();
    if (dropped && settings.autoSolve && settings.apiKey && isAnswerPage()) setTimeout(() => solveAll(true), 0);
    return state.ex;
  }
  const publicJson = () => {
    const j = { page: state.ex.page, questions: state.ex.questions };
    if (state.ex.page.platform === 'netacad') try { j.screen = screenDebug(); } catch (e) { j.screen = String(e); }
    return j;
  };
  const findQ = (id) => state.ex.questions.find((q) => q.id === id);

  /* ---------------- images -> base64 ---------------- */
  function blobToDataUrl(blob) {
    return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
  }
  const RASTER = /^image\/(png|jpeg|webp|gif)$/;
  const MAX_SIDE = 2048;
  /** Draw an already loaded <img> onto a canvas (works for same-origin images and SVGs). */
  function canvasFromImg(el) {
    if (!el || !el.complete || !el.naturalWidth) return null;
    const scale = Math.min(1, MAX_SIDE / Math.max(el.naturalWidth, el.naturalHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.round(el.naturalWidth * scale);
    cv.height = Math.round(el.naturalHeight * scale);
    const g = cv.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, cv.width, cv.height);
    g.drawImage(el, 0, 0, cv.width, cv.height);
    try { return cv.toDataURL('image/png'); } catch { return null; } // tainted (cross-origin)
  }
  /** Fetch the image with the page's cookies and return a base64 data URL (so it need not be public). */
  async function imageToDataUrl(src, el) {
    if (/^data:image\/(png|jpeg|webp|gif)/.test(src)) return src;
    try {
      const r = await fetch(src, { credentials: 'include' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      let blob = await r.blob();
      const bmp = await createImageBitmap(blob); // throws for SVG etc. -> canvas fallback
      const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
      if (scale < 1 || !RASTER.test(blob.type)) {
        const cv = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
        cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
        blob = await cv.convertToBlob({ type: 'image/png' });
      }
      return await blobToDataUrl(blob);
    } catch {
      return canvasFromImg(el);
    }
  }
  async function loadImages(q, ctx) {
    if (!settings.sendImages || !q.images) return [];
    const out = [];
    for (const im of q.images) {
      try {
        const dataUrl = await imageToDataUrl(im.src, ctx.imageEls[im.index - 1]);
        if (dataUrl) out.push({ index: im.index, dataUrl });
      } catch (e) { console.warn('[Quiz Assistant] image failed', im.src, e); }
    }
    return out;
  }
  function modelPayload(q) {
    const p = { ...q };
    if (p.images) p.images = p.images.map(({ index, role, alt }) => ({ index, role, alt }));
    return p;
  }

  /* ---------------- solving ---------------- */
  async function solveOne(id, force = false) {
    const q = findQ(id);
    const ctx = state.ex.contexts.get(id);
    if (!q || !isReady(q) || state.status.get(id) === 'loading') return;
    state.status.set(id, 'loading');
    state.errors.delete(id);
    refresh(id);
    try {
      const images = await loadImages(q, ctx);
      const resp = await chrome.runtime.sendMessage({ type: 'aqx:solve', question: modelPayload(q), images, force });
      if (!resp || !resp.ok) throw new Error((resp && resp.error) || 'No response from the extension background.');
      const now = findQ(id);
      if (now && isReady(now) && contentKey(now) !== contentKey(q)) { // the question changed while we were waiting – ask again
        state.status.delete(id);
        refresh(id);
        return solveOne(id, force);
      }
      state.results.set(id, { q, ctx, result: resp.result, model: resp.model + (resp.cached ? ' (cached)' : '') });
      state.status.set(id, 'done');
      if (q.type === 'ddmarker') drawMarkers(id);
      if (settings.autoFill) fillOne(id);
    } catch (e) {
      state.status.set(id, 'error');
      state.errors.set(id, String(e.message || e));
    }
    refresh(id);
  }

  async function solveAll(onlyNew = false) {
    if (!state.ex) rescan();
    const current = new Set(currentQuestions().map((q) => q.id));
    const ids = state.ex.questions.filter(isReady).map((q) => q.id) // half-drawn ones are picked up on a later scan
      .filter((id) => !onlyNew || (!state.results.has(id) && !state.status.has(id)))
      .sort((a, b) => current.has(b) - current.has(a)); // the question on screen first
    let i = 0;
    const worker = async () => { while (i < ids.length) await solveOne(ids[i++]); };
    await Promise.all(Array.from({ length: Math.min(3, ids.length) }, worker));
  }

  /** Ask again for the question(s) on screen, ignoring the saved answers. Returns how many. */
  const retrying = new Set(); // queued or running – a second click must not ask twice
  function retryCurrent() {
    const ids = currentQuestions().filter((q) => isReady(q) && state.status.get(q.id) !== 'loading' && !retrying.has(q.id)).map((q) => q.id);
    ids.forEach((id) => { retrying.add(id); state.results.delete(id); }); // the old answer disappears until the new one is here
    let i = 0;
    const worker = async () => {
      while (i < ids.length) {
        const id = ids[i++];
        try { await solveOne(id, true); } finally { retrying.delete(id); }
      }
    };
    for (let n = Math.min(3, ids.length); n > 0; n--) worker();
    return ids.length;
  }

  /* ---------------- filling ---------------- */
  function setCheck(input, want) {
    if (!input) return;
    if (input.type === 'radio') { if (want && !input.checked) input.click(); return; }
    if (input.checked !== want) input.click();
  }
  function setText(el, val) {
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(val ?? ''));
    fire(el, 'input'); fire(el, 'change');
    return true;
  }
  function selectByText(sel, val, skipZero) {
    if (!sel || val == null) return false;
    const opts = [...sel.options].filter((o) => o.value !== '' && !(skipZero && o.value === '0'));
    const i = bestMatch(opts.map((o) => o.textContent), Array.isArray(val) ? val[0] : val);
    if (i < 0) return false;
    sel.value = opts[i].value;
    fire(sel, 'input'); fire(sel, 'change');
    return true;
  }
  function fillGap(g, v) {
    if (v == null) return false;
    const els = g.els;
    if (g.kind === 'select') return selectByText(els[0], v);
    if (g.kind === 'text') return setText(els[0], fmtVal(v));
    if (g.kind === 'radio' || g.kind === 'checkbox') {
      const labels = els.map((e) => window.AQX.toText(e.closest('label') || e.parentElement));
      const wanted = new Set(toArr(v).map((x) => bestMatch(labels, x)).filter((i) => i >= 0));
      if (!wanted.size) return false;
      els.forEach((e, i) => setCheck(e, wanted.has(i)));
      return true;
    }
    return false;
  }

  /* ---- NetAcad (Adapt / Lit) controls: click like a user, check the state a moment later ---- */
  function adaptSet(o, want, multiple) {
    if (!want && !multiple) return;
    if (window.AQX.adaptSelected(o) === want) return;
    (o.input || o.label || o.item).click();
    setTimeout(() => { if (window.AQX.adaptSelected(o) !== want) (o.item || o.label).click(); }, 150);
  }
  function adaptDropdown(d, v, k) {
    if (v == null) return false;
    if (d.select) return selectByText(d.select, v);
    const i = bestMatch(d.texts || d.items.map((o) => window.AQX.toText(o)), Array.isArray(v) ? v[0] : v);
    if (i < 0) return false;
    const item = d.items[i];
    const target = item.querySelector('.dropdown__item-inner') || item; // its click bubbles up to the <li> too
    // one dropdown after the other, so opening the next one doesn't close the previous mid-selection
    setTimeout(() => {
      if (d.btn && !(item.getAttribute('aria-selected') === 'true')) d.btn.click();
      setTimeout(() => { if (item.getAttribute('aria-selected') !== 'true') target.click(); }, 80);
    }, k * 250);
    return true;
  }

  /** Writes the answer into the form. Returns { filled, total, note }. */
  function fillOne(id) {
    const r = state.results.get(id);
    if (!r) return { filled: 0, total: 0 };
    const { q, result } = r;
    // SPA frameworks re-render – prefer the freshest DOM references.
    const ctx = (state.ex && state.ex.contexts.get(id)) || r.ctx;
    const a = result.answer;
    let filled = 0, total = 1, note = '';
    if (ctx.adapt && q.type === 'multichoice') {
      const chosen = new Set(toArr(a).map((v) => findOption(ctx.options, v)).filter(Boolean));
      if (chosen.size) { ctx.options.forEach((o) => adaptSet(o, chosen.has(o), q.multiple)); filled = 1; }
    } else if (ctx.adapt && q.type === 'match') {
      total = ctx.dropdowns.length;
      ctx.dropdowns.forEach((d, i) => { if (adaptDropdown(d, getGap(a, i + 1), i)) filled++; });
    } else if (ctx.adapt && q.type === 'freeform') {
      total = 0;
      note = 'This NetAcad question type has to be answered by hand (see answer).';
    } else switch (q.type) {
      case 'multichoice': {
        const chosen = new Set(toArr(a).map((v) => findOption(ctx.options, v)).filter(Boolean));
        if (chosen.size) {
          ctx.options.forEach((o) => setCheck(o.input, chosen.has(o)));
          filled = 1;
        }
        break;
      }
      case 'truefalse':
        setCheck(toBool(a) ? ctx.trueInput : ctx.falseInput, true);
        filled = 1;
        break;
      case 'shortanswer':
      case 'numerical':
        filled = setText(ctx.input, fmtVal(a)) ? 1 : 0;
        break;
      case 'essay': {
        const text = fmtVal(a);
        if (ctx.textarea) { setText(ctx.textarea, text); filled = 1; }
        if (ctx.editable) { ctx.editable.innerText = text; fire(ctx.editable, 'input'); filled = 1; }
        try {
          const body = ctx.iframe && ctx.iframe.contentDocument && ctx.iframe.contentDocument.body;
          if (body) { body.innerText = text; filled = 1; }
        } catch { /* cross-origin editor */ }
        break;
      }
      case 'ordering': {
        const idx = orderingIndices(q, a);
        if (idx.length && ctx.list) {
          const order = [...new Set(idx)].map((n) => ctx.items[n - 1]);
          ctx.items.forEach((it) => { if (!order.includes(it)) order.push(it); });
          order.forEach((it) => ctx.list.appendChild(it.li));
          if (ctx.hidden) { ctx.hidden.value = order.map((it) => it.token).join(','); fire(ctx.hidden, 'change'); }
          filled = 1;
        }
        break;
      }
      case 'match':
        total = ctx.selects.length;
        ctx.selects.forEach((s, i) => { if (selectByText(s, getGap(a, i + 1), true)) filled++; });
        break;
      case 'gapselect':
      case 'cloze':
      case 'other':
        total = ctx.gaps.length;
        ctx.gaps.forEach((g) => { if (fillGap(g, getGap(a, g.gap))) filled++; });
        break;
      case 'ddmarker':
        filled = drawMarkers(id) ? 1 : 0;
        note = 'Marker shown on the image – drag the real marker there.';
        break;
      default:
        total = 0;
        note = 'Drag & drop has to be done by hand (see answer).';
    }
    return { filled, total, note };
  }
  function fillAll() {
    if (state.ex && state.ex.page.platform === 'netacad') rescan(); // DOM may have been re-rendered
    let f = 0;
    for (const id of state.results.keys()) f += fillOne(id).filled;
    return f;
  }

  /* ---------------- ddmarker hint markers ---------------- */
  const normCoord = (v, nat) => (v <= 1 ? v : v <= 100 ? v / 100 : nat ? v / nat : 0);
  function drawMarkers(id) {
    const r = state.results.get(id);
    const bg = r && r.ctx.bg;
    if (!bg || !bg.parentElement) return 0;
    const parent = bg.parentElement;
    parent.querySelectorAll(':scope > .aqx-marker').forEach((m) => m.remove());
    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
    const pr = parent.getBoundingClientRect();
    const br = bg.getBoundingClientRect();
    let n = 0;
    for (const p of toArr(r.result.answer)) {
      const x = normCoord(Number(p && p.x), bg.naturalWidth);
      const y = normCoord(Number(p && p.y), bg.naturalHeight);
      if (!isFinite(x) || !isFinite(y)) continue;
      const m = document.createElement('div');
      m.className = 'aqx-marker';
      m.style.left = `${br.left - pr.left + x * br.width}px`;
      m.style.top = `${br.top - pr.top + y * br.height}px`;
      parent.appendChild(m);
      n++;
    }
    return n;
  }
  let resizeT;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { for (const [id, r] of state.results) if (r.q.type === 'ddmarker') drawMarkers(id); }, 150);
  });

  /* ---------------- answer summaries ---------------- */
  /** Compact lines for the corner overlay: [["1", "a, b"], ["5-1", "text"], ...] */
  function summaryLines(q, a) {
    const n = q.number;
    try {
      switch (q.type) {
        case 'multichoice': {
          const keys = toArr(a).map((v) => { const o = findOption(q.options, v); return o ? o.key : String(v); });
          return [[n, keys.join(', ')]];
        }
        case 'truefalse': {
          const v = toBool(a);
          const o = q.options.find((x) => x.value === v);
          return [[n, o ? o.label : String(v)]];
        }
        case 'ordering':
          return [[n, orderingIndices(q, a).map((i) => short(q.items[i - 1].text, 40)).join(' > ')]];
        case 'match':
          return q.stems.map((s, i) => [`${n}-${i + 1}`, fmtVal(getGap(a, i + 1))]);
        case 'gapselect': case 'ddwtos': case 'cloze': case 'other':
          if (q.gaps.length === 1) return [[n, fmtVal(getGap(a, 1))]];
          return q.gaps.map((g) => [`${n}-${g.gap}`, fmtVal(getGap(a, g.gap))]);
        case 'ddimageortext':
          return q.dropZones.map((z) => [`${n}-${z.zone}`, fmtVal(getGap(a, z.zone))]);
        case 'ddmarker':
          return toArr(a).map((p, i, arr) => [arr.length > 1 ? `${n}-${i + 1}` : n, `x ${pct(p && p.x)}, y ${pct(p && p.y)} (marked)`]);
        case 'essay':
          return [[n, short(fmtVal(a), 80)]];
        default:
          return [[n, fmtVal(a)]];
      }
    } catch {
      return [[n, short(JSON.stringify(a), 80)]];
    }
  }

  function detailHtml(q, a) {
    const lines = summaryLines(q, a);
    let html = lines.map(([k, v]) => `<div><b>${esc(k)}.</b> ${esc(v)}</div>`).join('');
    if (q.type === 'multichoice') {
      html = toArr(a).map((v) => { const o = findOption(q.options, v); return `<div><b>${esc(o ? o.key : v)}.</b> ${esc(o ? o.text : '')}</div>`; }).join('');
    } else if (q.type === 'ordering') {
      html = '<ol>' + orderingIndices(q, a).map((i) => `<li>${esc(q.items[i - 1].text)}</li>`).join('') + '</ol>';
    } else if (q.type === 'essay') {
      html = `<div class="pre">${esc(fmtVal(a))}</div>`;
    }
    return html;
  }

  /* ---------------- answer dots (optional, instead of the corner list) ----------------
   * A tiny grey dot after the correct option, the answer as a faint placeholder in text fields, the
   * correct position next to ordering items. Everything placed is recorded so it can be removed again. */
  const placed = []; // { el, undo, check? }
  const DOT_COLOR = '#515151'; // a light grey at the default 50 % opacity
  const alpha = () => Math.min(100, Math.max(0, Number(settings.overlayOpacity))) / 100;
  function clearDots() {
    while (placed.length) { const p = placed.pop(); try { p.undo(); } catch { /* element gone */ } }
  }
  /** Puts `s` right behind the last visible text / picture in el. Moodle nests an answer in several block
   *  elements, so something appended to the outer one would end up on a new line or at the far right. */
  function insertAtTextEnd(el, s) {
    const media = 'img, svg, canvas, video, math, mjx-container';
    const empty = (n) => n.nodeType === 8 || (n.nodeType === 3 && !n.data.trim()) ||
      (n.nodeType === 1 && (n.matches('script, style, .aqx-dot') || (!n.textContent.trim() && !n.matches(media) && !n.querySelector(media))));
    for (;;) {
      let n = el.lastChild;
      while (n && empty(n)) n = n.previousSibling;
      if (n && n.nodeType === 1 && n.matches('div, p, pre, span, label, font, b, strong, i, em, u, code, h1, h2, h3, h4, h5, h6') &&
        !n.matches('[class*=mathjax i], .sr-only, .accesshide')) { el = n; continue; }
      if (n) n.after(s); else el.append(s);
      return;
    }
  }
  /** Appends a tiny label such as "2" (ordering) or "A" (NetAcad category) at the end of el. */
  function addDot(el, label, px = 9, atText = false) {
    if (!el) return false;
    const s = document.createElement('span');
    s.className = 'aqx-dot';
    s.setAttribute('aria-hidden', 'true');
    s.style.cssText = `display:inline-block;margin-left:${px < 9 ? 3 : 5}px;font:${px}px/1 Tahoma,Verdana,sans-serif;color:${DOT_COLOR};opacity:${alpha()};vertical-align:middle;pointer-events:none;`;
    s.textContent = label;
    if (atText) insertAtTextEnd(el, s); else el.appendChild(s);
    placed.push({ el: s, undo: () => s.remove() });
    return true;
  }
  /** Tints the first occurrence of `letter` (any case) in el's own text a bit grayer – the character is
   *  wrapped in a span, the text itself stays exactly the same. false if the letter isn't in the text. */
  function markLetter(el, letter) {
    if (!el || !/^[a-z]$/i.test(letter || '')) return false;
    const want = letter.toLowerCase();
    const skip = '.aqx-dot, .aqx-ch, .sr-only, .aria-label, .screenReader-position-text, [aria-hidden=true]';
    const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement && n.parentElement.closest(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      const i = n.data.toLowerCase().indexOf(want);
      if (i < 0) continue;
      const ch = n.splitText(i);
      ch.splitText(1);
      const s = document.createElement('span');
      s.className = 'aqx-ch';
      s.style.cssText = 'color:color-mix(in srgb, currentColor 60%, #8c8c8c);';
      ch.replaceWith(s);
      s.appendChild(ch);
      placed.push({ el: s, undo: () => unwrapChar(s) });
      return true;
    }
    return false;
  }
  /** Puts the character back as plain text and re-joins the split text node. */
  function unwrapChar(s) {
    const p = s.parentNode;
    if (!p) return;
    s.replaceWith(...s.childNodes);
    p.normalize();
  }
  /** Native <select>: the correct <option> shows "•" in the opened list. Uses the label attribute,
   *  so the option's text (what the extension reads and matches) stays unchanged. */
  function dotSelect(sel, v, skipZero) {
    if (!sel || v == null) return false;
    const opts = [...sel.options].filter((o) => o.value !== '' && !(skipZero && o.value === '0'));
    const i = bestMatch(opts.map((o) => o.textContent), Array.isArray(v) ? v[0] : v);
    if (i < 0) return false;
    const o = opts[i];
    const orig = o.getAttribute('label');
    const want = o.textContent.replace(/\s+/g, ' ').trim() + ' •';
    o.setAttribute('label', want);
    placed.push({ el: o, undo: () => (orig == null ? o.removeAttribute('label') : o.setAttribute('label', orig)), check: () => o.getAttribute('label') === want });
    return true;
  }
  /** Text field: the answer as faint placeholder text (only visible while the field is empty). */
  function hintInput(inp, text) {
    if (!inp || inp.type === 'range' || !inp.getClientRects().length) return false;
    const orig = inp.getAttribute('placeholder');
    const want = String(text ?? '');
    if (!want) return false;
    inp.setAttribute('placeholder', want);
    placed.push({ el: inp, undo: () => (orig == null ? inp.removeAttribute('placeholder') : inp.setAttribute('placeholder', orig)), check: () => inp.getAttribute('placeholder') === want });
    return true;
  }
  function dotChoices(els, v) {
    const labels = els.map((e) => window.AQX.toText(e.closest('label') || e.parentElement));
    const want = [...new Set(toArr(v).map((x) => bestMatch(labels, x)).filter((i) => i >= 0))];
    return want.length > 0 && want.every((i) => markChoice(els[i]));
  }
  function dotGap(g, v) {
    if (v == null) return false;
    if (g.kind === 'select') return dotSelect(g.els[0], v);
    if (g.kind === 'text') return hintInput(g.els[0], fmtVal(v));
    if (g.kind === 'radio' || g.kind === 'checkbox') return dotChoices(g.els, v);
    return false;
  }
  function dotDropdown(d, v) {
    if (v == null) return false;
    if (d.select) return dotSelect(d.select, v);
    const txt = (el) => window.AQX.toText(el.querySelector('.category-item-text') || el);
    const j = bestMatch(d.texts || d.items.map(txt), Array.isArray(v) ? v[0] : v);
    if (j < 0) return false;
    const item = d.items[j];
    if (d.btn && d.btn.classList.contains('objectMatching-category-item')) {
      // shared option list: a plain dot can't say which category. Gray the category's letter where it first
      // appears in the option's text; if the text has no such letter, a very small letter after the option.
      const l = d.btn.querySelector('.category-item-number');
      const letter = (l && l.textContent.trim()) || '';
      return markLetter(item.querySelector('.category-item-text') || item, letter) ||
        addDot(item.querySelector('.objectMatching-option-item-inner') || item, letter || '•', 6);
    }
    return addCornerDot(item);
  }
  /** 2px dot in the top-left corner of an answer's box, against its border. Absolutely positioned,
   *  so nothing on the page moves; the box gets position:relative only if it had none. */
  function addCornerDot(box) {
    if (!box) return false;
    const origPos = box.style.position;
    if (getComputedStyle(box).position === 'static') box.style.position = 'relative';
    const s = document.createElement('span');
    s.className = 'aqx-dot';
    s.setAttribute('aria-hidden', 'true');
    s.style.cssText = `position:absolute;top:1px;left:1px;width:2px;height:2px;margin:0;padding:0;border-radius:50%;background:${DOT_COLOR};opacity:${alpha()};pointer-events:none;z-index:1;`;
    box.appendChild(s);
    placed.push({ el: s, undo: () => { s.remove(); box.style.position = origPos; } });
    return true;
  }

  /** Moodle answer (radio / checkbox): a small dot right behind the answer's text. */
  function markChoice(inp) {
    const el = inp && window.AQX.labelFor(inp);
    if (!el) return false;
    const s = document.createElement('span');
    s.className = 'aqx-dot';
    s.setAttribute('aria-hidden', 'true');
    s.style.cssText = `display:inline-block;width:5px;height:5px;margin:0 0 0 6px;padding:0;border-radius:50%;background:currentColor;opacity:${alpha()};vertical-align:middle;pointer-events:none;`;
    insertAtTextEnd(el, s);
    placed.push({ el: s, undo: () => s.remove() });
    return true;
  }

  /** Marks the answer of one question on the page. false = could not (the corner list shows it instead). */
  function placeDots(id, r) {
    const q = findQ(id) || r.q;
    const ctx = (state.ex && state.ex.contexts.get(id)) || r.ctx;
    const a = r.result.answer;
    const all = (arr, fn) => arr.length > 0 && arr.map(fn).every(Boolean);
    switch (q.type) {
      case 'multichoice': {
        const want = [...new Set(toArr(a).map((v) => findOption(ctx.options, v)).filter(Boolean))];
        return all(want, (o) => (ctx.adapt ? addCornerDot(o.item || o.label) : markChoice(o.input)));
      }
      case 'truefalse': {
        const inp = toBool(a) ? ctx.trueInput : ctx.falseInput;
        return markChoice(inp);
      }
      case 'shortanswer': case 'numerical': case 'essay':
        return hintInput(ctx.input || ctx.textarea, fmtVal(a));
      case 'ordering':
        return all(orderingIndices(q, a), (i, pos) => {
          const it = ctx.items[i - 1];
          return !!it && addDot(it.li.querySelector('[data-itemcontent]') || it.li, String(pos + 1), 9, true);
        });
      case 'match':
        return ctx.adapt ? all(ctx.dropdowns, (d, i) => dotDropdown(d, getGap(a, i + 1)))
          : all(ctx.selects, (s, i) => dotSelect(s, getGap(a, i + 1), true));
      case 'gapselect': case 'cloze': case 'other':
        return all(ctx.gaps, (g) => dotGap(g, getGap(a, g.gap)));
      case 'ddmarker':
        return drawMarkers(id) > 0;
      default:
        return false; // drag & drop into text / onto image, NetAcad freeform
    }
  }
  /** Re-place everything; returns the ids that could not be marked on the page. */
  function renderDots() {
    clearDots();
    // a player redraw can copy an old dot along with the question – remove anything we no longer track
    if (state.ex) for (const c of state.ex.contexts.values()) {
      if (!c.root || !c.root.isConnected) continue;
      (c.adapt ? window.AQX.deepAll(c.root, '.aqx-dot') : [...c.root.querySelectorAll('.aqx-dot')]).forEach((d) => d.remove());
      (c.adapt ? window.AQX.deepAll(c.root, '.aqx-ch') : [...c.root.querySelectorAll('.aqx-ch')]).forEach(unwrapChar);
    }
    const missed = new Set();
    if (!dotsOn() || settings.overlayHidden) return missed;
    for (const [id, r] of state.results) {
      if (!findQ(id)) continue;
      let ok = false;
      try { ok = placeDots(id, r); } catch { ok = false; }
      if (!ok) missed.add(id);
    }
    return missed;
  }
  /** The player re-rendered something and took a dot with it? */
  const dotsLost = () => placed.some((p) => !p.el.isConnected || (p.check && !p.check()));

  /* ---------------- corner overlay ---------------- */
  /** Hide/show the corner answers; remembered across pages. */
  function setOverlayHidden(hidden) {
    settings.overlayHidden = hidden;
    try { chrome.storage.local.set({ overlayHidden: hidden }); } catch { /* not critical */ }
    renderOverlay();
  }

  /* NetAcad keeps the whole exam in the page: one <block-view> per question, only the open one has tabindex="0". */
  function blockOf(el) {
    for (let n = el; n; n = n.parentNode || n.host) if (n.tagName === 'BLOCK-VIEW') return n;
    return null;
  }
  /** Area of the element that is inside this frame's viewport (the exam is a sideways carousel). */
  function visibleArea(el) {
    const r = el.getBoundingClientRect();
    const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
    const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
    return w > 0 && h > 0 ? w * h : 0;
  }
  /** Hidden by the player (visibility / opacity / aria-hidden / inert) somewhere between the question and its block. */
  function hiddenByPlayer(root, block) {
    try {
      if (getComputedStyle(root).visibility === 'hidden') return true;
      for (let n = root, i = 0; n && i < 60; n = n.parentNode, i++) {
        if (n.nodeType === 11) n = n.host; // step out of a shadow root
        if (!n || n.nodeType !== 1) break;
        if (n.hasAttribute('inert') || n.getAttribute('aria-hidden') === 'true') return true;
        if (+getComputedStyle(n).opacity === 0) return true;
        if (n === block) break;
      }
    } catch { /* ignore */ }
    return false;
  }
  /** The element that has keyboard focus, looking into shadow roots. */
  function deepActive() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }
  const composedContains = (outer, el) => { for (let n = el; n; n = n.parentNode || n.host) if (n === outer) return true; return false; };

  /* The exam's question bar ("Q1 Q2 … Submit Page"): the open one is .block-button.active-block and its
     data-block-id equals the modelid of that question's <block-view>. */
  let navEl = null, navSearched = 0;
  function localNavButton() {
    if (!navEl || !navEl.isConnected) {
      navEl = null;
      if (Date.now() - navSearched < 2000) return null; // the deep search is not free – retry at most every 2 s
      navSearched = Date.now();
      const b = window.AQX.deepAll(document.documentElement, '.block-button[data-block-id]')[0];
      navEl = b ? b.parentNode : null;
      if (!navEl) return null;
    }
    return navEl.querySelector('.block-button.active-block, .block-button[aria-label^="selected" i]');
  }
  // The bar may live in another frame than the questions: whoever has it tells every frame of the tab.
  let remoteNav = null; // { id, text, cls, t }
  window.addEventListener('message', (e) => {
    const d = e.data && e.data.aqxActiveBlock;
    if (d && typeof d.id === 'string') remoteNav = { ...d, t: Date.now() };
  });
  let lastBroadcast = '', lastBroadcastT = 0;
  function broadcastNav(btn) {
    const d = { id: btn.getAttribute('data-block-id') || '', text: btn.textContent.trim(), cls: btn.className };
    const key = d.id + d.text;
    if (key === lastBroadcast && Date.now() - lastBroadcastT < 2000) return; // on change, else every 2 s
    lastBroadcast = key;
    lastBroadcastT = Date.now();
    const frames = [];
    const walk = (w) => { try { frames.push(w); for (let i = 0; i < w.frames.length; i++) walk(w.frames[i]); } catch { /* cross-origin */ } };
    try { walk(window.top); } catch { /* ignore */ }
    for (const w of frames) { if (w !== window) try { w.postMessage({ aqxActiveBlock: d }, '*'); } catch { /* ignore */ } }
  }
  /** { id, text, cls, source } of the open question's bar button, from this frame or another one. */
  function activeNav() {
    const b = localNavButton();
    if (b) { broadcastNav(b); return { id: b.getAttribute('data-block-id') || '', text: b.textContent.trim(), cls: b.className, source: 'this frame' }; }
    if (remoteNav && Date.now() - remoteNav.t < 5000) return { ...remoteNav, source: 'other frame' };
    return null;
  }

  const lastPick = { how: '', nav: null };
  /** What the open-question detection sees – included in Copy JSON so problems on the real page can be reported. */
  function screenDebug() {
    const qs = state.ex ? state.ex.questions : [];
    const shown = currentQuestions().map((q) => q.number);
    return {
      extension: chrome.runtime.getManifest ? chrome.runtime.getManifest().version : '?',
      frame: location.href.slice(0, 120), topFrame: window === window.top,
      pickedBy: lastPick.how, questionBar: lastPick.nav, shown,
      questions: qs.map((q) => {
        const c = state.ex.contexts.get(q.id);
        if (!c || !c.adapt) return { n: q.number };
        const b = blockOf(c.root);
        return {
          n: q.number, id: q.id.slice(0, 8), connected: c.root.isConnected,
          block: b ? (b.getAttribute('modelid') || '(no modelid)').slice(0, 8) + ' tabindex=' + b.getAttribute('tabindex') : null,
          onScreenPx: Math.round(visibleArea(b || c.root)), hidden: hiddenByPlayer(c.root, b),
        };
      }),
    };
  }

  /** Questions the user can see right now (all of them if that can't be told). */
  function currentQuestions() {
    const qs = state.ex ? state.ex.questions : [];
    const adapt = qs.filter((q) => { const c = state.ex.contexts.get(q.id); return c && c.adapt && c.root.isConnected; });
    if (!adapt.length) return qs;
    const nav = activeNav();
    lastPick.nav = nav;
    if (nav) {
      let hit = adapt.filter((q) => { const b = blockOf(state.ex.contexts.get(q.id).root); return b && b.getAttribute('modelid') === nav.id; });
      lastPick.how = 'question bar → modelid';
      if (!hit.length) { // no modelid to compare – fall back to the number on the button ("Q9")
        const n = (nav.text.match(/\d+/) || [])[0];
        hit = n ? adapt.filter((q) => q.number === n) : [];
        lastPick.how = 'question bar → number';
      }
      if (hit.length) return hit;
      if (/submit|review/i.test(nav.text + nav.cls)) { lastPick.how = 'submit page'; return []; }
    }
    lastPick.how = 'screen position';
    // NetAcad leaves tabindex="0" on every block already visited, so it can't tell the open one – use the screen.
    // The open question's block fills the view; the others sit off-screen in the sideways strip.
    const info = adapt.map((q) => {
      const root = state.ex.contexts.get(q.id).root;
      const block = blockOf(root);
      const area = hiddenByPlayer(root, block) ? 0 : Math.min(visibleArea(block || root), visibleArea(root) || Infinity);
      return { q, root, block, area };
    });
    const max = Math.max(...info.map((x) => x.area));
    if (max <= 0) return qs;
    let on = info.filter((x) => x.area >= max * 0.5);
    if (on.length > 1) {
      // several look visible (blocks stacked on top of each other?) – the one holding the focus wins
      const act = deepActive();
      const focused = act && on.filter((x) => composedContains(x.block || x.root, act));
      if (focused && focused.length) on = focused;
    }
    const keep = new Set(on.map((x) => x.q));
    return qs.filter((q) => keep.has(q) || !adapt.includes(q));
  }
  /* ---- ✓ marks: is the answer currently selected on the page? (one boolean per overlay line) ---- */
  const same = (x, y) => { const a = D(N(x)), b = D(N(y)); return a !== '' && a === b; };
  function selectOk(sel, v) {
    if (!sel || v == null) return false;
    const opts = [...sel.options];
    const i = bestMatch(opts.map((o) => o.textContent), Array.isArray(v) ? v[0] : v);
    return i >= 0 && opts[i].selected && opts[i].value !== '';
  }
  function checkedSetOk(els, labels, v) {
    const want = new Set(toArr(v).map((x) => bestMatch(labels, x)).filter((i) => i >= 0));
    return want.size > 0 && els.every((e, i) => e.checked === want.has(i));
  }
  function gapOk(g, v) {
    if (v == null) return false;
    if (g.kind === 'select') return selectOk(g.els[0], v);
    if (g.kind === 'text') return same(g.els[0].value, fmtVal(v));
    if (g.kind === 'radio' || g.kind === 'checkbox') {
      return checkedSetOk(g.els, g.els.map((e) => window.AQX.toText(e.closest('label') || e.parentElement)), v);
    }
    return false;
  }
  function dropdownOk(d, v) {
    if (v == null) return false;
    if (d.select) return selectOk(d.select, v);
    const txt = (el) => window.AQX.toText(el.querySelector('.category-item-text') || el);
    const j = bestMatch(d.texts || d.items.map(txt), Array.isArray(v) ? v[0] : v);
    if (j < 0) return false;
    const item = d.items[j];
    if (d.btn && d.btn.classList.contains('objectMatching-category-item')) {
      // a joined option shows the category's letter / colour in its number badge
      const cn = d.btn.querySelector('.category-item-number');
      const on = item.querySelector('.category-item-number');
      if (!cn || !on) return false;
      if (same(on.textContent, cn.textContent)) return true;
      const cc = cn.style.backgroundColor;
      return !!cc && on.style.backgroundColor === cc;
    }
    if (item.hasAttribute('aria-selected')) return item.getAttribute('aria-selected') === 'true';
    if (item.classList.contains('is-selected') || item.classList.contains('selected')) return true;
    if (d.current) return same(d.current.textContent, d.texts ? d.texts[j] : txt(item));
    return !!d.btn && D(N(d.btn.textContent)).includes(D(N(txt(item))));
  }
  function chosenMarks(q, a) {
    const ctx = state.ex && state.ex.contexts.get(q.id);
    if (!ctx) return [];
    try {
      switch (q.type) {
        case 'multichoice': {
          const want = new Set(toArr(a).map((v) => findOption(ctx.options, v)).filter(Boolean));
          const sel = ctx.options.filter((o) => (ctx.adapt ? window.AQX.adaptSelected(o) : o.input && o.input.checked));
          return [want.size > 0 && sel.length === want.size && sel.every((o) => want.has(o))];
        }
        case 'truefalse': {
          const inp = toBool(a) ? ctx.trueInput : ctx.falseInput;
          return [!!(inp && inp.checked)];
        }
        case 'shortanswer':
        case 'numerical':
          return [!!ctx.input && same(ctx.input.value, fmtVal(a))];
        case 'ordering': {
          const idx = orderingIndices(q, a);
          const now = ctx.list ? [...ctx.list.children].filter((li) => li.tagName === 'LI') : [];
          return [idx.length === ctx.items.length && idx.every((n, k) => now[k] === ctx.items[n - 1].li)];
        }
        case 'match':
          return ctx.adapt ? ctx.dropdowns.map((d, i) => dropdownOk(d, getGap(a, i + 1)))
            : ctx.selects.map((s, i) => selectOk(s, getGap(a, i + 1)));
        case 'gapselect':
        case 'cloze':
        case 'other':
          return ctx.gaps.map((g) => gapOk(g, getGap(a, g.gap)));
        default:
          return [];
      }
    } catch { return []; }
  }

  let lastCurrent = '';
  function overlayKey() {
    return currentQuestions().map((q) => {
      const r = state.results.get(q.id);
      return q.id + (r ? ':' + chosenMarks(r.q, r.result.answer).map(Number).join('') : '');
    }).join('|');
  }
  /** Re-render the corner list when the visible question or what is selected on it changes. */
  function checkCurrent() {
    if (!state.ex) return;
    activeNav(); // also shares the bar with the other frames when this frame has it (even without questions)
    // The player redraws a question when you open it: same id, new DOM – our references would point at the removed copy.
    for (const c of state.ex.contexts.values()) {
      if (c.adapt && !c.root.isConnected) { rescan(); break; }
    }
    const key = overlayKey();
    if (key !== lastCurrent || (dotsOn() && dotsLost())) { lastCurrent = key; renderOverlay(); }
  }
  let markT = 0;
  const scheduleMarks = () => { clearTimeout(markT); markT = setTimeout(checkCurrent, 60); };
  ['change', 'input', 'click'].forEach((t) => document.addEventListener(t, scheduleMarks, true));

  /** While a slider is dragged and the corner is empty (dots mode, hidden list), a sample line shows its effect. */
  let previewUntil = 0, previewT = 0;
  function previewOverlay() {
    previewUntil = Date.now() + 1500;
    clearTimeout(previewT);
    previewT = setTimeout(renderOverlay, 1550);
  }

  function renderOverlay() {
    const missed = renderDots(); // dots mode: questions that could not be marked on the page
    const preview = Date.now() < previewUntil && !!state.ex && state.ex.questions.length > 0;
    if (!settings.showOverlay && !preview) { if (state.overlay) state.overlay.host.style.display = 'none'; return; }
    if (!state.overlay) {
      const host = document.createElement('div');
      host.id = 'aqx-overlay-host';
      const sr = host.attachShadow({ mode: 'open' });
      sr.innerHTML = `<style>
        :host { all: initial; position: fixed; right: 8px; z-index: 2147483645; pointer-events: none; }
        .list { font: 10px/1.3 Tahoma, Verdana, "Segoe UI", sans-serif; color: #000;
                text-align: right; max-height: 70vh; max-width: 42vw; overflow: hidden; white-space: nowrap;
                -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }
        .l { overflow: hidden; text-overflow: ellipsis; }
        .err { color: #b00020; }
        :host(.on-dark) .list { color: #fff; }
        :host(.on-dark) .err { color: #ff9a9a; }
      </style><div class="list"></div>`;
      document.documentElement.appendChild(host);
      // Pick the colour from the page's real background (Moodle stays white even in OS dark mode).
      const bg = getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g);
      if (bg && (bg[3] === undefined || +bg[3] > 0.5) && (0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2]) < 110) host.classList.add('on-dark');
      state.overlay = { host, list: sr.querySelector('.list') };
    }
    const offset = Math.min(90, Math.max(0, Number(settings.overlayOffset) || 0));
    state.overlay.host.style.bottom = `calc(${offset}vh + 6px)`;
    state.overlay.host.style.opacity = alpha();
    state.overlay.list.style.fontSize = `${Math.min(40, Math.max(6, Number(settings.overlayFontSize) || 10))}px`;
    state.overlay.list.style.maxHeight = `min(70vh, calc(${100 - offset}vh - 12px))`; // never past the top edge
    const lines = [];
    for (const q of currentQuestions()) {
      const st = state.status.get(q.id);
      const r = state.results.get(q.id);
      // dots mode: the corner only keeps errors and answers that have no place on the page (drag & drop)
      if (dotsOn() && st !== 'error' && !(r && missed.has(q.id))) continue;
      if (st === 'loading') lines.push(`<div class="l">${esc(q.number)}. …</div>`);
      else if (st === 'error') lines.push(`<div class="l err" title="${esc(state.errors.get(q.id))}">${esc(q.number)}. error</div>`);
      else if (r) {
        const marks = chosenMarks(r.q, r.result.answer);
        summaryLines(r.q, r.result.answer).forEach(([k, v], i) => {
          lines.push(`<div class="l">${esc(k)}. ${esc(short(v, 120))}${marks[i] ? ' ✓' : ''}</div>`);
        });
      }
    }
    const visible = lines.length > 0 && settings.showOverlay && !settings.overlayHidden;
    state.overlay.list.innerHTML = !visible && preview ? '<div class="l">Answers appear here</div>' : lines.join('');
    state.overlay.host.style.display = visible || preview ? '' : 'none';
  }

  function refresh() {
    renderOverlay();
  }

  /* ---------------- wiring ---------------- */
  // A lone tap of Shift (pressed and released with nothing else in between) hides/shows the answers.
  // Typing capitals or Shift+click never triggers it because another key/click happens while Shift is down.
  const shiftTap = { down: 0, clean: false };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Shift') {
      if (!e.repeat) { shiftTap.down = Date.now(); shiftTap.clean = !e.altKey && !e.ctrlKey && !e.metaKey; }
      return;
    }
    shiftTap.clean = false;
    if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
    if (e.code === 'KeyS') { e.preventDefault(); solveAll(); }
    if (e.code === 'KeyH') { e.preventDefault(); setOverlayHidden(!settings.overlayHidden); }
  }, true);
  document.addEventListener('keyup', (e) => {
    if (e.key === 'Shift' && shiftTap.clean && Date.now() - shiftTap.down < 500) setOverlayHidden(!settings.overlayHidden);
    shiftTap.clean = false;
  }, true);
  document.addEventListener('mousedown', () => { shiftTap.clean = false; }, true);
  window.addEventListener('blur', () => { shiftTap.clean = false; });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg && msg.type) {
      case 'aqx:ping': rescan(); sendResponse({ ok: true, count: state.ex.questions.length, answered: state.results.size }); break;
      case 'aqx:solveAll': rescan(); solveAll(); sendResponse({ ok: true, count: state.ex.questions.length }); break;
      case 'aqx:retry': rescan(); sendResponse({ ok: true, count: retryCurrent() }); break;
      case 'aqx:fillAll': sendResponse({ ok: true, filled: fillAll() }); break;
      case 'aqx:getJson': rescan(); sendResponse({ ok: true, json: publicJson() }); break;
      case 'aqx:toggleOverlay': setOverlayHidden(!settings.overlayHidden); sendResponse({ ok: true }); break;
      default: return false;
    }
    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const k of Object.keys(DEFAULTS)) if (changes[k]) settings[k] = changes[k].newValue;
    if (changes.overlayOffset || changes.overlayOpacity || changes.overlayFontSize) previewOverlay();
    renderOverlay();
  });

  /* ---- single-page apps (NetAcad): questions render late and change without a page load ---- */
  let watchT = 0;
  function checkForChanges() {
    if (!window.AQX || !state.ex) return;
    let sig;
    try { sig = window.AQX.signature(); } catch { return; }
    if (sig === state.sig) return;
    rescan();
    if (settings.autoSolve && settings.apiKey && isAnswerPage()) solveAll(true);
  }
  const scheduleCheck = () => { clearTimeout(watchT); watchT = setTimeout(checkForChanges, 700); };
  function startWatching() {
    new MutationObserver(scheduleCheck).observe(document.documentElement, { childList: true, subtree: true });
    // Changes inside shadow roots are invisible to the observer above – poll on NetAcad.
    if (window.AQX.isNetacadHost() || state.ex.page.platform === 'netacad' || document.querySelector('.block-button[data-block-id]')) {
      setInterval(checkForChanges, 2000);
      setInterval(checkCurrent, 300); // switching questions only flips tabindex inside shadow DOM
    }
  }

  (async () => {
    try { Object.assign(settings, await chrome.storage.local.get(DEFAULTS)); } catch { /* defaults */ }
    rescan();
    if (settings.autoSolve && settings.apiKey && isAnswerPage() && state.ex.questions.length) solveAll();
    startWatching();
  })();
})();
