'use strict';
// Os scripts que o deck põe nas páginas (os mesmos da versão Windows). No Windows a página falava com o deck por
// chrome.webview.postMessage; aqui é window.deckBridge.post (o preload das contas).
const fs = require('fs');
const path = require('path');

const POST = "(window.deckBridge && window.deckBridge.post)";
const inject = name => fs.readFileSync(path.join(__dirname, '..', 'inject', name), 'utf8');

// F11 (e Cmd+Ctrl+F no Mac) dentro da página não chegam na janela do deck; o script avisa por mensagem.
const KeyScript =
  "addEventListener('keydown', e => { if (e.key === 'F11' || (e.metaKey && e.ctrlKey && (e.key === 'f' || e.key === 'F'))) {" +
  ` e.preventDefault(); try { ${POST}('F11'); } catch (x) {} } }, true);`;

// A tela de login do jogo está à vista.
const LoginScript =
  "(() => { const p = document.querySelector('#portal'), l = document.querySelector('#login');" +
  " return !!p && !!l && !p.classList.contains('hidden') && !l.classList.contains('hidden'); })()";

// Onde o jogo está (veja AccountPane.OpenScript na versão Windows).
const OpenScript =
  "(() => {" +
  " try { const f = window.__deckBonus && window.__deckBonus.summary(); if (f && f.connected) return 'jogo'; } catch { }" +
  " const shown = (id) => { const e = document.getElementById(id); return !!e && !e.classList.contains('hidden'); };" +
  " if (shown('sessao-tomada')) return 'aberta em outro lugar';" +
  " if (shown('alerta-conta')) { const t = document.getElementById('alerta-conta-titulo');" +
  "  return ('aviso do jogo: ' + (t ? t.textContent : '')).trim(); }" +
  " if (/just a moment|um momento/i.test(document.title)) return 'cloudflare';" +
  " for (const id of ['login', 'confirmar-email', 'escolher-nick', 'app']) {" +
  "  const e = document.getElementById(id);" +
  "  if (e && !e.classList.contains('hidden') && e.offsetParent !== null) return id; }" +
  " const p = document.getElementById('carga-pct'), t = document.getElementById('carga-etapa');" +
  " return ('carga ' + (p ? p.textContent : '?') + '% ' + (t ? t.textContent : '')).trim(); })()";

// O limite de quadros do jogo (requestAnimationFrame com relógio; window.__deckFps).
const FrameLimitScript =
  "(() => {" +
  " if (window !== window.top || window.__deckFrameLimit) return;" +
  " window.__deckFrameLimit = true; window.__deckFrames = 0;" +
  " const raf = window.requestAnimationFrame.bind(window), caf = window.cancelAnimationFrame.bind(window);" +
  " const pending = new Map(); let next = 1, due = 0, last = -1;" +
  " const limit = () => { const fps = +window.__deckFps || 0; return fps > 0 && fps < 60 ? fps : 0; };" +
  " const frame = (id, cb) => raf(t => {" +
  "  if (!pending.delete(id)) return;" +
  "  const fps = limit(); if (fps && t !== last) { last = t; due = performance.now() + 1000 / fps - 8; }" +
  "  window.__deckFrames++; cb(t);" +
  " });" +
  " window.requestAnimationFrame = cb => {" +
  "  const id = next++, entry = {}; pending.set(id, entry);" +
  "  const wait = limit() ? due - performance.now() : 0;" +
  "  if (wait > 1) entry.timer = setTimeout(() => { if (pending.has(id)) entry.frame = frame(id, cb); }, wait);" +
  "  else entry.frame = frame(id, cb);" +
  "  return id;" +
  " };" +
  " window.cancelAnimationFrame = id => {" +
  "  const entry = pending.get(id); if (!entry) return;" +
  "  pending.delete(id); clearTimeout(entry.timer); if (entry.frame) caf(entry.frame);" +
  " };" +
  "})();";

// O ritmo dos sprites animados (o setInterval de 220 ms do jogo; window.__deckSpriteMs).
const SpriteLimitScript =
  "(() => {" +
  " if (window !== window.top || window.__deckSpriteLimit) return;" +
  " window.__deckSpriteLimit = true; window.__deckSpriteTicks = 0;" +
  " const si = window.setInterval.bind(window);" +
  " const pick = () => Math.max(220, +window.__deckSpriteMs || 220);" +
  " window.setInterval = function (fn, ms, ...rest) {" +
  "  if (ms !== 220 || typeof fn !== 'function') return si(fn, ms, ...rest);" +
  "  const every = pick(); let last = 0;" +
  "  return si(function () {" +
  "   const want = pick();" +
  "   if (want > every + 5) { const now = performance.now(); if (now - last < want - 5) return; last = now; }" +
  "   window.__deckSpriteTicks++;" +
  "   return fn.apply(this, arguments);" +
  "  }, every, ...rest);" +
  " };" +
  "})();";

const UltraStateScript =
  "(() => document.documentElement.classList.contains('modo-ultra') ? 'ligado'" +
  " : localStorage.getItem('cfg-ultra') === '1' ? 'escolhido'" +
  " : document.querySelector('#app:not(.hidden)') ? 'normal' : 'fora')()";

const SetUltraScript =
  "(on => { const ultra = () => document.documentElement.classList.contains('modo-ultra');" +
  " if (!on) { document.querySelector('#ultra-sair')?.click(); localStorage.setItem('cfg-ultra', '0'); return !ultra(); }" +
  " if (ultra()) return true;" +
  " const app = document.querySelector('#app');" +
  " if (!app || app.classList.contains('hidden') || localStorage.getItem('cfg-ultra') === '1') { localStorage.setItem('cfg-ultra', '1'); return true; }" +
  " document.querySelector('#btn-config')?.click(); document.querySelector('#cfg-ultra')?.click(); return ultra(); })";

// ---------- Eco ----------
const TextOf =
  "const textOf = el => String(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.value || '')" +
  ".trim().replace(/\\s+/g, ' ').slice(0, 80);";

const EchoCaptureScript = "if (window.top === window) {" + TextOf + `
  const clickable = 'button, a, input, select, textarea, label, summary, [role=button], [role=tab], [role=menuitem], [role=option], [onclick], [tabindex]';
  const pathOf = el => {
    const parts = [];
    for (; el && el !== document.body && el.parentElement; el = el.parentElement) {
      const same = [...el.parentElement.children].filter(c => c.tagName === el.tagName);
      parts.unshift(el.tagName.toLowerCase() + (same.length > 1 ? \`:nth-of-type(\${same.indexOf(el) + 1})\` : ''));
    }
    return parts.length ? 'body > ' + parts.join(' > ') : 'body';
  };
  addEventListener('click', e => {
    if (!e.isTrusted || !(e.target instanceof Element)) return;
    const el = e.target.closest(clickable) || e.target;
    const r = el.getBoundingClientRect();
    try { ${POST}(JSON.stringify({
      eco: 'clique', path: pathOf(el), tag: el.tagName.toLowerCase(), text: textOf(el),
      fx: r.width ? (e.clientX - r.left) / r.width : 0.5, fy: r.height ? (e.clientY - r.top) / r.height : 0.5,
    })); } catch (x) {}
  }, true);
}`;

/** O clique de uma página, relido campo a campo (a página não escolhe o script). */
function parseEcho(message) {
  try {
    const m = JSON.parse(message);
    if (!m || m.eco !== 'clique') return null;
    const n = v => Math.min(1, Math.max(0, +v || 0));
    return { Path: String(m.path || ''), Tag: String(m.tag || ''), Text: String(m.text || ''), Fx: n(m.fx), Fy: n(m.fy) };
  } catch {
    return null;
  }
}

const echoReplayScript = click => "((m) => {" + TextOf + `
  let el = null;
  try { el = document.querySelector(m.Path); } catch (e) { }
  if (el && textOf(el) !== m.Text) el = null;
  if (!el && m.Text) {
    let same = [];
    try { same = [...document.querySelectorAll(m.Tag)].filter(c => textOf(c) === m.Text); } catch (e) { }
    if (same.length === 1) el = same[0];
  }
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const base = { bubbles: true, cancelable: true, composed: true, view: window, button: 0,
                 clientX: r.left + r.width * m.Fx, clientY: r.top + r.height * m.Fy };
  const pointer = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  el.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
  el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
  el.dispatchEvent(new PointerEvent('pointerup', pointer));
  el.dispatchEvent(new MouseEvent('mouseup', base));
  el.click();
  return true;
})(` + JSON.stringify(click) + ')';

// ---------- Diagnóstico ----------
const DiagPageScript = `(() => {
  if (window !== window.top || window.__deckDiag) return;
  window.__deckDiag = true;
  const t0 = performance.now(), seen = new Map(); let n = 0;
  const bare = u => { try { const x = new URL(u, location.href); return x.origin + x.pathname + (x.search ? '?…' : ''); } catch { return String(u).slice(0, 120); } };
  const send = (kind, text) => {
    text = String(text).replace(/\\s+/g, ' ').slice(0, 400);
    const key = kind + text, c = (seen.get(key) || 0) + 1; seen.set(key, c);
    if (c > 3 || ++n > 200) return;
    try { ${POST}('deckdiag:' + kind + ' ' + Math.round(performance.now() - t0) + ' ms: ' + text); } catch { }
  };
  const show = x => { try { return x instanceof Error ? (x.stack || x.message) : typeof x === 'object' ? JSON.stringify(x).slice(0, 300) : String(x); } catch { return String(x); } };
  addEventListener('error', e => {
    const el = e.target;
    if (el && el !== window && (el.src || el.href)) { send('recurso', (el.tagName || '').toLowerCase() + ' não carregou ' + bare(el.src || el.href)); return; }
    send('erro', (e.error && e.error.stack ? e.error.stack : e.message) + ' @ ' + bare(e.filename || '') + ':' + e.lineno + ':' + e.colno);
  }, true);
  addEventListener('unhandledrejection', e => send('promessa', show(e.reason)));
  const error = console.error;
  console.error = function (...args) { try { send('console', args.map(show).join(' ')); } catch { } return error.apply(this, args); };
  document.addEventListener('DOMContentLoaded', () => send('momento', 'DOMContentLoaded'));
  addEventListener('load', () => send('momento', 'load'));
  addEventListener('offline', () => send('rede', 'o navegador ficou offline'));
  addEventListener('online', () => send('rede', 'o navegador voltou a ficar online'));
})();`;

const DiagDomScript = `(() => {
  const o = {}, cut = (s, n) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim().slice(0, n || 200);
  const bare = u => { try { const x = new URL(u, location.href); return x.origin + x.pathname + (x.search ? '?…' : ''); } catch { return cut(u, 120); } };
  o.endereco = bare(location.href); o.titulo = cut(document.title); o.documento = document.readyState;
  o.online = navigator.onLine; o.visibilidade = document.visibilityState;
  o.janela = innerWidth + 'x' + innerHeight + ' zoom ' + devicePixelRatio;
  const p = document.getElementById('carga-pct'), t = document.getElementById('carga-etapa');
  o.carga = p || t ? cut((p ? p.textContent + '% ' : '') + (t ? t.textContent : '')) : null;
  try { const f = window.__deckBonus && window.__deckBonus.summary(); o.socketDoJogo = f ? (f.connected ? 'conectado' : 'não conectado') : 'sem o script do bônus'; }
  catch (e) { o.socketDoJogo = 'erro ' + cut(e.message); }
  const shown = e => { const s = getComputedStyle(e), r = e.getBoundingClientRect();
    return s.display !== 'none' && s.visibility !== 'hidden' && +s.opacity > 0 && r.width * r.height > innerWidth * innerHeight * 0.02; };
  o.aVista = [...document.querySelectorAll('[id]')].filter(shown).map(e => e.id).slice(0, 40);
  o.texto = cut(document.body ? document.body.innerText : '', 700);
  o.scripts = [...document.scripts].map(s => s.src ? bare(s.src) : 'inline').slice(0, 40);
  const nav = performance.getEntriesByType('navigation')[0];
  if (nav) o.navegacao = { tipo: nav.type, status: nav.responseStatus, protocolo: nav.nextHopProtocol,
    primeiroByteMs: Math.round(nav.responseStart), domMs: Math.round(nav.domContentLoadedEventEnd), loadMs: Math.round(nav.loadEventEnd) };
  const res = performance.getEntriesByType('resource');
  o.recursos = res.length;
  o.recursosComErro = res.filter(r => r.responseStatus >= 400).slice(0, 15).map(r => r.responseStatus + ' ' + bare(r.name));
  try { const k = Object.keys(localStorage); o.localStorage = k.length + ' chaves: ' + k.slice(0, 60).join(', '); }
  catch (e) { o.localStorage = 'erro ' + cut(e.message); }
  o.serviceWorker = navigator.serviceWorker ? (navigator.serviceWorker.controller ? 'controlando a página' : 'nenhum') : 'sem suporte';
  if (performance.memory) o.memoriaJs = Math.round(performance.memory.usedJSHeapSize / 1048576) + ' de ' + Math.round(performance.memory.jsHeapSizeLimit / 1048576) + ' MB';
  o.navegador = navigator.userAgent; o.idioma = navigator.language;
  return JSON.stringify(o);
})()`;

// ---------- Recompra, PvP, bônus ----------
const RecompraScript = inject('recompra.js');
const PvpScript = inject('pvp.js');
const BonusScript = inject('bonus.js');

const camel = v => {
  if (Array.isArray(v)) return v.map(camel);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k.charAt(0).toLowerCase() + k.slice(1)] = camel(x);
    return o;
  }
  return v;
};
const restockConfigureScript = config =>
  `window.__deckRecompra ? window.__deckRecompra.configure(${JSON.stringify(camel(config))}) : false`;
const RestockSummaryScript = 'window.__deckRecompra ? window.__deckRecompra.summary() : null';

const PvpStatusScript =
  "(() => { try { return window.__deckPvp ? JSON.stringify(window.__deckPvp.status()) : null; }" +
  " catch (e) { return JSON.stringify({ error: String(e && e.message || e) }); } })()";
const pvpSetScript = (on, screen, speed) =>
  "window.__deckPvp ? ((window.__deckPvp.config && window.__deckPvp.config(" +
  JSON.stringify({ tela: screen === 'completa' || screen === 'mini' ? screen : 'off', vel: [1, 2, 4, 8, 16, 32].includes(speed) ? speed : 0 }) +
  `)), window.__deckPvp.set(${on ? 'true' : 'false'})) : false`;

const BonusSummaryScript = 'window.__deckBonus ? JSON.stringify(window.__deckBonus.summary()) : null';

// ---------- IdleHub ----------
const IdleHubStateScript = `(async () => {
  if (location.hostname !== 'pokeidle.io') return { erro: 'pagina' };
  let s = null;
  try { s = JSON.parse(localStorage.getItem('sessao') ?? 'null'); } catch {}
  if (!s?.token) return { erro: 'login' };
  const r = await fetch('/idlehub/me', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: s.token }),
  });
  return { status: r.status, nick: s.nick ?? null, dados: await r.json().catch(() => null) };
})()`;

// ---------- Lives ----------
const NoDrmScript =
  "(() => { const no = () => Promise.reject(new DOMException('sem DRM nas lives', 'NotSupportedError'));" +
  " try { Object.defineProperty(Navigator.prototype, 'requestMediaKeySystemAccess', { value: no, configurable: true, writable: true }); } catch (e) {}" +
  " const caps = window.MediaCapabilities && MediaCapabilities.prototype.decodingInfo;" +
  " if (caps) try { Object.defineProperty(MediaCapabilities.prototype, 'decodingInfo', { configurable: true, writable: true," +
  "   value: function (c) { return c && c.keySystemConfiguration" +
  "     ? Promise.resolve({ supported: false, smooth: false, powerEfficient: false, configuration: c }) : caps.call(this, c); } }); } catch (e) {}" +
  " })();";

const PlayScript =
  "(() => { document.querySelector('[data-a-target=\"player-overlay-mature-accept\"], " +
  "[data-a-target=\"content-classification-gate-overlay-start-watching-button\"]')?.click(); " +
  "const v = document.querySelector('video'); if (!v) return 'sem'; " +
  "if (v.paused) v.play().catch(() => {}); return [v.paused, v.readyState, v.currentTime].join(' '); })()";

function chatScript(view, site) {
  let css = '';
  if (view === 'Hidden' && site === 'Kick') css = '#channel-chatroom, #chatroom { display: none !important; }';
  else if (view === 'Points' && site === 'Kick') css = '#chatroom-messages, [data-testid="pinned-message-modal"], [aria-label="Expand leaderboard"] { visibility: hidden !important; }';
  else if (view === 'Points' && site === 'Twitch') css = '.chat-scrollable-area__message-container, .pinned-chat__message { visibility: hidden !important; }';
  return "(() => { let s = document.getElementById('deck-chat'); if (!s) { s = document.createElement('style'); " +
    `s.id = 'deck-chat'; (document.head || document.documentElement).appendChild(s); } s.textContent = ${JSON.stringify(css)}; return 1; })()`;
}

module.exports = {
  KeyScript, LoginScript, OpenScript, FrameLimitScript, SpriteLimitScript, UltraStateScript, SetUltraScript,
  EchoCaptureScript, parseEcho, echoReplayScript, DiagPageScript, DiagDomScript,
  RecompraScript, PvpScript, BonusScript, restockConfigureScript, RestockSummaryScript, PvpStatusScript, pvpSetScript,
  BonusSummaryScript, IdleHubStateScript, NoDrmScript, PlayScript, chatScript,
};
