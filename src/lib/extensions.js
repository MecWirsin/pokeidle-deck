'use strict';
// As extensões das contas (ExtensionStore + StorageImport + RotomSniper da versão Windows).
// O Electron não guarda as extensões instaladas entre aberturas: o deck guarda (extensions.json) e carrega de novo.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { session } = require('electron');
const { timedFetch } = require('./redeemer');

const SNIPER_ID = 'olccbpdjdkbfgondiiaicmlifhbcggmk';
const SNIPER_KEY = 'rotom_sniper_enabled';
const MAC = process.platform === 'darwin';

const lenient = text => JSON.parse(String(text).replace(/^﻿/, '')
  .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, s) => s || '')
  .replace(/,(\s*[}\]])/g, '$1'));
const readJson = file => lenient(fs.readFileSync(file, 'utf8'));
const str = v => (typeof v === 'string' ? v : null);
const safeName = n => String(n).replace(/[<>:"/\\|?*\x00-\x1f ]/g, '_');
const stamp = () => { const d = new Date(); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

function chromeUserData() {
  if (MAC) return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data');
  return path.join(os.homedir(), '.config', 'google-chrome');
}

function pickIcon(icons) {
  if (str(icons)) return icons.replace(/^\//, '');
  if (!icons || typeof icons !== 'object') return null;
  const options = Object.entries(icons).map(([k, v]) => ({ size: parseInt(k, 10) || 0, p: str(v) })).filter(o => o.p).sort((a, b) => a.size - b.size);
  const best = options.find(o => o.size >= 16) || options[options.length - 1];
  return best ? best.p.replace(/^\//, '') : null;
}

function localize(manifest, folder, value) {
  if (!value || !value.startsWith('__MSG_') || !value.endsWith('__')) return value || '';
  const key = value.slice(6, -2);
  for (const locale of [...new Set(['pt_BR', 'pt', str(manifest.default_locale), 'en'].filter(Boolean))]) {
    const file = path.join(folder, '_locales', locale, 'messages.json');
    if (!fs.existsSync(file)) continue;
    try {
      const messages = readJson(file);
      const entry = Object.entries(messages).find(([k]) => k.toLowerCase() === key.toLowerCase());
      if (entry && str(entry[1] && entry[1].message)) return entry[1].message;
    } catch { /* tradução ilegível */ }
  }
  return key;
}

/** Nome, popup, ícone e página de opções a partir do manifest.json. */
function describe(folder) {
  const manifest = readJson(path.join(folder, 'manifest.json'));
  const action = manifest.action || manifest.browser_action || manifest.page_action;
  const popup = str(action && action.default_popup) ? action.default_popup.replace(/^\//, '') : null;
  const options = (str(manifest.options_ui && manifest.options_ui.page) || str(manifest.options_page) || '').replace(/^\//, '') || null;
  let page = null;
  if (!popup && action) {
    const background = (str(manifest.background && manifest.background.page) || '').replace(/^\//, '');
    const pages = fs.readdirSync(folder).filter(f => f.endsWith('.html') && f !== options && f !== background);
    if (pages.length === 1) page = pages[0];
  }
  const name = localize(manifest, folder, str(manifest.name));
  return {
    Id: '', Folder: folder, Name: name || path.basename(folder), Popup: popup || page,
    Icon: pickIcon(action && action.default_icon) || pickIcon(manifest.icons), Options: options, OpensWindow: !popup && !!page,
    Version: str(manifest.version) || '',
  };
}

// ---------- O .crx e o .zip ----------
function varint(buf, pos) {
  let result = 0;
  let shift = 0;
  while (pos.i < buf.length) {
    const b = buf[pos.i++];
    result += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) break;
    shift += 7;
  }
  return result;
}

function protoFields(buf) {
  const fields = [];
  const pos = { i: 0 };
  while (pos.i < buf.length) {
    const tag = varint(buf, pos);
    const field = Math.floor(tag / 8);
    switch (tag & 7) {
      case 0: varint(buf, pos); break;
      case 1: pos.i += 8; break;
      case 2: { const len = varint(buf, pos); fields.push({ field, data: buf.subarray(pos.i, pos.i + len) }); pos.i += len; break; }
      case 5: pos.i += 4; break;
      default: return fields;
    }
  }
  return fields;
}

function idFromKey(key) {
  const hash = crypto.createHash('sha256').update(key).digest();
  let id = '';
  for (let i = 0; i < 16; i++) id += String.fromCharCode(97 + (hash[i] >> 4)) + String.fromCharCode(97 + (hash[i] & 15));
  return id;
}

function parseCrx(crx, id) {
  if (crx.length < 16 || crx.toString('ascii', 0, 4) !== 'Cr24') throw new Error('A loja não devolveu uma extensão (.crx). Confira o link.');
  const version = crx.readUInt32LE(4);
  if (version === 2) {
    const keyLen = crx.readUInt32LE(8);
    const sigLen = crx.readUInt32LE(12);
    return { zipStart: 16 + keyLen + sigLen, key: crx.subarray(16, 16 + keyLen) };
  }
  if (version === 3) {
    const headerLen = crx.readUInt32LE(8);
    const header = crx.subarray(12, 12 + headerLen);
    const key = protoFields(header).filter(f => f.field === 2 || f.field === 3)
      .flatMap(f => protoFields(f.data)).filter(f => f.field === 1).map(f => f.data).find(k => idFromKey(k) === id) || null;
    return { zipStart: 12 + headerLen, key };
  }
  throw new Error(`Formato de .crx desconhecido (versão ${version}).`);
}

/** Descompacta um .zip (do jeito mais simples: pelo diretório central). */
function unzip(buf, dest) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('O arquivo da extensão está estragado (não é um zip).');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const root = path.resolve(dest);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('O zip da extensão está estragado.');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen).replace(/\\/g, '/');
    p += 46 + nameLen + extraLen + commentLen;
    const target = path.resolve(root, name);
    if (target !== root && !target.startsWith(root + path.sep)) continue; // nada fora da pasta
    if (name.endsWith('/')) { fs.mkdirSync(target, { recursive: true }); continue; }
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, method === 0 ? raw : zlib.inflateRawSync(raw));
  }
}

function copyDir(source, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name !== '_metadata') copyDir(path.join(source, entry.name), path.join(dest, entry.name));
    } else if (entry.isFile()) {
      fs.copyFileSync(path.join(source, entry.name), path.join(dest, entry.name));
    }
  }
}

class ExtensionStore {
  constructor(root) {
    this.root = path.join(root, 'extensions');
    this.registry = path.join(this.root, 'extensions.json');
    this.known = new Map();
    this.accounts = {};
    try {
      const saved = JSON.parse(fs.readFileSync(this.registry, 'utf8'));
      const list = Array.isArray(saved) ? saved : saved.Known || [];
      for (const info of list) {
        if (!fs.existsSync(info.Folder)) {
          const here = path.join(this.root, path.basename(info.Folder));
          if (fs.existsSync(here)) info.Folder = here;
        }
        this.known.set(info.Id, info);
      }
      this.accounts = (!Array.isArray(saved) && saved.Accounts) || {};
    } catch { /* nenhuma extensão ainda */ }
  }

  find(id) { return this.known.get(id) || null; }
  listOf(profile) { return (this.accounts[profile] || []).map(a => ({ ...a, info: this.find(a.Id) })).filter(a => a.info); }

  save() {
    fs.mkdirSync(this.root, { recursive: true });
    fs.writeFileSync(this.registry, JSON.stringify({ Known: [...this.known.values()], Accounts: this.accounts }, null, 2));
  }

  /** Carrega as extensões ligadas da conta (na abertura do deck ou da conta). */
  async loadAll(profile, ses) {
    const errors = [];
    for (const a of this.accounts[profile] || []) {
      const info = this.find(a.Id);
      if (!a.Enabled || !info) continue;
      try { await this.load(ses, info.Folder); } catch (e) { errors.push(`${info.Name}: ${e.message}`); }
    }
    return errors;
  }

  async load(ses, folder) {
    const api = ses.extensions || ses;
    const already = api.getAllExtensions().find(e => path.resolve(e.path) === path.resolve(folder));
    if (already) return already;
    return api.loadExtension(folder, { allowFileAccess: true });
  }

  loaded(ses) { return (ses.extensions || ses).getAllExtensions(); }

  async install(profile, ses, folder) {
    const extension = await this.load(ses, folder);
    const info = { ...describe(folder), Id: extension.id };
    this.known.set(info.Id, info);
    const list = this.accounts[profile] || (this.accounts[profile] = []);
    const had = list.find(a => a.Id === info.Id);
    if (had) {
      // Outra versão da mesma extensão: sai a velha.
      const old = this.loaded(ses).find(e => e.id === info.Id && path.resolve(e.path) !== path.resolve(folder));
      if (old) (ses.extensions || ses).removeExtension(old.id);
      had.Enabled = true;
    } else {
      list.push({ Id: info.Id, Enabled: true });
    }
    this.save();
    return info;
  }

  async setEnabled(profile, ses, id, enabled) {
    const a = (this.accounts[profile] || []).find(x => x.Id === id);
    if (!a) return;
    a.Enabled = enabled;
    this.save();
    const api = ses.extensions || ses;
    if (enabled) await this.load(ses, this.find(id).Folder);
    else if (api.getExtension(id)) api.removeExtension(id);
  }

  remove(profile, ses, id) {
    this.accounts[profile] = (this.accounts[profile] || []).filter(a => a.Id !== id);
    const api = ses.extensions || ses;
    if (api.getExtension(id)) api.removeExtension(id);
    this.cleanup();
  }

  /** Apaga as pastas das extensões que nenhuma conta usa mais. */
  cleanup() {
    const inUse = new Set(Object.values(this.accounts).flat().map(a => a.Id));
    for (const info of [...this.known.values()]) {
      if (inUse.has(info.Id)) continue;
      this.known.delete(info.Id);
      try { fs.rmSync(info.Folder, { recursive: true, force: true }); } catch { /* fica */ }
    }
    this.save();
  }

  static findChromeExtensions() {
    const userData = chromeUserData();
    const found = new Map();
    if (!fs.existsSync(userData)) return [];
    const profiles = fs.readdirSync(userData).filter(d => d === 'Default' || d.startsWith('Profile '));
    for (const profile of profiles) {
      const dir = path.join(userData, profile, 'Extensions');
      if (!fs.existsSync(dir)) continue;
      for (const chromeId of fs.readdirSync(dir)) {
        if (found.has(chromeId) || chromeId === 'nmmhkkegccagdldgiimedpiccmgmieda') continue;
        const idDir = path.join(dir, chromeId);
        let versions;
        try { versions = fs.readdirSync(idDir).filter(v => fs.existsSync(path.join(idDir, v, 'manifest.json'))); } catch { continue; }
        const num = v => v.split('_')[0].split('.').map(n => parseInt(n, 10) || 0);
        versions.sort((a, b) => { const x = num(a); const y = num(b); for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; });
        const latest = versions[versions.length - 1];
        if (!latest) continue;
        try { found.set(chromeId, { ChromeId: chromeId, Name: describe(path.join(idDir, latest)).Name, Folder: path.join(idDir, latest) }); } catch { /* manifesto ilegível */ }
      }
    }
    return [...found.values()].sort((a, b) => a.Name.localeCompare(b.Name, 'pt-BR', { sensitivity: 'base' }));
  }

  copyIn(source, name) {
    const dest = path.join(this.root, name);
    if (fs.existsSync(dest)) return dest;
    const temp = dest + '.copiando';
    fs.rmSync(temp, { recursive: true, force: true });
    copyDir(source, temp);
    fs.renameSync(temp, dest);
    return dest;
  }

  importFromChrome(ext) { return this.copyIn(ext.Folder, `${ext.ChromeId}_${path.basename(ext.Folder)}`); }

  copyUnpacked(folder) {
    if (!fs.existsSync(path.join(folder, 'manifest.json'))) throw new Error('Essa pasta não tem manifest.json: escolha a pasta da extensão descompactada.');
    return this.copyIn(folder, `${safeName(path.basename(folder))}_${stamp()}`);
  }

  async downloadFromWebStore(linkOrId) {
    const m = /[a-p]{32}/.exec(linkOrId || '');
    if (!m) throw new Error('Não achei o ID da extensão nesse link (são 32 letras de a até p, no fim do endereço).');
    const id = m[0];
    const url = 'https://clients2.google.com/service/update2/crx?response=redirect&prodversion=141.0.0.0' +
      `&acceptformat=crx2,crx3&x=id%3D${id}%26installsource%3Dondemand%26uc`;
    let res;
    try {
      res = await timedFetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36' } }, 60000);
    } catch (e) {
      throw new Error('Não consegui baixar da Chrome Web Store: ' + e.message);
    }
    if (!res.ok) throw new Error(`Não consegui baixar da Chrome Web Store: HTTP ${res.status}`);
    const crx = Buffer.from(await res.arrayBuffer());
    const { zipStart, key } = parseCrx(crx, id);
    const temp = path.join(this.root, '_baixando_' + id);
    fs.rmSync(temp, { recursive: true, force: true });
    fs.mkdirSync(temp, { recursive: true });
    unzip(crx.subarray(zipStart), temp);
    fs.rmSync(path.join(temp, '_metadata'), { recursive: true, force: true });
    const manifestPath = path.join(temp, 'manifest.json');
    const manifest = readJson(manifestPath);
    if (key && !manifest.key) {
      manifest.key = Buffer.from(key).toString('base64');
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    }
    const dest = path.join(this.root, `${id}_${safeName(str(manifest.version) || '0')}`);
    if (fs.existsSync(dest)) { fs.rmSync(temp, { recursive: true, force: true }); return dest; }
    fs.renameSync(temp, dest);
    return dest;
  }
}

// ---------- Trazer as configurações (chrome.storage.local) ----------
const partitionFolder = (root, profile) => path.join(root, 'Partitions', profile.toLowerCase());
const storageFolder = (root, profile, id) => path.join(partitionFolder(root, profile), 'Local Extension Settings', id);

function addSource(sources, label, folder) {
  try {
    if (!fs.existsSync(folder)) return;
    const files = fs.readdirSync(folder).map(f => ({ f, st: fs.statSync(path.join(folder, f)) })).filter(x => x.st.isFile());
    if (!files.some(x => x.f.endsWith('.ldb') || (x.f.endsWith('.log') && x.f !== 'LOG'))) return;
    sources.push({
      Label: label, Folder: folder, Changed: Math.max(...files.map(x => x.st.mtimeMs)), Size: files.reduce((n, x) => n + x.st.size, 0),
    });
  } catch { /* sem acesso */ }
}

function findSources(root, id, others) {
  const sources = [];
  const chrome = chromeUserData();
  let names = {};
  try { names = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(chrome, 'Local State'), 'utf8')).profile.info_cache).map(([d, i]) => [d, i.name])); } catch { /* sem nomes */ }
  if (fs.existsSync(chrome)) {
    for (const dir of fs.readdirSync(chrome)) addSource(sources, `Chrome · ${names[dir] || dir}`, path.join(chrome, dir, 'Local Extension Settings', id));
  }
  // O PokeIdleMulti do Windows (o deck antigo) no mesmo PC.
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    for (let i = 1; i <= 4; i++) {
      addSource(sources, `Deck do Windows · conta${i}`,
        path.join(process.env.LOCALAPPDATA, 'PokeIdleMulti', 'WebView2', 'EBWebView', `WV2Profile_conta${i}`, 'Local Extension Settings', id));
    }
  }
  for (const { profile, name } of others) addSource(sources, `Deck · ${name}`, storageFolder(root, profile, id));
  return sources;
}

const queuePath = root => path.join(root, 'imports.json');
function loadQueue(root) { try { return JSON.parse(fs.readFileSync(queuePath(root), 'utf8')); } catch { return []; } }
function saveQueue(root, list) {
  if (!list.length) { try { fs.unlinkSync(queuePath(root)); } catch { /* já não tinha */ } return; }
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(queuePath(root), JSON.stringify(list, null, 2));
}

function queueImport(root, item) {
  const list = loadQueue(root).filter(p => !(p.ExtensionId === item.ExtensionId && p.Profile === item.Profile));
  list.push(item);
  saveQueue(root, list);
}

/** Aplica a fila antes das contas abrirem (com os bancos fechados). A configuração antiga vai para backups. */
function applyPending(root) {
  const results = [];
  const left = [];
  for (const item of loadQueue(root)) {
    const dest = storageFolder(root, item.Profile, item.ExtensionId);
    try {
      if (!fs.existsSync(item.Source)) throw new Error('a origem não existe mais');
      if (fs.existsSync(dest)) {
        const backup = path.join(root, 'backups', `${stamp()}_${item.Profile}_${item.ExtensionId}`);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.renameSync(dest, backup);
      }
      fs.mkdirSync(dest, { recursive: true });
      for (const f of fs.readdirSync(item.Source)) {
        if (f === 'LOCK' || f.startsWith('LOG')) continue;
        const from = path.join(item.Source, f);
        if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(dest, f));
      }
      results.push({ profile: item.Profile, result: 'configurações de ' + item.SourceLabel });
    } catch (e) {
      if (e.code === 'EBUSY' || e.code === 'EPERM') left.push(item);
      results.push({ profile: item.Profile, result: `não deu (${e.message})` });
    }
  }
  saveQueue(root, left);
  return results;
}

// ---------- Rotom Sniper ----------
let gate = Promise.resolve();
/** Roda a expressão no mundo da extensão na página do jogo (onde o content script tem chrome.storage). */
function evalInExtension(cdp, id, expression) {
  const run = async () => {
    if (!cdp) return null;
    const contexts = [];
    const handler = p => { const c = p.context || {}; if (c.origin === `chrome-extension://${id}`) contexts.push(c.id); };
    cdp.on('Runtime.executionContextCreated', handler);
    try {
      await cdp.send('Runtime.enable');
      for (let i = 0; i < 20 && !contexts.length; i++) await new Promise(r => setTimeout(r, 50));
      if (!contexts.length) return null;
      const r = await cdp.send('Runtime.evaluate', { expression, contextId: contexts[0], awaitPromise: true, returnByValue: true });
      return r && r.result ? r.result.value : null;
    } catch {
      return null;
    } finally {
      const list = cdp.handlers.get('Runtime.executionContextCreated');
      if (list) list.splice(list.indexOf(handler), 1);
      try { await cdp.send('Runtime.disable'); } catch { /* já foi */ }
    }
  };
  const result = gate.then(run, run);
  gate = result.catch(() => {});
  return result;
}

async function sniperEnabled(cdp) {
  const v = await evalInExtension(cdp, SNIPER_ID,
    `new Promise(r => chrome.storage.local.get('${SNIPER_KEY}', v => r(v['${SNIPER_KEY}'] === undefined ? true : Boolean(v['${SNIPER_KEY}']))))`);
  return typeof v === 'boolean' ? v : null;
}

async function setSniper(cdp, enabled) {
  const v = await evalInExtension(cdp, SNIPER_ID,
    `new Promise(r => chrome.storage.local.set({ '${SNIPER_KEY}': ${enabled} }, () => r(!chrome.runtime.lastError)))`);
  return v === true;
}

module.exports = {
  ExtensionStore, describe, findSources, queueImport, applyPending, sniperEnabled, setSniper, SNIPER_ID, unzip, parseCrx, idFromKey,
  partitionFolder, session,
};
