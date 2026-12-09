'use strict';
const $ = id => document.getElementById(id);
const alert2 = (text, icon) => window.deck.invoke('box:alert', { title: 'Extensões das contas', text, icon, buttons: [{ label: 'OK', value: 1, kind: 'primary' }] });
let names = [];
let list = [];
let selected = null;

const account = () => parseInt($('account').value, 10) || 0;

async function run(fn) {
  document.body.style.cursor = 'wait';
  for (const b of document.querySelectorAll('button')) b.disabled = true;
  try {
    const msg = await fn();
    if (msg) await alert2(msg);
  } catch (e) {
    await alert2(String(e && e.message ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'warn');
  } finally {
    document.body.style.cursor = '';
    for (const b of document.querySelectorAll('button')) b.disabled = false;
  }
}

function render() {
  const rows = $('rows');
  rows.textContent = '';
  for (const e of list) {
    const tr = document.createElement('tr');
    if (e.id === selected) tr.className = 'sel';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = e.enabled;
    check.addEventListener('click', ev => ev.stopPropagation());
    check.addEventListener('change', () => run(async () => { list = await window.deck.invoke('ext:enable', { index: account(), id: e.id, enabled: check.checked }); render(); }));
    const td0 = document.createElement('td'); td0.append(check);
    const td1 = document.createElement('td');
    if (e.icon) { const img = document.createElement('img'); img.src = e.icon; img.onerror = () => img.remove(); td1.append(img); }
    td1.append(document.createTextNode(e.name));
    const td2 = document.createElement('td'); td2.className = 'muted'; td2.textContent = e.version;
    const td3 = document.createElement('td'); td3.className = 'muted small'; td3.textContent = e.id;
    tr.append(td0, td1, td2, td3);
    tr.addEventListener('click', () => { selected = e.id; render(); });
    rows.append(tr);
  }
}

async function refresh() { list = await window.deck.invoke('ext:list', account()); if (!list.some(e => e.id === selected)) selected = null; render(); }

function pick(title, hint, items, multi, verb) {
  return new Promise(resolve => {
    $('pickTitle').textContent = title;
    $('pickHint').textContent = hint;
    $('pickOk').textContent = verb;
    const box = $('pickList');
    box.textContent = '';
    items.forEach((it, n) => {
      const l = document.createElement('label');
      const input = document.createElement('input');
      input.type = multi ? 'checkbox' : 'radio';
      input.name = 'pick';
      input.value = n;
      if (!multi && n === 0) input.checked = true;
      l.append(input, document.createTextNode(it));
      box.append(l);
    });
    $('pick').style.display = 'flex';
    const done = ok => {
      $('pick').style.display = 'none';
      resolve(ok ? [...box.querySelectorAll('input')].filter(i => i.checked).map(i => +i.value) : null);
    };
    $('pickOk').onclick = () => done(true);
    $('pickCancel').onclick = () => done(false);
  });
}

$('add').addEventListener('click', e => { e.stopPropagation(); const m = $('addMenu'); m.style.display = m.style.display === 'block' ? 'none' : 'block'; m.style.bottom = '36px'; m.style.left = '0'; });
document.addEventListener('click', () => { $('addMenu').style.display = 'none'; });
for (const item of document.querySelectorAll('#addMenu div')) {
  item.addEventListener('click', () => run(async () => {
    const all = $('all').checked;
    const index = account();
    if (item.dataset.a === 'chrome') {
      const found = await window.deck.invoke('ext:chrome');
      if (!found.length) return 'Não achei extensões no seu Google Chrome.';
      const chosen = await pick('Importar do Chrome', 'Marque as extensões do seu Chrome que vão para a conta.', found.map(f => f.Name), true, 'Importar');
      if (!chosen || !chosen.length) return null;
      const msg = await window.deck.invoke('ext:importChrome', { index, all, list: chosen.map(n => found[n].ChromeId) });
      await refresh();
      return msg;
    }
    if (item.dataset.a === 'store') {
      const link = await window.deck.invoke('box:alert', { title: 'Da Chrome Web Store', text: 'Cole o link da extensão na Chrome Web Store (ou só o ID dela):', input: '',
        buttons: [{ label: 'Cancelar', value: null }, { label: 'Adicionar', value: 'input', kind: 'primary' }] });
      if (!link || !link.trim()) return null;
      const msg = await window.deck.invoke('ext:webstore', { index, all, link });
      await refresh();
      return msg;
    }
    const msg = await window.deck.invoke('ext:folder', { index, all });
    await refresh();
    return msg;
  }));
}

$('remove').addEventListener('click', () => run(async () => {
  const e = list.find(x => x.id === selected);
  if (!e) return 'Clique na extensão na lista.';
  const ok = await window.deck.invoke('box:alert', { title: 'Extensões das contas', text: `Remover "${e.name}" de ${names[account()]}?\n\nAs configurações dela nesta conta vão junto.`,
    buttons: [{ label: 'Cancelar', value: 0 }, { label: 'Remover', value: 1, kind: 'danger' }] });
  if (ok !== 1) return null;
  list = await window.deck.invoke('ext:remove', { index: account(), id: e.id });
  render();
  return null;
}));

$('options').addEventListener('click', () => run(async () => {
  if (!selected) return 'Clique na extensão na lista.';
  return window.deck.invoke('ext:options', { index: account(), id: selected });
}));

$('settings').addEventListener('click', () => run(async () => {
  const e = list.find(x => x.id === selected);
  if (!e) return 'Escolha a conta lá em cima e clique na extensão na lista.';
  const sources = await window.deck.invoke('ext:sources', { index: account(), id: e.id });
  if (!sources.length) return `Não achei configurações de "${e.name}" em outro lugar.\n\nProcurei no Chrome e nas outras contas do deck.`;
  const fmt = s => { const d = new Date(s.Changed); const p = n => String(n).padStart(2, '0'); return `${s.Label} · mudou em ${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())} · ${Math.max(1, Math.round(s.Size / 1024))} KB`; };
  const chosen = await pick(`Trazer configurações para ${names[account()]}`,
    `De onde vêm as configurações de "${e.name}"? As que ${names[account()]} tem hoje ficam guardadas num backup.`, sources.map(fmt), false, 'Trazer');
  if (!chosen || !chosen.length) return null;
  const source = sources[chosen[0]];
  await window.deck.invoke('ext:queueImport', { index: account(), id: e.id, source });
  return `Combinado: as configurações de "${e.name}" vindas de ${source.Label} entram em ${names[account()]} na próxima vez que o deck abrir.\n\n` +
    'Com ele aberto, o navegador está usando esses arquivos. Feche o deck e abra de novo.';
}));

$('close').addEventListener('click', () => window.close());
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('pick').style.display !== 'flex') window.close(); });
$('account').addEventListener('change', () => { selected = null; refresh(); });

(async () => {
  const d = await window.deck.invoke('win:init');
  names = d.names;
  names.forEach((n, i) => { const o = document.createElement('option'); o.value = i; o.textContent = n; $('account').append(o); });
  await refresh();
})();
