/*
 * Quiz Answer Assistant – Moodle question extractor.
 * Exposes window.AQX.extract() -> { page, questions, contexts }
 *   questions: plain JSON (safe to export / send to the model)
 *   contexts:  Map(questionId -> DOM references used for filling answers)
 */
(function () {
  'use strict';
  if (window.AQX && window.AQX.version) return;

  const TYPE_ALIASES = {
    calculated: 'numerical',
    calculatedsimple: 'numerical',
    calculatedmulti: 'multichoice',
    multichoiceset: 'multichoice',
    oumultiresponse: 'multichoice',
    randomsamatch: 'match',
    multianswer: 'cloze',
    gapfill: 'cloze',
  };
  const KNOWN = new Set([
    'multichoice', 'truefalse', 'shortanswer', 'numerical', 'match', 'gapselect', 'ddwtos',
    'ddmarker', 'ddimageortext', 'ordering', 'cloze', 'essay', 'description',
  ]);

  // Things that never belong to the question text.
  const SKIP = [
    'script', 'style', 'noscript', 'template', 'button', 'input[type=hidden]',
    '.accesshide', '.sr-only', '.visually-hidden', '.d-none', '.answernumber', '.grip',
    '.MathJax_Preview', '.MathJax', '.MathJax_Display', '.MJX_Assistive_MathML',
    '.questioncorrectnessicon', '.aqx-box', '.aqx-marker', '.aqx-dot',
  ].join(',');
  // Answer areas that must be excluded when the text root is the whole formulation.
  const ANSWER_AREAS = '.ablock,.answer,.ddarea,.draghomes,.answercontainer,.draghome,.im-feedback,.outcome,.validationerror';

  const BLOCK = new Set(['P', 'DIV', 'LI', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'UL', 'OL',
    'FIELDSET', 'LEGEND', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'DL', 'DT', 'DD', 'FIGURE', 'FIGCAPTION']);

  function clean(s) {
    return String(s || '')
      .replace(/ /g, ' ')
      .replace(/[ \t\f\v\r]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  const oneLine = (s) => clean(s).replace(/\s*\n\s*/g, ' ');
  const classNum = (el, name) => {
    const m = (el.className && typeof el.className === 'string' ? el.className : '').match(new RegExp('\\b' + name + '(\\d+)\\b'));
    return m ? m[1] : null;
  };

  /* ---------- shadow DOM helpers (NetAcad / Adapt renders with Lit web components) ---------- */
  const hasDomApi = typeof chrome !== 'undefined' && chrome.dom && typeof chrome.dom.openOrClosedShadowRoot === 'function';
  function shadowOf(el) {
    if (el.shadowRoot) return el.shadowRoot;
    if (!hasDomApi || !el.tagName || !el.tagName.includes('-')) return null; // closed roots only exist on custom elements here
    try { return chrome.dom.openOrClosedShadowRoot(el) || null; } catch { return null; }
  }
  /** querySelectorAll that also searches inside (open and closed) shadow roots. */
  function deepAll(root, sel) {
    const out = [];
    const visit = (node) => {
      out.push(...node.querySelectorAll(sel));
      for (const el of node.querySelectorAll('*')) {
        const sr = shadowOf(el);
        if (sr) visit(sr);
      }
    };
    if (root.matches && root.matches(sel)) out.push(root);
    const sr = root.nodeType === 1 && shadowOf(root);
    if (sr) visit(sr);
    visit(root);
    return [...new Set(out)];
  }
  const deepOne = (root, sel) => deepAll(root, sel)[0] || null;
  /** contains() across shadow boundaries. */
  function deepContains(a, b) {
    for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true;
    return false;
  }

  /** Convert a DOM subtree into readable text. Gap containers become [[N]], images [image N]. */
  function toText(root, opts = {}) {
    const parts = [];
    let inPre = 0;
    const walk = (n, isRoot) => {
      if (n.nodeType === 3) {
        parts.push(inPre ? n.nodeValue.replace(/ /g, ' ') : n.nodeValue.replace(/[\s ]+/g, ' '));
        return;
      }
      if (n.nodeType !== 1) return;
      const el = n;
      const tag = el.tagName;
      if (!isRoot && el.dataset && el.dataset.aqxGap) { parts.push(` [[${el.dataset.aqxGap}]] `); return; }
      if (tag === 'SCRIPT' && /^math\/tex/i.test(el.type || '')) { parts.push(` \\(${el.textContent.trim()}\\) `); return; }
      if (tag === 'MJX-CONTAINER') {
        const mml = el.querySelector('mjx-assistive-mml');
        parts.push(' ' + oneLine((mml || el).textContent) + ' ');
        return;
      }
      if (!isRoot && el.matches(SKIP)) return;
      if (!isRoot && opts.exclude && el.matches(opts.exclude)) return;
      if (tag === 'SLOT') {
        const assigned = el.assignedNodes ? el.assignedNodes({ flatten: true }) : [];
        for (const c of (assigned.length ? assigned : el.childNodes)) walk(c, false);
        return;
      }
      switch (tag) {
        case 'BR': parts.push('\n'); return;
        case 'HR': parts.push('\n---\n'); return;
        case 'IMG': {
          const i = opts.addImage ? opts.addImage(el) : 0;
          if (i) parts.push(` [image ${i}${el.alt ? ': ' + el.alt.trim() : ''}] `);
          return;
        }
        case 'TABLE': parts.push('\n' + tableToMd(el, opts) + '\n'); return;
        case 'SELECT': parts.push(' [dropdown] '); return;
        case 'TEXTAREA': return;
        case 'INPUT':
          if (/^(text|number|search|)$/i.test(el.type || '')) parts.push(' ____ ');
          return;
      }
      const block = BLOCK.has(tag);
      if (block) parts.push('\n');
      if (tag === 'PRE') inPre++;
      if (tag === 'LI') {
        const p = el.parentElement;
        parts.push(p && p.tagName === 'OL' ? `${[...p.children].indexOf(el) + 1}. ` : '- ');
      }
      if (tag === 'SUP') parts.push('^');
      if (tag === 'SUB') parts.push('_');
      const sr = shadowOf(el);
      for (const c of (sr ? sr.childNodes : el.childNodes)) walk(c, false);
      if (tag === 'PRE') inPre--;
      if (block) parts.push('\n');
    };
    walk(root, true);
    return clean(parts.join(''));
  }

  function tableToMd(table, opts) {
    const rows = [...table.rows];
    if (!rows.length) return '';
    const grid = rows.map((r) => [...r.cells].flatMap((c) => {
      const t = toText(c, opts).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');
      return [t, ...Array(Math.max(0, (c.colSpan || 1) - 1)).fill('')];
    }));
    const w = Math.max(...grid.map((r) => r.length));
    const lines = grid.map((r) => '| ' + [...r, ...Array(w - r.length).fill('')].join(' | ') + ' |');
    lines.splice(1, 0, '|' + ' --- |'.repeat(w));
    return lines.join('\n');
  }

  function labelFor(inp) {
    const doc = inp.getRootNode ? inp.getRootNode() : inp.ownerDocument; // works inside shadow roots too
    const lb = inp.getAttribute('aria-labelledby');
    if (lb) {
      const e = doc.getElementById(lb.split(/\s+/)[0]);
      if (e) return e;
    }
    if (inp.id) {
      const e = doc.querySelector(`label[for="${CSS.escape(inp.id)}"]`);
      if (e) return e;
    }
    return inp.closest('label') || inp.parentElement;
  }

  function selectOptions(sel, skipZero) {
    return [...sel.options]
      .filter((o) => o.value !== '' && !(skipZero && o.value === '0'))
      .map((o) => oneLine(o.textContent));
  }

  function collectDragChoices(F, addImage) {
    const groups = new Map();
    F.querySelectorAll('.draghome').forEach((d) => {
      if (d.classList.contains('dragplaceholder')) return;
      const ch = classNum(d, 'choice');
      if (!ch) return;
      const g = classNum(d, 'group') || '1';
      if (!groups.has(g)) groups.set(g, new Map());
      const m = groups.get(g);
      if (m.has(ch)) return;
      let text = oneLine(d.textContent);
      const img = d.querySelector('img') || (d.tagName === 'IMG' ? d : null);
      if (img) {
        const i = addImage ? addImage(img, 'choice') : 0;
        text = text || (img.alt || '').trim();
        if (i) text = `${text} [image ${i}]`.trim();
      }
      m.set(ch, { choice: +ch, text });
    });
    const out = new Map();
    for (const [g, m] of groups) out.set(g, [...m.values()].sort((a, b) => a.choice - b.choice));
    return out;
  }

  function controlGroups(F) {
    const ctls = [...F.querySelectorAll('input, select, textarea')].filter((el) =>
      !['hidden', 'submit', 'button', 'image', 'reset'].includes((el.type || '').toLowerCase()) &&
      !/:(sequencecheck|flagged)$/.test(el.name || '') &&
      !(el.type === 'radio' && el.value === '-1'));
    const groups = [];
    const byName = new Map();
    for (const el of ctls) {
      if ((el.type === 'radio' || el.type === 'checkbox') && el.name) {
        const key = el.type === 'checkbox' ? el.name.replace(/_?choice\d+$/, '') : el.name;
        if (byName.has(key)) { byName.get(key).els.push(el); continue; }
        const g = { kind: el.type, els: [el] };
        byName.set(key, g);
        groups.push(g);
      } else {
        groups.push({ kind: el.tagName === 'SELECT' ? 'select' : 'text', els: [el] });
      }
    }
    return groups;
  }

  function gapContainer(g, F) {
    const first = g.els[0];
    const ok = (el) => el && el !== F && F.contains(el) &&
      [...el.querySelectorAll('input:not([type=hidden]),select,textarea')].every((x) => g.els.includes(x));
    const sq = first.closest('.subquestion');
    if (ok(sq)) return sq;
    if (g.kind === 'radio' || g.kind === 'checkbox') {
      for (const s of ['.answer', 'table', 'fieldset']) {
        const a = first.closest(s);
        if (ok(a)) return a;
      }
    }
    const sc = first.closest('span.control');
    if (ok(sc)) return sc;
    return first;
  }

  function detectType(root, F) {
    if (root.classList.contains('que')) {
      for (const c of root.classList) {
        const t = TYPE_ALIASES[c] || c;
        if (KNOWN.has(t)) return t;
      }
    }
    if (F.querySelector('.sortablelist, .answer.ordering')) return 'ordering';
    if (F.querySelector('.ddarea .marker, .ddarea .markertexts')) return 'ddmarker';
    if (F.querySelector('.ddarea .dropzone, .ddarea .draghome, .ddarea .dropzones')) return 'ddimageortext';
    if (F.querySelector('.qtext .drop') && F.querySelector('.draghome')) return 'ddwtos';
    if (F.querySelector('.subquestion')) return 'cloze';
    if (F.querySelector('table.answer select')) return 'match';
    if (F.querySelector('.qtext select')) return 'gapselect';
    if (F.querySelector('input[type=radio][id$="answertrue"]')) return 'truefalse';
    if (F.querySelector('.answer input[type=checkbox], .answer input[type=radio]')) return 'multichoice';
    if (F.querySelector('textarea, [contenteditable=true], .editor_atto, .tox-tinymce')) return 'essay';
    const texts = F.querySelectorAll('input[type=text], input:not([type])');
    if (texts.length === 1) return 'shortanswer';
    if (texts.length > 1) return 'cloze';
    if (!F.querySelector('input:not([type=hidden]), select, textarea')) return 'description';
    return 'other';
  }

  /* How many options to choose, when the question says so: "(2 odpovědi)", "Vyberte dvě", "Choose three.", "Which two …". */
  const NUMBERS = {
    1: 'one|jednu|jedna|jeden|jedno', 2: 'two|dve|dva|zwei', 3: 'three|tri|drei', 4: 'four|ctyri|styri|vier',
    5: 'five|pet|pat|funf', 6: 'six|sest|sechs',
  };
  const NUM = `(\\d|${Object.values(NUMBERS).join('|')})`;
  const NOT_EXACT = '(?<!\\b(?:at least|at most|up to|alespon|aspon|minimalne|nejmene|maximalne|nejvyse|max\\.?|min\\.?|az|nebo|or|mindestens)\\s+)(?<![\\d.,–-])';
  const NOT_RANGE = '(?!\\s*(?:[–-]|or\\b|nebo\\b|alebo\\b|ci\\b|az\\b|to\\b|oder\\b|a vice\\b|and more\\b))';
  const COUNT_PATTERNS = [
    `\\b(?:choose|select|pick|mark|check|vyberte|vyber|zvolte|oznacte|zaskrtnete|zaskrtnite|wahlen sie)\\s+(?:(?:the|correct|exactly|any|spravne|prave|presne|genau)\\s+)?${NUM}\\b${NOT_RANGE}`,
    `${NOT_EXACT}\\b${NUM}\\s+(?:(?!or\\b|nebo\\b|ci\\b|az\\b)[a-z]+\\s+)?(?:answers?|options?|choices?|responses?|odpoved\\w*|moznost\\w*|antworten)\\b`,
    `\\b(?:which|ktere|ktera|ktore|jake|welche)\\s+${NUM}\\b${NOT_RANGE}`,
  ].map((p) => new RegExp(p));
  function requiredCount(text, optionCount) {
    const t = String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
    for (const re of COUNT_PATTERNS) {
      const m = t.match(re);
      if (!m) continue;
      const n = /\d/.test(m[1]) ? +m[1] : +Object.keys(NUMBERS).find((k) => NUMBERS[k].split('|').includes(m[1]));
      if (n >= 1 && n <= optionCount) return n;
    }
    return 0;
  }
  /** Adds "choose" and a strict answer format to a multiple-answer question that names its number of answers. */
  function applyCount(q) {
    if (q.type !== 'multichoice' || !q.multiple) return;
    const n = requiredCount(q.text, q.options.length);
    if (!n) return;
    q.choose = n;
    q.answerFormat = `Array of strings: the keys of EXACTLY ${n} option${n > 1 ? 's' : ''}, no more and no fewer, e.g. ${JSON.stringify(q.options.slice(0, n).map((o) => o.key))}.`;
  }

  const FORMATS = {
    multichoice_single: 'String: the key of the ONE correct option, e.g. "b".',
    multichoice_multi: 'Array of strings: keys of ALL correct options (one or more), e.g. ["a","c"].',
    truefalse: 'Boolean: true if the statement is true, false if it is false.',
    shortanswer: 'String: the short answer to type into the text field (a word, name, term or short phrase).',
    numerical: 'String: the number to type in (use the decimal separator/format the question expects).',
    essay: 'String: the full written answer.',
    ordering: 'Array of item indices in the correct order, e.g. [3,1,2,4]. Every item exactly once.',
    match: 'Object mapping each stem index to the EXACT text of the matching option, e.g. {"1":"<option>","2":"<option>"}. An option may be used for several stems.',
    gapselect: 'Object mapping each gap number [[N]] to the EXACT text of the chosen option, e.g. {"1":"<option>","2":"<option>"}.',
    ddwtos: 'Object mapping each gap number [[N]] to the EXACT text of the option dragged into it, e.g. {"1":"<option>"}.',
    ddimageortext: 'Object mapping each drop zone number to the EXACT text of the item dropped there, e.g. {"1":"<item>"}.',
    ddmarker: 'Array of placements [{"marker":"<marker label>","x":0.42,"y":0.17}], x and y are fractions (0..1) of the background image width/height measured from its top-left corner. Place each marker "count" times.',
    cloze: 'Object mapping each gap number [[N]] to its answer: the EXACT option text for "select"/"single choice" gaps, an array of option texts for "multiple choice" gaps, free text for "text" gaps. e.g. {"1":"...","2":"..."}.',
  };
  FORMATS.other = FORMATS.cloze;
  FORMATS.freeform = 'String: the complete answer, saying exactly what to choose / drag / enter for every part (use the exact option texts).';

  function extractQuestion(root, idx) {
    const F = root.querySelector('.formulation') || root;
    const seq = F.querySelector('input[name$=":sequencecheck"]') || root.querySelector('input[name$=":sequencecheck"]');
    const prefix = seq ? seq.name.replace(/:sequencecheck$/, '') : '';
    const id = prefix ? prefix.replace(/_$/, '') : (root.id || `question-${idx + 1}`);
    const qno = root.querySelector('.info .qno');
    const number = qno ? clean(qno.textContent) : String(idx + 1);
    const type = detectType(root, F);
    if (type === 'description') return null;

    const images = [];
    const imageEls = [];
    const seen = new Map();
    const addImage = (img, role) => {
      if (seen.has(img)) return seen.get(img);
      const src = img.currentSrc || img.src || '';
      if (!src || img.classList.contains('icon') || /\/theme\/image\.php\//.test(src) || /\/pix\//.test(src)) return 0;
      const index = images.length + 1;
      images.push({ index, role: role || 'inline', alt: (img.alt || '').trim(), src });
      imageEls.push(img);
      seen.set(img, index);
      return index;
    };

    const textRoot = type === 'cloze' || type === 'other' ? F : (F.querySelector('.qtext') || F);
    // Gap markers are checked before exclusion, so gaps inside excluded areas still show up as [[N]].
    const tOpts = { addImage, exclude: type === 'cloze' || type === 'other' ? '.draghome,.draghomes,.answercontainer' : ANSWER_AREAS };
    const spec = {};
    const c = { root, F, type, imageEls };
    let format = FORMATS[type] || FORMATS.cloze;

    switch (type) {
      case 'multichoice': {
        const inputs = [...F.querySelectorAll('input[type=radio], input[type=checkbox]')].filter((i) =>
          i.value !== '-1' && !/:flagged$/.test(i.name) && !i.closest('.qtype_multichoice_clearchoice'));
        const multiple = inputs.some((i) => i.type === 'checkbox');
        const opts = inputs.map((inp, i) => {
          const lab = labelFor(inp);
          const num = lab && lab.querySelector('.answernumber');
          let key = num ? clean(num.textContent).replace(/[.):]\s*$/, '') : '';
          if (!key) key = String.fromCharCode(97 + i);
          return { key, text: lab ? oneLine(toText(lab, { addImage })) : '', input: inp };
        });
        spec.multiple = multiple;
        spec.options = opts.map(({ key, text }) => ({ key, text }));
        c.options = opts;
        format = multiple ? FORMATS.multichoice_multi : FORMATS.multichoice_single;
        break;
      }
      case 'truefalse': {
        const radios = [...F.querySelectorAll('input[type=radio]')].filter((r) => r.value !== '-1');
        const t = radios.find((r) => /answertrue$/.test(r.id)) || radios.find((r) => r.value === '1');
        const f = radios.find((r) => /answerfalse$/.test(r.id)) || radios.find((r) => r.value === '0');
        spec.options = [
          { value: true, label: t ? oneLine(toText(labelFor(t))) : 'True' },
          { value: false, label: f ? oneLine(toText(labelFor(f))) : 'False' },
        ];
        c.trueInput = t;
        c.falseInput = f;
        break;
      }
      case 'shortanswer':
      case 'numerical': {
        c.input = F.querySelector('.ablock input[type=text], .answer input[type=text], input[type=text], input[type=number]');
        const unit = F.querySelector('select[name$="_unit"]');
        if (unit) { spec.units = selectOptions(unit); c.unit = unit; }
        break;
      }
      case 'essay': {
        c.textarea = F.querySelector('textarea');
        c.editable = F.querySelector('[contenteditable=true]');
        c.iframe = F.querySelector('iframe');
        break;
      }
      case 'match': {
        let rows = [...F.querySelectorAll('table.answer tr')].filter((r) => r.querySelector('select'));
        if (!rows.length) rows = [...F.querySelectorAll('select')].map((s) => s.closest('tr') || s.parentElement);
        const selects = rows.map((r) => r.querySelector('select'));
        const stems = rows.map((r, i) => {
          const cell = r.querySelector('td.text') || r.cells?.[0] || r;
          return { index: i + 1, text: oneLine(toText(cell, { addImage, exclude: 'select' })) };
        });
        const optLists = selects.map((s) => selectOptions(s, true));
        const same = optLists.every((o) => JSON.stringify(o) === JSON.stringify(optLists[0]));
        spec.stems = same ? stems : stems.map((s, i) => ({ ...s, options: optLists[i] }));
        if (same) spec.options = optLists[0] || [];
        c.selects = selects;
        break;
      }
      case 'gapselect': {
        const sels = [...textRoot.querySelectorAll('select')];
        sels.forEach((s, i) => { (s.closest('span.control') || s).dataset.aqxGap = String(i + 1); });
        spec.gaps = sels.map((s, i) => ({ gap: i + 1, options: selectOptions(s) }));
        c.gaps = sels.map((s, i) => ({ gap: i + 1, kind: 'select', els: [s] }));
        break;
      }
      case 'ddwtos': {
        const drops = [...textRoot.querySelectorAll('.drop')];
        const choices = collectDragChoices(F, addImage);
        drops.forEach((d, i) => { d.dataset.aqxGap = String(i + 1); });
        spec.gaps = drops.map((d, i) => ({ gap: i + 1, options: (choices.get(classNum(d, 'group') || '1') || []).map((x) => x.text) }));
        c.gaps = drops.map((d, i) => ({ gap: i + 1, kind: 'drag', els: [d] }));
        break;
      }
      case 'ddimageortext': {
        const bg = F.querySelector('.dropbackground');
        if (bg) addImage(bg, 'background');
        const choices = collectDragChoices(F, addImage);
        const zones = [...new Set(F.querySelectorAll('.dropzones .dropzone, .dropzone'))];
        const br = bg && bg.getBoundingClientRect();
        spec.dropZones = zones.map((z, i) => {
          const o = { zone: i + 1 };
          if (br && br.width) {
            const r = z.getBoundingClientRect();
            o.x = +((r.left + r.width / 2 - br.left) / br.width).toFixed(3);
            o.y = +((r.top + r.height / 2 - br.top) / br.height).toFixed(3);
          }
          o.options = (choices.get(classNum(z, 'group') || '1') || []).map((x) => x.text);
          return o;
        });
        c.bg = bg;
        break;
      }
      case 'ddmarker': {
        const bg = F.querySelector('.dropbackground');
        if (bg) addImage(bg, 'background');
        const markers = new Map();
        F.querySelectorAll('.marker').forEach((m) => {
          const ch = classNum(m, 'choice');
          if (!ch || markers.has(ch)) return;
          const t = m.querySelector('.markertext');
          markers.set(ch, { choice: +ch, label: oneLine(t ? t.textContent : m.textContent), count: 1 });
        });
        F.querySelectorAll('input.choices').forEach((inp) => {
          const ch = classNum(inp, 'choice');
          const n = classNum(inp, 'noofdrags');
          if (ch && n && markers.has(ch)) markers.get(ch).count = +n;
        });
        spec.markers = [...markers.values()].sort((a, b) => a.choice - b.choice).map((m) => ({ marker: m.label, count: m.count }));
        c.bg = bg;
        break;
      }
      case 'ordering': {
        const list = F.querySelector('.sortablelist');
        const lis = list ? [...list.children].filter((li) => li.tagName === 'LI') : [];
        const hidden = F.querySelector('input[type=hidden][name*="_response_"]');
        const tokens = hidden && hidden.value ? hidden.value.split(',') : [];
        spec.items = lis.map((li, i) => ({ index: i + 1, text: oneLine(toText(li.querySelector('[data-itemcontent]') || li, { addImage })) }));
        c.list = list;
        c.hidden = hidden;
        c.items = lis.map((li, i) => ({ li, token: tokens[i] || li.id }));
        break;
      }
      default: { // cloze / other
        const groups = controlGroups(F);
        groups.forEach((g, i) => { gapContainer(g, F).dataset.aqxGap = String(i + 1); });
        spec.gaps = groups.map((g, i) => {
          const o = { gap: i + 1, kind: g.kind === 'radio' ? 'single choice' : g.kind === 'checkbox' ? 'multiple choice' : g.kind };
          if (g.kind === 'select') o.options = selectOptions(g.els[0]);
          if (g.kind === 'radio' || g.kind === 'checkbox') o.options = g.els.map((e) => oneLine(toText(labelFor(e), { addImage })));
          return o;
        });
        c.gaps = groups.map((g, i) => ({ gap: i + 1, kind: g.kind, els: g.els }));
      }
    }

    const q = { id, number, type };
    const grade = root.querySelector('.info .grade');
    if (grade) q.points = oneLine(grade.textContent);
    q.text = toText(textRoot, tOpts);
    Object.assign(q, spec);
    if (images.length) q.images = images;
    q.answerFormat = format;
    applyCount(q);
    return { q, c };
  }


  /* =====================================================================
   * NetAcad (new netacad.com player) – Adapt Learning components rendered with Lit.
   *   <div class="component is-question mcq ..."> … .mcq__item [role=radio] … </div>
   * ===================================================================== */
  const ADAPT_ROOT = '.component.is-question, .component__inner.is-question';
  const ADAPT_SKIP = [
    'material-icon', '.material-icons', '.material-symbols-outlined', '[aria-hidden=true]', '.aria-label',
    '.screenReader-position-text', '.btn-container', '.btn__container', '.component__feedback', '.select-triangle', '.aqx-dot',
  ].join(',');
  const ADAPT_TYPES = {
    mcq: 'multichoice', gmcq: 'multichoice', matching: 'match', textinput: 'textinput', slider: 'slider',
    objectmatching: 'objectmatching',
  };
  const isNetacadHost = () => /(^|\.)netacad\.(com|net)$/i.test(location.hostname);

  function adaptRoots(doc) {
    const all = deepAll(doc.documentElement || doc, ADAPT_ROOT);
    return all.filter((r) => !all.some((o) => o !== r && deepContains(o, r))); // keep the outermost
  }
  function adaptId(root, idx) {
    const fromClass = [...root.classList].find((c) => /^[a-f0-9]{20,}$/i.test(c));
    return root.getAttribute('data-adapt-id') || root.getAttribute('data-socialgoodpulse-id') || fromClass || root.id || `netacad-${idx + 1}`;
  }
  function adaptType(root) {
    for (const c of root.classList) {
      const k = c.replace(/-component$/, '').toLowerCase();
      if (ADAPT_TYPES[k]) return ADAPT_TYPES[k];
    }
    if (deepOne(root, '[role=radio], [role=checkbox], input[type=radio], input[type=checkbox]')) return 'multichoice';
    if (deepOne(root, 'select, .dropdown__btn')) return 'match';
    if (deepOne(root, 'input[type=text], input:not([type]), textarea')) return 'textinput';
    return 'freeform';
  }
  /** The app's own state (aria-checked / is-selected) wins over the raw input, which a click toggles even if the app ignores it. */
  const adaptSelected = (o) => {
    if (o.item && o.item !== o.input && (o.item.hasAttribute('aria-checked') || o.item.classList.contains('is-selected'))) {
      return o.item.getAttribute('aria-checked') === 'true' || o.item.classList.contains('is-selected');
    }
    return !!(o.input && o.input.checked);
  };

  /** "Q9" etc. from the exam's question bar, keyed by block id (= <block-view modelid>). */
  function navNumbers(doc) {
    const m = new Map();
    deepAll(doc.documentElement || doc, '.block-button[data-block-id]').forEach((b) => {
      const n = b.textContent.match(/\d+/);
      if (n) m.set(b.getAttribute('data-block-id'), n[0]);
    });
    return m;
  }
  function blockIdOf(el) {
    for (let n = el; n; n = n.parentNode || n.host) if (n.tagName === 'BLOCK-VIEW') return n.getAttribute('modelid');
    return null;
  }
  /** Has the player finished drawing the question (title/body present)? Before that the text may be missing. */
  const adaptRendered = (root) => !!deepOne(root, '.component__body-inner, .component__title-inner, [id$="-comp-title"]');

  function extractAdapt(root, idx, navNums) {
    const id = adaptId(root, idx);
    const W = deepOne(root, '.component__widget') || root;
    let type = adaptType(root);

    const images = [];
    const imageEls = [];
    const seen = new Map();
    const addImage = (img, role) => {
      if (seen.has(img)) return seen.get(img);
      const src = img.currentSrc || img.src || '';
      if (!src || (/\.svg(\?|$)/i.test(src) && img.width < 40)) return 0;
      const index = images.length + 1;
      images.push({ index, role: role || 'inline', alt: (img.alt || '').trim(), src });
      imageEls.push(img);
      seen.set(img, index);
      return index;
    };
    const T = (el, extra) => toText(el, { addImage, exclude: ADAPT_SKIP + (extra ? ',' + extra : '') });

    // number: "Question 1" (screen-reader label of the widget) or the title
    const titleEl = deepOne(root, '[id$="-comp-title"], .component__title-inner, .component__title');
    const titleTxt = titleEl ? oneLine(titleEl.textContent) : '';
    const num = titleTxt.match(/\d+/);
    // title "Question 9" → question bar "Q9" (via the block id) → position as the last resort
    const fromBar = navNums && navNums.get(blockIdOf(root));
    const number = num ? num[0] : fromBar || String(idx + 1);

    // question text: body + instruction ("Choose two.") live in the header, often inside <base-view>'s shadow root
    const header = deepOne(root, '.component__header-container, .component__header') || root;
    const pick = (sel) => { const e = deepOne(header, sel) || deepOne(root, sel); return e ? T(e) : ''; };
    const title = pick('.component__title-inner');
    const body = pick('.component__body-inner') || pick('.component__body');
    const instr = pick('.component__instruction-inner') || pick('.component__instruction');
    // titles like "Question 4" / "Incomplete Question 4" / "Answered Question 4" are just status + number
    const plainTitle = /^((in)?complete|(un|not )?answered|correct|incorrect|flagged)?\s*(question|otázka|frage|pregunta)\s*\d*$/i;
    let text = [title && !plainTitle.test(title) ? title : '', body, instr].filter(Boolean).join('\n');
    if (!text) text = T(header, '.component__widget');
    if (!text) text = T(root, '.component__widget');

    const spec = {};
    const c = { root, F: root, type, imageEls, adapt: true };
    let format;

    if (type === 'multichoice') {
      let items = deepAll(W, '[role=radio], [role=checkbox]').filter((el) => !el.matches('input'));
      if (!items.length) {
        items = deepAll(W, 'input[type=radio], input[type=checkbox]').map((i) => i.closest('[class*="__item"]') || i.parentElement);
      }
      const opts = items.map((item, i) => {
        const input = item.matches('input') ? item : item.querySelector('input[type=radio], input[type=checkbox]');
        const label = item.querySelector('label') || item;
        const textEl = item.querySelector('[class*="item-text-inner"]') || item.querySelector('[class*="item-text"]') || label;
        item.querySelectorAll('img').forEach((im) => addImage(im, 'option'));
        let t = T(textEl);
        const imgIdx = [...item.querySelectorAll('img')].map((im) => seen.get(im)).filter(Boolean);
        if (imgIdx.length) t = `${t} ${imgIdx.map((n) => `[image ${n}]`).join(' ')}`.trim();
        return { key: String.fromCharCode(97 + i), text: oneLine(t), input, item, label };
      });
      const multiple = opts.some((o) => (o.input && o.input.type === 'checkbox') || o.item.getAttribute('role') === 'checkbox') ||
        !!deepOne(W, '.is-checkbox') || W.getAttribute('role') === 'group';
      spec.multiple = multiple;
      spec.options = opts.map(({ key, text: t }) => ({ key, text: t }));
      c.options = opts;
      format = multiple ? FORMATS.multichoice_multi : FORMATS.multichoice_single;
    } else if (type === 'match') {
      // one row per statement: <matching-dropdown-view> (new player, may hold a shadow root) or .matching__item
      let rows = deepAll(W, 'matching-dropdown-view');
      if (!rows.length) rows = deepAll(W, '.matching__item-container-options-wrapper');
      if (!rows.length) rows = deepAll(W, '.matching__item');
      const stems = [];
      const dropdowns = [];
      const optLists = [];
      // option text without the "- " list bullet or the screen-reader ", 1 of 3, selected" suffix
      const optText = (o) => {
        const inner = o.querySelector('.dropdown__item-inner') || o;
        return oneLine(inner.getAttribute('value') || T(inner)).replace(/^-\s+/, '');
      };
      (rows.length ? rows : [W]).forEach((row) => {
        const sel = deepOne(row, 'select');
        const stemEl = deepOne(row, '.matching__item-title') || deepOne(row, '[class*="item-title"], [class*="item-text"]');
        if (sel) {
          dropdowns.push({ select: sel });
          optLists.push([...sel.options].filter((o) => o.value !== '' && !o.disabled).map((o) => oneLine(o.textContent)));
        } else {
          const btn = deepOne(row, '.dropdown__btn, [aria-haspopup=listbox], button[aria-expanded]');
          const items = deepAll(row, '.dropdown__item, [role=option]')
            .filter((o) => !o.classList.contains('is-placeholder') && oneLine(o.textContent));
          if (!btn && !items.length) return;
          const texts = items.map(optText);
          dropdowns.push({ btn, items, texts, current: deepOne(row, '.dropdown__inner') });
          optLists.push(texts);
        }
        stems.push({ index: stems.length + 1, text: stemEl ? oneLine(T(stemEl, '.matching__select-container, .dropdown__list')) : '' });
      });
      const same = optLists.every((o) => JSON.stringify(o) === JSON.stringify(optLists[0]));
      spec.stems = same ? stems : stems.map((s, i) => ({ ...s, options: optLists[i] }));
      if (same) spec.options = optLists[0] || [];
      c.dropdowns = dropdowns;
      format = FORMATS.match;
    } else if (type === 'objectmatching') {
      // "Categories" (left, lettered A, B, …) are joined to "Options" (right) by clicking one of each – a line is drawn.
      const cats = deepAll(W, '.objectMatching-category-item, .categories-container button');
      const opts = deepAll(W, '.objectMatching-option-item, .options-container button');
      const textOf = (b) => { const t = b.querySelector('.category-item-text'); return oneLine(T(t || b)); };
      const optTexts = opts.map(textOf);
      spec.stems = cats.map((b, i) => {
        const letter = b.querySelector('.category-item-number');
        const l = letter ? oneLine(letter.textContent) : '';
        return { index: i + 1, text: (l ? `${l}. ` : '') + textOf(b) };
      });
      spec.options = optTexts;
      c.dropdowns = cats.map((btn) => ({ btn, items: opts }));
      type = 'match';
      format = FORMATS.match.replace('An option may be used for several stems.', 'Each option is normally used exactly once.');
    } else if (type === 'textinput' || type === 'slider') {
      const inputs = deepAll(W, type === 'slider' ? 'input[type=range], input[type=number]'
        : 'input[type=text], input:not([type]), input[type=number], textarea');
      if (type === 'slider' && inputs[0]) {
        const r = inputs[0];
        spec.range = { min: r.min, max: r.max, step: r.step };
        type = 'numerical';
        c.input = r;
        format = FORMATS.numerical;
      } else if (inputs.length <= 1) {
        type = 'shortanswer';
        c.input = inputs[0];
        format = FORMATS.shortanswer;
      } else {
        type = 'cloze';
        spec.gaps = inputs.map((inp, i) => {
          const item = inp.closest('[class*="__item"]') || inp.parentElement;
          const label = item ? oneLine(T(item, 'input,textarea')) : '';
          return { gap: i + 1, kind: 'text', ...(label ? { label } : {}) };
        });
        c.gaps = inputs.map((inp, i) => ({ gap: i + 1, kind: 'text', els: [inp] }));
        format = FORMATS.cloze;
      }
    } else {
      // Unknown NetAcad component (drag & drop etc.): send all its text, the answer is only shown.
      type = 'freeform';
      text = T(root);
      format = FORMATS.freeform;
    }
    c.type = type;

    const q = { id, number, type, platform: 'netacad', text };
    Object.assign(q, spec);
    if (images.length) q.images = images;
    q.answerFormat = format;
    applyCount(q);
    return { q, c };
  }

  function extract(doc = document) {
    const ques = [...doc.querySelectorAll('.que')];
    const loose = [...doc.querySelectorAll('.formulation')].filter((f) => !f.closest('.que'));
    const roots = [...ques, ...loose].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    // NetAcad: only search the shadow DOM when this is not a Moodle page (keeps Moodle fast).
    const adapt = roots.length && !isNetacadHost() ? [] : adaptRoots(doc);
    const questions = [];
    const contexts = new Map();
    const navNums = adapt.length ? navNumbers(doc) : null;
    [...roots.map((r) => [r, extractQuestion]), ...adapt.map((r) => [r, extractAdapt])].forEach(([r, fn], i) => {
      try {
        const res = fn(r, i, navNums);
        if (!res) return;
        let id = res.q.id;
        for (let n = 2; contexts.has(id); n++) id = `${res.q.id}#${n}`;
        res.q.id = id;
        questions.push(res.q);
        contexts.set(id, res.c);
      } catch (e) {
        console.warn('[Quiz Assistant] could not extract question', r, e);
      }
    });
    return {
      page: {
        url: location.href, title: doc.title, extractedAt: new Date().toISOString(), questionCount: questions.length,
        platform: adapt.length ? 'netacad' : roots.length ? 'moodle' : (isNetacadHost() ? 'netacad' : 'unknown'),
      },
      questions,
      contexts,
    };
  }

  /** Cheap fingerprint of the questions on the page – used to notice SPA navigation / lazy rendering. */
  function signature(doc = document) {
    const moodle = [...doc.querySelectorAll('.que, .formulation')].map((e) => e.id || e.className).join('|');
    if (moodle && !isNetacadHost()) return 'm:' + moodle;
    // '?' while a question is still being drawn, so it is extracted again once its text appears
    return 'm:' + moodle + '|a:' + adaptRoots(doc).map((r, i) => adaptId(r, i) + (adaptRendered(r) ? '' : '?')).join('|');
  }

  window.AQX = { version: '1.1.0', extract, requiredCount, toText, signature, adaptSelected, isNetacadHost, deepAll, labelFor };
})();
