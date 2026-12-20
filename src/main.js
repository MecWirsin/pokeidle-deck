'use strict';
// PokeIdle Deck (Mac e Windows): 4 contas do PokeIdle, cada uma no seu navegador, numa janela só.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow, ipcMain, Menu, screen, shell, session } = require('electron');

app.setName('PokeIdleDeck');
// Os dados ficam numa pasta própria (no Mac: ~/Library/Application Support/PokeIdleDeck).
// POKEIDLE_DECK_DATA: outra pasta (para testar uma cópia sem mexer no deck aberto).
app.setPath('userData', process.env.POKEIDLE_DECK_DATA || path.join(app.getPath('appData'), 'PokeIdleDeck'));
// Sem passkey (WebAuthn): o login da Twitch e da Kick tentava a "chave de segurança" do Windows/Mac a cada abertura.
// Sem ela, os sites pedem usuário e senha.
app.commandLine.appendSwitch('disable-blink-features', 'WebAuth');
for (const s of ['disable-background-timer-throttling', 'disable-backgrounding-occluded-windows', 'disable-renderer-backgrounding']) {
  app.commandLine.appendSwitch(s);
}
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Sem isolamento por site (só no Windows): cada anúncio e cada verificação da Cloudflare dentro do jogo virava um
// processo próprio (~38 processos de página em vez de ~7). Medido: 2,56 GB → 1,80 GB com as 4 contas abertas.
// No Mac travou o computador todo (versão 2026.12.20), então lá fica o isolamento normal.
if (process.platform !== 'darwin') {
  app.commandLine.appendSwitch('disable-site-isolation-trials');
  app.commandLine.appendSwitch('disable-features', 'IsolateOrigins,site-per-process');
}

const C = require('./lib/config');
const { Pane } = require('./lib/pane');
const { RedeemLog, BonusGuard, voteReady, parseVoteState, voteUrl, isVoteResponse, parseVoted, pad } = require('./lib/misc');
const { PointsRedeemer } = require('./lib/redeemer');
const { ExtensionStore, applyPending, sniperEnabled, setSniper, SNIPER_ID } = require('./lib/extensions');
const { createReport, setDeckLog, deckLog } = require('./lib/diag');
const S = require('./lib/scripts');
const { Cdp, evaluate } = require('./lib/cdp');
const dialogs = require('./lib/windows');
const livesCtl = require('./lib/livesctl');
const { Updater } = require('./lib/updater');

const ACCOUNTS = C.ACCOUNTS;
const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5];
const BACK = '#111117';
const MAC = process.platform === 'darwin';

const gb = b => (b / 1073741824).toFixed(1);
const pct = cores => { const p = cores * 100 / os.cpus().length; return (p < 10 ? p.toFixed(1).replace(/\.0$/, '') : p.toFixed(0)) + '%'; };
const fmtLeft = ms => { const m = Math.max(1, Math.ceil(ms / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${pad(m % 60)} min` : `${m} min`; };
const fmtWhen = at => {
  const d = new Date(at); const today = new Date(); const tomorrow = new Date(Date.now() + 86400000);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return `hoje às ${hm}`;
  if (d.toDateString() === tomorrow.toDateString()) return `amanhã às ${hm}`;
  return `em ${pad(d.getDate())}/${pad(d.getMonth() + 1)} às ${hm}`;
};

class Deck {
  constructor() {
    this.root = app.getPath('userData');
    fs.mkdirSync(this.root, { recursive: true });
    setDeckLog(path.join(this.root, 'deck.log'));
    this.configPath = path.join(this.root, 'deck.json');
    this.config = C.load(this.configPath);
    this.store = new ExtensionStore(this.root);
    this.redeemLog = new RedeemLog(this.root, ACCOUNTS);
    this.guard = new BonusGuard();
    this.redeemKick = Array.from({ length: ACCOUNTS }, () => new PointsRedeemer('Kick'));
    this.redeemTwitch = Array.from({ length: ACCOUNTS }, () => new PointsRedeemer('Twitch'));
    this.redeemKick.concat(this.redeemTwitch).forEach((r, n) => {
      const i = n % ACCOUNTS;
      r.log = text => this.redeemLog.add(i, this.config.AccountNames[i], r.site, text);
    });
    this.panes = [];
    this.lives = new Array(ACCOUNTS).fill(null);
    this.twitchLogin = new Array(ACCOUNTS).fill(null);
    this.twitchSeen = new Array(ACCOUNTS).fill(null);
    this.kickLive = new Map();
    this.twitchLive = new Map();
    this.pubsub = new Array(ACCOUNTS).fill(null);
    this.watchers = new Array(ACCOUNTS).fill(null);
    this.kickWatchers = new Array(ACCOUNTS).fill(null);
    this.twitchTaken = Array.from({ length: ACCOUNTS }, () => new Set());
    this.twitchProblemAt = new Map();
    this.liveCheckAt = Date.now();
    this.kickRedeemAt = this.twitchPointsAt = Date.now() + 60000;
    this.busy = {};
    this.seconds = 0;
    this.votes = new Array(ACCOUNTS).fill(null);
    this.voteRefreshAt = new Array(ACCOUNTS).fill(0);
    this.voteBusy = new Array(ACCOUNTS).fill(false);
    this.votedAt = new Array(ACCOUNTS).fill(0);
    this.voteWindows = new Array(ACCOUNTS).fill(null);
    this.restockWindows = new Array(ACCOUNTS).fill(null);
    this.extensionWindows = new Map();
    this.hasSniper = new Array(ACCOUNTS).fill(false);
    this.ram = { text: 'RAM medindo…', tip: '' };
    this.cpuBefore = new Map();
    this.cpuAt = 0;
    this.usageLogAt = Date.now() + 60000;
    this.echoOn = !!this.config.Echo;
    this.diagBusy = false;
    this.rects = null;
  }

  saveConfig() { C.save(this.configPath, this.config); }

  // ---------- A janela ----------
  async start() {
    const imported = applyPending(this.root);
    const b = this.config.WindowBounds;
    const area = screen.getPrimaryDisplay().workArea;
    this.win = new BrowserWindow({
      title: 'PokeIdle Deck', backgroundColor: BACK, show: false, autoHideMenuBar: true,
      width: b ? b.Width : Math.min(1600, area.width), height: b ? b.Height : Math.min(1000, area.height),
      x: b ? b.X : undefined, y: b ? b.Y : undefined, minWidth: 800, minHeight: 500,
      icon: path.join(__dirname, '..', 'build', MAC ? 'icon.png' : 'deck.ico'),
      webPreferences: { preload: path.join(__dirname, 'preload', 'ui.js'), contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    if (b && !screen.getAllDisplays().some(d => {
      const w = d.workArea; return b.X < w.x + w.width - 100 && b.X + b.Width > w.x + 100 && b.Y >= w.y - 20 && b.Y < w.y + w.height - 100;
    })) this.win.center();
    if (this.config.Maximized) this.win.maximize();
    this.win.loadFile(path.join(__dirname, 'ui', 'index.html'));
    this.win.once('ready-to-show', () => this.win.show());
    this.win.on('close', () => this.saveBounds());
    this.win.on('closed', () => this.shutdown());
    this.win.on('enter-full-screen', () => this.refresh());
    this.win.on('leave-full-screen', () => this.refresh());
    this.win.webContents.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && (input.key === 'F11' || (MAC && input.meta && input.control && input.key.toLowerCase() === 'f'))) {
        e.preventDefault(); this.toggleFullscreen();
      }
    });
    this.wireSessions();
    this.updater = new Updater(this, deckLog);
    this.updater.start();

    for (let i = 0; i < ACCOUNTS; i++) {
      const pane = new Pane(this, i);
      pane.gameFps = this.config.GameFps;
      pane.spriteMs = this.config.SpriteMs;
      pane.reduceMotion = this.config.ReduceMotion;
      pane.ultra = this.config.Ultra;
      pane.restockConfig = this.config.Restock[i];
      pane.pvpOn = this.config.Pvp[i];
      pane.pvpScreen = this.config.PvpScreen[i];
      pane.pvpSpeed = this.config.PvpSpeed[i];
      pane.off = !!this.config.Off[i];
      this.panes.push(pane);
    }
    deckLog(`deck aberto: Electron ${process.versions.electron} (${process.platform} ${os.release()}); ligadas: ` +
      this.panes.filter(p => !p.off).map(p => p.profile).join(', '));
    await Promise.all(this.panes.filter(p => !p.off).map(async p => {
      await this.loadExtensions(p);
      await p.create();
    }));
    this.layout();
    this.refreshExtensionButtons();
    for (const account of this.config.LivesAccounts.filter(a => a >= 1 && a <= ACCOUNTS)) await this.openLives(account - 1);
    this.clock = setInterval(() => this.onClock(), 1000);
    this.onClock();
    if (imported.length) {
      const lines = imported.map(r => `${(this.panes.find(p => p.profile === r.profile) || {}).name || r.profile}: ${r.result}`);
      this.message('Configurações de extensão trazidas.\n\n' + lines.join('\n'));
    }
  }

  wireSessions() {
    const fix = ses => {
      ses.setPermissionRequestHandler((_wc, permission, cb) => cb(!['geolocation', 'midi', 'midiSysex'].includes(permission)));
    };
    for (let i = 1; i <= ACCOUNTS; i++) fix(session.fromPartition(`persist:conta${i}`));
  }

  async loadExtensions(pane) {
    const errors = await this.store.loadAll(pane.profile, pane.session);
    for (const e of errors) pane.diag.write('extensão não carregou: ' + e);
  }

  saveBounds() {
    if (!this.win || this.win.isDestroyed()) return;
    this.config.Maximized = this.win.isMaximized();
    if (!this.win.isMaximized() && !this.win.isFullScreen() && !this.win.isMinimized()) {
      const b = this.win.getBounds();
      this.config.WindowBounds = { X: b.x, Y: b.y, Width: b.width, Height: b.height };
    }
    this.config.Echo = this.echoOn;
    this.saveConfig();
  }

  shutdown() {
    clearInterval(this.clock);
    if (this.updater) this.updater.stop();
    for (let i = 0; i < ACCOUNTS; i++) this.closeLives(i, true);
    for (const p of this.panes) p.dispose();
    app.quit();
  }

  toggleFullscreen() { if (this.win) this.win.setFullScreen(!this.win.isFullScreen()); }

  // ---------- As contas na janela ----------
  /** A interface manda onde fica o corpo de cada conta; o deck põe a página ali. */
  onRects(rects) {
    this.rects = rects;
    this.layout();
  }

  layout() {
    if (!this.rects) return;
    const focus = this.config.Layout === 'Focus';
    for (const p of this.panes) {
      const r = this.rects[p.index];
      const visible = r && r.width > 0 && r.height > 0 && (!focus || this.config.Focused === p.index);
      p.setBounds(visible ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } : null);
    }
  }

  setLayout(layout) {
    if (layout === 'Focus' && this.config.Layout !== 'Focus') {
      this.config.ZoomOutsideFocus = this.config.Zoom[0];
      this.setZoomAll(1);
    } else if (layout !== 'Focus' && this.config.Layout === 'Focus' && typeof this.config.ZoomOutsideFocus === 'number') {
      this.setZoomAll(this.config.ZoomOutsideFocus);
      this.config.ZoomOutsideFocus = null;
    }
    this.config.Layout = layout;
    this.saveConfig();
    this.refresh();
  }

  focusPane(index) {
    this.config.Focused = index;
    this.setLayout('Focus');
  }

  toggleFocus(index) {
    if (this.config.Layout === 'Focus' && this.config.Focused === index) this.setLayout('Grid');
    else this.focusPane(index);
  }

  // ---------- Zoom e eco ----------
  stepZoom(direction) {
    const z = this.config.Zoom[0];
    const next = direction < 0 ? [...ZOOM_LEVELS].reverse().find(l => l < z - 0.001) ?? ZOOM_LEVELS[0]
      : ZOOM_LEVELS.find(l => l > z + 0.001) ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
    this.setZoomAll(next);
  }

  setZoomAll(zoom) {
    for (const p of this.panes) {
      p.setZoom(zoom);
      this.config.Zoom[p.index] = zoom;
    }
    this.saveConfig();
    this.refresh();
  }

  setEcho(on) {
    this.echoOn = on;
    this.config.Echo = on;
    this.saveConfig();
    this.refresh();
  }

  async echo(source, click) {
    if (!this.echoOn) return;
    const script = S.echoReplayScript(click);
    await Promise.all(this.panes.filter(p => p !== source && p.wc && !p.off).map(async p => {
      const r = await p.exec(script, 5000);
      if (r !== true) p.note_(`eco: "${click.Text || 'esse botão'}" não está nesta tela`);
    }));
  }

  // ---------- Janelas que as páginas abrem ----------
  // O window.open da página abre no mesmo perfil de quem abriu (login do Google/Discord no IdleHub, links da Twitch…).
  popupOptions() {
    return {
      action: 'allow',
      overrideBrowserWindowOptions: { width: 1000, height: 760, backgroundColor: BACK, autoHideMenuBar: true },
    };
  }

  adoptPopup(win) {
    win.setMenuBarVisibility(false);
    // A janela aberta pela página fica no perfil dela (o Electron passa a sessão de quem abriu).
  }

  // ---------- O relógio ----------
  onClock() {
    const s = this.seconds++;
    if (s % 10 === 0) this.updateMemory();
    if (s % 30 === 0) for (const p of this.panes) p.checkLoginScreen();
    if (s % 5 === 2) for (const p of this.panes) p.checkGameOpen();
    if (s % 2 === 0) for (const p of this.panes) if (!p.off && (p.restockConfig.On || this.restockWindows[p.index])) this.refreshRestock(p.index);
    if (s % 5 === 3) for (const p of this.panes) if (p.pvpOn && !p.off) this.refreshPvp(p.index);
    if (s % 30 === 10) for (const p of this.panes) if (!p.off) this.refreshBonus(p.index);
    if (!this.busy.liveCheck && Date.now() >= this.liveCheckAt && this.lives.some(Boolean)) this.checkLives();
    if (s % 30 === 15) { this.watchLives(); this.updateKickWatchers(); }
    if (!this.busy.kick && Date.now() >= this.kickRedeemAt && this.lives.some((l, i) => l && this.config.RedeemKick[i])) this.redeemKickAll();
    if (!this.busy.twitch && Date.now() >= this.twitchPointsAt
      && this.lives.some((l, i) => l && l.twitchChannels.length && (this.config.RedeemTwitch[i] || this.config.ClaimTwitchBonus || this.config.TwitchLight[i]))) {
      this.twitchPointsAll();
    }
    this.updateVotes();
    this.refresh();
  }

  /** Manda para a interface tudo o que ela desenha. */
  refresh() {
    if (!this.win || this.win.isDestroyed() || this.win.webContents.isLoading()) return;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.sendState(), 30);
  }

  sendState() {
    if (!this.win || this.win.isDestroyed()) return;
    this.renderLiveButtons();
    const c = this.config;
    const anyKick = this.lives.some(l => l && l.tabs('Kick').length);
    const anyTwitch = this.lives.some(l => l && l.tabs('Twitch').length);
    this.win.webContents.send('ui:state', {
      layout: c.Layout, focused: c.Focused, names: c.AccountNames, echo: this.echoOn, zoom: c.Zoom[0],
      zoomMin: c.Zoom[0] <= ZOOM_LEVELS[0] + 0.001, zoomMax: c.Zoom[0] >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1] - 0.001,
      ultra: c.Ultra, livesOn: c.LivesAccounts.length > 0, kick: anyKick, twitch: anyTwitch, sniper: this.hasSniper.some(Boolean),
      fullscreen: this.win.isFullScreen(), mac: MAC,
      panes: this.panes.map(p => p.header()),
      ram: this.ram, vote: this.voteStatus(), diag: this.diagBusy ? '🩺 gerando o diagnóstico…' : '🩺 Gerar diagnóstico',
    });
  }

  // ---------- Botões e menus ----------
  menu(template, at) {
    const menu = Menu.buildFromTemplate(template);
    const opts = { window: this.win };
    if (at) { opts.x = Math.round(at.x); opts.y = Math.round(at.y); }
    menu.popup(opts);
  }

  onAction(msg) {
    const { action, index, at } = msg;
    const pane = typeof index === 'number' ? this.panes[index] : null;
    switch (action) {
      case 'layout': return msg.value === 'Focus' ? this.focusPane(this.config.Focused) : this.setLayout(msg.value);
      case 'account': return this.toggleFocus(index);
      case 'accountMenu': return this.showAccountMenu(index, at);
      case 'echo': return this.setEcho(!this.echoOn);
      case 'zoomOut': return this.stepZoom(-1);
      case 'zoomIn': return this.stepZoom(1);
      case 'zoomMenu': return this.menu(ZOOM_LEVELS.map(l => ({
        label: `${Math.round(l * 100)}%`, type: 'checkbox', checked: Math.abs(this.config.Zoom[0] - l) < 0.01, click: () => this.setZoomAll(l),
      })), at);
      case 'fullscreen': return this.toggleFullscreen();
      case 'ultra': return this.setUltra(!this.config.Ultra);
      case 'ultraMenu': return this.menu(this.ultraMenu(), at);
      case 'extensions': return dialogs.openExtensions(this);
      case 'sniperMenu': return this.showSniperMenu(at);
      case 'livesMenu': return this.menu(this.livesMenu(), at);
      case 'pointsMenu': return this.menu(this.pointsMenu(msg.site), at);
      case 'diag': return this.createDiagnostic();
      case 'ramInfo': return this.message(this.ram.tip || this.ram.text, 'Consumo do deck');
      case 'focus': return this.toggleFocus(index);
      case 'reload': return pane.reloadClean();
      case 'mute': return pane.setMuted(!pane.muted);
      case 'power': return this.setPaneOff(index, !pane.off);
      case 'restock': return dialogs.openRestock(this, index);
      case 'pvp': return this.setPvp(index, !this.config.Pvp[index]);
      case 'pvpMenu': return this.menu(this.pvpMenu(index), at);
      case 'vote': return this.openVote(index, null);
      case 'paneLives': return this.menu(this.paneLivesMenu(index), at);
      case 'extension': return this.openExtensionPopup(index, msg.id, at);
      default: return null;
    }
  }

  ultraMenu() {
    const c = this.config;
    const fpsText = f => (f >= 60 ? '60 por segundo (sem limite)' : `${f} por segundo`);
    const spriteText = ms => (ms <= 220 ? 'normal (220 ms, como o jogo)' : ms < 1000 ? `lento (${ms} ms)`
      : ms < 3000 ? `bem lento (${(ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s)`
        : `quase parados (${(ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s)`);
    return [
      { label: c.Ultra ? 'Desligar o ULTRA' : 'Ligar o ULTRA (em todas as contas)', click: () => this.setUltra(!c.Ultra) },
      { type: 'separator' },
      { label: '🐢 Menos animações (no jogo normal e na tela de login)', type: 'checkbox', checked: c.ReduceMotion, click: () => this.setReduceMotion(!c.ReduceMotion) },
      { label: `🎞 Quadros do mapa: ${fpsText(c.GameFps)}`, submenu: [60, 30, 15, 10].map(f => ({ label: fpsText(f), type: 'checkbox', checked: c.GameFps === f, click: () => this.setGameFps(f) })) },
      { label: `🐾 Sprites animados: ${spriteText(c.SpriteMs)}`, submenu: [220, 660, 1500, 5000].map(ms => ({ label: spriteText(ms), type: 'checkbox', checked: c.SpriteMs === ms, click: () => this.setSpriteMs(ms) })) },
    ];
  }

  async setReduceMotion(on) {
    this.config.ReduceMotion = on;
    this.saveConfig();
    for (const p of this.panes) { p.reduceMotion = on; await p.applyReduceMotion(); }
  }

  async setGameFps(fps) {
    this.config.GameFps = fps;
    this.saveConfig();
    for (const p of this.panes) { p.gameFps = fps; await p.applyGameFps(); }
  }

  async setSpriteMs(ms) {
    this.config.SpriteMs = ms;
    this.saveConfig();
    for (const p of this.panes) { p.spriteMs = ms; await p.applyGameFps(); }
  }

  async setUltra(on) {
    this.config.Ultra = on;
    this.saveConfig();
    this.refresh();
    const failed = [];
    for (const p of this.panes) {
      p.ultra = on;
      if (!p.off && !(await p.setUltra(on))) failed.push(p.name);
    }
    if (failed.length) {
      this.message(`Não consegui ${on ? 'ligar' : 'desligar'} o ULTRA em: ${failed.join(', ')}.\n\n` +
        'O deck usa o interruptor do próprio jogo (Configurações → Desempenho → Modo ULTRA Economia): ' +
        'recarregue a conta (⟳ no cabeçalho) e tente de novo, ou ligue por lá.', null, 'warn');
    }
  }

  showAccountMenu(index, at) {
    const pane = this.panes[index];
    const c = this.config;
    const template = [
      { label: c.Layout === 'Focus' && c.Focused === index ? 'Voltar para a grade' : 'Ampliar no deck', click: () => this.toggleFocus(index) },
      { label: 'Recarregar limpo (sem o cache do jogo)', click: () => pane.reloadClean() },
      { label: pane.muted ? 'Ligar o som' : 'Desligar o som', click: () => pane.setMuted(!pane.muted) },
      { label: 'Renomear…', click: () => this.renameAccount(index) },
      { label: 'Apagar os dados da conta (entrar de novo)…', enabled: !pane.off && !!pane.wc, click: () => this.wipeAccount(index) },
      { label: pane.off ? 'Ligar esta conta' : 'Desligar esta conta (fica no deck, sem rodar nada)', click: () => this.setPaneOff(index, !pane.off) },
      { label: '🩺 Gerar o diagnóstico (o arquivo para mandar quando o jogo não carrega)…', click: () => this.createDiagnostic() },
      { type: 'separator' },
      { label: 'Lives da Twitch/Kick nesta conta', type: 'checkbox', checked: c.LivesAccounts.includes(index + 1), click: () => this.toggleLives(index) },
    ];
    if (!pane.off) {
      template.push({ type: 'separator' }, { label: 'Recompra…', click: () => dialogs.openRestock(this, index) },
        { label: '⚔ Fila de PvP', submenu: this.pvpMenu(index) });
    }
    this.menu(template, at);
  }

  async renameAccount(index) {
    const name = await this.prompt('Renomear conta', 'Nome que aparece no deck (por exemplo, o nick do jogo):', this.config.AccountNames[index], 'Salvar');
    if (!name || !name.trim()) return;
    this.config.AccountNames[index] = name.trim();
    this.saveConfig();
    this.refresh();
  }

  async wipeAccount(index) {
    const pane = this.panes[index];
    const choice = await this.choose(`Apagar os dados de ${pane.name}?\n\n` +
      'Apagar o jogo: sai da conta do jogo e apaga tudo o que o site guarda nesta conta do deck (login, id do aparelho, ' +
      'cookies, cache e service workers). O jogo abre na tela de login: entre de novo com o e-mail e a senha.\n\n' +
      'Apagar tudo: o mesmo e os cookies de todos os sites, então sai também da Twitch e da Kick (o resgate dos pontos ' +
      'e as lives desta conta pedem o login de novo).\n\n' +
      'As extensões, as configurações delas e as do deck (nome, recompra, fila de PvP) ficam.',
    'Apagar os dados da conta', ['Apagar o jogo', 'Apagar tudo'], true);
    if (!choice) return;
    const everything = choice === 2;
    if (everything) this.closeLives(index);
    const ok = await pane.wipe(everything);
    pane.note_(ok ? 'dados apagados: entre de novo na conta' : 'não consegui apagar tudo: recarregando assim mesmo');
    if (everything && this.config.LivesAccounts.includes(index + 1)) await this.openLives(index);
  }

  async setPaneOff(index, off) {
    const pane = this.panes[index];
    this.config.Off[index] = off;
    this.saveConfig();
    if (off) {
      this.closeLives(index);
      if (this.voteWindows[index]) this.voteWindows[index].destroy();
      for (const [key, w] of [...this.extensionWindows]) if (key.startsWith(index + ':')) { if (!w.isDestroyed()) w.destroy(); this.extensionWindows.delete(key); }
      this.votes[index] = null;
      if (this.restockWindows[index]) this.restockWindows[index].destroy();
      await pane.setOff(true);
    } else {
      await this.loadExtensions(pane);
      await pane.setOff(false);
      this.refreshExtensionButtons();
      this.voteRefreshAt[index] = Date.now();
      if (this.config.LivesAccounts.includes(index + 1)) await this.openLives(index);
    }
    this.refresh();
  }

  // ---------- Recompra e PvP ----------
  async refreshRestock(index) {
    const key = 'restock' + index;
    if (this.busy[key]) return;
    this.busy[key] = true;
    try {
      const status = await this.panes[index].readRestock();
      this.panes[index].showRestock(status);
      const w = this.restockWindows[index];
      if (w && !w.isDestroyed()) w.webContents.send('restock:status', status);
    } finally {
      this.busy[key] = false;
    }
  }

  async applyRestock(index) {
    this.saveConfig();
    await this.panes[index].pushRestock();
    await this.refreshRestock(index);
  }

  async setPvp(index, on) {
    this.config.Pvp[index] = on;
    this.panes[index].pvpOn = on;
    this.saveConfig();
    await this.panes[index].pushPvp();
    await this.refreshPvp(index);
  }

  async setPvpView(index, screenMode, speed) {
    const sc = ['completa', 'mini'].includes(screenMode) ? screenMode : 'off';
    const sp = C.SPEEDS.includes(speed) ? speed : 0;
    this.config.PvpScreen[index] = this.panes[index].pvpScreen = sc;
    this.config.PvpSpeed[index] = this.panes[index].pvpSpeed = sp;
    this.saveConfig();
    await this.panes[index].pushPvp();
    await this.refreshPvp(index);
  }

  async refreshPvp(index) {
    const key = 'pvp' + index;
    if (this.busy[key]) return;
    this.busy[key] = true;
    try { this.panes[index].showPvp(await this.panes[index].readPvp()); } finally { this.busy[key] = false; }
    this.refresh();
  }

  pvpMenu(index) {
    const c = this.config;
    const sc = c.PvpScreen[index];
    const sp = c.PvpSpeed[index];
    const label = s => (s === 'completa' ? 'mostrada' : s === 'mini' ? 'minimizada' : 'escondida');
    const speedLabel = v => (v > 0 ? `${v}×` : 'a do jogo');
    const items = [
      { label: 'Fila ligada (entra de novo depois de cada partida)', type: 'checkbox', checked: c.Pvp[index], click: () => this.setPvp(index, !c.Pvp[index]) },
      { type: 'separator' },
      { label: 'Partidas da fila:', enabled: false },
    ];
    const noScene = this.panes[index].pvpNoScene;
    if (noScene === 'economia' || noScene === 'ultra') {
      items.push({
        label: '⚠ ' + (noScene === 'economia' ? 'Battery Saver ligado: mostrar ou minimizar desliga ele com a fila ligada (o deck religa ao esconder)'
          : 'Tela ULTRA ligada: o jogo esconde as partidas assim mesmo'), enabled: false,
      });
    }
    for (const [value, text] of [['completa', 'Mostrar a luta (o replay na tela)'], ['mini', 'Minimizada (a janelinha do canto)'], ['off', 'Escondida (só o aviso do resultado)']]) {
      items.push({ label: text, type: 'checkbox', checked: sc === value, click: () => this.setPvpView(index, value, c.PvpSpeed[index]) });
    }
    items.push({ type: 'separator' }, { label: 'Velocidade da luta (mostrada ou minimizada):', enabled: false },
      { label: 'A do jogo (acelera só para caber até a próxima)', type: 'checkbox', checked: sp === 0, enabled: sc !== 'off', click: () => this.setPvpView(index, c.PvpScreen[index], 0) });
    for (const v of C.SPEEDS) items.push({ label: `${v}×`, type: 'checkbox', checked: sp === v, enabled: sc !== 'off', click: () => this.setPvpView(index, c.PvpScreen[index], v) });
    items.push({ type: 'separator' }, {
      label: `Usar nas outras contas (partidas ${label(sc)}s` + (sc === 'off' ? '' : `, ${speedLabel(sp)}`) + ')',
      click: async () => { for (let i = 0; i < ACCOUNTS; i++) if (i !== index) await this.setPvpView(i, sc, sp); },
    });
    return items;
  }

  logOpening(pane, text) {
    try {
      const file = path.join(this.root, 'aberturas.log');
      if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) {
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-500).join(os.EOL));
      }
      const d = new Date();
      fs.appendFileSync(file, `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}  ${pane.name} · ${text}${os.EOL}`);
    } catch { /* fica para a próxima */ }
  }

  // ---------- Diagnóstico ----------
  deckLines() {
    const c = this.config;
    return [
      'contas: ' + this.panes.map(p => `${p.profile} ${p.name} ${c.Off[p.index] ? 'desligada' : 'ligada'}`).join('; '),
      `zoom ${c.Zoom[0]}; menos animações ${c.ReduceMotion}; quadros ${c.GameFps}/s; sprites ${c.SpriteMs} ms; ULTRA ${c.Ultra}; layout ${c.Layout}`,
      `lives nas contas: ${c.LivesAccounts.join(', ')}; Twitch ${c.TwitchLives}, Kick ${c.KickLives}`,
      'automações ligadas: ' + this.panes.map(p => `${p.profile} recompra=${c.Restock[p.index].On} pvp=${c.Pvp[p.index]} guarda do bônus=${c.BonusGuard[p.index]}`).join('; '),
      `consumo: ${this.ram.text} ${this.ram.tip}`.slice(0, 600),
    ];
  }

  async createDiagnostic() {
    if (this.diagBusy) return;
    this.diagBusy = true;
    this.refresh();
    try {
      const desktop = app.getPath('desktop');
      const folder = fs.existsSync(desktop) ? desktop : this.root;
      const zip = await createReport(folder, this.root, this.panes, this.deckLines());
      shell.showItemInFolder(zip);
      await this.message(`Pronto: ${path.basename(zip)}, na ${folder === desktop ? (MAC ? 'Mesa' : 'Área de trabalho') : folder}.\n\n` +
        'Mande este arquivo para quem cuida do deck. Ele tem o log da carga do jogo de cada conta, prints das contas e as ' +
        'informações do PC e da rede; não tem senha, token nem cookie.');
    } catch (e) {
      deckLog('ERRO ao gerar o diagnóstico: ' + e.stack);
      this.message('Não consegui gerar o diagnóstico.\n\n' + e.message, null, 'error');
    } finally {
      this.diagBusy = false;
      this.refresh();
    }
  }

  // ---------- Consumo ----------
  partOf(m, owners) {
    if (m.type === 'GPU') return 'placa de vídeo';
    const host = owners.get(m.pid);
    if (host === 'deck') return 'deck';
    if (host) {
      if (host.endsWith('pokeidle.io')) return 'jogo';
      if (host.endsWith('kick.com')) return 'Kick';
      if (host.endsWith('twitch.tv') || host.endsWith('ttvnw.net')) return 'Twitch';
    }
    if (m.type === 'Browser') return 'deck';
    return 'navegador e resto';
  }

  updateMemory() {
    try {
      const { webContents } = require('electron');
      const owners = new Map();
      for (const wc of webContents.getAllWebContents()) {
        if (wc.isDestroyed()) continue;
        let host = 'deck';
        try { const u = new URL(wc.getURL()); if (u.protocol.startsWith('http')) host = u.hostname; } catch { /* em branco */ }
        try { owners.set(wc.getOSProcessId(), host); } catch { /* sem processo */ }
      }
      const names = ['jogo', 'Kick', 'Twitch', 'placa de vídeo', 'navegador e resto', 'deck'];
      const parts = Object.fromEntries(names.map(n => [n, { bytes: 0, cores: 0, n: 0 }]));
      const measured = this.cpuAt > 0;
      for (const m of app.getAppMetrics()) {
        const part = parts[this.partOf(m, owners)];
        const kb = (m.memory && (m.memory.privateBytes || m.memory.workingSetSize)) || 0;
        part.bytes += kb * 1024;
        part.cores += ((m.cpu && m.cpu.percentCPUUsage) || 0) / 100;
        part.n++;
      }
      this.cpuAt = Date.now();
      const total = names.reduce((s, n) => s + parts[n].bytes, 0);
      const cores = names.reduce((s, n) => s + parts[n].cores, 0);
      const part = (label, n) => `${label} ${gb(parts[n].bytes)} GB` + (measured ? ` ${pct(parts[n].cores)}` : '');
      this.ram.text = `RAM ~${gb(total)} GB · ${measured ? 'CPU ' + pct(cores) : 'CPU medindo…'} · ${part('Kick', 'Kick')} · ${part('Twitch', 'Twitch')} · ${part('Deck', 'deck')}`;
      this.ram.tip = names.map(n => `${n}: ${Math.round(parts[n].bytes / 1048576)} MB, ` + (measured ? `${pct(parts[n].cores)} da CPU` : 'CPU medindo…') +
        ` (${parts[n].n} ${parts[n].n === 1 ? 'processo' : 'processos'})`).join('\n') +
        `\ntotal: ${gb(total)} GB, ${measured ? `${pct(cores)} da CPU (${os.cpus().length} núcleos)` : 'CPU medindo…'}\n` +
        'Memória (a que pesa no computador); CPU dos últimos segundos. A cada 10 min vai uma linha para o consumo.log, na pasta do deck. ' +
        'Para aliviar: feche lives no botão lives do cabeçalho, abra menos lives (Lives → Config…) ou desligue as contas que não está usando.';
      if (measured && Date.now() >= this.usageLogAt) {
        this.usageLogAt = Date.now() + 10 * 60000;
        const d = new Date();
        const when = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        const lines = [`${when}  RAM ${gb(total)} GB, CPU ${cores.toFixed(2)} núcleos | ` + names.map(n => `${n} ${Math.round(parts[n].bytes / 1048576)} MB ${parts[n].cores.toFixed(2)}`).join(' | ')];
        const wakes = this.lives.map((l, i) => (l && l.wakes > 0 ? `${this.config.AccountNames[i]} ${l.wakes}× (${l.wakeFailures} sem abrir)` : null)).filter(Boolean);
        if (wakes.length) lines.push(`${when}  player leve abriu: ${wakes.join(', ')}`);
        const file = path.join(this.root, 'consumo.log');
        try {
          if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) fs.renameSync(file, path.join(this.root, 'consumo.old.log'));
          fs.appendFileSync(file, lines.join(os.EOL) + os.EOL);
        } catch { /* fica para a próxima */ }
      }
    } catch { /* fica o último valor */ }
  }

  // ---------- Extensões ----------
  refreshExtensionButtons() {
    for (const p of this.panes) {
      if (p.off) { p.extensions = []; continue; }
      const loaded = this.store.loaded(p.session);
      this.hasSniper[p.index] = loaded.some(e => e.id === SNIPER_ID);
      p.extensions = loaded.map(e => this.store.find(e.id)).filter(i => i && i.Popup)
        .map(i => ({ id: i.Id, name: i.Name, icon: i.Icon ? `file://${path.join(i.Folder, i.Icon).replace(/\\/g, '/')}` : null }));
    }
    this.refresh();
  }

  openExtensionPopup(index, id, at) {
    const pane = this.panes[index];
    const info = this.store.find(id);
    if (!info || !info.Popup || pane.off) return;
    const key = `${index}:${id}`;
    const open = this.extensionWindows.get(key);
    if (info.OpensWindow && open && !open.isDestroyed()) { if (open.isMinimized()) open.restore(); open.focus(); return; }
    const size = info.OpensWindow ? { width: 1160, height: 760 } : { width: 420, height: 580 };
    const win = new BrowserWindow({
      ...size, show: false, backgroundColor: BACK, autoHideMenuBar: true, title: info.Name, parent: info.OpensWindow ? undefined : this.win,
      frame: info.OpensWindow, resizable: info.OpensWindow,
      webPreferences: { partition: pane.partition, contextIsolation: true, sandbox: true },
    });
    if (!info.OpensWindow && at) {
      const b = this.win.getContentBounds();
      const area = screen.getDisplayMatching(b).workArea;
      const x = Math.min(Math.max(area.x, Math.round(b.x + at.x - size.width)), area.x + area.width - size.width);
      const y = Math.min(Math.max(area.y, Math.round(b.y + at.y)), area.y + area.height - size.height);
      win.setPosition(x, y);
      win.on('blur', () => { if (!win.isDestroyed()) win.close(); });
    } else {
      this.extensionWindows.set(key, win);
      win.on('closed', () => this.extensionWindows.delete(key));
    }
    win.webContents.setWindowOpenHandler(() => this.popupOptions(pane.partition));
    win.loadURL(`chrome-extension://${id}/${info.Popup}`).catch(() => {});
    win.once('ready-to-show', () => win.show());
  }

  async showSniperMenu(at) {
    const items = [
      { label: 'Ligar o sniper em todas as contas', click: () => this.setSniper(null, true) },
      { label: 'Desligar o sniper em todas as contas', click: () => this.setSniper(null, false) },
      { type: 'separator' },
    ];
    for (let i = 0; i < ACCOUNTS; i++) {
      if (!this.hasSniper[i]) continue;
      const name = this.config.AccountNames[i];
      if (this.panes[i].off) { items.push({ label: `${name}: conta desligada`, enabled: false }); continue; }
      const on = await sniperEnabled(this.panes[i].cdp);
      if (on === null) { items.push({ label: `${name}: o Rotom não está na página (recarregue a conta)`, enabled: false }); continue; }
      items.push({ label: `${name}: ${on ? 'ligado' : 'desligado'}`, type: 'checkbox', checked: on, click: () => this.setSniper(i, !on) });
    }
    this.menu(items, at);
  }

  async setSniper(only, enabled) {
    const failed = [];
    for (let i = 0; i < ACCOUNTS; i++) {
      if (!this.hasSniper[i] || this.panes[i].off || (only !== null && only !== i)) continue;
      if (!(await setSniper(this.panes[i].cdp, enabled))) failed.push(this.config.AccountNames[i]);
    }
    if (failed.length) {
      this.message(`Não consegui ${enabled ? 'ligar' : 'desligar'} o sniper em: ${failed.join(', ')}.\n\n` +
        'O deck mexe no Rotom pela página do jogo: recarregue a conta (⟳ no cabeçalho) e tente de novo.', null, 'warn');
    }
  }

  // ---------- Voto no IdleHub ----------
  justVoted(i) { return Date.now() - this.votedAt[i] < 3 * 60000; }

  updateVotes() {
    for (let i = 0; i < ACCOUNTS; i++) {
      const p = this.panes[i];
      if (!this.voteBusy[i] && Date.now() >= this.voteRefreshAt[i] && p.wc && !p.off) this.refreshVote(i);
      this.renderVote(i);
    }
  }

  async refreshVote(i) {
    const p = this.panes[i];
    this.voteBusy[i] = true;
    try {
      const raw = await p.exec(S.IdleHubStateScript, 30000);
      const state = parseVoteState(raw);
      const now = Date.now();
      if (!state) { this.voteRefreshAt[i] = now + 60000; return; }
      if (voteReady(state) && this.justVoted(i)) { this.voteRefreshAt[i] = now + 20000; return; }
      this.votes[i] = state;
      let next = now + 30 * 60000;
      if (!state.loggedIn) next = now + 2 * 60000;
      else if (state.nextVoteAt && state.nextVoteAt > now && state.nextVoteAt + 3000 < next) next = state.nextVoteAt + 3000;
      this.voteRefreshAt[i] = next;
    } catch {
      this.voteRefreshAt[i] = Date.now() + 5 * 60000;
    } finally {
      this.voteBusy[i] = false;
    }
    this.renderVote(i);
  }

  voteProgress(s) {
    if (!s.votesPerReward) return '';
    const left = Math.max(1, s.votesPerReward - s.inPair);
    return `\n${s.votes} votos · ${left === 1 ? 'falta 1 voto' : `faltam ${left} votos`} para o próximo 💎 (${s.perPair} 💎 a cada ${s.votesPerReward} votos)`;
  }

  renderVote(i) {
    const s = this.votes[i];
    const p = this.panes[i];
    if (s && (!s.loggedIn || !s.active)) p.vote = null;
    else if (this.justVoted(i) && (!s || voteReady(s))) p.vote = { text: '🗳 ✓ Votou', ready: false, tip: 'Voto registrado no IdleHub.io. Conferindo no jogo quando libera o próximo…' };
    else if (!s) p.vote = { text: '🗳 IdleHub', ready: false, tip: 'Conferindo no jogo o voto desta conta no IdleHub.io…' };
    else if (voteReady(s)) {
      p.vote = {
        text: '🗳 Votar', ready: true,
        tip: `Voto liberado no IdleHub.io${s.nick ? ` para ${s.nick}` : ''}. Clique para votar: quem vota é você, na página do IdleHub ` +
          '(na primeira vez, entre com o Google ou o Discord: o login fica salvo nesta conta).' + this.voteProgress(s),
      };
    } else {
      p.vote = { text: '🗳 ' + fmtLeft(s.nextVoteAt - Date.now()), ready: false, tip: `Esta conta já votou. O próximo voto libera ${fmtWhen(s.nextVoteAt)}.` + this.voteProgress(s) };
    }
  }

  voteStatus() {
    const on = this.panes.filter(p => !p.off && p.vote).map(p => p.index);
    if (!on.length) return { text: '', ready: false };
    const ready = on.filter(i => voteReady(this.votes[i]) && !this.justVoted(i)).map(i => this.config.AccountNames[i]);
    const next = on.map(i => this.votes[i]).filter(v => v && v.loggedIn && v.active && !voteReady(v) && v.nextVoteAt).map(v => v.nextVoteAt);
    const min = next.length ? Math.min(...next) : 0;
    return {
      ready: ready.length > 0,
      text: ready.length ? '🗳 Voto liberado: ' + ready.join(', ') : min > Date.now() ? '🗳 Próximo voto em ' + fmtLeft(min - Date.now()) : '🗳 Vote no IdleHub pelo botão de cada conta',
    };
  }

  markVoted(i, next) {
    this.votedAt[i] = Date.now();
    if (this.votes[i] && next && next > Date.now()) this.votes[i] = { ...this.votes[i], nextVoteAt: next };
    this.voteRefreshAt[i] = Date.now() + 3000;
    this.renderVote(i);
    this.refresh();
  }

  async openVote(i, url) {
    const pane = this.panes[i];
    const open = this.voteWindows[i];
    if (open && !open.isDestroyed()) {
      if (url) open.loadURL(url).catch(() => {});
      if (open.isMinimized()) open.restore();
      open.focus();
      return;
    }
    url = url || (this.votes[i] && this.votes[i].url) || voteUrl(await pane.readNick());
    let prefix = `Votar com ${pane.name} · quem vota é você, nesta página do IdleHub.io`;
    const win = new BrowserWindow({
      width: 1100, height: 820, title: prefix, backgroundColor: BACK, autoHideMenuBar: true,
      webPreferences: { partition: pane.partition, contextIsolation: true, sandbox: true },
    });
    win.on('page-title-updated', e => { e.preventDefault(); win.setTitle(prefix); });
    const cdp = new Cdp(win.webContents);
    cdp.attach();
    const pending = new Map();
    cdp.on('Network.requestWillBeSent', p => { if (p.request && p.request.method === 'POST') pending.set(p.requestId, 'POST'); });
    cdp.on('Network.responseReceived', p => {
      const method = pending.get(p.requestId);
      const r = p.response || {};
      if (method === 'POST' && isVoteResponse('POST', r.url, r.status)) pending.set(p.requestId, 'vote');
    });
    cdp.on('Network.loadingFinished', async p => {
      if (pending.get(p.requestId) !== 'vote') { pending.delete(p.requestId); return; }
      pending.delete(p.requestId);
      try {
        const body = await cdp.send('Network.getResponseBody', { requestId: p.requestId });
        const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        const voted = parseVoted(text);
        if (voted && !win.isDestroyed()) {
          prefix = `✓ Voto registrado com ${pane.name}! Pode fechar esta janela`;
          win.setTitle(prefix);
          this.markVoted(i, voted.next);
        }
      } catch { /* sem o corpo */ }
    });
    cdp.send('Network.enable').catch(() => {});
    win.webContents.setWindowOpenHandler(() => this.popupOptions(pane.partition));
    win.on('closed', () => { this.voteWindows[i] = null; this.voteRefreshAt[i] = Date.now() + 1000; });
    this.voteWindows[i] = win;
    win.loadURL(url).catch(() => {});
  }

  // ---------- Caixas ----------
  message(text, title = null, icon = null) { return dialogs.box(this, { title: title || 'PokeIdle Deck', text, icon, buttons: [{ label: 'OK', value: 1, kind: 'primary' }] }); }

  boxAsk(text, title, buttons) { return dialogs.box(this, { title, text, buttons }); }

  async confirm(text, title, verb, danger = false) {
    const r = await dialogs.box(this, { title, text, buttons: [{ label: 'Cancelar', value: 0 }, { label: verb, value: 1, kind: danger ? 'danger' : 'primary' }] });
    return r === 1;
  }

  async choose(text, title, verbs, danger = false) {
    const buttons = [{ label: 'Cancelar', value: 0 }, ...verbs.map((v, n) => ({ label: v, value: n + 1, kind: danger ? 'danger' : 'primary' }))];
    return (await dialogs.box(this, { title, text, buttons })) || 0;
  }

  prompt(title, text, value = '', verb = 'OK') {
    return dialogs.box(this, { title, text, input: value, buttons: [{ label: 'Cancelar', value: null }, { label: verb, value: 'input', kind: 'primary' }] });
  }
}

Object.assign(Deck.prototype, livesCtl);

// ---------- A interface ----------
let deck = null;

ipcMain.on('ui:rects', (e, rects) => { if (deck && deck.win && e.sender === deck.win.webContents) deck.onRects(rects); });
ipcMain.on('ui:action', (e, msg) => { if (deck) { try { deck.onAction(msg); } catch (err) { deckLog('ERRO na ação ' + msg.action + ': ' + err.stack); } } });
ipcMain.on('ui:ready', e => { if (deck && deck.win && e.sender === deck.win.webContents) deck.sendState(); });
ipcMain.on('deck:page', (e, message) => {
  if (!deck) return;
  const pane = deck.panes.find(p => p.wc && !p.wc.isDestroyed() && p.wc.id === e.sender.id);
  if (pane) pane.onPageMessage(message);
});
dialogs.wire(ipcMain, () => deck);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (deck && deck.win && !deck.win.isDestroyed()) { if (deck.win.isMinimized()) deck.win.restore(); deck.win.focus(); }
  });
  app.whenReady().then(async () => {
    if (MAC) {
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'appMenu' }, { role: 'editMenu' },
        { label: 'Janela', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'togglefullscreen', label: 'Tela cheia' }, { role: 'close' }] },
      ]));
    } else {
      Menu.setApplicationMenu(null);
    }
    deck = new Deck();
    try {
      await deck.start();
    } catch (e) {
      deckLog('ERRO ao abrir: ' + e.stack);
      require('electron').dialog.showErrorBox('PokeIdle Deck', 'Não consegui abrir o deck.\n\n' + e.message);
    }
  });
  app.on('window-all-closed', () => app.quit());
  process.on('uncaughtException', e => deckLog('ERRO: ' + (e && e.stack)));
  process.on('unhandledRejection', e => deckLog('ERRO (promessa): ' + (e && e.stack)));
}
