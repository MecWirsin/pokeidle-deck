'use strict';
// O deck.json: o mesmo formato da versão Windows (nomes em PascalCase, escolhas como texto).
const fs = require('fs');
const path = require('path');

const ACCOUNTS = 4;
const TWITCH_MAX = 10;
const KICK_MAX = 10;

const DEFAULT_TWITCH = ['tftoddy', 'clovaobengala', 'axtlol', 'patopapao', 'matta', 'guaxilol1', 'rodil', 'cogu', 'luccatv',
  'faasii', 'biscoitao', 'techzz', 'dersin2k', 'denissnidertv'];
const DEFAULT_KICK = ['biscoitao', 'yetz', 'surskity'];

const REWARDS = ['Xp', 'Capture', 'Lure'];

const clamp = (v, lo, hi, def) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def);
const arr4 = (v, def) => Array.from({ length: ACCOUNTS }, (_, i) => (Array.isArray(v) && v[i] !== undefined ? v[i] : def));

function restockDefaults() {
  return {
    On: false,
    Balls: { On: true, Id: 1, Buy: 500, Below: 100 },
    Revives: { On: true, Buy: 10, Below: 3 },
    Potions: { On: true, Id: 0, Buy: 100, Below: 30 },
    PotionFirst: true,
    GoldFloor: 10000,
  };
}

const MAX_STOCK = 10000000;

function normRestock(r) {
  const d = restockDefaults();
  if (!r || typeof r !== 'object') return d;
  const part = (x, def) => {
    const o = Object.assign({}, def, x || {});
    // As versões antigas guardavam "Keep" (o estoque a manter) no lugar de "Buy".
    if (x && x.Keep !== undefined && x.Buy === undefined) o.Buy = x.Keep;
    delete o.Keep;
    o.Buy = clamp(+o.Buy, 1, MAX_STOCK, def.Buy);
    o.Below = clamp(+o.Below, 0, MAX_STOCK, def.Below);
    o.On = o.On !== false;
    return o;
  };
  return {
    On: !!r.On,
    Balls: part(r.Balls, d.Balls),
    Revives: part(r.Revives, d.Revives),
    Potions: part(r.Potions, d.Potions),
    PotionFirst: r.PotionFirst !== false,
    GoldFloor: clamp(+r.GoldFloor, 0, 1e12, d.GoldFloor),
  };
}

function limitDefaults() { return { Slots: null, Closed: [] }; }

function normLimit(l) {
  const o = limitDefaults();
  if (l && typeof l === 'object') {
    o.Slots = typeof l.Slots === 'number' ? Math.max(0, Math.floor(l.Slots)) : null;
    o.Closed = Array.isArray(l.Closed) ? l.Closed.filter(c => typeof c === 'string') : [];
  }
  return o;
}

/** As vagas de lives da conta (sem o limite próprio: as do deck). */
function slotsOf(limit, max) { return limit.Slots === null || limit.Slots === undefined ? max : Math.min(limit.Slots, max); }

/** Com tantas vagas quanto o deck, o limite próprio some. */
function fit(limit, max) { if (limit.Slots !== null && limit.Slots >= max) limit.Slots = null; }

function channelList(v, def) {
  if (!Array.isArray(v)) return def.slice();
  const out = [];
  for (const c of v) {
    const s = String(c || '').trim().toLowerCase();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function defaults() {
  return {
    AccountNames: ['Conta 1', 'Conta 2', 'Conta 3', 'Conta 4'],
    Layout: 'Grid',
    Focused: 0,
    Zoom: [1, 1, 1, 1],
    ZoomOutsideFocus: null,
    Muted: [false, false, false, false],
    Off: [false, false, false, false],
    ReduceMotion: true,
    GameFps: 15,
    SpriteMs: 660,
    Ultra: false,
    WindowBounds: null,
    Maximized: true,
    LivesAccounts: [1],
    TwitchChannels: DEFAULT_TWITCH.slice(),
    TwitchLives: 2,
    RedeemTwitch: [null, null, null, null],
    ClaimTwitchBonus: true,
    TwitchLight: [true, true, true, true],
    KickLight: [true, true, true, true],
    BonusGuard: [true, true, true, true],
    KickChannels: DEFAULT_KICK.slice(),
    KickLives: 2,
    KickPointsHeight: 640,
    RedeemKick: [null, null, null, null],
    KickLimit: [limitDefaults(), limitDefaults(), limitDefaults(), limitDefaults()],
    TwitchLimit: [limitDefaults(), limitDefaults(), limitDefaults(), limitDefaults()],
    Restock: [restockDefaults(), restockDefaults(), restockDefaults(), restockDefaults()],
    Pvp: [false, false, false, false],
    PvpScreen: ['off', 'off', 'off', 'off'],
    PvpSpeed: [0, 0, 0, 0],
    Echo: false,
    Sniper: true,
  };
}

const reward = v => (REWARDS.includes(v) ? v : null);
const SPEEDS = [1, 2, 4, 8, 16, 32];

function normalize(raw) {
  const d = defaults();
  const c = Object.assign({}, d, raw || {});
  c.AccountNames = arr4(c.AccountNames, null).map((n, i) => (typeof n === 'string' && n.trim() ? n.trim() : d.AccountNames[i]));
  c.Layout = ['Grid', 'Columns', 'Focus'].includes(c.Layout) ? c.Layout : 'Grid';
  c.Focused = clamp(c.Focused, 0, ACCOUNTS - 1, 0);
  c.Zoom = arr4(c.Zoom, 1).map(z => clamp(+z, 0.25, 3, 1));
  c.ZoomOutsideFocus = typeof c.ZoomOutsideFocus === 'number' ? c.ZoomOutsideFocus : null;
  c.Muted = arr4(c.Muted, false).map(Boolean);
  c.Off = arr4(c.Off, false).map(Boolean);
  c.ReduceMotion = c.ReduceMotion !== false;
  c.GameFps = clamp(c.GameFps, 5, 60, 15);
  c.SpriteMs = clamp(c.SpriteMs, 220, 10000, 660);
  c.Ultra = !!c.Ultra;
  c.Maximized = c.Maximized !== false;
  c.LivesAccounts = Array.isArray(c.LivesAccounts) ? [...new Set(c.LivesAccounts.filter(a => a >= 1 && a <= ACCOUNTS))].sort() : [1];
  c.TwitchChannels = channelList(c.TwitchChannels, DEFAULT_TWITCH);
  c.KickChannels = channelList(c.KickChannels, DEFAULT_KICK);
  c.TwitchLives = clamp(c.TwitchLives, 0, TWITCH_MAX, 2);
  // Versões antigas: KickSingle (1 live) e KickRedeem/KickReward (resgate igual em todas as contas).
  if (raw && raw.KickSingle === true && raw.KickLives === undefined) c.KickLives = 1;
  c.KickLives = clamp(c.KickLives, 0, KICK_MAX, 2);
  if (raw && raw.KickRedeem === true && raw.RedeemKick === undefined) c.RedeemKick = arr4([], reward(raw.KickReward) || 'Xp');
  delete c.KickSingle; delete c.KickRedeem; delete c.KickReward;
  c.RedeemTwitch = arr4(c.RedeemTwitch, null).map(reward);
  c.RedeemKick = arr4(c.RedeemKick, null).map(reward);
  c.ClaimTwitchBonus = c.ClaimTwitchBonus !== false;
  // A Twitch leve e a Kick leve ficam sempre ligadas.
  c.TwitchLight = [true, true, true, true];
  c.KickLight = [true, true, true, true];
  c.BonusGuard = arr4(c.BonusGuard, true).map(b => b !== false);
  c.KickPointsHeight = clamp(c.KickPointsHeight, 300, 3000, 640);
  c.KickLimit = arr4(c.KickLimit, null).map(normLimit);
  c.TwitchLimit = arr4(c.TwitchLimit, null).map(normLimit);
  c.KickLimit.forEach(l => fit(l, c.KickLives));
  c.TwitchLimit.forEach(l => fit(l, c.TwitchLives));
  c.Restock = arr4(c.Restock, null).map(normRestock);
  c.Pvp = arr4(c.Pvp, false).map(Boolean);
  c.PvpScreen = arr4(c.PvpScreen, 'off').map(s => (s === 'completa' || s === 'mini' ? s : 'off'));
  c.PvpSpeed = arr4(c.PvpSpeed, 0).map(s => (SPEEDS.includes(s) ? s : 0));
  c.Echo = !!c.Echo;
  c.Sniper = c.Sniper !== false;
  return c;
}

function load(file) {
  try {
    return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return normalize(null);
  }
}

function save(file, config) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    // Fica para a próxima.
  }
}

module.exports = {
  ACCOUNTS, TWITCH_MAX, KICK_MAX, REWARDS, SPEEDS, load, save, normalize, slotsOf, fit, restockDefaults, normRestock,
  limits: (c, site) => (site === 'Kick' ? c.KickLimit : c.TwitchLimit),
  lives: (c, site) => (site === 'Kick' ? c.KickLives : c.TwitchLives),
  channels: (c, site) => (site === 'Kick' ? c.KickChannels : c.TwitchChannels),
};
