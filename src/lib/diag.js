'use strict';
// O diagnóstico do jogo que não carrega: um log por conta (diagnostico/contaN.log) e o .zip para mandar.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { app } = require('electron');
const { DiagDomScript } = require('./scripts');
const { evaluate } = require('./cdp');

const PREFIX = 'deckdiag:';
const pad = n => String(n).padStart(2, '0');
const now = () => { const d = new Date(); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`; };
const bare = u => { try { const x = new URL(u); return x.origin + x.pathname + (x.search ? '?…' : ''); } catch { return String(u || '').slice(0, 120); } };
const cut = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

class PaneDiag {
  constructor(folder, profile, name) {
    this.folder = folder;
    this.profile = profile;
    this.name = name;
    this.pending = [];
    this.seen = new Map();
    this.omitted = 0;
    this.pageAt = Date.now();
    this.loadedAt = null;
    this.openAt = null;
    this.state = null;
    this.requests = new Map();
    this.timer = setInterval(() => this.flush(), 2000);
  }

  get logPath() { return path.join(this.folder, this.profile + '.log'); }
  get loading() { return this.openAt === null || Date.now() - this.openAt < 60000; }
  since(at) { return ((Date.now() - at) / 1000).toFixed(1); }

  write(text) { this.pending.push(`${now()}  ${text}`); }

  once(key, max = 3) {
    const c = (this.seen.get(key) || 0) + 1;
    this.seen.set(key, c);
    if (c <= max) return true;
    this.omitted++;
    return false;
  }

  flush() {
    if (!this.pending.length) return;
    const text = this.pending.join(os.EOL) + os.EOL;
    this.pending = [];
    try {
      fs.mkdirSync(this.folder, { recursive: true });
      if (fs.existsSync(this.logPath) && fs.statSync(this.logPath).size > 2 * 1024 * 1024) {
        const lines = fs.readFileSync(this.logPath, 'utf8').split(/\r?\n/);
        fs.writeFileSync(this.logPath, lines.slice(Math.floor(lines.length / 2)).join(os.EOL));
      }
      fs.appendFileSync(this.logPath, text);
    } catch { /* fica para a próxima */ }
  }

  navigation(uri, redirected) {
    if (redirected) { this.write(`redirecionou para ${bare(uri)}`); return; }
    if (this.omitted > 0) this.write(`(${this.omitted} mensagens repetidas omitidas na página anterior)`);
    this.omitted = 0;
    this.seen.clear();
    this.pageAt = Date.now();
    this.loadedAt = this.openAt = null;
    this.state = null;
    this.write(`===== ${this.name()}: abrindo ${bare(uri)}`);
  }

  completed(ok, error, http) {
    if (ok) {
      this.loadedAt = Date.now();
      this.write(`página carregou em ${this.since(this.pageAt)} s` + (http ? ` (HTTP ${http})` : ''));
    } else {
      this.write(`a página NÃO carregou em ${this.since(this.pageAt)} s: ${error}`);
    }
  }

  setState(state) {
    if (state === this.state) return;
    this.state = state;
    this.write(`tela: ${state} (${this.since(this.loadedAt || this.pageAt)} s depois de carregar)`);
    if (!state.startsWith('carga') && this.openAt === null) this.openAt = Date.now();
  }

  page(message) { this.write('página: ' + message.slice(PREFIX.length)); }

  processGone(details) { this.write(`PROCESSO CAIU: ${details.reason} código=${details.exitCode}`); }

  /** A rede e o console do navegador, pelo DevTools da conta. */
  async attach(cdp) {
    cdp.on('Network.requestWillBeSent', p => {
      const url = (p.request && p.request.url) || '';
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      if (p.redirectResponse && p.type === 'Document') this.write(`documento redirecionado: HTTP ${p.redirectResponse.status} → ${bare(url)}`);
      if (this.requests.size > 4000) this.requests.clear();
      this.requests.set(p.requestId, { url: bare(url), type: p.type || '', at: Date.now(), status: 0, log: false });
    });
    cdp.on('Network.responseReceived', p => {
      const res = p.response || {};
      const r = this.requests.get(p.requestId);
      const url = bare(res.url);
      if (r) r.status = res.status;
      if (p.type === 'Document' && (this.loading || res.status >= 400)) {
        const h = res.headers || {};
        const get = n => { for (const k of Object.keys(h)) if (k.toLowerCase() === n) return h[k]; return ''; };
        const parts = [`documento HTTP ${res.status} ${res.protocol || ''} de ${res.remoteIPAddress || ''}:${res.remotePort || ''}`];
        for (const n of ['server', 'cf-ray', 'cf-cache-status', 'cf-mitigated', 'content-type']) if (get(n)) parts.push(`${n}=${get(n)}`);
        const date = Date.parse(get('date'));
        if (!isNaN(date)) parts.push(`relógio do PC ${Math.round((Date.now() - date) / 1000)} s de diferença`);
        this.write(parts.join(' ') + ' ' + url);
        return;
      }
      if (res.status >= 400) {
        if (this.once(`http ${res.status} ${url}`)) this.write(`${p.type} HTTP ${res.status} ${url}`);
        return;
      }
      if (r && this.loading && ['Document', 'Script', 'Stylesheet', 'Fetch', 'XHR', 'Manifest', 'EventSource'].includes(p.type)) r.log = true;
    });
    cdp.on('Network.loadingFinished', p => {
      const r = this.requests.get(p.requestId);
      this.requests.delete(p.requestId);
      if (!r || !r.log || !this.loading) return;
      if (this.once('ok ' + r.url)) this.write(`${r.type} ${r.status} ${Math.round((p.encodedDataLength || 0) / 1024)} KB em ${Date.now() - r.at} ms ${r.url}`);
    });
    cdp.on('Network.loadingFailed', p => {
      const r = this.requests.get(p.requestId);
      this.requests.delete(p.requestId);
      if (p.canceled && !this.loading) return;
      const url = r ? r.url : '?';
      if (!this.once(`fail ${p.errorText} ${url}`)) return;
      this.write(`FALHOU ${p.type || ''} ${p.errorText}${p.canceled ? ' (cancelado)' : ''}${p.blockedReason ? ' bloqueado=' + p.blockedReason : ''}` +
        `${r ? ` em ${Date.now() - r.at} ms` : ''} ${url}`);
    });
    const sockets = new Map();
    cdp.on('Network.webSocketCreated', p => {
      const url = bare(p.url);
      sockets.set(p.requestId, { url, at: Date.now() });
      if (this.once('ws ' + url, 30)) this.write(`socket abrindo: ${url}`);
    });
    cdp.on('Network.webSocketHandshakeResponseReceived', p => {
      const s = sockets.get(p.requestId);
      const st = (p.response && p.response.status) || 0;
      if (this.once('ws handshake ' + st, 30)) this.write(`socket ${st === 101 ? 'conectou' : 'RECUSADO'}: HTTP ${st}${s ? ` em ${this.since(s.at)} s` : ''}`);
    });
    cdp.on('Network.webSocketClosed', p => {
      const s = sockets.get(p.requestId);
      sockets.delete(p.requestId);
      const what = s ? `${s.url}, aberto ${this.since(s.at)} s` : '?';
      if (this.once('ws closed ' + what.split(',')[0], 30)) this.write(`socket FECHOU (${what})`);
    });
    cdp.on('Log.entryAdded', p => {
      const e = p.entry || {};
      if (!['error', 'warning'].includes(e.level) || ['network', 'violation', 'recommendation', 'deprecation'].includes(e.source)) return;
      const text = cut(e.text, 300);
      if (this.once('log ' + text)) this.write(`navegador ${e.level} (${e.source}): ${text} ${bare(e.url || '')}`.trim());
    });
    try {
      await cdp.send('Network.enable', { maxTotalBufferSize: 1048576, maxResourceBufferSize: 262144, maxPostDataSize: 0 });
      await cdp.send('Log.enable');
    } catch (e) {
      this.write('não consegui ligar o DevTools do diagnóstico: ' + e.message);
    }
  }

  async snapshot(wc, why) {
    this.write(`retrato (${why}):`);
    const json = await evaluate(wc, DiagDomScript, 5000);
    if (json === null) this.write('  a página não respondeu em 5 s (travada?)');
    else {
      try {
        for (const [k, v] of Object.entries(JSON.parse(json))) this.write(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
      } catch { this.write('  não consegui ler a página'); }
    }
    try {
      const image = await Promise.race([wc.capturePage(), new Promise(r => setTimeout(() => r(null), 5000))]);
      if (!image) { this.write('  o print não veio em 5 s'); return; }
      fs.mkdirSync(this.folder, { recursive: true });
      const d = new Date();
      const file = `${this.profile}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.jpg`;
      fs.writeFileSync(path.join(this.folder, file), image.toJPEG(80));
      this.write('  print: ' + file);
      const old = fs.readdirSync(this.folder).filter(f => f.startsWith(this.profile + '-') && f.endsWith('.jpg')).sort().reverse().slice(12);
      for (const f of old) fs.unlinkSync(path.join(this.folder, f));
    } catch (e) {
      this.write('  não consegui o print: ' + e.message);
    }
  }

  dispose() { clearInterval(this.timer); this.flush(); }
}

// ---------- O deck.log ----------
let deckLogFile = null;
const deckSeen = new Map();
function deckLog(text) {
  if (!deckLogFile) return;
  const c = (deckSeen.get(text) || 0) + 1;
  deckSeen.set(text, c);
  if (c > 5) return;
  try { fs.appendFileSync(deckLogFile, `${now()}  ${text}${os.EOL}`); } catch { /* fica sem */ }
}

// ---------- O .zip ----------
let CRC_TABLE = null;
function crc32(buf) {
  if (zlib.crc32) return zlib.crc32(buf) >>> 0;
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function writeZip(file, entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  const d = new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const deflated = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, nameBuf, deflated);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(dosTime, 12); cen.writeUInt16LE(dosDate, 14); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(deflated.length, 20);
    cen.writeUInt32LE(raw.length, 24); cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + deflated.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...parts, centralBuf, end]));
}

/** O relatório: o PC, o deck, os logs e um print de cada conta, num .zip na Mesa. */
async function createReport(outFolder, root, panes, deckLines) {
  const d = new Date();
  const name = `PokeIdleDeck-diagnostico-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.zip`;
  const entries = [];
  const lines = [
    `PokeIdleDeck ${app.getVersion()} (Electron ${process.versions.electron}, Chromium ${process.versions.chrome})`,
    `sistema: ${os.type()} ${os.release()} ${os.arch()} (${process.platform})`,
    `processador: ${(os.cpus()[0] || {}).model || '?'} × ${os.cpus().length}`,
    `memória: ${(os.totalmem() / 1073741824).toFixed(1)} GB, livre ${(os.freemem() / 1073741824).toFixed(1)} GB`,
    `ligado há ${Math.round(os.uptime() / 3600)} h; fuso ${Intl.DateTimeFormat().resolvedOptions().timeZone}; ${new Date().toString()}`,
    `pasta do deck: ${root}`,
    '',
    ...deckLines,
    '',
  ];
  for (const pane of panes) {
    lines.push(`${pane.profile} (${pane.name}): ${pane.off ? 'desligada' : pane.statusText || pane.status}; página ${bare(pane.url())}`);
    if (pane.wc && !pane.off) {
      try {
        const image = await Promise.race([pane.wc.capturePage(), new Promise(r => setTimeout(() => r(null), 5000))]);
        if (image) entries.push({ name: `${pane.profile}-agora.jpg`, data: image.toJPEG(75) });
      } catch { /* sem print */ }
    }
    if (pane.diag) pane.diag.flush();
  }
  entries.push({ name: 'relatorio.txt', data: lines.join(os.EOL) });
  const add = (file, as) => { try { if (fs.existsSync(file)) entries.push({ name: as, data: fs.readFileSync(file) }); } catch { /* preso */ } };
  const diagFolder = path.join(root, 'diagnostico');
  if (fs.existsSync(diagFolder)) for (const f of fs.readdirSync(diagFolder)) add(path.join(diagFolder, f), 'diagnostico/' + f);
  for (const f of ['aberturas.log', 'consumo.log', 'deck.log', 'deck.json']) add(path.join(root, f), f);
  fs.mkdirSync(outFolder, { recursive: true });
  const file = path.join(outFolder, name);
  writeZip(file, entries);
  return file;
}

module.exports = {
  PaneDiag, PREFIX, createReport, writeZip, deckLog, bare, cut,
  setDeckLog: f => { deckLogFile = f; },
};
