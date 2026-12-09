'use strict';
const $ = id => document.getElementById(id);
const REWARDS = [[null, 'Não resgatar'], ['Xp', '+15% XP · 300'], ['Capture', '+15% Captura · 500'], ['Lure', '+15% Shiny · 1000']];
const parse = text => [...new Set(text.split(/[\r\n, ]+/).map(x => x.trim().replace(/\/+$/, '')).map(x => x.slice(x.lastIndexOf('/') + 1).replace(/^@/, '').toLowerCase()).filter(Boolean))];
const count = n => (n === 0 ? 'nenhum' : n === 1 ? '1 canal' : `${n} canais`);
let rows = [];

function select(value) {
  const s = document.createElement('select');
  for (const [v, t] of REWARDS) { const o = document.createElement('option'); o.value = v || ''; o.textContent = t; s.append(o); }
  s.value = value || '';
  return s;
}

(async () => {
  const d = await window.deck.invoke('win:init');
  $('twitch').value = d.twitch.join('\n');
  $('kick').value = d.kick.join('\n');
  $('twitchLives').value = d.twitchLives;
  $('twitchLives').max = d.twitchMax;
  $('kickLives').value = d.kickLives;
  $('kickLives').max = d.kickMax;
  $('claim').checked = d.claim;
  const upd = () => { $('twitchCount').textContent = count(parse($('twitch').value).length); $('kickCount').textContent = count(parse($('kick').value).length); };
  $('twitch').addEventListener('input', upd);
  $('kick').addEventListener('input', upd);
  upd();
  d.names.forEach((n, i) => {
    const tr = document.createElement('tr');
    const name = document.createElement('td'); name.textContent = n; name.title = n;
    const k = select(d.redeemKick[i]); const t = select(d.redeemTwitch[i]);
    const g = document.createElement('label'); g.className = 'switch';
    const gi = document.createElement('input'); gi.type = 'checkbox'; gi.checked = d.guard[i] !== false; g.append(gi);
    const td1 = document.createElement('td'); td1.append(k);
    const td2 = document.createElement('td'); td2.append(t);
    const td3 = document.createElement('td'); td3.append(g);
    tr.append(name, td1, td2, td3);
    $('accounts').append(tr);
    rows.push({ k, t, gi });
  });
  $('save').focus();
})();

$('cancel').addEventListener('click', () => window.close());
document.addEventListener('keydown', e => { if (e.key === 'Escape') window.close(); });
$('save').addEventListener('click', async () => {
  $('save').disabled = true;
  await window.deck.invoke('channels:save', {
    twitch: $('twitch').value, kick: $('kick').value,
    twitchLives: parseInt($('twitchLives').value, 10) || 0, kickLives: parseInt($('kickLives').value, 10) || 0,
    claim: $('claim').checked,
    redeemKick: rows.map(r => r.k.value || null), redeemTwitch: rows.map(r => r.t.value || null), guard: rows.map(r => r.gi.checked),
  });
  window.close();
});
