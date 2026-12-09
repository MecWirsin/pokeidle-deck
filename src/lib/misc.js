'use strict';
// O registro dos resgates, a guarda do bônus e o voto do IdleHub.
const fs = require('fs');
const path = require('path');
const { shell } = require('electron');

const pad = n => String(n).padStart(2, '0');
const stamp = d => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const timeOf = line => {
  const m = /^(\d\d)\/(\d\d)\/(\d\d) (\d\d):(\d\d)/.exec(line);
  return m ? new Date(2000 + +m[3], +m[2] - 1, +m[1], +m[4], +m[5]).getTime() : null;
};

// ---------- O registro dos resgates ----------
class RedeemLog {
  constructor(folder, accounts) {
    this.folder = folder;
    this.byAccount = Array.from({ length: accounts }, () => []);
    this.listeners = [];
    const KEEP = 2000;
    const cutoff = new Date(new Date().setHours(0, 0, 0, 0)).getTime() - 7 * 86400000;
    try {
      fs.mkdirSync(folder, { recursive: true });
      for (let i = 0; i < accounts; i++) {
        const file = this.fileOf(i);
        if (!fs.existsSync(file)) continue;
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
        const kept = lines.filter(l => { const t = timeOf(l); return t === null || t >= cutoff; }).slice(-KEEP);
        if (kept.length < lines.length) fs.writeFileSync(file, kept.join('\n') + (kept.length ? '\n' : ''));
        this.byAccount[i].push(...kept);
      }
    } catch { /* segue com o que leu */ }
  }

  fileOf(i) { return path.join(this.folder, `resgates-${i + 1}.log`); }

  get lines() {
    return this.byAccount.flatMap((l, a) => l.map((line, k) => ({ line, a, k })))
      .sort((x, y) => (timeOf(x.line) || 0) - (timeOf(y.line) || 0) || x.a - y.a || x.k - y.k).map(x => x.line);
  }

  add(account, name, site, text) {
    const line = `${stamp(new Date())}  ${name} · ${site} · ${text}`;
    const lines = this.byAccount[account];
    lines.push(line);
    try {
      if (lines.length > 4000) {
        lines.splice(0, lines.length - 2000);
        fs.writeFileSync(this.fileOf(account), lines.join('\n') + '\n');
      } else {
        fs.appendFileSync(this.fileOf(account), line + '\n');
      }
    } catch { /* não para o resgate */ }
    for (const f of this.listeners) f();
  }

  async clear(account) {
    const list = account === null || account === undefined ? this.byAccount.map((_, i) => i) : [account];
    for (const i of list) {
      this.byAccount[i] = [];
      const file = this.fileOf(i);
      if (fs.existsSync(file)) {
        try { await shell.trashItem(file); } catch { try { fs.unlinkSync(file); } catch { /* preso */ } }
      }
    }
    for (const f of this.listeners) f();
  }

  todayCount() {
    const d = new Date();
    const today = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)}`;
    return this.byAccount.reduce((n, l) => n + l.filter(x => x.startsWith(today)).length, 0);
  }
}

// ---------- A guarda do bônus ----------
const guardKind = r => (r === 'Capture' ? 'captura' : r === 'Lure' ? 'shiny' : 'xp');
const guardKindName = r => (r === 'Capture' ? 'Captura' : r === 'Lure' ? 'Shiny' : 'XP');
const guardTime = secs => (secs >= 3600 ? `${Math.floor(secs / 3600)} h ${pad(Math.floor((secs % 3600) / 60))} min` : `${Math.max(1, Math.floor(secs / 60))} min`);

class BonusGuard {
  constructor() {
    this.threshold = 30 * 60;
    this.readFor = 30 * 60000;
    this.confirmWithin = 5 * 60000;
    this.slots = new Map();
  }

  slotOf(account, site) {
    const key = account + site;
    if (!this.slots.has(key)) this.slots.set(key, { busy: false, holdUntil: 0, redeemedAt: null, leftBefore: 0, noneNoted: false, reads: new Map() });
    return this.slots.get(key);
  }

  restart() { this.slots.clear(); }

  static candidates(configured, site, open) {
    const skip = new Set([...open].map(c => c.toLowerCase()));
    const out = [];
    for (const c of [...configured, ...(site.channels || []).map(x => x.login || '')]) {
      const k = c.toLowerCase();
      if (c && !skip.has(k) && !out.some(o => o.toLowerCase() === k)) out.push(c);
    }
    return out;
  }

  stale(slot, channel) { const r = slot.reads.get(channel.toLowerCase()); return !r || Date.now() - r.at > this.readFor; }

  static remember(slot, channel, json) {
    let points = null, cost = null, paused = false;
    try {
      const r = JSON.parse(json);
      points = Number.isInteger(r.points) ? r.points : null;
      cost = Number.isInteger(r.cost) ? r.cost : null;
      paused = r.paused === true;
    } catch { /* fica sem saldo */ }
    slot.reads.set(channel.toLowerCase(), { at: Date.now(), points, cost, paused });
  }

  static pick(slot, candidates, site) {
    const live = new Set((site.channels || []).filter(c => c.live).map(c => (c.login || '').toLowerCase()));
    const ok = candidates.map(c => ({ c, r: slot.reads.get(c.toLowerCase()) }))
      .filter(x => x.r && x.r.points !== null && x.r.cost !== null && !x.r.paused && x.r.points >= x.r.cost)
      .map(x => ({ channel: x.c, points: x.r.points, cost: x.r.cost, live: live.has(x.c.toLowerCase()) }));
    ok.sort((a, b) => (a.live === b.live ? b.points - a.points : a.live ? 1 : -1));
    return ok[0] || null;
  }
}

// ---------- IdleHub ----------
const PLAYER = /^[A-Za-z0-9_-]{1,64}$/;
const isIdleHubHost = h => h === 'idlehub.io' || h === 'www.idlehub.io';
const isIdleHubLink = uri => { try { const u = new URL(uri); return u.protocol === 'https:' && isIdleHubHost(u.hostname); } catch { return false; } };
const voteUrl = player => 'https://idlehub.io/votar/pokeidle-io' + (player && PLAYER.test(player) ? `?jogador=${encodeURIComponent(player)}` : '');

function parseVoteState(value) {
  if (!value || typeof value !== 'object') return null;
  const error = typeof value.erro === 'string' ? value.erro : null;
  const status = typeof value.status === 'number' ? value.status : 0;
  if (error === 'login' || status === 401) return { loggedIn: false, active: false, nextVoteAt: null, url: null, nick: null };
  const data = value.dados;
  if (error !== null || status < 200 || status >= 300 || !data || typeof data !== 'object') return null;
  const num = n => (typeof data[n] === 'number' ? data[n] : 0);
  const nick = (typeof data.identificador === 'string' ? data.identificador : null) || (typeof value.nick === 'string' ? value.nick : null);
  const url = typeof data.url === 'string' ? data.url : null;
  const wait = num('esperaMs');
  return {
    loggedIn: true,
    active: data.ativo === true,
    nextVoteAt: wait > 0 ? Date.now() + wait : null,
    url: url && isIdleHubLink(url) ? url : voteUrl(nick),
    nick,
    votes: num('votos'), inPair: num('noPar'), perPair: num('porPar'), votesPerReward: num('votosPorDiamante'),
  };
}

const voteReady = s => s && s.loggedIn && s.active && (s.nextVoteAt === null || s.nextVoteAt <= Date.now());

function isVoteResponse(method, uri, status) {
  if (method !== 'POST' || status < 200 || status >= 300) return false;
  try {
    const u = new URL(uri);
    return isIdleHubHost(u.hostname) && !u.pathname.startsWith('/api/auth/') && !u.pathname.startsWith('/api/painel/');
  } catch { return false; }
}

function parseVoted(body) {
  try {
    const r = JSON.parse(body);
    if (!r || r.ok !== true) return null;
    return { next: typeof r.proximoEm === 'number' && r.proximoEm > 0 ? r.proximoEm : null };
  } catch { return null; }
}

function parseNick(value) {
  if (typeof value !== 'string') return null;
  let v = value;
  if (v.startsWith('"')) try { v = JSON.parse(v); } catch { return null; }
  v = String(v).trim();
  return PLAYER.test(v) ? v : null;
}

module.exports = {
  RedeemLog, BonusGuard, guardKind, guardKindName, guardTime, isIdleHubLink, voteUrl, parseVoteState, voteReady, isVoteResponse,
  parseVoted, parseNick, stamp, pad,
};
