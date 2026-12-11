'use strict';
// O resgate automático do bônus do PokeIdle com os pontos de cada canal (PointsRedeemer da versão Windows).

const MIN = 60 * 1000;
const KICK_INTERVAL = 5 * MIN;
const TWITCH_INTERVAL = 2 * MIN;
const RETRY_WAIT = 30 * MIN;
const REFUND_WINDOW = 30 * MIN;
const DROP_LIMIT = 100;
const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

const hhmm = d => d.toTimeString().slice(0, 5);

const TwitchGql =
  " const base = { 'Client-Id': a.clientId, Authorization: 'OAuth ' + a.token, 'Content-Type': 'text/plain;charset=UTF-8'," +
  "  ...(a.device ? { 'X-Device-Id': a.device } : {}) };" +
  " let integrity = null;" +
  " const gql = async (query, variables) => {" +
  "  const body = JSON.stringify(typeof query === 'string' ? { query, variables } : query);" +
  "  for (let i = 0; i < 2; i++) {" +
  "   const r = await fetch(a.api + '/gql', { method: 'POST', cache: 'no-cache'," +
  "    headers: integrity ? { ...base, 'Client-Integrity': integrity } : base, body });" +
  "   if (!r.ok) return { failed: 'erro ' + r.status };" +
  "   const j = await r.json();" +
  "   const challenged = !!j?.extensions?.challenge || (j?.errors || []).some(e => e?.extensions?.code === 'IntegrityCheckFailed');" +
  "   if (!challenged) return j;" +
  "   if (integrity) return { failed: 'checagem anti-robô da Twitch' };" +
  "   const t = await fetch(a.api + '/integrity', { method: 'POST', cache: 'no-cache', headers: base });" +
  "   const tj = t.ok ? await t.json() : null;" +
  "   if (!tj?.token) return { failed: 'checagem anti-robô da Twitch (' + t.status + ')' };" +
  "   integrity = tj.token;" +
  "  }" +
  " };" +
  " const fail = (j, x) => j?.failed || x?.error?.code || j?.errors?.[0]?.message || 'sem resposta';";

/** O nome do bônus em cada canal. */
function word(reward) {
  if (reward === 'Capture') return 'captur';
  if (reward === 'Lure') return 'lure|shiny';
  return '\\bxp\\b';
}

const REASONS = { WATCH_STREAK: 'da sequência de lives', RAID: 'da raid', CLAIM: 'do baú', WATCH: 'assistindo' };
const reason = code => REASONS[code] || `(${code})`;

class PointsRedeemer {
  constructor(site) {
    this.site = site; // 'Twitch' | 'Kick'
    this.channels = new Map();
    this.userId = null;
    this.listeningSince = null;
    this.quietLimit = 20 * MIN;
    this.stopped = null;
    this.noLogin = false;
    this.log = null;
  }

  touch(channel) {
    let c = this.channels.get(channel);
    if (!c) {
      c = {
        points: null, cost: null, redeemedAt: null, retryAt: 0, claimedAt: null, claimError: null, claimRetryAt: 0, text: '',
        id: null, openSince: null, checkedAt: null, gains: [], watchedAt: null, quietNoted: false, paused: false, blocked: null,
        spendingSince: null, unansweredAt: null,
      };
      this.channels.set(channel, c);
    }
    return c;
  }

  _log(text) { if (this.log) this.log(text); }

  static spending(c) { return c.spendingSince !== null && Date.now() - c.spendingSince < 2 * MIN; }

  dropped(channel, c, balance, gained) {
    if (c.points === null || balance >= c.points + gained - DROP_LIMIT) return null;
    const before = c.points;
    const spent = before + gained - balance;
    if (c.unansweredAt !== null && Date.now() - c.unansweredAt < 10 * MIN) {
      const at = c.unansweredAt;
      c.unansweredAt = null;
      c.redeemedAt = at;
      this._log(`${channel}: o resgate das ${hhmm(new Date(at))} passou, mas o player não tinha respondido (saldo ${before} → ${balance})`);
      return null;
    }
    this._log(`${channel}: o saldo caiu de ${before} para ${balance} sem resgate do deck (${spent} pontos gastos em outro lugar com esta conta?)`);
    return `${this.site}: ${spent} pontos de ${channel} gastos fora do deck`;
  }

  block(channel, c, balance, why) {
    if (why === c.blocked) return;
    c.blocked = why;
    if (why !== null) this._log(`${channel}: ${balance} pontos, mas ${why}`);
  }

  forget(channel) { const c = this.channels.get(channel); if (c) c.points = null; }

  idOf(channel) { const c = this.channels.get(channel); return c ? c.id : null; }

  channelOf(id) {
    for (const [name, c] of this.channels) if (c.id === id) return name;
    return null;
  }

  earned(channel, code, points, balance) {
    const c = this.touch(channel);
    const now = Date.now();
    c.gains.push({ at: now, points });
    c.gains = c.gains.filter(g => now - g.at <= 60 * MIN);
    if (code === 'WATCH') {
      c.watchedAt = now;
      c.quietNoted = false;
    }
    let spent = null;
    if (typeof balance === 'number') {
      if (!PointsRedeemer.spending(c)) spent = this.dropped(channel, c, balance, points);
      c.points = balance;
    }
    if (code === 'WATCH' || code === 'CLAIM') return spent;
    this._log(`${channel}: ganhou +${points} ${reason(code)}` + (typeof balance === 'number' ? ` (saldo ${balance})` : ''));
    return spent || `${this.site}: +${points} ${reason(code)} em ${channel}`;
  }

  quietFrom(c) {
    if (this.listeningSince === null || c.openSince === null) return null;
    const from = Math.max(this.listeningSince, c.openSince);
    return c.watchedAt !== null && c.watchedAt > from ? c.watchedAt : from;
  }

  newQuiet(open) {
    const now = Date.now();
    const quiet = [];
    for (const channel of open) {
      const c = this.channels.get(channel);
      if (!c || c.quietNoted) continue;
      const from = this.quietFrom(c);
      if (from !== null && now - from >= this.quietLimit) {
        c.quietNoted = true;
        quiet.push(channel);
        this._log(`${channel}: a live está aberta há ${Math.round(this.quietLimit / MIN)} min sem os pontos de assistir`);
      }
    }
    return quiet;
  }

  restart() { this.stopped = null; this.noLogin = false; this.channels.clear(); }

  text(channel) {
    const c = this.channels.get(channel);
    if (!c) return '';
    const now = Date.now();
    const hour = c.gains.filter(g => now - g.at <= 60 * MIN).reduce((s, g) => s + g.points, 0);
    const parts = [];
    if (c.text) parts.push(c.text);
    if (hour > 0) parts.push(`+${hour}/h`);
    const from = this.quietFrom(c);
    if (from !== null && now - from >= this.quietLimit) parts.push(`sem pontos de assistir há ${Math.round((now - from) / MIN)} min`);
    return parts.join(', ');
  }

  static claimProblem(result) {
    if (!result) return 'o player não respondeu em 30 s';
    try {
      const r = JSON.parse(result);
      if ('claimed' in r || 'claimError' in r) return null;
      return typeof r.error === 'string' ? r.error : 'a página não viu o baú';
    } catch {
      return 'resposta estranha do player';
    }
  }

  balance(channel) {
    const c = this.channels.get(channel);
    if (!c || c.points === null) return '';
    return c.cost !== null ? `${c.points}/${c.cost}` + (c.paused ? ' pausado' : '') : `${c.points}`;
  }

  static refundAt(c) {
    return c.points !== null && c.cost !== null && c.redeemedAt !== null && Date.now() - c.redeemedAt < REFUND_WINDOW
      ? c.points + Math.floor(c.cost / 2) : null;
  }

  plan(channel) {
    const c = this.channels.get(channel);
    return { spend: this.stopped === null && (!c || Date.now() >= c.retryAt), refund: c ? PointsRedeemer.refundAt(c) : null };
  }

  kickScript(api, channel, token, reward) {
    const { spend, refund } = this.plan(channel);
    if (spend) this.touch(channel).spendingSince = Date.now();
    const args = JSON.stringify({ api, channel, token, word: word(reward), spend, refund });
    return "(async a => {" +
      " const call = (path, init) => fetch(a.api + '/api/v2/channels/' + encodeURIComponent(a.channel) + path," +
      "  { cache: 'no-cache', credentials: 'include', ...init, headers: { Accept: 'application/json', 'x-app-platform': 'web'," +
      "   Authorization: 'Bearer ' + a.token, ...(init && init.body ? { 'Content-Type': 'application/json' } : {}) } });" +
      " try {" +
      "  let r = await call('/points');" +
      "  if (!r.ok) return { error: 'saldo: erro ' + r.status };" +
      "  const points = (await r.json())?.data?.points;" +
      "  if (typeof points !== 'number') return { error: 'saldo: sem os pontos na resposta' };" +
      "  r = await call('/rewards');" +
      "  if (!r.ok) return { points, error: 'bônus: erro ' + r.status };" +
      "  const word = new RegExp(a.word, 'i');" +
      "  const all = ((await r.json())?.data || []).slice().sort((x, y) => x.cost - y.cost).filter(x => x.is_enabled && word.test(x.title || '')" +
      "   && /pokeidle/i.test((x.title || '') + ' ' + (x.description || '')));" +
      "  const reward = all.find(x => !x.is_paused) || all[0];" +
      "  if (!reward) return { points, error: 'canal sem o bônus' };" +
      "  const out = { points, cost: reward.cost, title: reward.title, paused: !!reward.is_paused, cheapest: all[0].cost };" +
      "  if (!a.spend || reward.is_paused || points < reward.cost || (a.refund !== null && points >= a.refund)) return out;" +
      "  const abc = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; let t = Date.now(), id = '';" +
      "  for (let i = 0; i < 10; i++) { id = abc[t % 32] + id; t = Math.floor(t / 32); }" +
      "  for (let i = 0; i < 16; i++) id += abc[Math.floor(Math.random() * 32)];" +
      "  r = await call('/rewards/' + reward.id + '/redeem', { method: 'POST', body: JSON.stringify({ transaction_id: id, message: '' }) });" +
      "  return { ...out, redeemed: r.ok, status: r.status };" +
      " } catch (e) { return { error: 'sem resposta da Kick: ' + (e && e.message || e) }; }" +
      `})(${args}).then(o => JSON.stringify(o))`;
  }

  twitchScript(api, channel, token, device, reward, claim, spend = true, claimId = null) {
    const p = this.plan(channel);
    spend = spend && p.spend;
    if (spend && reward) this.touch(channel).spendingSince = Date.now();
    const c = this.channels.get(channel);
    claim = claim && (claimId !== null || !c || Date.now() >= c.claimRetryAt);
    const args = JSON.stringify({
      api, channel, token, device, clientId: TWITCH_CLIENT_ID, word: reward ? word(reward) : null, spend, refund: p.refund, claim, claimId,
    });
    return "(async a => {" + TwitchGql +
      " try {" +
      "  const j = await gql('query($login:String!){currentUser{id} user(login:$login){id channel{self{communityPoints{balance availableClaim{id}}}' +" +
      "   ' communityPointsSettings{customRewards{id title prompt cost isEnabled isPaused isInStock cooldownExpiresAt}}}}}', { login: a.channel });" +
      "  if (j?.failed) return { error: 'saldo: ' + j.failed };" +
      "  const user = j?.data?.user;" +
      "  if (!user?.channel) return { error: 'canal não encontrado' };" +
      "  const ids = { me: j?.data?.currentUser?.id ?? null, channelId: user.id };" +
      "  const cp = user.channel.self?.communityPoints;" +
      "  if (typeof cp?.balance !== 'number') return { ...ids, error: 'saldo: sem os pontos na resposta (login da Twitch?)' };" +
      "  let points = cp.balance; const out = { points, ...ids };" +
      "  const claimId = cp.availableClaim?.id || a.claimId;" +
      "  if (a.claim && claimId) {" +
      "   const k = await gql('mutation($i:ClaimCommunityPointsInput!){claimCommunityPoints(input:$i){claim{id} currentPoints error{code}}}'," +
      "    { i: { channelID: user.id, claimID: claimId } });" +
      "   const p = k?.data?.claimCommunityPoints;" +
      "   if (p && !p.error && !k.errors) { out.claimed = true; points = typeof p.currentPoints === 'number' ? p.currentPoints : points + 50; }" +
      "   else out.claimError = fail(k, p);" +
      "   out.points = points;" +
      "  }" +
      "  if (!a.word) return out;" +
      "  const word = new RegExp(a.word, 'i');" +
      "  const all = (user.channel.communityPointsSettings?.customRewards || []).slice().sort((x, y) => x.cost - y.cost).filter(x => x.isEnabled && word.test(x.title || '')" +
      "   && /pokeidle/i.test((x.title || '') + ' ' + (x.prompt || '')));" +
      "  const shut = x => x.isPaused || !x.isInStock || !!x.cooldownExpiresAt;" +
      "  const reward = all.find(x => !shut(x)) || all[0];" +
      "  if (!reward) return { ...out, error: 'canal sem o bônus' };" +
      "  Object.assign(out, { cost: reward.cost, title: reward.title, paused: shut(reward), cheapest: all[0].cost });" +
      "  if (!a.spend || out.paused || points < reward.cost || (a.refund !== null && points >= a.refund)) return out;" +
      "  const id = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');" +
      "  const r = await gql('mutation($i:RedeemCommunityPointsCustomRewardInput!){redeemCommunityPointsCustomReward(input:$i){redemption{id} error{code}}}'," +
      "   { i: { channelID: user.id, cost: reward.cost, prompt: reward.prompt ?? null, rewardID: reward.id, title: reward.title, transactionID: id } });" +
      "  const p = r?.data?.redeemCommunityPointsCustomReward;" +
      "  if (p && !p.error && !r.errors) return { ...out, redeemed: true };" +
      "  return { ...out, refused: fail(r, p) };" +
      " } catch (e) { return { error: 'sem resposta da Twitch: ' + (e && e.message || e) }; }" +
      `})(${args}).then(o => JSON.stringify(o))`;
  }

  needsPage(channel, json, claim) {
    let r;
    try { r = JSON.parse(json); } catch { return true; }
    if ('failed' in r) return true;
    const c = this.channels.get(channel);
    if (claim && typeof r.claimId === 'string' && (!c || Date.now() >= c.claimRetryAt)) return true;
    if (Number.isInteger(r.points) && Number.isInteger(r.cost) && r.paused !== true) {
      const { spend, refund } = this.plan(channel);
      return spend && r.points >= r.cost && !(refund !== null && r.points >= refund);
    }
    return false;
  }

  apply(channel, json) {
    const c = this.touch(channel);
    const now = Date.now();
    if (c.checkedAt === null || now - c.checkedAt > 5 * MIN) c.openSince = now;
    c.checkedAt = now;
    let points = null, cost = null, status = null, cheapest = null;
    let error = null, title = null, refused = null, claimError = null;
    let redeemed = false, paused = false, claimed = false;
    const wasSpending = c.spendingSince !== null;
    c.spendingSince = null;
    const int = v => (Number.isInteger(v) ? v : null);
    const str = v => (typeof v === 'string' ? v : null);
    try {
      const r = JSON.parse(json);
      if (!r || typeof r !== 'object') throw new Error('x');
      points = int(r.points); cost = int(r.cost); cheapest = int(r.cheapest); status = int(r.status);
      error = str(r.error); title = str(r.title); refused = str(r.refused); claimError = str(r.claimError);
      redeemed = r.redeemed === true; paused = r.paused === true; claimed = r.claimed === true;
      if (typeof r.me === 'string') this.userId = r.me;
      if (typeof r.channelId === 'string') c.id = r.channelId;
    } catch {
      error = 'a live não respondeu';
      if (wasSpending && c.points !== null && c.cost !== null && c.points >= c.cost) c.unansweredAt = Date.now();
    }

    if (claimed) {
      c.claimedAt = Date.now();
      c.claimError = null;
      this._log(`${channel}: pegou o baú (+50` + (points !== null ? `, saldo ${points})` : ')'));
    } else if (claimError === 'NOT_FOUND') {
      this._log(`${channel}: o baú já tinha sido pego (a conta está aberta em outro lugar?)`);
    } else if (claimError !== null) {
      c.claimError = claimError;
      c.claimRetryAt = Date.now() + RETRY_WAIT;
      this._log(`${channel}: o baú não passou (${claimError}); tento de novo em 30 min`);
    }
    const bonus = c.claimError !== null ? `, baú: ${c.claimError}` : c.claimedAt !== null ? `, baú ${hhmm(new Date(c.claimedAt))}` : '';

    if (points === null) {
      c.text = error || 'a live não respondeu';
      return null;
    }
    const balance = points;
    let note = this.dropped(channel, c, balance, claimed ? 50 : 0);
    if (cost === null) {
      c.points = balance;
      c.paused = false;
      c.text = `${balance} pontos${bonus}` + (error !== null ? `, ${error}` : '');
      this.block(channel, c, balance, error === 'canal sem o bônus' ? 'o canal está sem o bônus escolhido' : null);
      return note;
    }
    const price = cost;
    const limit = PointsRedeemer.refundAt(c);
    if (limit !== null && balance >= limit && this.stopped === null) {
      this.stopped = this.site === 'Kick'
        ? 'os pontos voltaram (vincule a Kick no jogo, em Bônus na Kick, e salve Lives → Config… de novo)'
        : 'os pontos voltaram (vincule a Twitch no jogo, em Bônus Twitch, e salve Lives → Config… de novo)';
      note = `${this.site}: os pontos do resgate voltaram (${this.site} não vinculada no jogo?); parei de resgatar nesta conta`;
      this._log(`${channel}: os pontos do último resgate voltaram (saldo ${balance}; ${this.site} não vinculada no jogo?); parei de resgatar nesta conta`);
    }
    c.cost = price;
    c.points = balance;
    c.paused = paused;
    c.unansweredAt = null;
    const skipped = cheapest !== null && cheapest < price ? `o de ${cheapest} pontos está pausado no canal` : '';
    const refusal = status !== null ? String(status) : refused;
    if (redeemed) {
      c.points = balance - price;
      c.redeemedAt = Date.now();
      note = `${this.site}: resgatei ${title} em ${channel}`;
      this._log(`${channel}: resgatou ${title} (${price} pontos; sobraram ${balance - price}` + (skipped ? `; ${skipped}` : '') + ')');
    } else if (refusal !== null) {
      c.retryAt = Date.now() + RETRY_WAIT;
      note = `${this.site}: o resgate em ${channel} foi recusado (erro ${refusal}); tento de novo em 30 min`;
      this._log(`${channel}: o resgate de ${title} foi recusado (erro ${refusal}; saldo ${balance}); tento de novo em 30 min`);
    }
    let held = null;
    if (!redeemed && refusal === null && this.stopped === null && balance >= (cheapest !== null ? cheapest : price)) {
      held = paused ? 'o bônus está pausado no canal (todas as durações); resgato quando liberar'
        : balance < price ? `${skipped} e o mais barato liberado custa ${price}; resgato quando o saldo chegar` : null;
    }
    this.block(channel, c, balance, held);
    c.text = `${c.points}/${price} pontos`
      + (c.redeemedAt !== null ? `, resgatou ${hhmm(new Date(c.redeemedAt))}` : '')
      + (refusal !== null && !redeemed ? `, resgate recusado (${refusal})` : '')
      + (paused ? ', bônus pausado no canal' : skipped ? `, ${skipped} (vai o de ${price})` : '')
      + bonus;
    return note;
  }
}

// ---------- Leituras sem a página (Twitch leve e Kick leve) ----------

const TWITCH_POINTS_QUERY =
  'query($login:String!){currentUser{id} user(login:$login){id channel{self{communityPoints{balance availableClaim{id}}}' +
  ' communityPointsSettings{customRewards{id title prompt cost isEnabled isPaused isInStock cooldownExpiresAt}}}}}';

// Os pedidos do deck vão pela rede do Chromium (a mesma das páginas): o fetch do Node leva 403 da Cloudflare da Kick.
// Uma sessão só para isso, na memória, sem os cookies das contas.
let netSession;
function deckFetch(url, init) {
  try {
    if (!netSession) {
      const { app, session } = require('electron');
      if (app && app.isReady()) netSession = session.fromPartition('deck-net');
    }
  } catch { /* fora do Electron */ }
  return netSession ? netSession.fetch(url, init) : fetch(url, init);
}

async function timedFetch(url, init, ms = 20000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await deckFetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function twitchRead(api, channel, token, device, reward) {
  const failed = why => JSON.stringify({ failed: why, error: 'saldo: ' + why });
  try {
    const headers = { 'User-Agent': USER_AGENT, 'Client-Id': TWITCH_CLIENT_ID, Authorization: 'OAuth ' + token, 'Content-Type': 'text/plain' };
    if (device) headers['X-Device-Id'] = device;
    const r = await timedFetch(api + '/gql', { method: 'POST', headers, body: JSON.stringify({ query: TWITCH_POINTS_QUERY, variables: { login: channel } }) });
    if (!r.ok) return failed(`erro ${r.status}`);
    const root = await r.json();
    if (root && root.extensions && typeof root.extensions === 'object' && 'challenge' in root.extensions) return failed('checagem anti-robô da Twitch');
    const data = root && root.data;
    if (!data || typeof data !== 'object') return failed('sem resposta');
    const me = data.currentUser && typeof data.currentUser.id === 'string' ? data.currentUser.id : null;
    const user = data.user;
    if (!user || typeof user !== 'object' || !user.channel || typeof user.channel !== 'object') return JSON.stringify({ error: 'canal não encontrado' });
    const channelId = user.id;
    const cp = user.channel.self && user.channel.self.communityPoints;
    if (!cp || typeof cp.balance !== 'number') return JSON.stringify({ me, channelId, error: 'saldo: sem os pontos na resposta (login da Twitch?)' });
    const points = cp.balance;
    const claimId = cp.availableClaim && typeof cp.availableClaim.id === 'string' ? cp.availableClaim.id : null;
    if (!reward) return JSON.stringify({ points, me, channelId, claimId });
    const w = new RegExp(word(reward), 'i');
    const rewards = (user.channel.communityPointsSettings && user.channel.communityPointsSettings.customRewards) || [];
    const matching = rewards.filter(x => x && x.isEnabled === true && w.test(x.title || '')
      && /pokeidle/i.test((x.title || '') + ' ' + (x.prompt || '')) && Number.isInteger(x.cost)).sort((a, b) => a.cost - b.cost);
    if (!matching.length) return JSON.stringify({ points, me, channelId, claimId, error: 'canal sem o bônus' });
    const shut = x => x.isPaused === true || x.isInStock === false || typeof x.cooldownExpiresAt === 'string';
    const bonus = matching.find(x => !shut(x)) || matching[0];
    return JSON.stringify({ points, me, channelId, claimId, cost: bonus.cost, title: bonus.title, paused: shut(bonus), cheapest: matching[0].cost });
  } catch {
    return failed('sem resposta da Twitch');
  }
}

async function kickRead(api, channel, token, reward) {
  const failed = why => JSON.stringify({ failed: why, error: 'saldo: ' + why });
  const get = async p => {
    const r = await timedFetch(`${api}/api/v2/channels/${encodeURIComponent(channel)}${p}`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', 'x-app-platform': 'web', Authorization: 'Bearer ' + token },
    });
    return r.ok ? { status: 200, json: await r.json() } : { status: r.status, json: null };
  };
  try {
    const pts = await get('/points');
    if (!pts.json) return failed(`erro ${pts.status}`);
    const points = pts.json && pts.json.data && pts.json.data.points;
    if (!Number.isInteger(points)) return failed('sem os pontos na resposta');
    const rws = await get('/rewards');
    if (!rws.json) return JSON.stringify({ points, error: `bônus: erro ${rws.status}` });
    const w = new RegExp(word(reward), 'i');
    const list = Array.isArray(rws.json.data) ? rws.json.data : [];
    const matching = list.filter(x => x && x.is_enabled === true && w.test(x.title || '')
      && /pokeidle/i.test((x.title || '') + ' ' + (x.description || '')) && Number.isInteger(x.cost)).sort((a, b) => a.cost - b.cost);
    if (!matching.length) return JSON.stringify({ points, error: 'canal sem o bônus' });
    const shut = x => x.is_paused === true;
    const bonus = matching.find(x => !shut(x)) || matching[0];
    return JSON.stringify({ points, cost: bonus.cost, title: bonus.title, paused: shut(bonus), cheapest: matching[0].cost });
  } catch {
    return failed('sem resposta da Kick');
  }
}

const JOIN_RAID_HASH = 'c6a332a86d1087fbbb1a8623aa01bd1313d2386e7c63be60fdb2d1901f01a4ae';

function twitchAction(api, token, device, extra, body) {
  const args = Object.assign({ api, token, device, clientId: TWITCH_CLIENT_ID }, extra);
  return "(async a => {" + TwitchGql + " try {" + body +
    " } catch (e) { return { error: 'sem resposta da Twitch: ' + (e && e.message || e) }; }" +
    "})(" + JSON.stringify(args) + ").then(o => JSON.stringify(o))";
}

const twitchRaidScript = (api, token, device, raidId) => twitchAction(api, token, device, { raid: raidId },
  "  const r = await gql({ operationName: 'JoinRaid', variables: { input: { raidID: a.raid } }," +
  `   extensions: { persistedQuery: { version: 1, sha256Hash: '${JOIN_RAID_HASH}' } } });` +
  "  if (r && !r.failed && !r.errors) return { joined: true };" +
  "  return { error: fail(r, null) };");

const twitchMomentScript = (api, token, device, momentId) => twitchAction(api, token, device, { moment: momentId },
  "  const r = await gql('mutation($i:ClaimCommunityMomentInput!){claimCommunityMoment(input:$i){moment{id}}}', { i: { momentID: a.moment } });" +
  "  const p = r?.data?.claimCommunityMoment;" +
  "  if (p && !r.errors) return { claimed: true };" +
  "  return { error: fail(r, p) };");

module.exports = {
  PointsRedeemer, KICK_INTERVAL, TWITCH_INTERVAL, TWITCH_CLIENT_ID, USER_AGENT, TwitchGql, word, twitchRead, kickRead,
  twitchRaidScript, twitchMomentScript, timedFetch,
};
