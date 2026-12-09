'use strict';
// Uma conta dentro do deck: a página do jogo num perfil próprio (persist:contaN), com os scripts do deck.
const path = require('path');
const { WebContentsView, session } = require('electron');
const S = require('./scripts');
const { Cdp, evaluate } = require('./cdp');
const { PaneDiag, PREFIX } = require('./diag');
const { isIdleHubLink } = require('./misc');

const GAME_URL = 'https://pokeidle.io/app';
const BACK = '#111117';

const formatUptime = ms => {
  const min = Math.floor(ms / 60000);
  return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min` : `${Math.max(0, min)} min`;
};
const duration = secs => {
  const s = Math.max(0, Math.round(secs));
  return s >= 3600 ? `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}` : s >= 60 ? `${Math.floor(s / 60)} min` : `${s} s`;
};
const N = v => Number(v || 0).toLocaleString('pt-BR');

class Pane {
  constructor(deck, index) {
    this.deck = deck;
    this.index = index;
    this.profile = `conta${index + 1}`;
    this.partition = `persist:${this.profile}`;
    this.view = null;
    this.wc = null;
    this.cdp = null;
    this.off = false;
    this.status = 'Starting';
    this.statusText = 'abrindo…';
    this.note = null;
    this.noteUntil = 0;
    this.startedAt = null;
    this.loginScreen = false;
    this.openSince = null;
    this.failedSince = null;
    this.checkingOpen = false;
    this.stuckReloads = 0;
    this.loadTimeout = 60000;
    this.wiping = false;
    this.fpsScriptId = null;
    this.gameFps = 60;
    this.spriteMs = 220;
    this.reduceMotion = true;
    this.ultra = false;
    this.restockConfig = null;
    this.pvpOn = false;
    this.pvpScreen = 'off';
    this.pvpSpeed = 0;
    this.pvpNoScene = null;
    this.pvpLastError = null;
    this.restockView = { state: 'desligada', tip: '' };
    this.pvpView = { state: 'desligada', tip: '' };
    this.infoTip = null;
    this.vote = null;
    this.lives = { enabled: false, closed: false, tip: '' };
    this.extensions = [];
    this.diag = new PaneDiag(path.join(deck.root, 'diagnostico'), this.profile, () => this.name);
  }

  get name() { return this.deck.config.AccountNames[this.index]; }
  get session() { return session.fromPartition(this.partition); }
  url() { return this.wc && !this.wc.isDestroyed() ? this.wc.getURL() : ''; }
  get onGame() { try { const h = new URL(this.url()).hostname; return h === 'pokeidle.io'; } catch { return false; } }
  get muted() { return this.wc && !this.wc.isDestroyed() ? this.wc.isAudioMuted() : !!this.deck.config.Muted[this.index]; }

  /** Cria o navegador da conta e abre o jogo. */
  async create() {
    const view = new WebContentsView({
      webPreferences: {
        partition: this.partition,
        preload: path.join(__dirname, '..', 'preload', 'game.js'),
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false,
      },
    });
    view.setBackgroundColor(BACK);
    this.view = view;
    const wc = view.webContents;
    this.wc = wc;
    this.deck.win.contentView.addChildView(view);
    view.setVisible(false);
    // O DevTools só responde com a página de pé: uma em branco antes dos scripts e do jogo.
    try { await wc.loadURL('about:blank'); } catch { /* segue */ }
    this.cdp = new Cdp(wc);
    this.cdp.attach();
    await this.diag.attach(this.cdp);
    try { await this.cdp.send('Page.enable'); } catch { /* segue */ }
    for (const script of [S.DiagPageScript, S.KeyScript, S.EchoCaptureScript, S.RecompraScript, S.PvpScript, S.BonusScript,
      S.FrameLimitScript, S.SpriteLimitScript]) {
      try { await this.cdp.addScript(script); } catch (e) { this.diag.write('não consegui pôr um script: ' + e.message); }
    }
    this.fpsScriptId = null;
    await this.applyGameFps();
    await this.applyReduceMotion();
    wc.setAudioMuted(!!this.deck.config.Muted[this.index]);
    wc.setZoomFactor(this.deck.config.Zoom[this.index] || 1);

    wc.on('did-start-navigation', (_e, url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      this.diag.navigation(url, false);
      if (this.off || this.wiping) return;
      this.openSince = this.failedSince = null;
      this.setStatus('Loading', 'carregando…');
    });
    wc.on('did-redirect-navigation', (_e, url, _p, isMainFrame) => { if (isMainFrame) this.diag.navigation(url, true); });
    wc.on('did-finish-load', () => {
      this.diag.completed(true);
      if (this.off || this.wiping) return;
      this.openSince = Date.now();
      if (!this.startedAt) this.startedAt = Date.now();
      this.setStatus('Ok', null);
      // O zoom volta ao do deck em cada página nova (o Chromium guarda por site).
      wc.setZoomFactor(this.deck.config.Zoom[this.index] || 1);
      if (this.ultra) this.setUltra(true);
      this.pushRestock();
    });
    wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      this.diag.completed(false, `${desc} (${code})`);
      if (this.off || this.wiping) return;
      this.failedSince = Date.now();
      this.setStatus('Failed', 'não carregou: sem internet ou o site caiu (tento de novo sozinho)');
    });
    wc.on('render-process-gone', (_e, details) => {
      this.diag.processGone(details);
      if (this.off || details.reason === 'clean-exit') return;
      this.note_('a página caiu: recarregando');
      setTimeout(() => { if (!this.off && this.wc && !this.wc.isDestroyed()) this.wc.reload(); }, 1000);
    });
    wc.on('zoom-changed', (_e, direction) => this.deck.stepZoom(direction === 'in' ? 1 : -1));
    wc.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown') return;
      const mod = input.control || input.meta;
      if (mod && (input.key === '=' || input.key === '+')) { e.preventDefault(); this.deck.stepZoom(1); }
      else if (mod && input.key === '-') { e.preventDefault(); this.deck.stepZoom(-1); }
      else if (mod && input.key === '0') { e.preventDefault(); this.deck.setZoomAll(1); }
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (isIdleHubLink(url)) {
        this.deck.openVote(this.index, url);
        return { action: 'deny' };
      }
      return this.deck.popupOptions(this.partition);
    });
    wc.on('did-create-window', win => this.deck.adoptPopup(win));
    this.load(GAME_URL);
  }

  load(url) {
    this.gameUrl = url;
    if (this.wc && !this.wc.isDestroyed()) this.wc.loadURL(url).catch(() => { /* did-fail-load cuida */ });
  }

  /** A mensagem de uma página (o preload passa). */
  onPageMessage(message) {
    if (typeof message !== 'string') return;
    if (message.startsWith(PREFIX)) this.diag.page(message);
    else if (message === 'F11') this.deck.toggleFullscreen();
    else {
      const click = S.parseEcho(message);
      if (click) this.deck.echo(this, click);
    }
  }

  setBounds(rect) {
    if (!this.view) return;
    if (!rect || this.off) {
      this.view.setVisible(false);
      return;
    }
    this.view.setBounds(rect);
    this.view.setVisible(true);
  }

  setStatus(status, text) {
    this.status = status;
    this.statusText = text;
    this.deck.refresh();
  }

  note_(text) {
    this.note = text;
    this.noteUntil = Date.now() + 4000;
    this.deck.refresh();
  }

  async exec(script, ms) {
    if (this.off || !this.wc || this.wc.isDestroyed()) return null;
    return evaluate(this.wc, script, ms);
  }

  async execOnGame(script, ms) {
    if (this.off || !this.onGame) return null;
    return this.exec(script, ms);
  }

  reload() {
    this.diag.write('recarregar');
    this.startedAt = null;
    if (this.wc && !this.wc.isDestroyed()) this.wc.reload();
  }

  gameOrigin() {
    try { const u = new URL(this.url()); if (u.hostname === 'pokeidle.io') return u.origin; } catch { /* segue */ }
    return 'https://pokeidle.io';
  }

  /** Recarrega limpo: sem o cache, o Cache Storage e os service workers do jogo. O login e as extensões ficam. */
  async reloadClean() {
    this.startedAt = null;
    if (!this.wc || this.wc.isDestroyed()) return;
    this.diag.write('recarregar limpo (sem o cache, o Cache Storage e os service workers do jogo)');
    try {
      await this.cdp.send('Network.clearBrowserCache');
      await this.cdp.send('Storage.clearDataForOrigin', { origin: this.gameOrigin(), storageTypes: 'cache_storage,service_workers,shader_cache' });
    } catch (e) {
      this.diag.write('não consegui limpar o cache: ' + e.message);
    }
    if (this.status === 'Failed' && this.gameUrl) { this.load(this.gameUrl); return; }
    try { await this.cdp.send('Page.reload', { ignoreCache: true }); } catch { this.wc.reloadIgnoringCache(); }
  }

  /** Apaga os dados da conta (o jogo; com everything, também os cookies de todos os sites). */
  async wipe(everything) {
    if (!this.wc || this.wc.isDestroyed()) return false;
    const origin = this.gameOrigin();
    this.diag.write(everything ? 'apagar os dados da conta: tudo' : 'apagar os dados da conta: o jogo');
    this.startedAt = null;
    this.stuckReloads = 0;
    this.openSince = this.failedSince = null;
    this.wiping = true;
    let ok = true;
    try {
      this.setStatus('Loading', 'apagando os dados da conta…');
      await Promise.race([this.wc.loadURL('about:blank').catch(() => {}), new Promise(r => setTimeout(r, 10000))]);
      await this.cdp.send('Network.clearBrowserCache');
      await this.cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
      const ses = this.session;
      if (everything) {
        await ses.clearStorageData({ storages: ['cookies'] });
      } else {
        const cookies = await ses.cookies.get({});
        for (const c of cookies.filter(c => /(^|\.)pokeidle\.io$/.test(c.domain.replace(/^\./, '')))) {
          const url = `http${c.secure ? 's' : ''}://${c.domain.replace(/^\./, '')}${c.path}`;
          try { await ses.cookies.remove(url, c.name); } catch { /* segue */ }
        }
      }
    } catch (e) {
      ok = false;
      this.diag.write('não consegui apagar tudo: ' + e.message);
    } finally {
      this.wiping = false;
    }
    this.setStatus('Loading', null);
    this.load(this.gameUrl || GAME_URL);
    return ok;
  }

  // ---------- O jogo que não abre ----------
  async checkGameOpen() {
    if (!this.loadTimeout || !this.wc || this.off || this.checkingOpen || !this.onGame && this.status !== 'Failed') return;
    const wait = this.loadTimeout * Math.min(this.stuckReloads + 1, 5);
    if (this.status === 'Failed' && this.failedSince && this.gameUrl) {
      if (Date.now() - this.failedSince < wait / 2) return;
      this.failedSince = null;
      this.checkingOpen = true;
      try { await this.diag.snapshot(this.wc, 'a página não carregou'); } finally { this.checkingOpen = false; }
      if (!this.wc || this.off || this.status !== 'Failed') return;
      this.stuck(`a página não carregou em ${Math.round(wait / 2000)} s`, () => this.load(this.gameUrl));
      return;
    }
    if (this.status !== 'Ok' || !this.openSince) return;
    const since = this.openSince;
    this.checkingOpen = true;
    try {
      const state = await this.exec(S.OpenScript, 10000);
      if (typeof state !== 'string' || this.openSince !== since) return;
      this.diag.setState(state);
      if (!state.startsWith('carga')) {
        this.openSince = null;
        this.stuckReloads = 0;
        if (state === 'aberta em outro lugar' || state.startsWith('aviso do jogo')) this.note_(`${state}: o deck não recarrega`);
        return;
      }
      if (Date.now() - since >= wait) {
        await this.diag.snapshot(this.wc, 'o vigia vai recarregar');
        if (this.openSince !== since || this.off) return;
        this.stuck(`o jogo não abriu em ${Math.round(wait / 1000)} s (${state})` + (this.stuckReloads >= 1 ? ', limpando o cache' : ''),
          this.stuckReloads >= 1 ? () => this.reloadClean() : () => this.reload());
      }
    } finally {
      this.checkingOpen = false;
    }
  }

  stuck(why, retry) {
    this.openSince = this.failedSince = null;
    this.stuckReloads++;
    const text = `${why}: recarregando (${this.stuckReloads}ª vez)`;
    this.diag.write('vigia: ' + text);
    this.deck.logOpening(this, text);
    this.note_(text);
    retry();
  }

  // ---------- Quadros, sprites, animações, ULTRA ----------
  async applyGameFps() {
    if (!this.cdp) return;
    const set = `window.__deckFps = ${this.gameFps}; window.__deckSpriteMs = ${this.spriteMs};`;
    try {
      if (this.fpsScriptId) await this.cdp.removeScript(this.fpsScriptId);
      this.fpsScriptId = await this.cdp.addScript(set);
      await this.exec(set, 5000);
    } catch { /* fechando */ }
  }

  async applyReduceMotion() {
    if (!this.cdp) return;
    try {
      await this.cdp.send('Emulation.setEmulatedMedia', { features: this.reduceMotion ? [{ name: 'prefers-reduced-motion', value: 'reduce' }] : [] });
    } catch { /* fechando */ }
  }

  async getUltra() { return this.execOnGame(S.UltraStateScript, 5000); }

  async setUltra(on) {
    const r = await this.execOnGame(`${S.SetUltraScript}(${on ? 'true' : 'false'})`, 5000);
    return r === true;
  }

  // ---------- Recompra ----------
  async pushRestock() {
    if (!this.restockConfig) return;
    await this.execOnGame(S.restockConfigureScript(this.restockConfig), 5000);
  }

  async readRestock() {
    const status = await this.execOnGame(S.RestockSummaryScript, 5000);
    if (status && status.configured === false) await this.pushRestock();
    return status && typeof status === 'object' ? status : null;
  }

  showRestock(status) {
    const on = !!(this.restockConfig && this.restockConfig.On);
    const working = on && status && status.connected && !status.paused;
    const lines = [
      !on ? 'Recompra desligada: clique para configurar e ligar (pokebolas, revives e poções no Market do NPC)'
        : !status || !status.connected ? 'Recompra ligada: esperando o jogo conectar'
          : status.paused ? 'Recompra ligada, em pausa (veja o registro)' : 'Recompra ligada',
    ];
    if (status && status.connected) {
      const ball = (status.balls || []).find(b => b.id === this.restockConfig.Balls.Id);
      const sum = list => (list || []).reduce((n, x) => n + (x.have || 0), 0);
      lines.push(`Ouro ${N(status.gold)} · ${ball ? ball.name : 'pokebola'} ${N(ball ? ball.have : 0)} · revives ${N(sum(status.revives))} · poções ${N(sum(status.potions))}`);
    }
    if (status && Array.isArray(status.log) && status.log.length) lines.push(String(status.log[status.log.length - 1]));
    this.restockView = { state: !on ? 'desligada' : working ? 'ligada' : 'esperando', tip: lines.join('\n') };
  }

  // ---------- PvP ----------
  async pushPvp() { await this.execOnGame(S.pvpSetScript(this.pvpOn, this.pvpScreen, this.pvpSpeed), 5000); }

  async readPvp() {
    if (this.off || !this.onGame) return null;
    const raw = await this.exec(S.PvpStatusScript, 5000);
    let status = null;
    if (typeof raw === 'string') {
      try {
        const r = JSON.parse(raw);
        if (r && r.error !== undefined) this.pvpLastError = String(r.error);
        else { status = r; this.pvpLastError = null; }
      } catch (e) { this.pvpLastError = e.message; }
    }
    if (raw === null && this.pvpOn) await this.exec(S.PvpScript, 5000);
    const speed = [1, 2, 4, 8, 16, 32].includes(this.pvpSpeed) ? this.pvpSpeed : 0;
    if (!status || !!status.on !== this.pvpOn || status.querTela !== this.pvpScreen || (+status.querVel || 0) !== speed) await this.pushPvp();
    return status;
  }

  showPvp(status) {
    const on = this.pvpOn;
    const connected = !!(status && status.connected && status.on);
    const waiting = () => {
      if (!status) return this.pvpLastError ? `não deu para ler a fila na página (${this.pvpLastError})`
        : 'o script da fila não respondeu na página (o deck tenta pôr de novo; se seguir, recarregue a conta no ⟳)';
      if (!status.on) return 'ligando…';
      const sock = typeof status.socket === 'number' ? status.socket : -1;
      if (sock === -1) return 'o script não achou o socket do jogo (recarregue a conta no ⟳)';
      if (sock === 0) return 'o jogo está conectando';
      if (sock > 1) return 'o socket do jogo caiu; esperando reconectar';
      return 'esperando o jogo';
    };
    const working = on && connected && (status.na || (status.vip && status.auto));
    const lines = [
      !on ? 'Fila de PvP desligada: clique para ligar (a conta entra na fila do PvP ranqueado e volta depois de cada partida)'
        : !connected ? 'Fila de PvP ligada: ' + waiting()
          : status.vip && status.auto ? 'Auto-fila do jogo ligada (VIP): o jogo põe a conta na fila depois de cada partida' + (status.na ? `; na fila há ${duration(status.naSegundos)}` : '')
            : status.na ? `Na fila de PvP há ${duration(status.naSegundos)}` + (status.tamanho > 1 ? ` (${status.tamanho} na fila)` : '')
              : status.esperaSegundos > 0 ? `Fila de PvP ligada: entra de novo em ${duration(status.esperaSegundos)}`
                : 'Fila de PvP ligada: entrando na fila',
    ];
    if (connected && status.vip && !status.auto) lines.push('Conta VIP: ligando a auto-fila do jogo');
    if (status) this.pvpNoScene = status.semCena || null;
    const label = s => (s === 'completa' ? 'mostrada' : s === 'mini' ? 'minimizada' : 'escondida');
    const speedLabel = v => ([1, 2, 4, 8, 16, 32].includes(v) ? `${v}×` : 'a do jogo');
    const screen = this.pvpScreen;
    lines.push(screen === 'off' ? 'Partidas escondidas: não abrem na tela, o jogo só avisa o resultado'
      : `Partidas ${label(screen)}s (${screen === 'mini' ? 'a janelinha do canto' : 'o replay na tela'}), velocidade ${speedLabel(this.pvpSpeed)}` +
      (this.pvpSpeed > 0 && on && status && !status.velPronta && status.velErro ? ` (não aplicada: ${status.velErro})` : ''));
    const noScene = noSceneNote(this.pvpNoScene);
    if (screen !== 'off' && noScene) lines.push('⚠ ' + noScene);
    if (status && status.ecoDoDeck) lines.push('Battery Saver desligado pelo deck para mostrar as partidas (religa ao voltar para Escondida ou desligar a fila)');
    lines.push('Botão direito: mostrar, minimizar ou esconder as partidas e a velocidade');
    if (status && !status.connected && status.seen > 0) lines.push(`(o script viu ${status.seen} mensagens do jogo${status.welcomed ? ', com o welcome' : ''})`);
    if (connected && (status.wins || 0) + (status.losses || 0) > 0) {
      lines.push(`${status.wins + status.losses} partidas desde que ligou: ${status.wins} vitórias, ${status.losses} derrotas` +
        (typeof status.points === 'number' ? ` · ${Math.round(status.points)} pontos` : ''));
    }
    if (status && Array.isArray(status.log) && status.log.length) lines.push(String(status.log[status.log.length - 1]));
    this.pvpView = { state: !on ? 'desligada' : working ? 'na fila' : 'esperando', tip: lines.join('\n') };
  }

  // ---------- Bônus, login, nick ----------
  async readBonus() {
    const raw = await this.execOnGame(S.BonusSummaryScript, 5000);
    if (typeof raw !== 'string') return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  async checkLoginScreen() {
    let login = false;
    if (this.wc && !this.off && this.status === 'Ok') {
      const r = await this.exec(S.LoginScript, 5000);
      if (r === null) return;
      login = r === true;
    }
    if (login === this.loginScreen) return;
    this.loginScreen = login;
    this.diag.write(login ? 'parada na tela de login' : 'saiu da tela de login');
    this.deck.refresh();
  }

  async readNick() {
    if (!this.url().startsWith('https://pokeidle.io')) return null;
    const v = await this.exec("localStorage.getItem('nick')", 5000);
    return require('./misc').parseNick(v);
  }

  setMuted(muted) {
    if (!this.wc || this.wc.isDestroyed()) return;
    this.wc.setAudioMuted(muted);
    this.deck.config.Muted[this.index] = muted;
    this.deck.saveConfig();
    this.deck.refresh();
  }

  setZoom(z) { if (this.wc && !this.wc.isDestroyed()) this.wc.setZoomFactor(z); }

  /** Desliga (fecha a página: nada roda) ou religa. */
  async setOff(off) {
    this.off = off;
    if (off) {
      this.startedAt = null;
      if (this.view) {
        this.deck.win.contentView.removeChildView(this.view);
        try { this.wc.close(); } catch { /* já fechou */ }
      }
      this.view = this.wc = this.cdp = null;
      this.status = 'Starting';
      this.statusText = null;
      this.vote = null;
    } else if (!this.view) {
      this.status = 'Starting';
      this.statusText = 'abrindo…';
      await this.create();
    }
    this.deck.layout();
    this.deck.refresh();
  }

  /** O que o cabeçalho mostra (a interface desenha). */
  header() {
    const now = Date.now();
    let info = '';
    let infoTip = this.infoTip;
    if (this.note && now < this.noteUntil) info = this.note;
    else if (this.off) info = 'desligada';
    else if (this.loginScreen) {
      info = 'tela de login';
      infoTip = 'Na tela de login o jogo mantém o captcha do Cloudflare, que refaz o desafio sozinho e vai juntando memória ' +
        '(centenas de MB em poucas horas). Entre na conta ou desligue-a no botão de desligar, no canto direito do cabeçalho.';
    } else if (this.statusText) info = this.statusText;
    else if (this.startedAt) info = `rodando há ${formatUptime(now - this.startedAt)}`;
    const dot = this.off ? 'muted' : this.status === 'Ok' ? 'ok' : this.status === 'Failed' ? 'bad' : 'warn';
    return {
      index: this.index, name: this.name, off: this.off, info, infoTip, dot, muted: this.muted,
      restock: { on: !!(this.restockConfig && this.restockConfig.On), ...this.restockView },
      pvp: { on: this.pvpOn, ...this.pvpView },
      vote: this.off ? null : this.vote,
      lives: this.lives,
      extensions: this.off ? [] : this.extensions,
      focused: this.deck.config.Layout === 'Focus' && this.deck.config.Focused === this.index,
    };
  }

  dispose() { this.diag.dispose(); }
}

function noSceneNote(v) {
  if (v === 'economia') return 'Battery Saver (Modo Economia) ligado nesta conta: com ele o jogo esconde as partidas. Com a fila ligada e ' +
    'a luta mostrada ou minimizada, o deck desliga ele (e religa ao voltar para Escondida ou desligar a fila)';
  if (v === 'ultra') return 'Tela ULTRA ligada nesta conta: o jogo esconde as partidas assim mesmo (só o aviso do resultado)';
  return null;
}

module.exports = { Pane, GAME_URL, BACK, noSceneNote };
