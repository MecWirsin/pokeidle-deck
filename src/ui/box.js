'use strict';
(async () => {
  const o = await window.deck.invoke('win:init');
  if (!o) return;
  document.title = o.title || 'PokeIdle Deck';
  const main = document.getElementById('main');
  document.getElementById('text').textContent = o.text || '';
  document.getElementById('icon').textContent = o.icon === 'warn' ? '⚠️' : o.icon === 'error' ? '⛔' : '';
  let input = null;
  if (o.input !== undefined) {
    input = document.createElement('input');
    input.id = 'input';
    input.value = o.input || '';
    main.append(input);
    setTimeout(() => { input.focus(); input.select(); }, 50);
  }
  if (o.table) {
    const wrap = document.createElement('div');
    wrap.id = 'tableWrap';
    wrap.className = 'scroll';
    const t = document.createElement('table');
    t.className = 'list';
    const head = document.createElement('tr');
    for (const c of o.table.columns) { const th = document.createElement('th'); th.textContent = c; head.append(th); }
    t.append(head);
    for (const row of o.table.rows) {
      const tr = document.createElement('tr');
      for (const v of row) { const td = document.createElement('td'); td.textContent = v; td.title = v; tr.append(td); }
      t.append(tr);
    }
    if (!o.table.rows.length) { const tr = document.createElement('tr'); const td = document.createElement('td'); td.colSpan = o.table.columns.length; td.className = 'muted'; td.textContent = o.table.empty || ''; tr.append(td); t.append(tr); }
    wrap.append(t);
    main.prepend(wrap);
  }
  const answer = v => window.deck.send('box:answer', v === 'input' ? input.value : v);
  const bar = document.getElementById('buttons');
  let primary = null;
  for (const b of o.buttons || []) {
    const el = document.createElement('button');
    el.textContent = b.label;
    if (b.kind) el.className = b.kind;
    el.addEventListener('click', () => answer(b.value));
    bar.append(el);
    if (b.kind) primary = b;
  }
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') answer((o.buttons && o.buttons[0]) ? o.buttons[0].value : null);
    if (e.key === 'Enter' && primary && (input || !o.buttons.some(b => b.kind === 'danger'))) answer(primary.value);
  });
})();
