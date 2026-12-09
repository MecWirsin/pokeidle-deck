'use strict';
const $ = id => document.getElementById(id);
const BR = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });
const N = v => BR.format(Math.round(Number(v) || 0));
const MAX = 10000000;
const GOLDEN = 70070;
const KNOWN_BALLS = [{ id: 1, name: 'Poke Ball' }, { id: 2, name: 'Great Ball' }, { id: 3, name: 'Super Ball' }, { id: 4, name: 'Ultra Ball' }];
const KNOWN_POTIONS = [
  { id: 200, name: 'Small Potion', price: 50, heal: 60 }, { id: 201, name: 'Great Potion', price: 150, heal: 150 },
  { id: 202, name: 'Ultra Potion', price: 400, heal: 400 }, { id: 203, name: 'Hyper Potion', price: 800, heal: 1000 },
  { id: 204, name: 'Ultimate Potion', price: 1500, heal: 3000 }, { id: GOLDEN, name: 'Golden Potion', price: 0, heal: 0 },
];
let index = 0;
let config = null;
let loading = false;

const parseNum = s => Math.min(MAX, Math.max(0, parseInt(String(s).replace(/\D/g, ''), 10) || 0));
function numberField(id, max = MAX) {
  const el = $(id);
  el.addEventListener('change', () => { el.value = N(Math.min(max, parseNum(el.value))); apply(); });
  el.addEventListener('keydown', e => { if (e.key === 'Enter') el.blur(); });
  return el;
}
const fields = ['ballQty', 'ballBelow', 'reviveQty', 'reviveBelow', 'potionQty', 'potionBelow'].map(id => numberField(id));
numberField('goldFloor', 1e12);

function potionText(p) {
  const parts = [p.name || `item ${p.id}`];
  if (p.price > 0) parts.push(`${N(p.price)} ouro`);
  if (p.healPct > 0) parts.push(`${Math.round(p.healPct * 100)}% do HP`);
  else if (p.heal > 0) parts.push(`${N(p.heal)} HP`);
  return parts.join(' · ');
}

function fill(select, choices, selected) {
  if (!choices.some(c => c.id === selected)) choices.push({ id: selected, text: `item ${selected}` });
  const key = JSON.stringify(choices);
  if (select.dataset.key === key) return;
  if (document.activeElement === select) return;
  select.dataset.key = key;
  loading = true;
  select.textContent = '';
  for (const c of choices) { const o = document.createElement('option'); o.value = c.id; o.textContent = c.text; select.append(o); }
  select.value = String(selected);
  loading = false;
}

function apply() {
  if (loading || !config) return;
  config.On = $('on').checked;
  config.Balls.On = $('ballsOn').checked;
  config.Balls.Id = parseInt($('ball').value, 10) || config.Balls.Id;
  config.Balls.Buy = parseNum($('ballQty').value);
  config.Balls.Below = parseNum($('ballBelow').value);
  config.Revives.On = $('revivesOn').checked;
  config.Revives.Buy = parseNum($('reviveQty').value);
  config.Revives.Below = parseNum($('reviveBelow').value);
  config.Potions.On = $('potionsOn').checked;
  config.Potions.Id = parseInt($('potion').value, 10) || 0;
  config.Potions.Buy = parseNum($('potionQty').value);
  config.Potions.Below = parseNum($('potionBelow').value);
  config.PotionFirst = $('potionFirst').checked;
  config.GoldFloor = Math.min(1e12, parseNum($('goldFloor').value));
  window.deck.send('restock:apply', { index, config });
  show(lastStatus);
}

let lastStatus = null;
function show(s) {
  lastStatus = s;
  const connected = !!(s && s.connected);
  const st = $('state');
  st.textContent = !config.On ? 'desligada' : !connected ? 'esperando o jogo conectar' : s.paused ? 'em pausa: 3 compras falharam' : s.nick ? `ligada na conta ${s.nick}` : 'ligada';
  st.className = 'pill ' + (!config.On ? '' : !connected ? 'warn' : s.paused ? 'bad' : 'ok');
  st.title = !config.On ? 'Desligada. Ligada, ela confere o estoque a cada segundo e compra o que faltar.'
    : !connected ? 'Ligada, esperando o jogo conectar (a conta precisa estar no jogo, não na tela de login).'
      : s.paused ? 'Ligada, em pausa: 3 compras seguidas não deram certo (volta sozinha em 2 min; veja o registro).' : 'Ligada.';
  const balls = s && s.balls && s.balls.length ? s.balls : KNOWN_BALLS;
  fill($('ball'), balls.map(b => ({ id: b.id, text: b.price > 0 ? `${b.name} · ${N(b.price)} ouro` : b.name || `bola ${b.id}` })), config.Balls.Id);
  const potions = s && s.potions && s.potions.length ? s.potions.slice() : KNOWN_POTIONS.slice();
  if (!potions.some(p => p.id === GOLDEN)) potions.push({ id: GOLDEN, name: 'Golden Potion (fora do NPC agora)', price: 0, heal: 0 });
  fill($('potion'), [{ id: 0, text: 'Melhor custo-benefício (automático)' }, ...potions.map(p => ({ id: p.id, text: potionText(p) }))], config.Potions.Id);
  if (!connected) {
    $('ballInfo').textContent = $('reviveInfo').textContent = 'na mochila: —';
    $('potionHave').textContent = 'na mochila (todas): —';
    $('ballInfo').style.color = '';
    $('reviveBuy').textContent = 'sempre o mais barato';
    $('potionInfo').textContent = 'Custo-benefício: esperando o jogo conectar.';
    $('gold').textContent = '';
  } else {
    const ball = (s.balls || []).find(b => b.id === config.Balls.Id);
    $('ballInfo').textContent = ball ? `na mochila: ${N(ball.have)}` : 'não está à venda no NPC';
    $('ballInfo').style.color = ball ? '' : 'var(--warn-ink)';
    const revives = s.revives || [];
    $('reviveInfo').textContent = `na mochila: ${N(revives.reduce((n, r) => n + (r.have || 0), 0))}`;
    $('reviveInfo').title = revives.map(r => `${r.name}: ${N(r.have)}`).join('\n');
    $('reviveBuy').textContent = revives.length ? `sempre o mais barato · agora: ${revives[0].name}, ${N(revives[0].price)} ouro` : 'sempre o mais barato';
    $('potionHave').textContent = `na mochila (todas): ${N((s.potions || []).reduce((n, p) => n + (p.have || 0), 0))}`;
    const lines = [];
    if (typeof s.maxHp === 'number' && typeof s.threshold === 'number') {
      const costs = (s.potions || []).filter(p => typeof p.cost === 'number').sort((a, b) => a.cost - b.cost)
        .map(p => `${p.name} ${p.cost.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
      lines.push(`Ouro por HP útil no ativo (${N(s.maxHp)} HP, poção abaixo de ${Math.round(s.threshold * 100)}%): ` + costs.join(' · '));
    } else lines.push('Custo-benefício: esperando o jogo mandar o pokémon ativo.');
    const chosen = (s.potions || []).find(p => p.id === s.potionId);
    if (chosen) lines.push(`Compra: ${chosen.name}` + (s.queueFirst === chosen.id ? ' (1ª na fila do "Usar Poções")' : ''));
    $('potionInfo').textContent = lines.join('\n');
    $('gold').textContent = `ouro agora: ${N(s.gold)}`;
  }
  const log = (s && s.log) || [];
  $('logCount').textContent = String(log.length);
  const text = log.join('\n');
  if ($('log').value !== text) { $('log').value = text; $('log').scrollTop = $('log').scrollHeight; }
}

$('logToggle').addEventListener('click', () => {
  const open = $('log').style.display !== 'block';
  $('log').style.display = open ? 'block' : 'none';
  $('logToggle').textContent = open ? '▾ Registro' : '▸ Registro';
});
$('logCount').addEventListener('click', () => $('logToggle').click());
$('close').addEventListener('click', () => window.close());
document.addEventListener('keydown', e => { if (e.key === 'Escape') window.close(); });
for (const id of ['on', 'ballsOn', 'revivesOn', 'potionsOn', 'potionFirst']) $(id).addEventListener('change', apply);
$('ball').addEventListener('change', apply);
$('potion').addEventListener('change', apply);

(async () => {
  const d = await window.deck.invoke('win:init');
  index = d.index;
  config = d.config;
  document.title = `Recompra · ${d.account}`;
  loading = true;
  $('on').checked = config.On;
  $('ballsOn').checked = config.Balls.On;
  $('ballQty').value = N(config.Balls.Buy);
  $('ballBelow').value = N(config.Balls.Below);
  $('revivesOn').checked = config.Revives.On;
  $('reviveQty').value = N(config.Revives.Buy);
  $('reviveBelow').value = N(config.Revives.Below);
  $('potionsOn').checked = config.Potions.On;
  $('potionQty').value = N(config.Potions.Buy);
  $('potionBelow').value = N(config.Potions.Below);
  $('potionFirst').checked = config.PotionFirst;
  $('goldFloor').value = N(config.GoldFloor);
  loading = false;
  show(null);
  window.deck.on('restock:status', show);
})();
void fields;
