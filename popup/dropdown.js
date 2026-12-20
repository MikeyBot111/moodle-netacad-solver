'use strict';

/**
 * Custom dropdown. `root` is an empty element, `input` the hidden input that holds the value.
 * Options: [{ value, label, group? }]. Lists longer than 10 get a filter field.
 */
class Dropdown {
  constructor(root, input, { labelId, onChange }) {
    Object.assign(this, { root, input, onChange, options: [], shown: [], active: -1, typed: '', note: '' });
    const id = root.id;
    root.classList.add('dd');
    root.innerHTML = `
      <button type="button" class="dd-btn" id="${id}-btn" role="combobox" aria-haspopup="listbox" aria-expanded="false"
        aria-controls="${id}-list" aria-labelledby="${labelId} ${id}-value">
        <span class="dd-value" id="${id}-value"></span>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"/></svg>
      </button>
      <div class="dd-menu" hidden>
        <input type="text" class="dd-filter" placeholder="Search" aria-label="Search" aria-controls="${id}-list" autocomplete="off" spellcheck="false">
        <div class="dd-list" id="${id}-list" role="listbox" aria-labelledby="${labelId}"></div>
      </div>`;
    this.btn = root.querySelector('.dd-btn');
    this.valueEl = root.querySelector('.dd-value');
    this.menu = root.querySelector('.dd-menu');
    this.filter = root.querySelector('.dd-filter');
    this.list = root.querySelector('.dd-list');

    this.btn.addEventListener('click', () => (this.menu.hidden ? this.open() : this.close()));
    this.filter.addEventListener('input', () => this.renderList());
    root.addEventListener('keydown', (e) => this.onKey(e));
    root.addEventListener('focusout', (e) => { if (!root.contains(e.relatedTarget)) this.close(false); });
    this.list.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus where it is
    this.list.addEventListener('click', (e) => {
      const el = e.target.closest('[role=option]');
      if (el) this.pick(+el.dataset.i);
    });
  }

  /** Replace the options; `note` is shown instead of an empty list. */
  setOptions(options, note = '') {
    this.options = options;
    this.note = note;
    this.sync();
    if (!this.menu.hidden) this.renderList();
  }

  /** Show the hidden input's current value on the button. */
  sync(disabledText = '') {
    const o = this.options.find((x) => x.value === this.input.value);
    this.btn.disabled = !!disabledText;
    this.valueEl.textContent = disabledText || (o ? o.label : this.input.value || 'Choose');
  }

  open() {
    this.menu.hidden = false;
    this.btn.setAttribute('aria-expanded', 'true');
    this.filter.hidden = this.options.length <= 10;
    this.filter.value = '';
    this.renderList();
    if (!this.filter.hidden) this.filter.focus();
    // the menu floats – make the popup window tall enough for it
    document.body.style.minHeight = `${Math.ceil(this.menu.getBoundingClientRect().bottom + scrollY + 12)}px`;
  }

  close(refocus = true) {
    if (this.menu.hidden) return;
    this.menu.hidden = true;
    this.btn.setAttribute('aria-expanded', 'false');
    for (const el of [this.btn, this.filter]) el.removeAttribute('aria-activedescendant');
    document.body.style.minHeight = '';
    if (refocus) this.btn.focus();
  }

  renderList() {
    const words = this.filter.hidden ? [] : this.filter.value.toLowerCase().split(/\s+/).filter(Boolean);
    this.shown = this.options.filter((o) => words.every((w) => o.label.toLowerCase().includes(w)));
    this.list.textContent = '';
    let group = '';
    this.shown.forEach((o, i) => {
      if (o.group && o.group !== group) {
        group = o.group;
        const g = document.createElement('div');
        g.className = 'dd-group';
        g.textContent = group;
        this.list.append(g);
      }
      const el = document.createElement('div');
      el.className = 'dd-option';
      el.id = `${this.root.id}-o${i}`;
      el.dataset.i = i;
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', String(o.value === this.input.value));
      el.textContent = o.label;
      this.list.append(el);
    });
    if (!this.shown.length) {
      const el = document.createElement('div');
      el.className = 'dd-note';
      el.textContent = this.options.length ? 'No match' : this.note;
      this.list.append(el);
    }
    const sel = this.shown.findIndex((o) => o.value === this.input.value);
    this.setActive(sel >= 0 ? sel : 0);
  }

  setActive(i) {
    this.active = this.shown.length ? Math.max(0, Math.min(i, this.shown.length - 1)) : -1;
    this.list.querySelectorAll('.active').forEach((el) => el.classList.remove('active'));
    const el = this.active < 0 ? null : document.getElementById(`${this.root.id}-o${this.active}`);
    const focusEl = this.filter.hidden ? this.btn : this.filter;
    if (!el) { focusEl.removeAttribute('aria-activedescendant'); return; }
    el.classList.add('active');
    focusEl.setAttribute('aria-activedescendant', el.id);
    el.scrollIntoView({ block: 'nearest' });
  }

  pick(i) {
    const o = this.shown[i];
    this.close();
    if (!o || o.value === this.input.value) return;
    this.input.value = o.value;
    this.sync();
    this.onChange(o.value);
  }

  onKey(e) {
    if (this.menu.hidden) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); this.open(); }
      return;
    }
    const inFilter = e.target === this.filter;
    const move = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (move) { e.preventDefault(); this.setActive(this.active + move); }
    else if (e.key === 'Enter' || (e.key === ' ' && !inFilter)) { e.preventDefault(); this.pick(this.active); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); }
    else if (!inFilter && e.key === 'Home') { e.preventDefault(); this.setActive(0); }
    else if (!inFilter && e.key === 'End') { e.preventDefault(); this.setActive(this.shown.length - 1); }
    else if (!inFilter && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const i = this.shown.findIndex((o) => o.label.toLowerCase().startsWith(e.key.toLowerCase()));
      if (i >= 0) this.setActive(i);
    }
  }
}
