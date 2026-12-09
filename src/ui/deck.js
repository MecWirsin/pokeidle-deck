'use strict';
// A barra, os cabeçalhos das contas e a barra de baixo. As páginas das contas ficam por cima, onde está o .body.
const $ = id => document.getElementById(id);
const act = (action, extra = {}) => window.deck.send('ui:action', { action, ...extra });
const below = el => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.bottom + 2 }; };
const belowRight = el => { const r = el.getBoundingClientRect(); return { x: r.right, y: r.bottom + 2 }; };
let state = null;
let built = false;
const panes = [];

if (window.deck.platform === 'darwin') document.body.classList.add('mac');

function button(cls, text, title, onClick) {
  const b = document.createElement('button');
  b.className = cls;
  b.textContent = text;
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

function buildPanes(n) {
  const host = $('panes');
  for (let i = 0; i < n; i++) {
    const pane = document.createElement('div');
    pane.className = 'pane';
    const head = document.createElement('div');
    head.className = 'head';
    head.addEventListener('dblclick', e => { if (e.target === head || e.target.classList.contains('info') || e.target.classList.contains('name')) act('focus', { index: i }); });
    const dot = document.createElement('span'); dot.className = 'dot'; dot.textContent = '●';
    const name = document.createElement('span'); name.className = 'name';
    const info = document.createElement('span'); info.className = 'info';
    const ext = document.createElement('span'); ext.style.display = 'inline-flex';
    const vote = button('hb vote', '🗳 Votar', '', () => act('vote', { index: i }));
    const pvp = button('hb hide-compact', '⚔', '', () => act('pvp', { index: i }));
    pvp.addEventListener('contextmenu', e => { e.preventDefault(); act('pvpMenu', { index: i, at: belowRight(pvp) }); });
    const restock = button('hb hide-compact', '🛒', '', () => act('restock', { index: i }));
    const lives = button('hb lives', 'lives ▾', '', () => act('paneLives', { index: i, at: below(lives) }));
    const mute = button('hb', '🔊', 'Ligar / desligar o som desta conta', () => act('mute', { index: i }));
    const reload = button('hb', '⟳', 'Recarregar limpo: apaga o cache do jogo (e os service workers do site) e recarrega. O login e as extensões ficam', () => act('reload', { index: i }));
    const focus = button('hb', '⤢', 'Ampliar esta conta / voltar (duplo clique no cabeçalho faz o mesmo)', () => act('focus', { index: i }));
    const power = button('hb', '⏻', 'Desligar esta conta: o jogo, as extensões, as lives e o voto dela param (ela continua aqui no deck)', () => act('power', { index: i }));
    head.append(dot, name, info, ext, vote, pvp, restock, lives, mute, reload, focus, power);
    const body = document.createElement('div');
    body.className = 'body';
    const off = document.createElement('div');
    off.className = 'offnote';
    off.style.display = 'none';
    off.addEventListener('dblclick', () => act('focus', { index: i }));
    body.append(off);
    pane.append(head, body);
    host.append(pane);
    panes.push({ pane, dot, name, info, ext, vote, pvp, restock, lives, mute, reload, focus, power, body, off, extKey: '' });
    new ResizeObserver(sendRects).observe(body);
  }
}

function sendRects() {
  if (!built) return;
  window.deck.send('ui:rects', panes.map(p => {
    const r = p.body.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }));
}

function render(s) {
  state = s;
  if (!built) { buildPanes(s.panes.length); built = true; }
  document.body.classList.toggle('fullscreen', s.fullscreen);
  const host = $('panes');
  const layoutBefore = host.className;
  host.className = s.layout;
  document.body.classList.toggle('compact', s.layout === 'Columns');
  for (const b of document.querySelectorAll('[data-layout]')) b.classList.toggle('on', b.dataset.layout === s.layout);

  const accounts = $('accounts');
  if (accounts.children.length !== s.names.length) {
    accounts.textContent = '';
    s.names.forEach((_, i) => {
      const b = button('tb', '', 'Clique: ampliar esta conta (de novo: voltar). Botão direito: mais opções', () => act('account', { index: i }));
      b.addEventListener('contextmenu', e => { e.preventDefault(); act('accountMenu', { index: i, at: below(b) }); });
      accounts.append(b);
    });
  }
  s.names.forEach((n, i) => {
    const b = accounts.children[i];
    b.textContent = n;
    b.classList.toggle('on', s.layout === 'Focus' && s.focused === i);
  });
  $('echo').textContent = s.echo ? '⇄ Eco ligado' : '⇄ Eco';
  $('echo').classList.toggle('hot', s.echo);
  $('zoom').textContent = `Zoom ${Math.round(s.zoom * 100)}% ▾`;
  $('zoomOut').disabled = s.zoomMin;
  $('zoomIn').disabled = s.zoomMax;
  $('ultra').textContent = s.ultra ? '⚡ ULTRA ligado' : '⚡ ULTRA';
  $('ultra').classList.toggle('hot', s.ultra);
  $('lives').textContent = s.livesOn ? 'Lives: ligadas ▾' : 'Lives: desligadas ▾';
  $('kick').style.display = s.kick ? '' : 'none';
  $('twitch').style.display = s.twitch ? '' : 'none';
  $('sniper').style.display = s.sniper ? '' : 'none';

  s.panes.forEach((h, i) => {
    const p = panes[i];
    p.pane.classList.toggle('focused', s.layout === 'Focus' && s.focused === i);
    p.dot.className = 'dot ' + h.dot;
    p.name.textContent = h.name;
    p.info.textContent = h.info;
    p.info.title = h.infoTip || h.info || '';
    p.mute.textContent = h.muted ? '🔇' : '🔊';
    p.power.title = h.off ? 'Ligar esta conta' : 'Desligar esta conta: o jogo, as extensões, as lives e o voto dela param (ela continua aqui no deck)';
    for (const b of [p.vote, p.pvp, p.restock, p.lives, p.mute, p.reload, p.focus]) b.style.display = h.off ? 'none' : '';
    p.off.style.display = h.off ? '' : 'none';
    p.off.textContent = `${h.name} desligada\n\nNada roda nela: jogo, extensões, lives e voto ficam parados.\nLigue no ⏻ do cabeçalho.`;
    p.restock.className = 'hb hide-compact ' + (h.restock.state === 'ligada' ? 'on' : h.restock.state === 'esperando' ? 'wait' : 'off-state');
    p.restock.title = h.restock.tip || 'Recompra desligada: clique para configurar e ligar (pokebolas, revives e poções no Market do NPC)';
    if (s.layout === 'Columns' && !h.restock.on) p.restock.style.display = 'none';
    p.pvp.className = 'hb hide-compact ' + (h.pvp.state === 'na fila' ? 'on' : h.pvp.state === 'esperando' ? 'wait' : 'off-state');
    p.pvp.title = h.pvp.tip || 'Fila de PvP desligada: clique para ligar. Botão direito: as partidas e a velocidade';
    if (s.layout === 'Columns' && !h.pvp.on) p.pvp.style.display = 'none';
    p.lives.disabled = !h.lives.enabled;
    p.lives.className = 'hb lives' + (h.lives.closed ? ' closed' : '');
    p.lives.title = h.lives.tip;
    if (h.vote && !h.off) {
      p.vote.style.display = '';
      p.vote.textContent = s.layout === 'Columns' && !h.vote.ready ? '🗳' : h.vote.text;
      p.vote.disabled = false;
      p.vote.className = 'hb vote' + (h.vote.ready ? ' vote-ready' : '');
      p.vote.title = h.vote.tip;
    } else {
      p.vote.style.display = 'none';
    }
    const key = JSON.stringify(h.extensions);
    if (key !== p.extKey) {
      p.extKey = key;
      p.ext.textContent = '';
      for (const e of h.extensions) {
        const b = button('hb', '', e.name, () => act('extension', { index: i, id: e.id, at: belowRight(b) }));
        if (e.icon) { const img = document.createElement('img'); img.src = e.icon; img.onerror = () => { b.textContent = '🧩'; }; b.append(img); } else b.textContent = '🧩';
        p.ext.append(b);
      }
    }
  });

  $('ram').textContent = s.ram.text;
  $('ram').title = s.ram.tip;
  $('vote').textContent = s.vote.text;
  $('vote').className = s.vote.ready ? 'ready' : 'muted';
  $('diag').textContent = s.diag;
  if (layoutBefore !== host.className) requestAnimationFrame(sendRects);
}

for (const b of document.querySelectorAll('[data-layout]')) b.addEventListener('click', () => act('layout', { value: b.dataset.layout }));
$('echo').addEventListener('click', () => act('echo'));
$('zoomOut').addEventListener('click', () => act('zoomOut'));
$('zoomIn').addEventListener('click', () => act('zoomIn'));
$('zoom').addEventListener('click', () => act('zoomMenu', { at: below($('zoom')) }));
$('fullscreen').addEventListener('click', () => act('fullscreen'));
$('ultra').addEventListener('click', () => act('ultra'));
$('ultraMenu').addEventListener('click', () => act('ultraMenu', { at: below($('ultraMenu')) }));
$('extensions').addEventListener('click', () => act('extensions'));
$('sniper').addEventListener('click', () => act('sniperMenu', { at: below($('sniper')) }));
$('lives').addEventListener('click', () => act('livesMenu', { at: below($('lives')) }));
$('kick').addEventListener('click', () => act('pointsMenu', { site: 'Kick', at: below($('kick')) }));
$('twitch').addEventListener('click', () => act('pointsMenu', { site: 'Twitch', at: below($('twitch')) }));
$('diag').addEventListener('click', () => act('diag'));
$('ram').addEventListener('click', () => act('ramInfo'));
window.addEventListener('resize', sendRects);
document.addEventListener('keydown', e => { if (e.key === 'F11') { e.preventDefault(); act('fullscreen'); } });

window.deck.on('ui:state', s => { render(s); if (!sendRects.sent) { sendRects.sent = true; requestAnimationFrame(sendRects); } });
window.deck.send('ui:ready');
