'use strict';
// A Kick: quem está no ar e a Kick leve (assistir sem player, pelo websocket de espectador).
const WebSocket = require('ws');
const { USER_AGENT, timedFetch } = require('./redeemer');

const MAX_SLOTS = 10;
const CLIENT_TOKEN = 'e1393935a959b4020a4491574f6490129f678acdaa92760471263db43487f823';
const playerUrl = channel => `https://player.kick.com/${encodeURIComponent(channel)}`;

/** true = no ar, false = offline, null = não deu para saber agora. */
async function isLive(channel) {
  try {
    const r = await timedFetch(`https://kick.com/api/v2/channels/${encodeURIComponent(channel)}`,
      { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } }, 15000);
    if (r.status === 404) return false;
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || !('livestream' in j)) return null;
    const live = j.livestream;
    return !!live && typeof live === 'object' && live.is_live !== false;
  } catch {
    return null;
  }
}

/** As primeiras da lista que estão no ar, até slots (sem resposta conta como no ar). */
function pick(channels, live, slots) {
  return channels.filter(c => live.get(c) !== false).slice(0, slots);
}

class KickWatcher {
  constructor(token) {
    this.token = token;
    this.lives = new Map();
    this.tick = 1000;
    this.handshakeEvery = 15000;
    this.pingEvery = 30000;
    this.infoEvery = 2 * 60000;
    this.watchEvery = null;
    this.asked = null;
  }

  setChannels(slugs) {
    const next = new Set(slugs);
    for (const [slug, live] of [...this.lives]) {
      if (!next.has(slug)) {
        live.stop = true;
        if (live.socket) try { live.socket.close(); } catch { /* já fechou */ }
        this.lives.delete(slug);
      }
    }
    for (const slug of next) {
      if (this.lives.has(slug)) continue;
      const live = {
        slug, channelId: null, livestreamId: null, vodId: null, offline: false, error: null, watchedAt: null,
        events: 0, handshakes: 0, received: 0, stop: false, socket: null,
      };
      this.lives.set(slug, live);
      this._run(live);
    }
  }

  status(slug) {
    const live = this.lives.get(slug);
    if (!live) return '';
    if (live.error) return `leve: ${live.error}`;
    if (live.offline) return 'leve: fora do ar';
    return live.watchedAt ? `leve ✓ ${new Date(live.watchedAt).toTimeString().slice(0, 5)}` : 'leve…';
  }

  counts(slug) { const l = this.lives.get(slug); return l ? { events: l.events, handshakes: l.handshakes, received: l.received } : { events: 0, handshakes: 0, received: 0 }; }

  dispose() { this.setChannels([]); }

  _headers() {
    return { 'User-Agent': USER_AGENT, Accept: 'application/json', 'x-app-platform': 'web', Referer: 'https://kick.com', Authorization: 'Bearer ' + this.token };
  }

  async _info(live) {
    const r = await timedFetch(`https://kick.com/api/v2/channels/${encodeURIComponent(live.slug)}/info`, { headers: this._headers() });
    if (!r.ok) throw new Error(`o canal não abriu (erro ${r.status})`);
    let root = await r.json();
    if (!root || typeof root !== 'object') throw new Error('o canal veio sem dados');
    if (root.data && typeof root.data === 'object' && root.id === undefined) root = root.data;
    if (root.id === undefined || root.id === null) throw new Error('o canal veio sem o id');
    live.channelId = root.id;
    const stream = root.livestream && typeof root.livestream === 'object' ? root.livestream : null;
    live.offline = !stream || stream.is_live === false;
    live.livestreamId = stream ? stream.id : null;
    live.vodId = stream && stream.vod_id !== undefined && stream.vod_id !== null ? stream.vod_id : null;
  }

  async _viewerToken() {
    const r = await timedFetch('https://websockets.kick.com/viewer/v1/token', { headers: { ...this._headers(), 'X-CLIENT-TOKEN': CLIENT_TOKEN } });
    if (!r.ok) throw new Error(`a Kick recusou o token de espectador (erro ${r.status})`);
    const j = await r.json();
    const token = j && j.data && j.data.token;
    if (!token) throw new Error('a Kick não mandou o token de espectador');
    return token;
  }

  async _interval() {
    if (this.watchEvery) return this.watchEvery;
    if (this.asked) return this.asked;
    let asked = 120000;
    try {
      const r = await timedFetch('https://kick.com/api/internal/settings/global', { headers: this._headers() });
      if (r.ok) {
        const root = await r.json();
        const events = (root && (root.events || (root.data && root.data.events))) || {};
        const iv = events['tracking.user.watch.livestream'] && events['tracking.user.watch.livestream'].interval;
        if (typeof iv === 'number') asked = Math.min(600, Math.max(30, iv)) * 1000;
      }
    } catch { /* fica com os 120 s do player */ }
    this.asked = asked;
    return asked;
  }

  async _run(live) {
    let failures = 0;
    const msg = (type, message) => JSON.stringify({ type, data: { message } });
    while (!live.stop) {
      try {
        await this._info(live);
        const viewer = await this._viewerToken();
        const every = await this._interval();
        await new Promise((resolve, reject) => {
          const ws = new WebSocket(`wss://websockets.kick.com/viewer/v1/connect?token=${encodeURIComponent(viewer)}`,
            { headers: { 'User-Agent': USER_AGENT, Origin: 'https://kick.com' } });
          live.socket = ws;
          let loop = null;
          ws.on('open', () => {
            live.error = null;
            failures = 0;
            let handshakeAt = 0, watchAt = 0, pingAt = Date.now() + this.pingEvery, infoAt = Date.now() + this.infoEvery;
            loop = setInterval(async () => {
              if (live.stop || ws.readyState !== WebSocket.OPEN) return;
              const now = Date.now();
              try {
                if (now >= infoAt) {
                  infoAt = now + this.infoEvery;
                  try { await this._info(live); } catch { /* fica com o que sabia */ }
                }
                if (now >= handshakeAt && live.channelId !== null) {
                  handshakeAt = now + this.handshakeEvery;
                  ws.send(msg('channel_handshake', { channelId: String(live.channelId) }));
                  live.handshakes++;
                }
                if (now >= pingAt) {
                  pingAt = now + this.pingEvery;
                  ws.send('{"type":"ping"}');
                }
                if (now >= watchAt && !live.offline && live.channelId !== null && live.livestreamId !== null && live.vodId !== null) {
                  watchAt = now + every;
                  ws.send(msg('user_event', {
                    name: 'tracking.user.watch.livestream', channel_id: live.channelId, livestream_id: live.livestreamId, vod_id: live.vodId,
                  }));
                  live.events++;
                  live.watchedAt = Date.now();
                }
              } catch { /* a conexão caiu: o close cuida */ }
            }, this.tick);
          });
          ws.on('message', () => { live.received++; });
          ws.on('error', e => { live.error = String(e.message || e); });
          ws.on('close', code => {
            clearInterval(loop);
            live.socket = null;
            if (!live.stop) {
              live.error = live.error || `a Kick fechou a conexão (${code})`;
              reject(new Error(live.error));
            } else {
              resolve();
            }
          });
          const watchStop = setInterval(() => {
            if (!live.stop) return;
            clearInterval(watchStop);
            try {
              if (ws.readyState === WebSocket.OPEN && live.channelId !== null) ws.send(msg('channel_disconnect', { channelId: String(live.channelId) }));
              ws.close();
            } catch { /* já caiu */ }
          }, 500);
          ws.on('close', () => clearInterval(watchStop));
        });
        if (live.stop) return;
      } catch (e) {
        if (live.stop) return;
        live.error = e && e.name === 'AbortError' ? 'a Kick não respondeu' : String((e && e.message) || e);
      }
      failures++;
      await new Promise(r => setTimeout(r, Math.min(60, 2 << Math.min(failures, 5)) * 1000));
    }
  }
}

module.exports = { MAX_SLOTS, playerUrl, isLive, pick, KickWatcher };
