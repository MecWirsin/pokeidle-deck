'use strict';
// A Twitch: quem está no ar, a Twitch leve (assistir sem player) e os avisos da conta (PubSub).
const crypto = require('crypto');
const WebSocket = require('ws');
const { TWITCH_CLIENT_ID, USER_AGENT, timedFetch } = require('./redeemer');

const MAX_SLOTS = 10;
const STILL = 'autoplay=false';
const playerUrl = channel => `https://player.twitch.tv/?channel=${encodeURIComponent(channel)}&parent=twitch.tv&player=popout`;

/** Quais canais estão no ar (login → true/false). Sem resposta: nada. */
async function liveMap(channels) {
  const out = new Map();
  for (let i = 0; i < channels.length; i += 35) {
    const part = channels.slice(i, i + 35);
    try {
      const r = await timedFetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: { 'Client-Id': TWITCH_CLIENT_ID, 'User-Agent': USER_AGENT, 'Content-Type': 'text/plain' },
        body: JSON.stringify({ query: 'query($l:[String!]){users(logins:$l){login stream{id}}}', variables: { l: part } }),
      });
      if (!r.ok) continue;
      const j = await r.json();
      const users = (j && j.data && j.data.users) || [];
      const seen = new Set();
      for (const u of users) {
        if (!u || !u.login) continue;
        seen.add(u.login.toLowerCase());
        out.set(u.login.toLowerCase(), !!u.stream);
      }
      for (const c of part) if (!seen.has(c)) out.set(c, false);
    } catch {
      // Fica para a próxima conferência.
    }
  }
  return out;
}

// ---------- Twitch leve ----------
const PLAYBACK_HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
const SETTINGS_JS = /(https?:\/\/[^"'\s]+\/config\/settings[^"'\s]*?\.js)/;
const SPADE_URL = /"spade_url"\s*:\s*"(.*?)"/;
const BANDWIDTH = /BANDWIDTH=(\d+)/;
const spadeCache = { url: null, at: 0 };

class TwitchWatcher {
  constructor(userId, token, device) {
    this.userId = userId;
    this.token = token;
    this.device = device;
    this.lives = new Map();
    this.tick = 5000;
    this.infoEvery = 2 * 60000;
    this.minuteEvery = 60000;
    this.playlistEvery = 20000;
    this.stopped = false;
    this._run();
  }

  setChannels(logins) {
    const next = new Set(logins);
    for (const k of [...this.lives.keys()]) if (!next.has(k)) this.lives.delete(k);
    for (const k of next) {
      if (!this.lives.has(k)) {
        this.lives.set(k, {
          login: k, channelId: null, broadcastId: null, game: null, gameId: null, offline: false, error: null,
          infoAt: 0, minuteAt: 0, playlistAt: 0, watchedAt: null, minutes: 0, segments: 0, mediaUrl: null, mediaAt: 0,
          seen: new Set(), seenOrder: [],
        });
      }
    }
  }

  status(login) {
    const live = this.lives.get(login);
    if (!live) return '';
    if (live.error) return `leve: ${live.error}`;
    return live.watchedAt ? `leve ✓ ${new Date(live.watchedAt).toTimeString().slice(0, 5)}` : 'leve…';
  }

  counts(login) { const l = this.lives.get(login); return l ? { minutes: l.minutes, segments: l.segments } : { minutes: 0, segments: 0 }; }

  dispose() { this.stopped = true; }

  async _run() {
    while (!this.stopped) {
      for (const live of [...this.lives.values()]) {
        if (this.stopped) return;
        try {
          await this._step(live);
        } catch (e) {
          live.error = e && e.name === 'AbortError' ? 'a Twitch não respondeu' : String((e && e.message) || e);
        }
      }
      await new Promise(r => setTimeout(r, this.tick));
    }
  }

  async _step(live) {
    const now = Date.now();
    if (live.channelId === null || now - live.infoAt >= this.infoEvery) await this._info(live);
    if (live.offline || live.broadcastId === null || !this.lives.has(live.login)) return;
    if (now - live.playlistAt >= this.playlistEvery) {
      live.playlistAt = now;
      await this._segments(live);
    }
    if (now - live.minuteAt >= this.minuteEvery) {
      live.minuteAt = now;
      await this._minute(live);
    }
  }

  _headers(url, login) {
    const h = { 'User-Agent': USER_AGENT };
    if (url.startsWith('https://gql.twitch.tv')) {
      h['Client-Id'] = TWITCH_CLIENT_ID;
      if (login) {
        h.Authorization = 'OAuth ' + this.token;
        if (this.device) h['X-Device-Id'] = this.device;
      }
    }
    return h;
  }

  async _gql(body, login) {
    const url = 'https://gql.twitch.tv/gql';
    const r = await timedFetch(url, { method: 'POST', headers: { ...this._headers(url, login), 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && typeof j.data === 'object' && j.data ? j.data : null;
  }

  async _info(live) {
    live.infoAt = Date.now();
    const d = await this._gql({ query: 'query($l:String!){user(login:$l){id stream{id game{id name}}}}', variables: { l: live.login } }, false);
    const user = d && d.user;
    if (!user || typeof user !== 'object') {
      live.error = 'a Twitch não achou o canal';
      return;
    }
    live.channelId = user.id;
    const stream = user.stream;
    if (!stream || typeof stream !== 'object') {
      live.offline = true;
      live.error = 'offline';
      return;
    }
    if (stream.id !== live.broadcastId) {
      live.mediaUrl = null;
      live.seen.clear();
      live.seenOrder = [];
    }
    live.broadcastId = stream.id;
    live.offline = false;
    if (stream.game && typeof stream.game === 'object') {
      live.game = stream.game.name;
      live.gameId = stream.game.id;
    }
    if (live.error === 'offline') live.error = null;
  }

  async _minute(live) {
    const spade = await this._spade(live.login);
    if (!spade) {
      live.error = 'sem o endereço do aviso de assistindo';
      return;
    }
    const properties = {
      channel_id: live.channelId, broadcast_id: live.broadcastId, player: 'site', user_id: this.userId, live: true, channel: live.login,
    };
    if (live.game !== null && live.gameId !== null) {
      properties.game = live.game;
      properties.game_id = live.gameId;
    }
    const json = JSON.stringify([{ event: 'minute-watched', properties }]);
    const r = await timedFetch(spade, {
      method: 'POST',
      headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data: Buffer.from(json, 'utf8').toString('base64') }).toString(),
    });
    if (r.ok) {
      live.watchedAt = Date.now();
      live.minutes++;
      live.error = null;
    } else {
      live.error = `aviso de assistindo: erro ${r.status}`;
      spadeCache.url = null;
    }
  }

  async _spade(login) {
    if (spadeCache.url && Date.now() - spadeCache.at < 6 * 3600000) return spadeCache.url;
    const page = await timedFetch(`https://www.twitch.tv/${encodeURIComponent(login)}`, { headers: { 'User-Agent': USER_AGENT } });
    const settings = SETTINGS_JS.exec(await page.text());
    if (!settings) return null;
    const config = await timedFetch(settings[1], { headers: { 'User-Agent': USER_AGENT } });
    const spade = SPADE_URL.exec(await config.text());
    if (!spade) return null;
    let url;
    try { url = JSON.parse(`"${spade[1]}"`); } catch { url = spade[1]; }
    spadeCache.url = url;
    spadeCache.at = Date.now();
    return url;
  }

  async _segments(live) {
    if (!live.mediaUrl || Date.now() - live.mediaAt > 10 * 60000) {
      live.mediaUrl = await this._mediaUrl(live);
      live.mediaAt = Date.now();
    }
    const media = live.mediaUrl;
    if (!media) return;
    const r = await timedFetch(media, { headers: { 'User-Agent': USER_AGENT } });
    if (!r.ok) {
      live.mediaUrl = null;
      return;
    }
    const lines = (await r.text()).replace(/\r\n/g, '\n').split('\n');
    for (const line of lines) {
      if (!line || line.startsWith('#')) continue;
      const segment = new URL(line, media).toString();
      if (live.seen.has(segment)) continue;
      live.seen.add(segment);
      live.seenOrder.push(segment);
      while (live.seenOrder.length > 300) live.seen.delete(live.seenOrder.shift());
      try {
        await timedFetch(segment, { method: 'HEAD', headers: { 'User-Agent': USER_AGENT } });
      } catch {
        // O próximo vem na próxima lista.
      }
      live.segments++;
    }
  }

  async _mediaUrl(live) {
    const body = {
      operationName: 'PlaybackAccessToken',
      variables: { login: live.login, isLive: true, isVod: false, vodID: '', playerType: 'site', platform: 'web' },
      extensions: { persistedQuery: { version: 1, sha256Hash: PLAYBACK_HASH } },
    };
    let access = null;
    for (const login of [true, false]) {
      const d = await this._gql(body, login);
      if (d && d.streamPlaybackAccessToken && typeof d.streamPlaybackAccessToken === 'object') {
        access = d.streamPlaybackAccessToken;
        break;
      }
    }
    if (!access) return null;
    const master = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(live.login)}.m3u8` +
      `?sig=${encodeURIComponent(access.signature || '')}&token=${encodeURIComponent(access.value || '')}` +
      `&allow_source=true&allow_audio_only=true&player=twitchweb&type=any&p=${1000000 + Math.floor(Math.random() * 8999999)}`;
    const r = await timedFetch(master, { headers: { 'User-Agent': USER_AGENT } });
    if (!r.ok) return null;
    return lowestVariant(await r.text(), master);
  }
}

/** A variante de menor qualidade com imagem de uma lista mestre (ou a última, se nenhuma tem imagem). */
function lowestVariant(text, base) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    let next = i + 1;
    while (next < lines.length && (!lines[next] || lines[next].startsWith('#'))) next++;
    if (next >= lines.length) break;
    const m = BANDWIDTH.exec(lines[i]);
    variants.push({ bw: m ? +m[1] : Infinity, video: lines[i].includes('RESOLUTION='), uri: new URL(lines[next], base).toString() });
    i = next;
  }
  const video = variants.filter(v => v.video).sort((a, b) => a.bw - b.bw);
  return video.length ? video[0].uri : variants.length ? variants[variants.length - 1].uri : null;
}

// ---------- Os avisos da conta (PubSub) ----------
class TwitchPubSub {
  constructor(url, token, userId, onNotice) {
    this.url = url;
    this.token = token;
    this.userId = userId;
    this.onNotice = onNotice;
    this.channels = new Set();
    this.connected = false;
    this.connectedAt = null;
    this.error = null;
    this.stopped = false;
    this.socket = null;
    this.wait = 5000;
    this._connect();
  }

  _topics(id) { return ['raid.' + id, 'community-moments-channel-v1.' + id]; }

  _listen(type, topics) {
    return JSON.stringify({ type, nonce: crypto.randomUUID().replace(/-/g, ''), data: { topics, auth_token: this.token } });
  }

  setChannels(ids) {
    const next = new Set(ids);
    const added = [...next].filter(x => !this.channels.has(x)).flatMap(x => this._topics(x));
    const removed = [...this.channels].filter(x => !next.has(x)).flatMap(x => this._topics(x));
    this.channels = next;
    if (this.socket && this.socket.readyState === WebSocket.OPEN && this.connected) {
      if (added.length) this.socket.send(this._listen('LISTEN', added));
      if (removed.length) this.socket.send(this._listen('UNLISTEN', removed));
    }
  }

  _connect() {
    if (this.stopped) return;
    let ws;
    try {
      ws = new WebSocket(this.url, { headers: { 'User-Agent': USER_AGENT, Origin: 'https://www.twitch.tv' } });
    } catch (e) {
      this.error = String(e.message || e);
      this._retry();
      return;
    }
    this.socket = ws;
    let pongAt = Date.now();
    let pinger = null;
    let stopForGood = false;
    ws.on('open', () => {
      this.connected = true;
      this.connectedAt = Date.now();
      this.error = null;
      this.wait = 5000;
      pongAt = Date.now();
      ws.send(this._listen('LISTEN', ['community-points-user-v1.' + this.userId, ...[...this.channels].flatMap(x => this._topics(x))]));
      pinger = setInterval(() => {
        const sent = Date.now();
        try { ws.send('{"type":"PING"}'); } catch { /* caiu */ }
        setTimeout(() => { if (pongAt < sent) ws.terminate(); }, 15000);
      }, 60000);
    });
    ws.on('message', raw => {
      let root;
      try { root = JSON.parse(raw.toString()); } catch { return; }
      switch (root && root.type) {
        case 'PONG': pongAt = Date.now(); break;
        case 'RECONNECT': ws.terminate(); break;
        case 'RESPONSE':
          if (root.error) {
            this.error = root.error === 'ERR_BADAUTH' ? 'a Twitch recusou o login da conta nos avisos' : root.error;
            if (root.error === 'ERR_BADAUTH') { stopForGood = true; ws.terminate(); }
          }
          break;
        case 'MESSAGE':
          try {
            const topic = root.data.topic || '';
            const message = JSON.parse(root.data.message || '{}');
            const dot = topic.indexOf('.');
            const name = dot < 0 ? topic : topic.slice(0, dot);
            const suffix = dot < 0 ? '' : topic.slice(dot + 1);
            this.onNotice({ topic: name, type: message.type || '', channelId: channelOf(name, suffix, message), message });
          } catch { /* fora do formato */ }
          break;
        default: break;
      }
    });
    ws.on('error', e => { this.error = String(e.message || e); });
    ws.on('close', () => {
      clearInterval(pinger);
      this.connected = false;
      this.socket = null;
      if (!stopForGood) this._retry();
    });
  }

  _retry() {
    if (this.stopped) return;
    const wait = this.wait;
    this.wait = Math.min(this.wait * 2, 120000);
    setTimeout(() => this._connect(), wait);
  }

  dispose() {
    this.stopped = true;
    if (this.socket) try { this.socket.terminate(); } catch { /* já fechou */ }
  }
}

function channelOf(topic, suffix, message) {
  if (topic !== 'community-points-user-v1') return suffix;
  const data = message && message.data;
  if (!data || typeof data !== 'object') return null;
  const id = name => (data[name] && typeof data[name] === 'object' ? data[name].channel_id || null : null);
  return id('claim') || (typeof data.channel_id === 'string' ? data.channel_id : null) || id('balance') || id('point_gain');
}

module.exports = {
  MAX_SLOTS, STILL, playerUrl, liveMap, TwitchWatcher, TwitchPubSub, lowestVariant,
  PUBSUB_URL: 'wss://pubsub-edge.twitch.tv/v1',
};
