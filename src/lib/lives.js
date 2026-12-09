'use strict';
// As lives da Twitch e da Kick de uma conta, no perfil da conta (LivesWindow da versão Windows). A janela fica escondida
// enquanto ninguém olha; "Mostrar" traz ela com os chats (o botão dos pontos).
const path = require('path');
const { BrowserWindow, View, WebContentsView, screen } = require('electron');
const S = require('./scripts');
const { Cdp, evaluate } = require('./cdp');
const { lowestVariant } = require('./twitch');
const { STILL } = require('./twitch');

const PAGE_WIDTH = 1100;
const CHAT_WIDTH = 340;
const BAR = 36;
const BACK = '#111117';

const AD_HOSTS = ['googlesyndication.com', 'doubleclick.net', 'googleadservices.com', 'adtrafficquality.google', 'imasdk.googleapis.com',
  'openx.net', 'openxcdn.net', 'criteo.com', 'criteo.net', 'dnacdn.net', 'creativecdn.com', 'id5-sync.com', 'amazon-adsystem.com',
  'googletagmanager.com', 'google-analytics.com', 'tiktok.com', 'tiktokw.us', 'facebook.net', 'facebook.com', 'analytics.yahoo.com',
  'quora.com', 'litix.io', 'datazoom.io', 'datadoghq-browser-agent.com', 'cloudflareinsights.com', 'scorecardresearch.com',
  'onetrust.com', 'stripe.com', 'stripe.network'];

const isAd = host => AD_HOSTS.some(d => host === d || host.endsWith('.' + d));
const isMaster = url => {
  try {
    const u = new URL(url);
    return u.pathname.endsWith('.m3u8') && ((u.hostname.endsWith('.playback.live-video.net') && u.pathname.startsWith('/api/video/v1/')) || u.hostname === 'usher.ttvnw.net');
  } catch { return false; }
};

/** A lista mestre só com a menor qualidade com imagem (null: menos de duas para escolher). */
function lowestOnly(playlist) {
  const lines = playlist.replace(/\r\n/g, '\n').split('\n');
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) return null;
  const kept = [];
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) { if (line) kept.push(line); continue; }
    let next = i + 1;
    while (next < lines.length && (!lines[next] || lines[next].startsWith('#'))) next++;
    if (next >= lines.length) break;
    const m = /(?<![-A-Z])BANDWIDTH=(\d+)/.exec(line);
    variants.push({ bw: m ? +m[1] : Infinity, video: line.includes('RESOLUTION='), info: line, uri: lines[next] });
    i = next;
  }
  const video = variants.filter(v => v.video);
  if (video.length < 2) return null;
  const low = video.reduce((a, b) => (b.bw < a.bw ? b : a));
  return [...kept, low.info, low.uri].join('\n') + '\n';
}

/** Os cortes das lives numa página: a menor qualidade, sem propaganda, menos animação e sem DRM. */
async function lean(wc) {
  const cdp = new Cdp(wc);
  if (!cdp.attach()) return cdp;
  try {
    await cdp.send('Page.enable');
    await cdp.addScript(S.NoDrmScript);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const patterns = [
      { urlPattern: '*usher.ttvnw.net/*', requestStage: 'Response' },
      { urlPattern: '*.playback.live-video.net/api/video/v1/*', requestStage: 'Response' },
      ...AD_HOSTS.map(h => ({ urlPattern: `*://*${h}/*`, requestStage: 'Request' })),
    ];
    cdp.on('Fetch.requestPaused', async p => {
      const go = () => cdp.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
      try {
        const url = p.request.url;
        let host = '';
        try { host = new URL(url).hostname; } catch { /* segue */ }
        if (p.responseStatusCode === undefined) {
          if (isAd(host)) await cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' });
          else await go();
          return;
        }
        if (p.request.method !== 'GET' || !isMaster(url) || p.responseStatusCode < 200 || p.responseStatusCode >= 300) {
          await cdp.send('Fetch.continueResponse', { requestId: p.requestId }).catch(go);
          return;
        }
        const body = await cdp.send('Fetch.getResponseBody', { requestId: p.requestId });
        const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        const low = lowestOnly(text);
        if (!low) {
          await cdp.send('Fetch.continueResponse', { requestId: p.requestId }).catch(go);
          return;
        }
        const headers = (p.responseHeaders || []).filter(h => !/^(content-length|content-encoding|content-type)$/i.test(h.name));
        headers.push({ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' });
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId, responseCode: 200, responseHeaders: headers, body: Buffer.from(low, 'utf8').toString('base64'),
        });
      } catch {
        await go();
      }
    });
    await cdp.send('Fetch.enable', { patterns });
  } catch { /* sem os cortes, a página abre assim mesmo */ }
  return cdp;
}

class LivesWindow {
  constructor(deck, index, partition, accountName, urls, twitchSlots, kickSlots, chatUrl) {
    this.deck = deck;
    this.index = index;
    this.partition = partition;
    this.chatUrl = chatUrl;
    this.pages = [];
    this.selected = 0;
    this.order = 0;
    this.revealed = false;
    this.fullPage = false;
    this.hasNext = false;
    this.pointsHeight = 640;
    this.fitHeight = 0;
    this.idleClose = 60000;
    this.wakeSettle = 5000;
    this.wakes = 0;
    this.wakeFailures = 0;
    this.createdAt = Date.now();
    this.allowClose = false;
    this.disposed = false;
    this.onNext = null;
    this.onPointsHeight = null;

    this.win = new BrowserWindow({
      title: `Lives — ${accountName}`, width: 360, height: 240, show: false, backgroundColor: BACK, autoHideMenuBar: true,
      skipTaskbar: true, minimizable: true,
      webPreferences: { preload: path.join(__dirname, '..', 'preload', 'ui.js'), contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    this.win.loadFile(path.join(__dirname, '..', 'ui', 'lives.html'));
    this.win.webContents.on('did-finish-load', () => this.renderBar());
    this.stack = new View();
    this.win.contentView.addChildView(this.stack);
    this.win.on('close', e => {
      if (!this.allowClose) { e.preventDefault(); this.park(); }
    });
    this.win.on('closed', () => { this.disposed = true; clearInterval(this.sleepTimer); });
    this.win.on('resize', () => this.arrange());
    this.win.on('resized', () => this.resizedByHand());
    this.sleepTimer = setInterval(() => this.sleepIdle(), 1000);

    for (const url of urls) this.navigate(this.addPage(null), url, null);
    for (let i = 0; i < twitchSlots; i++) this.addPage('Twitch');
    for (let i = 0; i < kickSlots; i++) this.addPage('Kick');
    this.arrange();
  }

  get parked() { return !this.revealed; }

  // ---------- As vagas ----------
  addPage(site) {
    const frame = new View();
    frame.setBackgroundColor(BACK);
    const page = {
      site, frame, view: null, starting: null, url: null, channel: null, loaded: false, videoTime: null, stalls: 0, playing: null,
      reloads: 0, retries: 0, awake: false, waking: null, busy: 0, usedAt: 0, chat: null, chatChannel: null, chatLoaded: false, chatFull: false,
    };
    this.pages.push(page);
    this.stack.addChildView(frame);
    return page;
  }

  onDemand(page) { return !!page.url && page.url.includes(STILL); }

  channels(site) { return this.pages.filter(p => p.site === site && p.channel).map(p => p.channel); }
  get kickChannels() { return this.channels('Kick'); }
  get twitchChannels() { return this.channels('Twitch'); }
  get count() { return this.pages.filter(p => p.url).length; }
  get loadedCount() { return this.pages.filter(p => p.url && (p.loaded || this.onDemand(p))).length; }
  playback(site) { return this.pages.filter(p => p.site === site && p.channel).map(p => ({ channel: p.channel, playing: p.playing, reloads: p.reloads })); }
  tabs(site) { return this.pages.map((p, tab) => ({ p, tab })).filter(x => x.p.site === site && x.p.channel).map(x => ({ tab: x.tab, name: `${site} · ${x.p.channel}` })); }
  get hasFixed() { return this.pages.some(p => p.site === null && p.url); }

  async ensureView(page) {
    if (page.view && !page.view.webContents.isDestroyed()) return page.view.webContents;
    if (!page.starting) page.starting = this.startView(page).finally(() => { page.starting = null; });
    return page.starting;
  }

  async startView(page) {
    this.dropView(page);
    const view = new WebContentsView({
      webPreferences: { partition: this.partition, contextIsolation: true, sandbox: true, backgroundThrottling: false, spellcheck: false },
    });
    view.setBackgroundColor(BACK);
    page.view = view;
    page.frame.addChildView(view, 0);
    this.placePage(page);
    const wc = view.webContents;
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(() => this.deck.popupOptions(this.partition));
    wc.on('did-create-window', w => this.deck.adoptPopup(w));
    wc.on('did-finish-load', () => { if (page.view === view) page.loaded = !!page.url; });
    wc.on('did-fail-load', (_e, code, _d, _u, main) => { if (main && code !== -3 && page.view === view) page.loaded = false; });
    wc.on('render-process-gone', (_e, d) => {
      if (d.reason !== 'clean-exit' && page.view === view && page.url && !this.disposed) {
        page.reloads++;
        this.navigate(page, page.url, page.channel);
      }
    });
    await lean(wc);
    if (page.view !== view || this.disposed) {
      try { wc.close(); } catch { /* já fechou */ }
      return null;
    }
    return wc;
  }

  dropView(page) {
    const view = page.view;
    page.view = null;
    page.loaded = false;
    page.awake = false;
    if (!view) return;
    try { page.frame.removeChildView(view); } catch { /* já saiu */ }
    try { view.webContents.close(); } catch { /* já fechou */ }
  }

  navigate(page, url, channel) {
    if (channel !== page.channel) page.reloads = page.retries = 0;
    page.url = url;
    page.channel = channel;
    page.loaded = false;
    page.videoTime = null;
    page.stalls = 0;
    page.playing = null;
    page.awake = false;
    if (!url || this.onDemand(page)) this.dropView(page);
    else this.open(page, url);
    if (page.chat && !channel) this.closeChat(page);
    else if (page.chat && page.chatChannel !== channel) this.navigateChat(page);
    this.renderBar();
  }

  async open(page, url) {
    const wc = await this.ensureView(page);
    if (wc && page.url === url && !this.onDemand(page)) wc.loadURL(url).catch(() => {});
  }

  /** Abre nas vagas do site só estas lives (as no ar); a que continua fica sem recarregar. */
  setLives(site, lives) {
    const slots = this.pages.filter(p => p.site === site);
    const wanted = lives.slice(0, slots.length);
    for (const s of slots) if (s.channel && !wanted.some(w => w.channel === s.channel && w.url === s.url)) this.navigate(s, null, null);
    for (const w of wanted) {
      if (slots.some(s => s.channel === w.channel && s.url === w.url)) continue;
      const free = slots.find(s => !s.channel);
      if (free) this.navigate(free, w.url, w.channel);
    }
    this.arrange();
    this.fit();
  }

  closeFixed() {
    for (const p of this.pages.filter(p => p.site === null && p.url)) this.navigate(p, null, null);
    this.arrange();
  }

  // ---------- O player parado (abre só para as ações) ----------
  wake(page) {
    if (page.awake) return Promise.resolve(true);
    if (!page.waking) page.waking = this.wakeCore(page).finally(() => { page.waking = null; });
    return page.waking;
  }

  async wakeCore(page) {
    try {
      const url = page.url;
      const wc = url ? await this.ensureView(page) : null;
      if (!wc) { this.wakeFailures++; return false; }
      page.loaded = false;
      this.wakes++;
      const done = new Promise(resolve => {
        const ok = () => { cleanup(); resolve(true); };
        const fail = (_e, code, _d, _u, main) => { if (main && code !== -3) { cleanup(); resolve(false); } };
        const cleanup = () => { wc.removeListener('did-finish-load', ok); wc.removeListener('did-fail-load', fail); };
        wc.on('did-finish-load', ok);
        wc.on('did-fail-load', fail);
        setTimeout(() => { cleanup(); resolve(false); }, 30000);
      });
      wc.loadURL(url).catch(() => {});
      const ok = await done;
      if (ok && this.wakeSettle > 0) await new Promise(r => setTimeout(r, this.wakeSettle));
      page.awake = ok && page.url === url && !this.disposed && page.view && page.view.webContents === wc && wc.getURL() !== 'about:blank';
      if (!page.awake) this.wakeFailures++;
      page.usedAt = Date.now();
      return page.awake;
    } catch {
      this.wakeFailures++;
      return false;
    }
  }

  sleepIdle() {
    for (const p of this.pages) {
      if (p.awake && p.busy === 0 && !p.waking && this.onDemand(p) && Date.now() - p.usedAt >= this.idleClose) this.dropView(p);
    }
  }

  /** Roda o script de cada live do site (ou só a de only) e devolve [{channel, result}] ("" sem resposta). */
  async evalLives(site, script, only = null) {
    const results = [];
    for (const page of this.pages.filter(p => p.site === site && p.channel && (p.loaded || this.onDemand(p)) && (only === null || p.channel === only))) {
      const demand = this.onDemand(page);
      const channel = page.channel;
      if (this.disposed || !channel || (!demand && !page.view)) continue;
      if (demand) page.busy++;
      let result = '';
      try {
        if ((demand && !(await this.wake(page))) || !page.view) { results.push({ channel, result: '' }); continue; }
        const r = await evaluate(page.view.webContents, script(channel), 30000);
        if (typeof r === 'string') result = r;
      } catch { /* a página recarregou ou fechou */ } finally {
        if (demand) { page.busy--; page.usedAt = Date.now(); }
      }
      results.push({ channel, result });
    }
    return results;
  }

  /** O vídeo de cada live está andando? Parado em conferências seguidas: recarrega aquela página. */
  async watch() {
    for (const page of this.pages.filter(p => p.site && p.channel)) {
      if (this.disposed) return;
      if (page.url && page.url.includes(STILL)) { page.playing = null; page.stalls = 0; continue; }
      const raw = page.loaded && page.view ? await evaluate(page.view.webContents, S.PlayScript, 10000) : 'carregando';
      const parts = String(raw || 'travada').split(' ');
      let moving = false;
      if (parts.length === 3 && parts[0] === 'false' && !isNaN(parseFloat(parts[2]))) {
        const t = parseFloat(parts[2]);
        moving = page.videoTime === null || t > page.videoTime;
        page.videoTime = t;
      }
      if (moving) { page.stalls = 0; page.retries = 0; page.playing = true; continue; }
      page.playing = false;
      if (++page.stalls >= 2 << Math.min(page.retries, 2)) {
        page.reloads++;
        page.retries++;
        this.navigate(page, page.url, page.channel);
      }
    }
  }

  // ---------- Na tela ----------
  get selectedSite() { return this.selected < this.pages.length ? this.pages[this.selected].site : null; }
  openOf(site) { return this.pages.filter(p => p.site === site && p.url); }
  get columns() { return this.revealed && !this.fullPage && !!this.selectedSite && this.openOf(this.selectedSite).length > 0; }
  get chatView() { return !this.revealed ? 'Hidden' : this.columns ? 'Points' : 'Full'; }

  reveal(tab = -1, order = 0) {
    this.revealed = true;
    this.order = order;
    this.fullPage = false;
    this.select(tab >= 0 ? tab : Math.max(0, this.pages.findIndex(p => p.url)));
    if (this.win.isMinimized()) this.win.restore();
    this.win.show();
    this.win.focus();
  }

  park() {
    this.revealed = false;
    for (const p of this.pages) this.closeChat(p);
    if (!this.disposed) this.win.hide();
    this.arrange();
  }

  select(tab) {
    this.selected = tab;
    this.arrange();
    this.fit();
  }

  setFullPage(on) {
    this.fullPage = on;
    this.arrange();
    this.fit();
  }

  arrange() {
    if (this.disposed || !this.pages.length) return;
    if (this.selected >= this.pages.length || !this.pages[this.selected].url) {
      const was = this.selectedSite;
      const same = was ? this.openOf(was) : [];
      const kick = this.openOf('Kick');
      const pick = same[0] || kick[0] || this.pages.find(p => p.url);
      this.selected = Math.max(0, pick ? this.pages.indexOf(pick) : 0);
    }
    const [w, h] = this.win.getContentSize();
    this.stack.setBounds({ x: 0, y: BAR, width: w, height: Math.max(0, h - BAR) });
    const area = { width: w, height: Math.max(0, h - BAR) };
    const shown = this.selectedSite ? this.openOf(this.selectedSite) : [];
    const columns = this.columns;
    let x = 0;
    for (const p of this.pages) p.frame.setVisible(false);
    if (columns) {
      shown.forEach((p, i) => {
        const width = i < shown.length - 1 ? CHAT_WIDTH : Math.max(0, area.width - x);
        p.frame.setBounds({ x, y: 0, width, height: area.height });
        p.frame.setVisible(true);
        x += width;
      });
    } else if (this.pages[this.selected]) {
      const p = this.pages[this.selected];
      p.frame.setBounds({ x: 0, y: 0, width: area.width, height: area.height });
      p.frame.setVisible(true);
      // As que estão escondidas ficam do tamanho da janela (continuam rodando).
      for (const o of this.pages) if (o !== p) o.frame.setBounds({ x: 0, y: 0, width: area.width, height: area.height });
    }
    for (const p of this.pages) this.placePage(p);
    if (this.revealed && (columns || this.selectedSite)) this.showChats();
    for (const p of this.pages) if (p.chat && p.chatFull !== this.wantsFullSite(p)) this.navigateChat(p);
    if (this.chatView !== this.chatApplied) this.applyChat();
    this.renderBar();
  }

  placePage(page) {
    const b = page.frame.getBounds();
    if (page.view) page.view.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
    if (page.chat) {
      const width = page.site === 'Kick' ? Math.max(b.width, PAGE_WIDTH) : b.width;
      page.chat.setBounds({ x: b.width - width, y: 0, width, height: b.height });
    }
  }

  fit() {
    if (!this.revealed || this.disposed) return;
    const area = screen.getDisplayMatching(this.win.getBounds()).workArea;
    const columns = this.columns;
    const content = columns ? Math.max(2, this.openOf(this.selectedSite).length) * CHAT_WIDTH : PAGE_WIDTH;
    const width = Math.min(area.width, content);
    const height = columns ? Math.min(area.height, this.pointsHeight + BAR) : area.height;
    const x = Math.min(Math.max(area.x + Math.floor((area.width - width) / 2) + this.order * 40, area.x), area.x + area.width - width);
    this.fitting = true;
    this.win.setContentSize(width, height);
    const outer = this.win.getBounds();
    this.win.setPosition(Math.round(x), Math.round(area.y + (area.height - outer.height) / 2));
    this.fitting = false;
    this.fitHeight = height;
    this.arrange();
  }

  resizedByHand() {
    if (!this.revealed || !this.columns || this.fitting) return;
    const [, h] = this.win.getContentSize();
    if (h === this.fitHeight) return;
    this.fitHeight = h;
    this.pointsHeight = Math.max(300, h - BAR);
    if (this.onPointsHeight) this.onPointsHeight(this.pointsHeight);
  }

  wantsFullSite(page) { return page.site === 'Twitch' && this.fullPage && this.pages[this.selected] === page; }

  showChats() {
    const site = this.selectedSite;
    if (!site) return;
    for (const p of this.openOf(site)) if (!p.chat) this.openChat(p);
  }

  openChat(page) {
    const chat = new WebContentsView({
      webPreferences: { partition: this.partition, contextIsolation: true, sandbox: true, backgroundThrottling: false, spellcheck: false },
    });
    chat.setBackgroundColor(BACK);
    page.chat = chat;
    page.chatLoaded = false;
    page.frame.addChildView(chat);
    this.placePage(page);
    const wc = chat.webContents;
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(() => this.deck.popupOptions(this.partition));
    wc.on('did-create-window', w => this.deck.adoptPopup(w));
    wc.on('did-finish-load', () => { page.chatLoaded = page.chat === chat; });
    wc.on('dom-ready', () => { if (page.chat === chat) evaluate(wc, S.chatScript(this.chatView, page.site || 'Kick'), 5000); });
    wc.on('render-process-gone', (_e, d) => { if (d.reason !== 'clean-exit' && page.chat === chat && !this.disposed) this.navigateChat(page); });
    lean(wc).then(() => { if (page.chat === chat) this.navigateChat(page); });
  }

  navigateChat(page) {
    page.chatChannel = page.channel;
    page.chatLoaded = false;
    page.chatFull = this.wantsFullSite(page);
    if (!page.chat) return;
    const url = !page.channel || !page.site ? 'about:blank' : this.chatUrl(page.site, page.channel, page.chatFull);
    page.chat.webContents.loadURL(url).catch(() => {});
  }

  closeChat(page) {
    const chat = page.chat;
    page.chat = null;
    page.chatChannel = null;
    page.chatLoaded = false;
    if (chat) {
      try { page.frame.removeChildView(chat); } catch { /* já saiu */ }
      try { chat.webContents.close(); } catch { /* já fechou */ }
    }
  }

  applyChat() {
    this.chatApplied = this.chatView;
    for (const p of this.pages) if (p.chat && p.chatLoaded) evaluate(p.chat.webContents, S.chatScript(this.chatApplied, p.site || 'Kick'), 5000);
  }

  tabName(page) {
    if (page.site && page.channel) return `${page.site} · ${page.channel}`;
    try {
      const u = new URL(page.url);
      const host = u.hostname.includes('twitch') ? 'Twitch' : u.hostname.includes('kick') ? 'Kick' : u.hostname;
      return `${host} · ${u.pathname.split('/').filter(Boolean)[0] || u.hostname}`;
    } catch { return page.url || ''; }
  }

  renderBar() {
    if (this.disposed || this.win.webContents.isLoading()) return;
    const shown = this.columns ? this.openOf(this.selectedSite) : [];
    const tabs = this.pages.map((p, i) => ({ i, text: p.url ? this.tabName(p) : null, checked: this.columns ? shown.includes(p) : i === this.selected }))
      .filter(t => t.text);
    this.win.webContents.send('lives:bar', { tabs, next: this.hasNext, full: this.fullPage, fullVisible: shown.length > 0 || !!this.selectedSite });
  }

  close() {
    this.allowClose = true;
    for (const p of this.pages) { this.closeChat(p); this.dropView(p); }
    if (!this.disposed) this.win.destroy();
    this.disposed = true;
    clearInterval(this.sleepTimer);
  }
}

module.exports = { LivesWindow, lowestOnly, lean, lowestVariant };
