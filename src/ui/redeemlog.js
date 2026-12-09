'use strict';
const $ = id => document.getElementById(id);
let site = '';
let lines = [];
const BAD = /sem resgate do deck|gastos fora/i;
const OK = /resgatou/i;
const WARN = /erro|recus|não |falh|parou|sem resposta|vincul|voltaram|devolv/i;

function parse(line) {
  // "dd/mm/aa hh:mm  Conta · Site · canal: o que houve"
  const m = /^(\S+ \S+)\s+(.*?) · (Kick|Twitch) · (.*)$/.exec(line);
  if (!m) return { time: '', account: '', site: '', channel: '', what: line };
  const colon = m[4].indexOf(': ');
  return { time: m[1], account: m[2], site: m[3], channel: colon > 0 ? m[4].slice(0, colon) : '', what: colon > 0 ? m[4].slice(colon + 2) : m[4] };
}

function render() {
  const q = $('search').value.trim().toLowerCase();
  const rows = $('rows');
  rows.textContent = '';
  const shown = lines.map(parse).filter(r => (!site || r.site === site) && (!q || (r.channel + ' ' + r.what + ' ' + r.account).toLowerCase().includes(q))).reverse();
  for (const r of shown) {
    const tr = document.createElement('tr');
    for (const v of [r.time, r.account, r.site, r.channel]) { const td = document.createElement('td'); td.textContent = v; td.title = v; tr.append(td); }
    const td = document.createElement('td');
    td.className = 'what ' + (BAD.test(r.what) ? 'bad' : OK.test(r.what) ? 'ok' : WARN.test(r.what) ? 'warn' : '');
    td.textContent = r.what;
    tr.append(td);
    rows.append(tr);
  }
  if (!shown.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.className = 'muted what';
    td.textContent = lines.length ? 'Nada com esse filtro.' : 'Nenhum resgate ainda. Escolha o bônus de cada conta em Lives → Config…; o baú da Twitch vem ligado de fábrica.';
    tr.append(td);
    rows.append(tr);
  }
  $('open').disabled = $('account').value === '';
  $('open').title = $('account').value === '' ? 'Escolha uma conta para abrir o arquivo dela.' : '';
}

const account = () => ($('account').value === '' ? null : +$('account').value);
async function load() { lines = await window.deck.invoke('log:get', account()); render(); }

for (const b of document.querySelectorAll('.seg button')) {
  b.addEventListener('click', () => {
    site = b.dataset.s;
    for (const x of document.querySelectorAll('.seg button')) x.classList.toggle('on', x === b);
    render();
  });
}
$('search').addEventListener('input', render);
$('account').addEventListener('change', load);
$('open').addEventListener('click', () => { if (account() !== null) window.deck.send('log:open', account()); });
$('clear').addEventListener('click', async () => { if (await window.deck.invoke('log:clear', account())) load(); });
$('close').addEventListener('click', () => window.close());
document.addEventListener('keydown', e => { if (e.key === 'Escape') window.close(); });
window.deck.on('log:changed', load);

(async () => {
  const d = await window.deck.invoke('win:init');
  d.names.forEach((n, i) => { const o = document.createElement('option'); o.value = i; o.textContent = n; $('account').append(o); });
  await load();
})();
