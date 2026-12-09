'use strict';
// As lives de cada conta, os pontos, os avisos da Twitch e a guarda do bônus (métodos do Deck).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BrowserWindow, session } = require('electron');
const C = require('./config');
const twitch = require('./twitch');
const kick = require('./kick');
const { LivesWindow, lean } = require('./lives');
const { PointsRedeemer, KICK_INTERVAL, TWITCH_INTERVAL, twitchRead, kickRead, twitchRaidScript, twitchMomentScript } = require('./redeemer');
const { BonusGuard, guardKind, guardKindName, guardTime, pad } = require('./misc');
const { evaluate } = require('./cdp');
const dialogs = require('./windows');

const ACCOUNTS = C.ACCOUNTS;
const KICK_API = 'https://kick.com';
const TWITCH_API = 'https://gql.twitch.tv';
const SITES = ['Twitch', 'Kick'];
const hhmm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

const kickUrl = channel => kick.playerUrl(channel);
const twitchUrl = channel => twitch.playerUrl(channel);
const still = url => url + (url.includes('?') ? '&' : '?') + twitch.STILL;
function chatUrl(site, channel, full) {
  if (site === 'Kick') return `https://kick.com/${encodeURIComponent(channel)}`;
  return full ? `https://www.twitch.tv/${encodeURIComponent(channel)}` : `https://www.twitch.tv/popout/${encodeURIComponent(channel)}/chat?popout=`;
}

const parse = json => { try { return JSON.parse(json); } catch { return null; } };

module.exports = {
  twitchLiveUrl(i, channel) { return this.config.TwitchLight[i] ? still(twitchUrl(channel)) : twitchUrl(channel); },
  kickLiveUrl(i, channel) { return this.config.KickLight[i] ? still(kickUrl(channel)) : kickUrl(channel); },

  /** O login da Kick da conta: o cookie session_token, que o site manda como "Bearer". */
  async readKickToken(i) {
    if (this.panes[i].off) return null;
    try {
      const cookies = await this.panes[i].session.cookies.get({ url: 'https://kick.com' });
      const c = cookies.find(x => x.name === 'session_token');
      return c && c.value ? decodeURIComponent(c.value) : null;
    } catch { return null; }
  },

  /** O login da Twitch da conta (auth-token, mandado como "OAuth") e o aparelho (unique_id, o X-Device-Id). */
  async readTwitchLogin(i) {
    if (this.panes[i].off) return { token: null, device: null };
    try {
      const cookies = await this.panes[i].session.cookies.get({ url: 'https://www.twitch.tv' });
      const token = (cookies.find(c => c.name === 'auth-token') || {}).value || null;
      const device = (cookies.find(c => c.name === 'unique_id') || {}).value || null;
      this.twitchSeen[i] = `${cookies.length} cookies da Twitch${token ? ', com o auth-token' : ', sem o auth-token do login'}`;
      return { token, device: token ? device : null };
    } catch { return { token: null, device: null }; }
  },

  // ---------- Abrir e fechar ----------
  async openLives(i) {
    if (this.lives[i] || this.panes[i].off) return;
    const c = this.config;
    const urls = [];
    const twitchSlots = Math.min(c.TwitchLives, c.TwitchChannels.length);
    if (twitchSlots > 0) {
      this.twitchLogin[i] = !!(await this.readTwitchLogin(i)).token;
      if (!this.twitchLogin[i]) urls.push('https://www.twitch.tv/login');
    }
    const kickSlots = Math.min(c.KickLives, c.KickChannels.length);
    if (urls.length || twitchSlots > 0 || kickSlots > 0) {
      const w = new LivesWindow(this, i, this.panes[i].partition, c.AccountNames[i], urls, twitchSlots, kickSlots, chatUrl);
      this.lives[i] = w;
      w.pointsHeight = c.KickPointsHeight;
      w.onPointsHeight = h => {
        c.KickPointsHeight = h;
        this.saveConfig();
        for (const o of this.lives) if (o) o.pointsHeight = h;
      };
      this.applyLives();
      this.liveCheckAt = Date.now();
      this.kickRedeemAt = this.twitchPointsAt = Date.now() + 60000;
    }
    this.refresh();
  },

  closeLives(i, quitting = false) {
    this.stopPubSub(i);
    this.stopWatcher(i);
    this.stopKickWatcher(i);
    this.twitchLogin[i] = null;
    if (this.lives[i]) { this.lives[i].close(); this.lives[i] = null; }
    if (!quitting) this.refresh();
  },

  async toggleLives(i) {
    const account = i + 1;
    const c = this.config;
    if (c.LivesAccounts.includes(account)) {
      c.LivesAccounts = c.LivesAccounts.filter(a => a !== account);
      this.closeLives(i);
    } else {
      c.LivesAccounts = [...c.LivesAccounts, account].sort();
      await this.openLives(i);
    }
    this.saveConfig();
    this.refresh();
  },

  async checkLives() {
    this.busy.liveCheck = true;
    this.liveCheckAt = Date.now() + 2 * 60000;
    try {
      const c = this.config;
      const kickList = c.KickLives > 0 ? [...c.KickChannels] : [];
      const twitchList = c.TwitchLives > 0 ? [...c.TwitchChannels] : [];
      const [kickNow, twitchNow] = await Promise.all([Promise.all(kickList.map(kick.isLive)), twitch.liveMap(twitchList)]);
      kickList.forEach((ch, n) => { if (kickNow[n] !== null && kickNow[n] !== undefined) this.kickLive.set(ch, kickNow[n]); });
      for (const [ch, live] of twitchNow) this.twitchLive.set(ch, live);
      for (let i = 0; i < ACCOUNTS; i++) {
        if (this.lives[i] && this.twitchLogin[i] === false && (await this.readTwitchLogin(i)).token) {
          this.twitchLogin[i] = true;
          this.lives[i].closeFixed();
        }
      }
    } catch { /* tenta de novo em 2 min */ } finally {
      this.busy.liveCheck = false;
    }
    this.applyLives();
  },

  applyLives() {
    const c = this.config;
    for (let i = 0; i < ACCOUNTS; i++) {
      const w = this.lives[i];
      if (!w) continue;
      if (this.twitchLive.size > 0 || this.twitchLogin[i] === false) {
        const limit = c.TwitchLimit[i];
        const open = c.TwitchChannels.filter(ch => !limit.Closed.includes(ch));
        w.setLives('Twitch', this.twitchLogin[i] === false ? []
          : kick.pick(open, this.twitchLive, C.slotsOf(limit, c.TwitchLives)).map(ch => ({ channel: ch, url: this.twitchLiveUrl(i, ch) })));
      }
      if (this.kickLive.size > 0) {
        const limit = c.KickLimit[i];
        const open = c.KickChannels.filter(ch => !limit.Closed.includes(ch));
        w.setLives('Kick', kick.pick(open, this.kickLive, C.slotsOf(limit, c.KickLives)).map(ch => ({ channel: ch, url: this.kickLiveUrl(i, ch) })));
      }
    }
    this.refresh();
  },

  async watchLives() {
    if (this.busy.watching) return;
    this.busy.watching = true;
    try { for (const w of this.lives.filter(Boolean)) if (!w.disposed) await w.watch(); } finally { this.busy.watching = false; }
    this.refresh();
  },

  livesOpen(i, site) {
    const list = C.channels(this.config, site);
    return (this.lives[i] ? this.lives[i].channels(site) : []).slice().sort((a, b) => list.indexOf(a) - list.indexOf(b));
  },

  livesShut(i, site) { const closed = C.limits(this.config, site)[i].Closed; return C.channels(this.config, site).filter(ch => closed.includes(ch)); },

  limited(limit) { return limit.Slots !== null || limit.Closed.length > 0; },

  shutText(i, site) {
    const shut = this.livesShut(i, site);
    const max = C.lives(this.config, site);
    const missing = max - C.slotsOf(C.limits(this.config, site)[i], max);
    return shut.length ? shut.join(', ') : missing === 1 ? '1 vaga' : `${missing} vagas`;
  },

  closeLive(i, site, channel) {
    const limit = C.limits(this.config, site)[i];
    for (const shut of channel === null ? this.livesOpen(i, site) : [channel]) if (!limit.Closed.includes(shut)) limit.Closed.push(shut);
    limit.Slots = channel === null ? 0 : Math.max(0, C.slotsOf(limit, C.lives(this.config, site)) - 1);
    this.saveConfig();
    this.applyLives();
    this.panes[i].note_(channel === null ? `${site}: fechei todas as lives` : `${site}: fechei a live de ${channel}`);
  },

  reopenLive(i, site, channel) {
    const limit = C.limits(this.config, site)[i];
    const max = C.lives(this.config, site);
    if (channel === null) { limit.Closed = []; limit.Slots = null; }
    else if (limit.Closed.includes(channel)) {
      limit.Closed = limit.Closed.filter(x => x !== channel);
      limit.Slots = C.slotsOf(limit, max) + 1;
      C.fit(limit, max);
    }
    this.saveConfig();
    this.applyLives();
    this.panes[i].note_(channel === null ? `${site}: as lives voltam a abrir` : `${site}: ${channel} volta a abrir (se estiver no ar)`);
  },

  // ---------- Os botões ----------
  liveButton(i, site) {
    const open = this.livesOpen(i, site);
    const limit = C.limits(this.config, site)[i];
    if (!this.lives[i]) {
      return { enabled: false, closed: false, tip: !this.config.LivesAccounts.includes(i + 1)
        ? 'As lives estão desligadas nesta conta (ligue em Lives, na barra de cima)' : `Nenhuma live da ${site} para abrir (Lives → Config…)` };
    }
    if (this.limited(limit)) {
      return { enabled: true, closed: true, tip: `Lives da ${site} fechadas nesta conta: ` + (limit.Slots === 0 ? 'todas' : this.shutText(i, site)) +
        (open.length ? ` (abertas: ${open.join(', ')})` : '') + '. Clique para fechar outra ou abrir de novo' };
    }
    if (open.length) return { enabled: true, closed: false, tip: `Escolher qual live da ${site} fechar nesta conta (abertas: ${open.join(', ')}). A vaga de uma live fechada não abre outra sozinha` };
    const checking = (site === 'Kick' ? this.kickLive : this.twitchLive).size === 0;
    return { enabled: false, closed: false, tip: site === 'Twitch' && this.twitchLogin[i] === false ? 'Entre na Twitch nesta conta (Lives → Mostrar)'
      : checking ? `Conferindo quem está no ar na ${site}…` : `Nenhuma live da ${site} aberta nesta conta agora` };
  },

  renderLiveButtons() {
    for (let i = 0; i < ACCOUNTS; i++) {
      const k = this.liveButton(i, 'Kick');
      const t = this.liveButton(i, 'Twitch');
      this.panes[i].lives = {
        enabled: k.enabled || t.enabled, closed: k.closed || t.closed,
        tip: [t.enabled || t.closed ? 'Twitch: ' + t.tip : null, k.enabled || k.closed ? 'Kick: ' + k.tip : null].filter(Boolean).join('\n') || k.tip,
      };
    }
  },

  liveMenuItems(i, site) {
    const items = [];
    const open = this.livesOpen(i, site);
    for (const ch of open) items.push({ label: `Fechar a live de ${ch}`, click: () => this.closeLive(i, site, ch) });
    if (open.length) items.push({ label: `Fechar todas (nenhuma live da ${site} nesta conta)`, click: () => this.closeLive(i, site, null) });
    if (this.limited(C.limits(this.config, site)[i])) {
      if (items.length) items.push({ type: 'separator' });
      for (const ch of this.livesShut(i, site)) items.push({ label: `Abrir de novo a live de ${ch}`, click: () => this.reopenLive(i, site, ch) });
      items.push({ label: `Abrir todas de novo (volta às ${C.lives(this.config, site)} primeiras da lista no ar)`, click: () => this.reopenLive(i, site, null) });
    }
    if (!items.length) items.push({ label: `Nenhuma live da ${site} aberta nesta conta agora`, enabled: false });
    return items;
  },

  paneLivesMenu(i) {
    return [{ label: 'Twitch', enabled: false }, ...this.liveMenuItems(i, 'Twitch'), { type: 'separator' }, { label: 'Kick', enabled: false }, ...this.liveMenuItems(i, 'Kick')];
  },

  pointsMenu(site) {
    const items = [];
    for (let i = 0; i < ACCOUNTS; i++) {
      const w = this.lives[i];
      if (w && w.tabs(site).length) items.push({ label: `${this.config.AccountNames[i]} · ${w.channels(site).join(', ')}`, click: () => this.showPoints(i, site) });
    }
    if (!items.length) items.push({ label: `Nenhuma live da ${site} no ar agora`, enabled: false });
    return items;
  },

  livesShort(i) {
    const w = this.lives[i];
    if (!w) return '';
    const parts = [];
    const open = (site, r) => this.livesOpen(i, site).map(ch => (r.balance(ch) ? `${ch} ${r.balance(ch)}` : ch)).join(', ');
    if (this.twitchLogin[i] === false) parts.push('⚠ entre na Twitch (Lives → Mostrar)');
    else if (w.twitchChannels.length) parts.push('Twitch: ' + open('Twitch', this.redeemTwitch[i]));
    if (w.kickChannels.length) parts.push('Kick: ' + open('Kick', this.redeemKick[i]));
    if (this.redeemTwitch[i].stopped || this.redeemKick[i].stopped) parts.push('⚠ resgate parado (Detalhes…)');
    else if ((this.redeemKick[i].noLogin && w.kickChannels.length) || (this.redeemTwitch[i].noLogin && w.twitchChannels.length)) parts.push('⚠ entre na Twitch/Kick nas lives');
    return parts.length ? parts.join(' · ') : 'nenhuma live no ar';
  },

  livesMenu() {
    const c = this.config;
    const items = [{ label: 'Marque a conta vinculada à sua Twitch/Kick (a main):', enabled: false }];
    for (let i = 0; i < ACCOUNTS; i++) {
      const state = this.panes[i].off ? ' — conta desligada (as lives voltam ao ligar)' : this.lives[i] ? ' — ' + this.livesShort(i) : '';
      items.push({ label: c.AccountNames[i] + state, type: 'checkbox', checked: c.LivesAccounts.includes(i + 1), click: () => this.toggleLives(i) });
    }
    const any = this.lives.some(Boolean);
    items.push({ type: 'separator' },
      { label: 'Mostrar as lives (para entrar na Twitch/Kick ou resgatar pontos)', enabled: any, click: () => this.showLives() },
      { label: 'Detalhes… (tocando, Twitch leve, baús, pontos por hora)', enabled: any, click: () => this.showLivesDetails() },
      { label: `Registro dos resgates… (${this.redeemLog.todayCount()} hoje)`, click: () => dialogs.openRedeemLog(this) },
      { label: 'Resgate em lote… (CUIDADO)', toolTip: 'Gasta os pontos na hora e não tem volta', click: () => dialogs.openBulk(this) },
      { label: 'Config…', click: () => dialogs.openChannels(this) });
    return items;
  },

  showLives() { let order = 0; for (const w of this.lives) if (w) w.reveal(-1, order++); },

  showPoints(i, site) {
    const withSite = [];
    for (let n = 0; n < ACCOUNTS; n++) if (this.lives[n] && this.lives[n].tabs(site).length) withSite.push(n);
    const w = this.lives[i];
    if (!w || !withSite.includes(i)) return;
    for (const n of withSite) this.lives[n].hasNext = withSite.length > 1;
    w.onNext = () => this.showNextPoints(i, site);
    w.reveal(w.tabs(site)[0].tab);
  },

  showNextPoints(i, site) {
    for (let step = 1; step < ACCOUNTS; step++) {
      const next = (i + step) % ACCOUNTS;
      if (!this.lives[next] || !this.lives[next].tabs(site).length) continue;
      if (this.lives[i]) this.lives[i].park();
      this.showPoints(next, site);
      return;
    }
  },

  livesParts(i) {
    const parts = [];
    const w = this.lives[i];
    if (!w) return parts;
    const c = this.config;
    const redeem = c.RedeemKick[i] ? this.redeemKick[i] : null;
    const twitchRedeem = c.RedeemTwitch[i] || c.ClaimTwitchBonus ? this.redeemTwitch[i] : null;
    const watcher = this.watchers[i];
    const played = site => w.playback(site).map(k => k.channel
      + (k.playing === true ? ' ▶' : k.playing === false ? ' ‖' : '') + (k.reloads > 0 ? ` ⟳${k.reloads}` : '')
      + (site === 'Twitch' && watcher && watcher.status(k.channel) ? ' ' + watcher.status(k.channel) : '')
      + (site === 'Kick' && this.kickWatchers[i] && this.kickWatchers[i].status(k.channel) ? ' ' + this.kickWatchers[i].status(k.channel) : '')
      + ((site === 'Kick' ? redeem : twitchRedeem) && (site === 'Kick' ? redeem : twitchRedeem).text(k.channel) ? ` (${(site === 'Kick' ? redeem : twitchRedeem).text(k.channel)})` : ''));
    if (c.TwitchChannels.length && c.TwitchLives > 0) {
      parts.push(this.twitchLogin[i] === false ? 'Twitch: entre na Twitch (Lives → Mostrar)' + (this.twitchSeen[i] ? ` [${this.twitchSeen[i]}]` : '')
        : w.twitchChannels.length ? 'Twitch no ar: ' + played('Twitch').join(', ')
          : c.TwitchLimit[i].Slots === 0 ? 'Twitch: todas fechadas no botão lives'
            : this.twitchLive.size === 0 ? 'Twitch: conferindo quem está no ar…' : 'Twitch: nenhuma live da lista no ar');
    }
    if (w.wakes > 0) parts.push(`player leve abriu ${w.wakes}× desde ${hhmm(new Date(w.createdAt))} (só para o baú e os resgates)`);
    if (this.limited(c.TwitchLimit[i]) && C.slotsOf(c.TwitchLimit[i], c.TwitchLives) > 0) parts.push('Twitch fechadas no botão lives: ' + this.shutText(i, 'Twitch'));
    if (this.pubsub[i] && !this.pubsub[i].connected && this.pubsub[i].error) parts.push('avisos da Twitch: ' + this.pubsub[i].error);
    if (twitchRedeem && twitchRedeem.stopped) parts.push('resgate da Twitch parado: ' + twitchRedeem.stopped);
    else if (twitchRedeem && twitchRedeem.noLogin && w.twitchChannels.length) parts.push('pontos da Twitch: entre na Twitch nas lives desta conta');
    if (c.KickChannels.length && c.KickLives > 0) {
      parts.push(w.kickChannels.length ? 'Kick no ar: ' + played('Kick').join(', ')
        : c.KickLimit[i].Slots === 0 ? 'Kick: todas fechadas no botão lives'
          : this.kickLive.size === 0 ? 'Kick: conferindo quem está no ar…' : 'Kick: nenhuma live da lista no ar');
    }
    if (redeem && redeem.stopped) parts.push('resgate parado: ' + redeem.stopped);
    else if (redeem && redeem.noLogin && w.kickChannels.length) parts.push('resgate: entre na Kick nas lives desta conta');
    if (this.limited(c.KickLimit[i]) && C.slotsOf(c.KickLimit[i], c.KickLives) > 0) parts.push('Kick fechadas no botão lives: ' + this.shutText(i, 'Kick'));
    if (w.loadedCount < w.count) parts.push('carregando…');
    return parts;
  },

  showLivesDetails() {
    const rows = [];
    const notes = [];
    const c = this.config;
    for (let i = 0; i < ACCOUNTS; i++) {
      const w = this.lives[i];
      if (!w) continue;
      const name = c.AccountNames[i];
      const kickRedeem = c.RedeemKick[i] ? this.redeemKick[i] : null;
      const twitchRedeem = c.RedeemTwitch[i] || c.ClaimTwitchBonus ? this.redeemTwitch[i] : null;
      for (const site of SITES) {
        for (const k of w.playback(site)) {
          const light = site === 'Twitch' ? (this.watchers[i] && this.watchers[i].status(k.channel)) : (this.kickWatchers[i] && this.kickWatchers[i].status(k.channel));
          const r = site === 'Kick' ? kickRedeem : twitchRedeem;
          rows.push([name, site, k.channel, (k.playing === true ? '▶ tocando' : k.playing === false ? '‖ parada' : '—') + (k.reloads > 0 ? `  ⟳${k.reloads}` : ''),
            light || '', r ? r.text(k.channel) : '']);
        }
      }
      for (const part of this.livesParts(i).filter(p => !p.startsWith('Twitch no ar:') && !p.startsWith('Kick no ar:'))) notes.push(`${name}: ${part}`);
    }
    dialogs.box(this, {
      title: 'Detalhes das lives', wide: true,
      table: { columns: ['Conta', 'Site', 'Canal', 'Tocando', 'Leve', 'Pontos'], rows, empty: 'Nenhuma conta com lives.' },
      text: notes.join('\n'), buttons: [{ label: 'Fechar', value: 1, kind: 'primary' }],
    });
  },

  // ---------- Os pontos ----------
  logTwitchProblem(i, channel, text) {
    const key = `${i} ${channel} ${text.slice(0, 24)}`;
    const last = this.twitchProblemAt.get(key);
    if (last && Date.now() - last < 10 * 60000) return;
    this.twitchProblemAt.set(key, Date.now());
    this.redeemLog.add(i, this.config.AccountNames[i], 'Twitch', `${channel}: ${text}`);
  },

  logKickLight(i, channel, json, light) {
    if (!this.config.KickLight.some(Boolean)) return;
    const r = parse(json);
    const points = r && 'points' in r ? JSON.stringify(r.points) : r && r.error ? `? (${r.error})` : '? (resposta estranha)';
    const wt = this.kickWatchers[i];
    const sent = light && wt ? ` · ${wt.status(channel)} · mandou ${wt.counts(channel).events} tempos e ${wt.counts(channel).handshakes} handshakes, recebeu ${wt.counts(channel).received}` : '';
    const d = new Date();
    const line = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)} ${hhmm(d)}  ${this.config.AccountNames[i]} · ${channel} · ${light ? 'leve' : 'player'} · saldo ${points}${sent}`;
    try {
      const file = path.join(this.root, 'kick-leve.log');
      if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-2000).join(os.EOL));
      fs.appendFileSync(file, line + os.EOL);
    } catch { /* fica para a próxima */ }
  },

  async redeemKickAll() {
    this.busy.kick = true;
    this.kickRedeemAt = Date.now() + KICK_INTERVAL;
    try {
      for (let i = 0; i < ACCOUNTS; i++) {
        const reward = this.config.RedeemKick[i];
        const w = this.lives[i];
        if (!reward || !w || !w.kickChannels.length) continue;
        const r = this.redeemKick[i];
        const token = await this.readKickToken(i);
        r.noLogin = !token;
        if (!token) continue;
        const note = n => { if (n) this.panes[i].note_(n); };
        if (this.config.KickLight[i]) {
          for (const ch of [...w.kickChannels]) {
            const read = await kickRead(KICK_API, ch, token, reward);
            this.logKickLight(i, ch, read, true);
            if (!r.needsPage(ch, read, false)) { note(r.apply(ch, read)); continue; }
            for (const x of await w.evalLives('Kick', c2 => r.kickScript(KICK_API, c2, token, reward), ch)) note(r.apply(x.channel, x.result));
          }
          continue;
        }
        for (const x of await w.evalLives('Kick', c2 => r.kickScript(KICK_API, c2, token, reward))) {
          this.logKickLight(i, x.channel, x.result, false);
          note(r.apply(x.channel, x.result));
        }
      }
    } finally {
      this.busy.kick = false;
    }
    this.refresh();
  },

  async twitchPointsAll() {
    this.busy.twitch = true;
    this.twitchPointsAt = Date.now() + TWITCH_INTERVAL;
    try {
      for (let i = 0; i < ACCOUNTS; i++) {
        const reward = this.config.RedeemTwitch[i];
        const claim = this.config.ClaimTwitchBonus;
        const w = this.lives[i];
        if ((!reward && !claim && !this.config.TwitchLight[i]) || !w || !w.twitchChannels.length) { this.stopPubSub(i); this.stopWatcher(i); continue; }
        const r = this.redeemTwitch[i];
        const { token, device } = await this.readTwitchLogin(i);
        r.noLogin = !token;
        if (!token) { this.stopPubSub(i); this.stopWatcher(i); continue; }
        const note = n => { if (n) this.panes[i].note_(n); };
        if (this.config.TwitchLight[i]) {
          for (const ch of [...w.twitchChannels]) {
            const read = await twitchRead(TWITCH_API, ch, token, device, reward);
            if (!r.needsPage(ch, read, claim)) { note(r.apply(ch, read)); continue; }
            const parsed = parse(read);
            if (!parsed) this.logTwitchProblem(i, ch, 'a leitura do saldo sem a página não passou (resposta estranha); abri o player');
            else if (parsed.failed) this.logTwitchProblem(i, ch, `a leitura do saldo sem a página não passou (${parsed.failed}); abri o player`);
            const chestWaiting = read.includes('"claimId":"');
            const results = await w.evalLives('Twitch', c2 => r.twitchScript(TWITCH_API, c2, token, device, reward, claim), ch);
            if (!results.length) this.logTwitchProblem(i, ch, 'o player não abriu' + (chestWaiting ? ' (com o baú esperando)' : ''));
            for (const x of results) {
              const problem = chestWaiting ? PointsRedeemer.claimProblem(x.result) : null;
              if (problem) this.logTwitchProblem(i, x.channel, `o baú estava esperando, mas ${problem}`);
              note(r.apply(x.channel, x.result));
            }
          }
        } else {
          for (const x of await w.evalLives('Twitch', c2 => r.twitchScript(TWITCH_API, c2, token, device, reward, claim))) note(r.apply(x.channel, x.result));
        }
        this.updatePubSub(i, token);
        this.updateWatcher(i, token, device);
        for (const quiet of r.newQuiet(w.twitchChannels)) this.panes[i].note_(`Twitch: ${quiet} está aberta há ${Math.round(r.quietLimit / 60000)} min sem os pontos de assistir`);
      }
    } finally {
      this.busy.twitch = false;
    }
    this.refresh();
  },

  updatePubSub(i, token) {
    const r = this.redeemTwitch[i];
    const open = this.lives[i] ? this.lives[i].twitchChannels : [];
    if (!r.userId || !open.length) { this.stopPubSub(i); return; }
    const cur = this.pubsub[i];
    if (cur && (cur.token !== token || cur.userId !== r.userId)) this.stopPubSub(i);
    if (!this.pubsub[i]) this.pubsub[i] = new twitch.TwitchPubSub(twitch.PUBSUB_URL, token, r.userId, n => this.onTwitchNotice(i, n));
    this.pubsub[i].setChannels(open.map(ch => r.idOf(ch)).filter(Boolean));
    r.listeningSince = this.pubsub[i].connected ? this.pubsub[i].connectedAt : null;
  },

  stopPubSub(i) {
    if (this.pubsub[i]) this.pubsub[i].dispose();
    this.pubsub[i] = null;
    this.redeemTwitch[i].listeningSince = null;
  },

  updateWatcher(i, token, device) {
    const open = this.lives[i] ? this.lives[i].twitchChannels : [];
    const me = this.redeemTwitch[i].userId;
    if (!this.config.TwitchLight[i] || !me || !open.length) { this.stopWatcher(i); return; }
    const cur = this.watchers[i];
    if (cur && (cur.token !== token || cur.userId !== me)) this.stopWatcher(i);
    if (!this.watchers[i]) this.watchers[i] = new twitch.TwitchWatcher(me, token, device);
    this.watchers[i].setChannels(open);
  },

  stopWatcher(i) { if (this.watchers[i]) this.watchers[i].dispose(); this.watchers[i] = null; },

  async updateKickWatchers() {
    for (let i = 0; i < ACCOUNTS; i++) {
      const open = this.lives[i] ? this.lives[i].kickChannels : [];
      const token = this.config.KickLight[i] && open.length ? await this.readKickToken(i) : null;
      if (!token) { this.stopKickWatcher(i); continue; }
      if (this.kickWatchers[i] && this.kickWatchers[i].token !== token) this.stopKickWatcher(i);
      if (!this.kickWatchers[i]) this.kickWatchers[i] = new kick.KickWatcher(token);
      this.kickWatchers[i].setChannels(open);
    }
  },

  stopKickWatcher(i) { if (this.kickWatchers[i]) this.kickWatchers[i].dispose(); this.kickWatchers[i] = null; },

  async onTwitchNotice(i, notice) {
    try {
      const r = this.redeemTwitch[i];
      r.listeningSince = this.pubsub[i] && this.pubsub[i].connected ? this.pubsub[i].connectedAt : null;
      const channel = notice.channelId ? r.channelOf(notice.channelId) : null;
      const w = this.lives[i];
      if (!channel || !w || !w.twitchChannels.includes(channel)) return;
      const m = typeof notice.message === 'string' ? JSON.parse(notice.message) : notice.message;
      const log = text => this.redeemLog.add(i, this.config.AccountNames[i], 'Twitch', text);
      const key = `${notice.topic}|${notice.type}`;
      if (key === 'community-points-user-v1|points-earned') {
        const gain = m.data.point_gain;
        const balance = m.data.balance && Number.isInteger(m.data.balance.balance) ? m.data.balance.balance : null;
        const n = r.earned(channel, gain.reason_code || '', gain.total_points, balance);
        if (n) this.panes[i].note_(n);
      } else if (key === 'community-points-user-v1|claim-available' && this.config.ClaimTwitchBonus) {
        const { token, device } = await this.readTwitchLogin(i);
        if (!token) return;
        const claimId = m.data && m.data.claim && typeof m.data.claim.id === 'string' ? m.data.claim.id : null;
        const results = await w.evalLives('Twitch', ch => r.twitchScript(TWITCH_API, ch, token, device, this.config.RedeemTwitch[i], true, false, claimId), channel);
        if (!results.length) this.logTwitchProblem(i, channel, 'o baú apareceu, mas o player não abriu');
        for (const x of results) {
          const problem = PointsRedeemer.claimProblem(x.result);
          if (problem) this.logTwitchProblem(i, x.channel, `o baú apareceu, mas ${problem}`);
          const n = r.apply(x.channel, x.result);
          if (n) this.panes[i].note_(n);
        }
      } else if (key === 'raid|raid_update_v2') {
        const raidId = m.raid.id || '';
        const target = m.raid.target_login || '?';
        if (this.twitchTaken[i].has('raid ' + raidId)) return;
        this.twitchTaken[i].add('raid ' + raidId);
        const { token, device } = await this.readTwitchLogin(i);
        if (!token) return;
        const result = ((await w.evalLives('Twitch', () => twitchRaidScript(TWITCH_API, token, device, raidId), channel))[0] || {}).result || '';
        const error = actionError(result, 'joined');
        log(error === null ? `${channel}: entrou na raid (para ${target})` : `${channel}: a raid (para ${target}) não passou (${error})`);
        if (error === null) this.panes[i].note_(`Twitch: entrei na raid de ${channel}`);
      } else if (key === 'community-moments-channel-v1|active') {
        const momentId = m.data.moment_id || '';
        if (this.twitchTaken[i].has('momento ' + momentId)) return;
        this.twitchTaken[i].add('momento ' + momentId);
        const { token, device } = await this.readTwitchLogin(i);
        if (!token) return;
        const result = ((await w.evalLives('Twitch', () => twitchMomentScript(TWITCH_API, token, device, momentId), channel))[0] || {}).result || '';
        const error = actionError(result, 'claimed');
        log(error === null ? `${channel}: pegou o momento` : `${channel}: o momento não passou (${error})`);
      }
      this.refresh();
    } catch { /* aviso fora do formato, ou a janela fechou no meio */ }
  },

  // ---------- O bônus no jogo e a guarda ----------
  async refreshBonus(i) {
    const key = 'bonus' + i;
    if (this.busy[key]) return;
    this.busy[key] = true;
    try {
      const pane = this.panes[i];
      const summary = await pane.readBonus();
      if (!summary) { pane.infoTip = null; return; }
      pane.infoTip = this.bonusLine(i, summary);
      await this.guardBonus(i, summary);
    } finally {
      this.busy[key] = false;
    }
  },

  bonusLine(i, summary) {
    const parts = [];
    for (const [site, info, reward] of [['Twitch', summary.twitch, this.config.RedeemTwitch[i]], ['Kick', summary.kick, this.config.RedeemKick[i]]]) {
      if (!reward || !info) continue;
      const left = (info.left || {})[guardKind(reward)] || 0;
      parts.push(`${site} ${guardKindName(reward)}: ` + (!info.linked ? 'não vinculada no jogo' : left > 0 ? guardTime(left) : 'vencido'));
    }
    return parts.length ? 'Bônus das lives: ' + parts.join(' · ') + (this.config.BonusGuard[i] ? ' (guarda do bônus ligada)' : '') : null;
  },

  async guardBonus(i, summary) {
    if (!this.config.BonusGuard[i] || this.panes[i].off || !summary.connected) return;
    for (const site of SITES) {
      const reward = site === 'Kick' ? this.config.RedeemKick[i] : this.config.RedeemTwitch[i];
      const info = site === 'Kick' ? summary.kick : summary.twitch;
      const r = site === 'Kick' ? this.redeemKick[i] : this.redeemTwitch[i];
      if (!reward || !info || !info.linked || r.stopped) continue;
      const slot = this.guard.slotOf(i, site);
      if (slot.busy || Date.now() < slot.holdUntil) continue;
      const kind = guardKindName(reward);
      const left = (info.left || {})[guardKind(reward)] || 0;
      const log = text => this.redeemLog.add(i, this.config.AccountNames[i], site, text);
      if (slot.redeemedAt) {
        const since = (Date.now() - slot.redeemedAt) / 1000;
        if (left > slot.leftBefore - since + 1800) slot.redeemedAt = null;
        else if (Date.now() - slot.redeemedAt > this.guard.confirmWithin) {
          log(`guarda do bônus: o resgate das ${hhmm(new Date(slot.redeemedAt))} não somou no bônus de ${kind} do jogo (${site} vinculada?); paro a guarda aqui por 1 h`);
          slot.redeemedAt = null;
          slot.holdUntil = Date.now() + 3600000;
          continue;
        } else continue;
      }
      if (left > this.guard.threshold) { slot.noneNoted = false; continue; }
      slot.busy = true;
      try {
        let token, device = null;
        if (site === 'Kick') token = await this.readKickToken(i);
        else ({ token, device } = await this.readTwitchLogin(i));
        if (!token) continue;
        const candidates = BonusGuard.candidates(C.channels(this.config, site), info, this.lives[i] ? this.lives[i].channels(site) : []);
        for (const ch of candidates.filter(x => this.guard.stale(slot, x))) {
          BonusGuard.remember(slot, ch, site === 'Kick' ? await kickRead(KICK_API, ch, token, reward) : await twitchRead(TWITCH_API, ch, token, device, reward));
        }
        const when = left > 0 ? `vence em ${guardTime(left)}` : 'venceu';
        const pick = BonusGuard.pick(slot, candidates, info);
        if (!pick) {
          if (!slot.noneNoted) {
            slot.noneNoted = true;
            log(`guarda do bônus: o de ${kind} ${when}, e nenhum canal fora das lives abertas tem os pontos (${candidates.length} conferidos)`);
          }
          slot.holdUntil = Date.now() + 10 * 60000;
          continue;
        }
        log(`${pick.channel}: guarda do bônus: o de ${kind} ${when}; resgato aqui (${pick.points} pontos` + (pick.live ? ')' : ', canal offline)'));
        const script = site === 'Kick' ? r.kickScript(KICK_API, pick.channel, token, reward) : r.twitchScript(TWITCH_API, pick.channel, token, device, reward, false);
        const result = await this.runInChannel(i, site, pick.channel, script);
        const n = r.apply(pick.channel, result);
        if (n) this.panes[i].note_(n);
        slot.reads.delete(pick.channel.toLowerCase());
        if (result.includes('"redeemed":true')) {
          slot.redeemedAt = Date.now();
          slot.leftBefore = left;
          slot.noneNoted = false;
          slot.holdUntil = Date.now() + 60000;
        } else {
          log(`${pick.channel}: guarda do bônus: o resgate não passou (${result || 'a página do canal não respondeu'}); tento de novo em 10 min`);
          slot.holdUntil = Date.now() + 10 * 60000;
        }
      } finally {
        slot.busy = false;
      }
    }
  },

  /** Roda o script numa página escondida do canal (o player parado), no perfil da conta. */
  async runInChannel(i, site, channel, script) {
    const url = still(site === 'Kick' ? kickUrl(channel) : twitchUrl(channel));
    const win = new BrowserWindow({
      show: false, width: 800, height: 600,
      webPreferences: { partition: this.panes[i].partition, contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    try {
      win.webContents.setAudioMuted(true);
      await lean(win.webContents);
      const ok = await Promise.race([
        win.loadURL(url).then(() => true, () => false),
        new Promise(r => setTimeout(() => r(false), 30000)),
      ]);
      if (!ok) return '';
      const r = await evaluate(win.webContents, script, 45000);
      return typeof r === 'string' ? r : '';
    } catch {
      return '';
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  },

  async afterChannelsSaved() {
    this.guard.restart();
    for (const r of this.redeemKick.concat(this.redeemTwitch)) r.restart();
    this.saveConfig();
    this.kickLive.clear();
    this.twitchLive.clear();
    for (let i = 0; i < ACCOUNTS; i++) {
      if (!this.config.LivesAccounts.includes(i + 1) || this.panes[i].off) continue;
      this.closeLives(i);
      await this.openLives(i);
    }
  },
};

function actionError(json, ok) {
  const r = parse(json);
  if (!r) return 'a live não respondeu';
  if (r[ok] === true) return null;
  return typeof r.error === 'string' ? r.error : 'sem resposta';
}

module.exports.chatUrl = chatUrl;
module.exports.kickUrl = kickUrl;
module.exports.twitchUrl = twitchUrl;
module.exports.KICK_API = KICK_API;
module.exports.TWITCH_API = TWITCH_API;
