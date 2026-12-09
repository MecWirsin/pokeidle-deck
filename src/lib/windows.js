'use strict';
// As janelas do deck (caixas, recompra, extensões, config das lives, registro, resgate em lote) e o que elas pedem.
const fs = require('fs');
const path = require('path');
const { BrowserWindow, dialog, shell } = require('electron');
const C = require('./config');
const { evaluate } = require('./cdp');
const { lean } = require('./lives');
const { ExtensionStore, findSources, queueImport, describe } = require('./extensions');
const { TwitchGql, word, TWITCH_CLIENT_ID } = require('./redeemer');

const UI = path.join(__dirname, '..', 'ui');
const BACK = '#111117';
const init = new Map(); // id da página → o que ela recebe ao abrir
const handlers = new Map(); // id da página → funções dela (a caixa que responde, o lote…)
let getDeck = () => null;

function open(deck, file, data, opts = {}) {
  const win = new BrowserWindow({
    width: opts.width || 560, height: opts.height || 400, minWidth: opts.minWidth || 360, minHeight: opts.minHeight || 200,
    title: opts.title || 'PokeIdle Deck', backgroundColor: BACK, show: false, autoHideMenuBar: true,
    parent: opts.modal ? deck.win : undefined, modal: !!opts.modal, minimizable: !opts.modal, maximizable: !!opts.resizable,
    resizable: opts.resizable !== false,
    webPreferences: { preload: path.join(__dirname, '..', 'preload', 'ui.js'), contextIsolation: true, sandbox: true },
  });
  const id = win.webContents.id;
  init.set(id, data);
  win.on('closed', () => { init.delete(id); const h = handlers.get(id); handlers.delete(id); if (h && h.closed) h.closed(); });
  win.loadFile(path.join(UI, file));
  win.once('ready-to-show', () => win.show());
  return win;
}

/** Uma caixa: texto, botões, campo, tabela. Devolve o valor do botão (ou o texto do campo). */
function box(deck, opts) {
  return new Promise(resolve => {
    const lines = String(opts.text || '').split('\n').length;
    const height = opts.table ? 520 : Math.min(680, 170 + lines * 20 + (opts.input !== undefined ? 50 : 0));
    const win = open(deck, 'box.html', opts, { title: opts.title, width: opts.wide || opts.table ? 860 : 560, height, modal: !opts.table, resizable: !!opts.table });
    let done = false;
    handlers.set(win.webContents.id, {
      answer: v => { done = true; resolve(v); if (!win.isDestroyed()) win.close(); },
      closed: () => { if (!done) resolve(opts.buttons && opts.buttons[0] ? opts.buttons[0].value : null); },
    });
  });
}

// ---------- Recompra ----------
function openRestock(deck, index) {
  const w = deck.restockWindows[index];
  if (w && !w.isDestroyed()) { w.focus(); return; }
  const win = open(deck, 'restock.html', { index, account: deck.config.AccountNames[index], config: deck.config.Restock[index] },
    { title: `Recompra · ${deck.config.AccountNames[index]}`, width: 740, height: 660, minWidth: 700, minHeight: 560 });
  deck.restockWindows[index] = win;
  win.on('closed', () => { deck.restockWindows[index] = null; });
  setTimeout(() => deck.refreshRestock(index), 500);
}

// ---------- Extensões ----------
function openExtensions(deck) {
  if (deck.extWin && !deck.extWin.isDestroyed()) { deck.extWin.focus(); return; }
  deck.extWin = open(deck, 'extensions.html', { names: deck.config.AccountNames }, { title: 'Extensões das contas', width: 780, height: 520, minWidth: 640, minHeight: 380 });
}

function extensionList(deck, index) {
  const pane = deck.panes[index];
  return deck.store.listOf(pane.profile).map(a => ({
    id: a.Id, name: a.info.Name, version: a.info.Version || '', enabled: a.Enabled,
    icon: a.info.Icon ? 'file://' + path.join(a.info.Folder, a.info.Icon).replace(/\\/g, '/') : null,
  }));
}

async function installFolder(deck, index, all, folder) {
  const targets = all ? deck.panes : [deck.panes[index]];
  let info = null;
  for (const p of targets) info = await deck.store.install(p.profile, p.session, folder);
  deck.refreshExtensionButtons();
  return info ? `Instalada: ${info.Name}\n\nEla entra na página quando a conta for recarregada (botão ⟳ no cabeçalho dela).` : null;
}

// ---------- Config das lives ----------
function openChannels(deck) {
  if (deck.chanWin && !deck.chanWin.isDestroyed()) { deck.chanWin.focus(); return; }
  const c = deck.config;
  deck.chanWin = open(deck, 'channels.html', {
    twitch: c.TwitchChannels, kick: c.KickChannels, twitchLives: c.TwitchLives, kickLives: c.KickLives, names: c.AccountNames,
    redeemKick: c.RedeemKick, redeemTwitch: c.RedeemTwitch, claim: c.ClaimTwitchBonus, guard: c.BonusGuard,
    twitchMax: C.TWITCH_MAX, kickMax: C.KICK_MAX,
  }, { title: 'Config das lives', width: 860, height: 720, minWidth: 760, minHeight: 600 });
}

async function saveChannels(deck, d) {
  const c = deck.config;
  const list = text => [...new Set(String(text || '').split(/[\r\n, ]+/).map(x => x.trim().replace(/\/+$/, ''))
    .map(x => x.slice(x.lastIndexOf('/') + 1).replace(/^@/, '').toLowerCase()).filter(Boolean))];
  const reward = v => (C.REWARDS.includes(v) ? v : null);
  c.BonusGuard = d.guard.map(Boolean);
  c.TwitchChannels = list(d.twitch);
  c.KickChannels = list(d.kick);
  c.TwitchLives = Math.min(Math.max(0, d.twitchLives | 0), C.TWITCH_MAX);
  c.KickLives = Math.min(Math.max(0, d.kickLives | 0), C.KICK_MAX);
  c.TwitchLimit.forEach(l => C.fit(l, c.TwitchLives));
  c.KickLimit.forEach(l => C.fit(l, c.KickLives));
  c.RedeemKick = d.redeemKick.map(reward);
  c.RedeemTwitch = d.redeemTwitch.map(reward);
  c.ClaimTwitchBonus = !!d.claim;
  await deck.afterChannelsSaved();
}

// ---------- Registro dos resgates ----------
function openRedeemLog(deck) {
  if (deck.logWin && !deck.logWin.isDestroyed()) { deck.logWin.focus(); return; }
  const win = open(deck, 'redeemlog.html', { names: deck.config.AccountNames }, { title: 'Registro dos resgates', width: 920, height: 600, minWidth: 760, minHeight: 420 });
  deck.logWin = win;
  const push = () => { if (!win.isDestroyed()) win.webContents.send('log:changed'); };
  deck.redeemLog.listeners.push(push);
  win.on('closed', () => { deck.redeemLog.listeners = deck.redeemLog.listeners.filter(f => f !== push); });
}

// ---------- Resgate em lote ----------
const KINDS = ['Xp', 'Capture', 'Lure'];
const NAMES = ['+15% XP', '+15% Captura', '+15% Shiny (Secret Lure)'];
const SHORT = ['XP', 'Captura', 'Shiny'];
const PICK = " const pick = all => a.words.map(w => { const word = new RegExp(w, 'i');" +
  "  return [...all].sort((x, y) => x.cost - y.cost).find(r => word.test(r.title) && /pokeidle/i.test(r.title + ' ' + (r.prompt || r.about || ''))) ?? null; });";
const KICK_API_JS = " const head = { Accept: 'application/json', 'x-app-platform': 'web', Authorization: 'Bearer ' + a.token };" +
  " const ch = a.api + '/api/v2/channels/' + encodeURIComponent(a.channel);" +
  " const get = async url => { try { const r = await fetch(url, { cache: 'no-cache', credentials: 'include', headers: head });" +
  "  return { status: r.status, json: r.ok ? await r.json().catch(() => null) : null }; }" +
  "  catch (e) { return { status: 0, json: null, fail: (e && e.message) || String(e) }; } };";
const TWITCH_READ = "  const j = await gql('query($login:String!){currentUser{id login} user(login:$login){id channel{self{communityPoints{balance}}' +" +
  "   ' communityPointsSettings{customRewards{id title prompt cost isEnabled isPaused isInStock cooldownExpiresAt}}}}}', { login: a.channel });" +
  "  if (j?.failed) return { error: j.failed };" +
  "  const user = j?.data?.user;" +
  "  if (!user?.channel) return { error: 'canal não encontrado na Twitch' };" +
  "  const me = j?.data?.currentUser;" +
  "  const owner = !!me?.id && me.id === user.id;" +
  "  const points = user.channel.self?.communityPoints?.balance;" +
  "  if (!owner && typeof points !== 'number') return { error: 'sem o saldo na resposta (a conta entrou na Twitch?)' };" +
  "  const all = (user.channel.communityPointsSettings?.customRewards || []).filter(r => r.isEnabled).map(r => ({ id: r.id," +
  "   title: r.title || '', prompt: r.prompt ?? null, cost: r.cost, blocked: r.isPaused ? 'pausado no canal'" +
  "    : !r.isInStock ? 'esgotado no canal' : r.cooldownExpiresAt ? 'em espera no canal' : null }));" +
  "  return { channelId: user.id, points: typeof points === 'number' ? points : null, owner, login: me?.login ?? null, rewards: pick(all) };";
const KICK_READ = "  const [me, info, mine, pts, rws] = await Promise.all([get(a.api + '/api/v1/user'), get(ch), get(ch + '/me')," +
  "   get(ch + '/points'), get(ch + '/rewards')]);" +
  "  if (rws.fail) return { error: 'sem resposta da Kick: ' + rws.fail };" +
  "  if (info.status === 404 || rws.status === 404) return { error: 'canal não encontrado na Kick' };" +
  "  const user = me.json;" +
  "  const owner = mine.json?.is_broadcaster === true" +
  "   || (user?.id != null && (user.id === info.json?.user_id || user.id === info.json?.user?.id))" +
  "   || (!!user?.streamer_channel?.slug && user.streamer_channel.slug === a.channel);" +
  "  const points = pts.json?.data?.points;" +
  "  if (!owner && typeof points !== 'number') return { error: 'sem o saldo na resposta (erro ' + pts.status + '; a conta entrou na Kick?)' };" +
  "  if (!rws.json) return { error: 'os bônus do canal: erro ' + rws.status };" +
  "  const all = (rws.json.data || []).filter(r => r.is_enabled).map(r => ({ id: String(r.id), title: r.title || '', prompt: null," +
  "   about: r.description || '', cost: r.cost, blocked: r.is_paused ? 'pausado no canal' : null }));" +
  "  return { channelId: a.channel, points: typeof points === 'number' ? points : null, owner, login: user?.username ?? null, rewards: pick(all) };";
const TWITCH_REDEEM = "  const id = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');" +
  "  const r = await gql('mutation($i:RedeemCommunityPointsCustomRewardInput!){redeemCommunityPointsCustomReward(input:$i){redemption{id} error{code}}}'," +
  "   { i: { channelID: a.channelId, cost: a.cost, prompt: a.prompt, rewardID: a.rewardId, title: a.title, transactionID: id } });" +
  "  const p = r?.data?.redeemCommunityPointsCustomReward;" +
  "  if (p && !p.error && !r.errors) return { redeemed: true };" +
  "  return { error: fail(r, p) };";
const KICK_REDEEM = "  const abc = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; let t = Date.now(), id = '';" +
  "  for (let i = 0; i < 10; i++) { id = abc[t % 32] + id; t = Math.floor(t / 32); }" +
  "  for (let i = 0; i < 16; i++) id += abc[Math.floor(Math.random() * 32)];" +
  "  const r = await fetch(ch + '/rewards/' + encodeURIComponent(a.rewardId) + '/redeem', { method: 'POST', cache: 'no-cache'," +
  "   credentials: 'include', headers: { ...head, 'Content-Type': 'application/json' }, body: JSON.stringify({ transaction_id: id, message: '' }) });" +
  "  if (r.ok) return { redeemed: true };" +
  "  const j = await r.json().catch(() => null);" +
  "  return { error: r.status + (typeof j?.message === 'string' && j.message ? ' ' + j.message.slice(0, 80) : '') };";

const bulkScript = (site, body, args) => '(async a => {' + (site === 'Kick' ? KICK_API_JS : TwitchGql) + PICK +
  ' try {' + body + ` } catch (e) { return { error: 'sem resposta da ${site}: ' + (e && e.message || e) }; }` +
  '})(' + JSON.stringify(args) + ').then(o => JSON.stringify(o))';

class Bulk {
  constructor(deck, win) {
    this.deck = deck;
    this.win = win;
    this.host = null;
    this.hostKey = null;
    this.hostTask = null;
    this.busy = false;
    this.cancel = false;
  }

  send(ch, data) { if (!this.win.isDestroyed()) this.win.webContents.send(ch, data); }
  log(i, site, text) {
    this.deck.redeemLog.add(i, this.deck.config.AccountNames[i], site, text);
    const colon = text.indexOf(':');
    if (colon > 0) (site === 'Kick' ? this.deck.redeemKick : this.deck.redeemTwitch)[i].forget(text.slice(0, colon));
  }

  hostFor(i, site, channel) {
    const key = `${i}|${site}`;
    if (this.hostTask && this.hostKey === key) return this.hostTask.then(h => h || this.reopen(i, site, channel, key));
    return this.reopen(i, site, channel, key);
  }

  reopen(i, site, channel, key) {
    this.closeHost();
    this.hostKey = key;
    this.hostTask = (async () => {
      const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { partition: this.deck.panes[i].partition, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
      this.host = win;
      win.webContents.setAudioMuted(true);
      await lean(win.webContents);
      const url = (site === 'Kick' ? `https://player.kick.com/${encodeURIComponent(channel)}` : `https://player.twitch.tv/?channel=${encodeURIComponent(channel)}&parent=twitch.tv&player=popout`) + (site === 'Kick' ? '?' : '&') + 'autoplay=false';
      const ok = await Promise.race([win.loadURL(url).then(() => true, () => false), new Promise(r => setTimeout(() => r(false), 30000))]);
      if (ok && this.host === win && !win.isDestroyed()) return win.webContents;
      if (!win.isDestroyed()) win.destroy();
      if (this.host === win) { this.host = null; this.hostTask = null; }
      return null;
    })();
    return this.hostTask;
  }

  closeHost() { if (this.host && !this.host.isDestroyed()) this.host.destroy(); this.host = null; this.hostTask = null; }

  async eval(wc, script) {
    const r = await evaluate(wc, script, 30000);
    try { return typeof r === 'string' ? JSON.parse(r) : null; } catch { return null; }
  }

  async read(i, site, channel) {
    try {
      const wc = await this.hostFor(i, site, channel);
      if (!wc) return { error: `A página da ${site} não abriu (sem internet?).` };
      let token, device = null;
      if (site === 'Kick') token = await this.deck.readKickToken(i);
      else ({ token, device } = await this.deck.readTwitchLogin(i));
      if (!token) return { error: `Esta conta não entrou na ${site} (entre pelas lives dela: Lives → Mostrar as lives).` };
      const api = site === 'Kick' ? 'https://kick.com' : 'https://gql.twitch.tv';
      const r = await this.eval(wc, bulkScript(site, site === 'Kick' ? KICK_READ : TWITCH_READ,
        { api, clientId: TWITCH_CLIENT_ID, token, device, channel, words: KINDS.map(word) }));
      if (!r) return { error: `A página da ${site} não respondeu.` };
      if (r.error) return { error: `Não deu para ler o saldo: ${r.error}.` };
      const owner = r.owner === true;
      const points = Number.isInteger(r.points) ? r.points : null;
      if (!owner && points === null) return { error: 'Não deu para ler o saldo: sem o saldo na resposta.' };
      return { context: { account: i, site, channel, token, device, channelId: r.channelId, points, owner, login: r.login || null, rewards: r.rewards, api } };
    } catch (e) {
      return { error: `Não deu para ler o saldo (${e.message}).` };
    }
  }

  async run({ account, site, channel, counts }) {
    if (this.busy) return;
    this.busy = true;
    this.cancel = false;
    const add = line => this.send('bulk:progress', line);
    const describeCounts = cs => cs.map((n, k) => (n > 0 ? `${n} ${SHORT[k]}` : null)).filter(Boolean).join(' + ');
    const logBalance = p => (p !== null ? `saldo ${p}` : 'dono do canal, pontos infinitos');
    let done = 0;
    let stop = null;
    try {
      add(`Conferindo o saldo em ${channel} na ${site}…`);
      const { context: c, error } = await this.read(account, site, channel);
      if (!c) { add(`Não comecei: ${error}`); return; }
      this.send('bulk:context', view(c));
      const refusal = refuse(c, counts);
      if (refusal) { add(`Não comecei: ${refusal}`); return; }
      const queue = [];
      for (let round = 0; round < Math.max(...counts); round++) for (let k = 0; k < 3; k++) if (round < counts[k]) queue.push(k);
      const total = queue.reduce((s, k) => s + c.rewards[k].cost, 0);
      let points = c.owner ? null : c.points || 0;
      add(points !== null ? `Saldo ${points.toLocaleString('pt-BR')}: vou resgatar ${describeCounts(counts)} (${total.toLocaleString('pt-BR')} pontos).`
        : `Dono do canal (pontos infinitos): vou resgatar ${describeCounts(counts)} (${total.toLocaleString('pt-BR')} pontos).`);
      this.log(account, site, `${channel}: resgate em lote de ${describeCounts(counts)} (${total} pontos; ${logBalance(points)})`);
      for (let n = 0; n < queue.length; n++) {
        if (n > 0) await new Promise(r => setTimeout(r, 1000 + Math.floor(Math.random() * 1001)));
        if (this.cancel || this.win.isDestroyed()) { stop = 'cancelado'; break; }
        const k = queue[n];
        const reward = c.rewards[k];
        const wc = await this.hostFor(account, site, channel);
        const r = wc ? await this.eval(wc, bulkScript(site, site === 'Kick' ? KICK_REDEEM : TWITCH_REDEEM, {
          api: c.api, clientId: TWITCH_CLIENT_ID, token: c.token, device: c.device, channel, channelId: c.channelId,
          rewardId: reward.id, cost: reward.cost, prompt: reward.prompt, title: reward.title,
        })) : null;
        const code = !r ? `a página da ${site} não respondeu` : r.redeemed === true ? null : typeof r.error === 'string' ? r.error : 'sem resposta';
        const step = `${n + 1}/${queue.length} ${NAMES[k]}`;
        if (code === null) {
          done++;
          if (points !== null) {
            points -= reward.cost;
            add(`${step}: resgatado (sobram ${points.toLocaleString('pt-BR')})`);
            this.log(account, site, `${channel}: resgatou ${reward.title} (em lote, ${n + 1} de ${queue.length}; ${reward.cost} pontos; sobraram ${points})`);
          } else {
            add(`${step}: resgatado`);
            this.log(account, site, `${channel}: resgatou ${reward.title} (em lote, ${n + 1} de ${queue.length}; ${reward.cost} pontos; dono do canal)`);
          }
        } else {
          stop = `erro ${code}`;
          add(`${step}: recusado, erro ${code}. Parei aqui.`);
          this.log(account, site, `${channel}: o resgate em lote de ${reward.title} foi recusado (erro ${code}; ${logBalance(points)}); parei no ${n + 1} de ${queue.length}`);
          break;
        }
      }
      if (stop === 'cancelado') add('Cancelado.');
      const after = await this.read(account, site, channel);
      if (after.context) this.send('bulk:context', view(after.context));
      const end = `${done} de ${queue.length}` + (stop ? ` (${stop})` : '');
      const shown = !after.context ? `não deu para ler (${after.error})` : after.context.owner ? '∞ (dono do canal)' : (after.context.points || 0).toLocaleString('pt-BR');
      add(`Fim: ${end}. Saldo agora: ${shown}.`);
      this.log(account, site, `${channel}: resgate em lote terminou: ${end}; saldo ${!after.context ? '?' : after.context.owner ? '∞ (dono do canal)' : after.context.points || 0}`);
    } catch (e) {
      add(`Parou: ${e.message}`);
      this.log(account, site, `${channel}: o resgate em lote parou (${e.message}; ${done} feitos)`);
    } finally {
      this.busy = false;
      this.send('bulk:done');
    }
  }
}

function view(c) { return { account: c.account, site: c.site, channel: c.channel, points: c.points, owner: c.owner, login: c.login, rewards: c.rewards }; }

function refuse(c, counts) {
  const total = counts.reduce((s, n, k) => s + n * ((c.rewards[k] && c.rewards[k].cost) || [300, 500, 1000][k]), 0);
  if (total === 0) return 'Escolha quantos de cada bônus.';
  for (let k = 0; k < 3; k++) {
    if (!counts[k]) continue;
    if (!c.rewards[k]) return `O canal ${c.channel} na ${c.site} não tem o bônus ${NAMES[k]} do PokeIdle.`;
    if (c.rewards[k].blocked) return `${NAMES[k]}: ${c.rewards[k].blocked}.`;
  }
  if (c.owner) return null;
  return total > (c.points || 0) ? `Saldo insuficiente: precisa de ${total.toLocaleString('pt-BR')} pontos e a conta tem ${(c.points || 0).toLocaleString('pt-BR')}.` : null;
}

function openBulk(deck) {
  if (deck.bulkWin && !deck.bulkWin.isDestroyed()) { deck.bulkWin.focus(); return; }
  const first = deck.config.LivesAccounts.filter(a => a >= 1 && a <= C.ACCOUNTS).map(a => a - 1)[0] || 0;
  const win = open(deck, 'bulk.html', {
    accounts: deck.panes.map(p => p.name + (p.off ? ' (desligada)' : '')), account: first, channel: 'biscoitao', names: NAMES,
  }, { title: 'Resgate em lote (pontos da Twitch e da Kick)', width: 600, height: 700, minWidth: 540, minHeight: 600 });
  deck.bulkWin = win;
  const bulk = new Bulk(deck, win);
  handlers.set(win.webContents.id, { bulk, closed: () => { bulk.cancel = true; bulk.closeHost(); } });
  win.on('close', e => {
    if (bulk.busy) { e.preventDefault(); bulk.cancel = true; bulk.closeWhenDone = true; }
  });
  win.webContents.on('ipc-message', () => {});
  const origDone = bulk.send.bind(bulk);
  bulk.send = (ch, data) => { origDone(ch, data); if (ch === 'bulk:done' && bulk.closeWhenDone && !win.isDestroyed()) win.destroy(); };
}

// ---------- Os pedidos das janelas ----------
function wire(ipcMain, deckOf) {
  getDeck = deckOf;
  const lives = e => { const d = getDeck(); return d && d.lives.find(l => l && !l.disposed && l.win.webContents.id === e.sender.id); };
  ipcMain.on('lives:select', (e, tab) => { const w = lives(e); if (w) { w.fullPage = false; w.select(tab); } });
  ipcMain.on('lives:full', (e, on) => { const w = lives(e); if (w) w.setFullPage(!!on); });
  ipcMain.on('lives:next', e => { const w = lives(e); if (w && w.onNext) w.onNext(); });
  ipcMain.on('lives:ready', e => { const w = lives(e); if (w) w.renderBar(); });

  ipcMain.handle('win:init', e => init.get(e.sender.id) || null);
  ipcMain.on('box:answer', (e, v) => { const h = handlers.get(e.sender.id); if (h && h.answer) h.answer(v); });
  ipcMain.handle('box:alert', async (e, opts) => box(getDeck(), opts));

  ipcMain.on('restock:apply', (e, { index, config }) => {
    const d = getDeck();
    d.config.Restock[index] = C.normRestock(config);
    d.panes[index].restockConfig = d.config.Restock[index];
    d.applyRestock(index);
  });

  ipcMain.handle('ext:list', (e, index) => extensionList(getDeck(), index));
  ipcMain.handle('ext:enable', async (e, { index, id, enabled }) => {
    const d = getDeck();
    await d.store.setEnabled(d.panes[index].profile, d.panes[index].session, id, enabled);
    d.refreshExtensionButtons();
    return extensionList(d, index);
  });
  ipcMain.handle('ext:remove', async (e, { index, id }) => {
    const d = getDeck();
    d.store.remove(d.panes[index].profile, d.panes[index].session, id);
    d.refreshExtensionButtons();
    return extensionList(d, index);
  });
  ipcMain.handle('ext:chrome', () => ExtensionStore.findChromeExtensions());
  ipcMain.handle('ext:importChrome', async (e, { index, all, list }) => {
    const d = getDeck();
    const found = ExtensionStore.findChromeExtensions();
    const notes = [];
    for (const id of list) {
      const ext = found.find(x => x.ChromeId === id);
      if (ext) notes.push(await installFolder(d, index, all, d.store.importFromChrome(ext)));
    }
    return notes.filter(Boolean).join('\n\n');
  });
  ipcMain.handle('ext:webstore', async (e, { index, all, link }) => {
    const d = getDeck();
    return installFolder(d, index, all, await d.store.downloadFromWebStore(link));
  });
  ipcMain.handle('ext:folder', async (e, { index, all }) => {
    const d = getDeck();
    const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), { title: 'Pasta da extensão descompactada (a que tem o manifest.json)', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths.length) return null;
    return installFolder(d, index, all, d.store.copyUnpacked(r.filePaths[0]));
  });
  ipcMain.handle('ext:options', (e, { index, id }) => {
    const d = getDeck();
    const info = d.store.find(id);
    if (!info || !info.Options) return 'Essa extensão não tem página de opções.';
    const win = new BrowserWindow({ width: 900, height: 680, backgroundColor: BACK, autoHideMenuBar: true, title: info.Name,
      webPreferences: { partition: d.panes[index].partition, contextIsolation: true, sandbox: true } });
    win.loadURL(`chrome-extension://${id}/${info.Options}`).catch(() => {});
    return null;
  });
  ipcMain.handle('ext:sources', (e, { index, id }) => {
    const d = getDeck();
    const others = d.panes.filter(p => p.index !== index).map(p => ({ profile: p.profile, name: p.name }));
    return findSources(d.root, id, others);
  });
  ipcMain.handle('ext:queueImport', (e, { index, id, source }) => {
    const d = getDeck();
    queueImport(d.root, { ExtensionId: id, Source: source.Folder, SourceLabel: source.Label, Profile: d.panes[index].profile });
    return true;
  });

  ipcMain.handle('channels:save', async (e, data) => { await saveChannels(getDeck(), data); return true; });

  ipcMain.handle('log:get', (e, account) => {
    const d = getDeck();
    const lines = account === null ? d.redeemLog.lines : d.redeemLog.byAccount[account].slice();
    return lines;
  });
  ipcMain.handle('log:clear', async (e, account) => {
    const d = getDeck();
    const who = account === null ? 'todas as contas' : d.config.AccountNames[account];
    if (!(await d.confirm(`Limpar o registro de ${who}?\n\nO arquivo vai para a Lixeira.`, 'Registro dos resgates', 'Limpar', true))) return false;
    await d.redeemLog.clear(account);
    return true;
  });
  ipcMain.on('log:open', (e, account) => {
    const d = getDeck();
    const file = d.redeemLog.fileOf(account);
    if (fs.existsSync(file)) shell.openPath(file);
  });

  const bulkOf = e => { const h = handlers.get(e.sender.id); return h && h.bulk; };
  ipcMain.handle('bulk:check', async (e, { account, site, channel }) => {
    const b = bulkOf(e);
    if (!b || b.busy) return null;
    const r = await b.read(account, site, channel);
    return r.context ? { context: view(r.context) } : { error: r.error };
  });
  ipcMain.handle('bulk:confirm', async (e, text) => getDeck().confirm(text, 'Resgate em lote (pontos da Twitch e da Kick)', 'Resgatar', true));
  ipcMain.on('bulk:run', (e, args) => { const b = bulkOf(e); if (b) b.run(args); });
  ipcMain.on('bulk:cancel', e => { const b = bulkOf(e); if (b) b.cancel = true; });
}

module.exports = { box, open, wire, openRestock, openExtensions, openChannels, openRedeemLog, openBulk, describe, current: () => getDeck() };
