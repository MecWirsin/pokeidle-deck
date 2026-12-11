'use strict';
// Traz tudo do deck do Windows (PokeIdleMulti, WebView2) para o deck novo, no mesmo computador Windows:
// os logins (cookies do jogo, Twitch, Kick, Google, Discord…), o Local Storage e o IndexedDB de cada conta,
// as extensões com as configurações delas, o deck.json e o registro dos resgates.
// O deck antigo não é alterado. O que o deck novo já tinha vai para uma pasta de backup.
// Uso (com os dois decks fechados):  npm run migrar
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { app, session } = require('electron');

const ROOT = path.join(__dirname, '..');
const C = require(path.join(ROOT, 'src', 'lib', 'config.js'));
const { ExtensionStore } = require(path.join(ROOT, 'src', 'lib', 'extensions.js'));

app.setName('PokeIdleDeck');
const DATA = process.env.POKEIDLE_DECK_DATA || path.join(app.getPath('appData'), 'PokeIdleDeck');
app.setPath('userData', DATA);
const OLD = path.join(process.env.LOCALAPPDATA || '', 'PokeIdleMulti');
const WV = path.join(OLD, 'WebView2', 'EBWebView');
const STAMP = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const BACKUP = path.join(DATA, `backup-antes-da-migracao-${STAMP}`);
const FOLDERS = ['Local Storage', 'IndexedDB', 'Local Extension Settings'];

const say = text => console.log(text);
const fail = text => { console.error('\nERRO: ' + text); app.exit(1); };

// ---------- Checagens ----------
if (process.platform !== 'win32') fail('a migração é do deck do Windows: rode no Windows.');
if (!fs.existsSync(path.join(WV, 'Local State'))) fail(`não achei o deck antigo em ${OLD}.`);
try {
  const list = execFileSync('tasklist', ['/FI', 'IMAGENAME eq PokeIdleMulti.exe', '/NH'], { encoding: 'utf8' });
  if (/PokeIdleMulti\.exe/i.test(list)) fail('feche o deck antigo (PokeIdleMulti) e rode de novo.');
} catch { /* sem tasklist: segue */ }
if (!app.requestSingleInstanceLock()) fail('feche o PokeIdle Deck novo e rode de novo.');

// ---------- A chave dos cookies do WebView2 (DPAPI da sua conta do Windows) ----------
function cookieKey() {
  const state = JSON.parse(fs.readFileSync(path.join(WV, 'Local State'), 'utf8'));
  const raw = Buffer.from(state.os_crypt.encrypted_key, 'base64');
  if (raw.subarray(0, 5).toString() !== 'DPAPI') throw new Error('chave dos cookies num formato desconhecido');
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect(' +
    '[Convert]::FromBase64String($env:DECK_KEY), $null, "CurrentUser"))'],
  { encoding: 'utf8', env: { ...process.env, DECK_KEY: raw.subarray(5).toString('base64') } });
  return Buffer.from(out.trim(), 'base64');
}

function readCookies(profileDir, key) {
  const { DatabaseSync } = require('node:sqlite');
  const src = path.join(profileDir, 'Network', 'Cookies');
  if (!fs.existsSync(src)) return { cookies: [], skipped: 0 };
  const temp = path.join(os.tmpdir(), `deck-cookies-${process.pid}-${path.basename(profileDir)}`);
  fs.copyFileSync(src, temp);
  try {
    const db = new DatabaseSync(temp, { readOnly: true });
    const version = Number((db.prepare("SELECT value FROM meta WHERE key = 'version'").get() || {}).value || 0);
    const stmt = db.prepare('SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, has_expires, samesite FROM cookies');
    stmt.setReadBigInts(true);
    const now = BigInt(Date.now()) * 1000n + 11644473600000000n;
    const cookies = [];
    let skipped = 0;
    for (const r of stmt.all()) {
      if (r.has_expires && r.expires_utc > 0n && r.expires_utc < now) continue; // vencido
      let value = r.value;
      const enc = Buffer.from(r.encrypted_value || []);
      if (enc.length) {
        const tag = enc.subarray(0, 3).toString();
        if (tag !== 'v10' && tag !== 'v11') { skipped++; continue; }
        const d = crypto.createDecipheriv('aes-256-gcm', key, enc.subarray(3, 15));
        d.setAuthTag(enc.subarray(enc.length - 16));
        let plain = Buffer.concat([d.update(enc.subarray(15, enc.length - 16)), d.final()]);
        if (version >= 24) plain = plain.subarray(32); // o hash do domínio que o Chromium põe na frente
        value = plain.toString('utf8');
      }
      cookies.push({ ...r, value });
    }
    db.close();
    return { cookies, skipped };
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function writeCookies(ses, cookies) {
  const sameSite = { '-1': 'unspecified', '0': 'no_restriction', '1': 'lax', '2': 'strict' };
  let ok = 0;
  let bad = 0;
  for (const r of cookies) {
    const secure = !!Number(r.is_secure);
    const host = r.host_key;
    const details = {
      url: `${secure ? 'https' : 'http'}://${host.replace(/^\./, '')}${r.path || '/'}`,
      name: r.name, value: r.value, path: r.path || '/', secure, httpOnly: !!Number(r.is_httponly),
      sameSite: sameSite[String(Number(r.samesite))] || 'unspecified',
    };
    if (details.sameSite === 'no_restriction' && !secure) details.sameSite = 'unspecified';
    if (host.startsWith('.')) details.domain = host;
    if (Number(r.has_expires) && r.expires_utc > 0n) details.expirationDate = Number(r.expires_utc / 1000000n) - 11644473600;
    try { await ses.cookies.set(details); ok++; } catch { bad++; }
  }
  await ses.cookies.flushStore();
  return { ok, bad };
}

// ---------- Pastas (antes do navegador abrir as sessões) ----------
function moveToBackup(file, rel) {
  if (!fs.existsSync(file)) return;
  const dest = path.join(BACKUP, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(file, dest);
}

function copyFolders() {
  for (let i = 1; i <= C.ACCOUNTS; i++) {
    const from = path.join(WV, `WV2Profile_conta${i}`);
    if (!fs.existsSync(from)) continue;
    const to = path.join(DATA, 'Partitions', `conta${i}`);
    fs.mkdirSync(to, { recursive: true });
    for (const name of FOLDERS) {
      const src = path.join(from, name);
      if (!fs.existsSync(src)) continue;
      moveToBackup(path.join(to, name), path.join('Partitions', `conta${i}`, name));
      fs.cpSync(src, path.join(to, name), { recursive: true, filter: f => path.basename(f) !== 'LOCK' });
    }
    say(`conta${i}: Local Storage, IndexedDB e configurações das extensões copiados`);
  }
}

function migrateConfig() {
  const file = path.join(OLD, 'deck.json');
  if (!fs.existsSync(file)) return;
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (old.Kick && !old.KickLimit) old.KickLimit = old.Kick;
  if (old.Twitch && !old.TwitchLimit) old.TwitchLimit = old.Twitch;
  delete old.Kick;
  delete old.Twitch;
  const target = path.join(DATA, 'deck.json');
  const before = fs.existsSync(target) ? C.load(target) : {};
  moveToBackup(target, 'deck.json');
  const config = C.normalize(old);
  // O que só o deck novo tem fica como estava.
  for (const k of ['Echo', 'Sniper']) if (before[k] !== undefined) config[k] = before[k];
  C.save(target, config);
  say('deck.json: config trazida (contas, canais, recompra, PvP, lives, zoom…)');
}

function migrateLogs() {
  for (let i = 1; i <= C.ACCOUNTS; i++) {
    const src = path.join(OLD, `resgates-${i}.log`);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(DATA, `resgates-${i}.log`);
    const mine = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : '';
    if (mine) moveToBackup(dest, `resgates-${i}.log`);
    fs.writeFileSync(dest, fs.readFileSync(src, 'utf8') + mine);
  }
  say('registro dos resgates trazido');
}

// ---------- Extensões ----------
async function migrateExtensions() {
  const list = path.join(OLD, 'extensions', 'extensions.json');
  if (!fs.existsSync(list)) return;
  const store = new ExtensionStore(DATA);
  for (const ext of JSON.parse(fs.readFileSync(list, 'utf8'))) {
    if (!ext.Folder || !fs.existsSync(path.join(ext.Folder, 'manifest.json'))) continue;
    const folder = store.copyIn(ext.Folder, path.basename(ext.Folder));
    for (let i = 1; i <= C.ACCOUNTS; i++) {
      if (!fs.existsSync(path.join(WV, `WV2Profile_conta${i}`, 'Local Extension Settings', ext.Id))) continue;
      try {
        await store.install(`conta${i}`, session.fromPartition(`persist:conta${i}`), folder);
        say(`conta${i}: extensão ${ext.Name} instalada`);
      } catch (e) {
        say(`conta${i}: extensão ${ext.Name} não carregou no deck novo (${e.message})`);
      }
    }
  }
}

// ---------- Tudo ----------
async function main() {
  say(`Deck antigo: ${OLD}\nDeck novo:   ${DATA}\n`);
  fs.mkdirSync(DATA, { recursive: true });
  copyFolders();
  migrateConfig();
  migrateLogs();
  await app.whenReady();
  const key = cookieKey();
  for (let i = 1; i <= C.ACCOUNTS; i++) {
    const dir = path.join(WV, `WV2Profile_conta${i}`);
    if (!fs.existsSync(dir)) continue;
    const { cookies, skipped } = readCookies(dir, key);
    const { ok, bad } = await writeCookies(session.fromPartition(`persist:conta${i}`), cookies);
    const sites = ['pokeidle', 'twitch', 'kick', 'google', 'discord'].filter(s => cookies.some(c => c.host_key.includes(s)));
    say(`conta${i}: ${ok} logins/cookies trazidos (${sites.join(', ') || 'nenhum site conhecido'})` +
      (bad ? `, ${bad} recusados` : '') + (skipped ? `, ${skipped} com criptografia que não dá para ler` : ''));
  }
  await migrateExtensions();
  say(`\nPronto. O que o deck novo tinha antes ficou em:\n${fs.existsSync(BACKUP) ? BACKUP : '(nada, estava vazio)'}`);
  say('Abra o deck novo com:  npm start');
  setTimeout(() => app.exit(0), 1500);
}

main().catch(e => fail(e.stack || e.message));
