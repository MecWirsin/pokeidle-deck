'use strict';
const $ = id => document.getElementById(id);
const N = v => Math.round(Number(v) || 0).toLocaleString('pt-BR');
const DEFAULT_COST = [300, 500, 1000];
const SHORT = ['XP', 'Captura', 'Shiny'];
let names = [];
let site = 'Twitch';
let context = null;
let note = '';
let busy = false;
let checks = 0;
const counts = [];
const costs = [];

const account = () => parseInt($('account').value, 10) || 0;
const channel = () => $('channel').value.trim().replace(/\/+$/, '').replace(/^.*\//, '').replace(/^@/, '').toLowerCase();
const values = () => counts.map(c => Math.min(999, Math.max(0, parseInt(c.value, 10) || 0)));
const cost = k => (context && context.rewards[k] ? context.rewards[k].cost : DEFAULT_COST[k]);
const total = () => values().reduce((s, n, k) => s + n * cost(k), 0);
const describe = cs => cs.map((n, k) => (n > 0 ? `${n} ${SHORT[k]}` : null)).filter(Boolean).join(' + ');

function refusal() {
  const c = context;
  if (!c) return 'Confira o saldo antes.';
  if (total() === 0) return 'Escolha quantos de cada bônus.';
  const v = values();
  for (let k = 0; k < 3; k++) {
    if (!v[k]) continue;
    if (!c.rewards[k]) return `O canal ${c.channel} na ${c.site} não tem o bônus ${names[k]} do PokeIdle.`;
    if (c.rewards[k].blocked) return `${names[k]}: ${c.rewards[k].blocked}.`;
  }
  if (c.owner) return null;
  return total() > (c.points || 0) ? `Saldo insuficiente: precisa de ${N(total())} pontos e a conta tem ${N(c.points || 0)}.` : null;
}

function update() {
  const c = context;
  const v = values();
  for (let k = 0; k < 3; k++) {
    const r = c && c.rewards[k];
    const state = !c ? '' : !r ? ' (o canal não tem)' : r.blocked ? ` (${r.blocked})` : '';
    costs[k].textContent = `× ${N(cost(k))} = ${N(v[k] * cost(k))} pontos${state}`;
  }
  $('balance').textContent = !c ? note
    : c.owner ? `${c.login || 'A conta'} é o dono do canal ${c.channel} na ${c.site}: pontos infinitos (∞).`
      : `${c.login || 'A conta'} tem ${N(c.points || 0)} pontos em ${c.channel} na ${c.site}.`;
  $('balance').className = c ? '' : 'muted';
  const why = busy || !c ? null : refusal();
  $('total').textContent = `Total: ${N(total())} pontos`
    + (!c ? '' : c.owner ? ' (dono do canal: não precisa de saldo)' : total() <= (c.points || 0) ? ` (sobram ${N((c.points || 0) - total())})` : '')
    + (why ? '\n' + why : '');
  $('total').className = why ? 'bad' : c ? 'ok' : '';
  $('redeem').textContent = total() > 0 ? `Resgatar ${N(total())} pontos` : 'Resgatar';
  $('redeem').disabled = busy || refusal() !== null;
  for (const el of [$('check'), $('account'), $('channel'), ...counts, ...document.querySelectorAll('.seg button')]) el.disabled = busy;
}

function add(line) {
  const d = document.createElement('div');
  d.textContent = line;
  if (/erro/i.test(line) || line.startsWith('Parou')) d.className = 'w';
  $('progress').append(d);
  $('progress').scrollTop = $('progress').scrollHeight;
}

async function check() {
  if (busy) return;
  const n = ++checks;
  context = null;
  const ch = channel();
  note = !ch ? 'Escreva o canal.' : `Conferindo o saldo em ${ch} na ${site}…`;
  update();
  if (!ch) return;
  const r = await window.deck.invoke('bulk:check', { account: account(), site, channel: ch });
  if (n !== checks || !r) return;
  context = r.context || null;
  note = r.error || '';
  update();
}

for (const b of document.querySelectorAll('.seg button')) {
  b.addEventListener('click', () => {
    site = b.dataset.s;
    for (const x of document.querySelectorAll('.seg button')) x.classList.toggle('on', x === b);
    check();
  });
}
$('account').addEventListener('change', check);
$('channel').addEventListener('change', check);
$('channel').addEventListener('keydown', e => { if (e.key === 'Enter') check(); });
$('check').addEventListener('click', check);
$('cancel').addEventListener('click', () => { if (busy) window.deck.send('bulk:cancel'); else window.close(); });
$('redeem').addEventListener('click', async () => {
  const c = context;
  if (busy || !c || refusal()) return;
  const v = values();
  const ok = await window.deck.invoke('bulk:confirm',
    `Resgatar ${describe(v)} em ${c.channel} na ${c.site} com a conta ${$('account').selectedOptions[0].textContent}` +
    (c.login ? ` (${c.site}: ${c.login})` : '') + '?\n\n' +
    (c.owner ? `É o dono do canal (pontos infinitos): ${N(total())} pontos em bônus.` : `Gasta ${N(total())} dos ${N(c.points || 0)} pontos.`));
  if (!ok) return;
  busy = true;
  checks++;
  $('progress').textContent = '';
  $('cancel').textContent = 'Parar';
  update();
  window.deck.send('bulk:run', { account: account(), site, channel: c.channel, counts: v });
});

window.deck.on('bulk:progress', add);
window.deck.on('bulk:context', c => { context = c; note = ''; update(); });
window.deck.on('bulk:done', () => { busy = false; $('cancel').textContent = 'Cancelar'; update(); });

(async () => {
  const d = await window.deck.invoke('win:init');
  names = d.names;
  d.accounts.forEach((n, i) => { const o = document.createElement('option'); o.value = i; o.textContent = n; $('account').append(o); });
  $('account').value = d.account;
  $('channel').value = d.channel;
  names.forEach((n, k) => {
    const row = document.createElement('div');
    row.className = 'kind';
    const label = document.createElement('span'); label.textContent = n;
    const input = document.createElement('input'); input.type = 'number'; input.min = 0; input.max = 999; input.value = 0;
    input.addEventListener('input', update);
    const c = document.createElement('span'); c.className = 'muted';
    row.append(label, input, c);
    $('kinds').append(row);
    counts.push(input);
    costs.push(c);
  });
  update();
  check();
})();
