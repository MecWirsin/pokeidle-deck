'use strict';
// Monta o PokeIdleDeck.app (Mac) a partir do Windows, sem o electron-builder: baixa o Electron oficial de Mac,
// copia o .zip dele mantendo os links simbólicos e as permissões, troca o nome e o ícone e põe o deck dentro.
// Uso: node scripts/pack-mac.js   →   dist/PokeIdleDeck-mac-arm64.zip e dist/PokeIdleDeck-mac-x64.zip
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const yauzl = require('yauzl');
const { downloadArtifact } = require('@electron/get');

const ROOT = path.join(__dirname, '..');
const PKG = require(path.join(ROOT, 'package.json'));
const VERSION = require(path.join(ROOT, 'node_modules', 'electron', 'package.json')).version;
const NAME = 'PokeIdleDeck';

// ---------- CRC32 ----------
const TABLE = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = buf => { let c = -1; for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };

// ---------- Escrever o zip ----------
class ZipOut {
  constructor(file) { this.fd = fs.openSync(file, 'w'); this.offset = 0; this.central = []; }
  write(buf) { fs.writeSync(this.fd, buf); this.offset += buf.length; }
  /** data: já comprimido (method 8) ou cru (method 0). attr: os atributos externos (modo unix << 16). */
  add(name, { data, method, crc, size, attr, time = 0, date = 0x5a21 }) {
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(size, 22); local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    const at = this.offset;
    this.write(local); this.write(nameBuf); this.write(data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(method, 10);
    c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(size, 24);
    c.writeUInt16LE(nameBuf.length, 28); c.writeUInt16LE(0, 30); c.writeUInt16LE(0, 32); c.writeUInt16LE(0, 34); c.writeUInt16LE(0, 36);
    c.writeUInt32LE(attr >>> 0, 38); c.writeUInt32LE(at, 42);
    this.central.push(Buffer.concat([c, nameBuf]));
  }
  addFile(name, content, mode = 0o100644) {
    const deflated = zlib.deflateRawSync(content, { level: 9 });
    const use = deflated.length < content.length;
    this.add(name, { data: use ? deflated : content, method: use ? 8 : 0, crc: crc32(content), size: content.length, attr: (mode << 16) >>> 0 });
  }
  addDir(name) { this.add(name.endsWith('/') ? name : name + '/', { data: Buffer.alloc(0), method: 0, crc: 0, size: 0, attr: ((0o40755 << 16) | 0x10) >>> 0 }); }
  close() {
    const start = this.offset;
    for (const c of this.central) this.write(c);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(this.central.length, 8); end.writeUInt16LE(this.central.length, 10);
    end.writeUInt32LE(this.offset - start, 12); end.writeUInt32LE(start, 16);
    this.write(end);
    fs.closeSync(this.fd);
  }
}

// ---------- Ler o zip do Electron ----------
const openZip = file => new Promise((res, rej) => yauzl.open(file, { lazyEntries: true, autoClose: false }, (e, z) => (e ? rej(e) : res(z))));
const readStream = (z, entry, decompress) => new Promise((res, rej) => z.openReadStream(entry, entry.isCompressed() ? { decompress } : {}, (e, s) => {
  if (e) return rej(e);
  const parts = [];
  s.on('data', d => parts.push(d)); s.on('end', () => res(Buffer.concat(parts))); s.on('error', rej);
}));

/** Um .icns com a imagem PNG de 512 (o macOS aceita PNG dentro do icns). */
function icns(png) {
  const entry = Buffer.alloc(8);
  entry.write('ic09', 0, 'ascii'); entry.writeUInt32BE(8 + png.length, 4);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii'); head.writeUInt32BE(16 + png.length, 4);
  return Buffer.concat([head, entry, png]);
}

function plist(text) {
  const set = (key, value) => {
    const re = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
    text = re.test(text) ? text.replace(re, `$1${value}$2`) : text.replace(/<dict>/, `<dict>\n\t<key>${key}</key>\n\t<string>${value}</string>`);
  };
  set('CFBundleName', NAME);
  set('CFBundleDisplayName', NAME);
  set('CFBundleIdentifier', PKG.build.appId);
  set('CFBundleShortVersionString', PKG.version);
  set('CFBundleVersion', PKG.version);
  return text;
}

function walk(dir, base = dir) {
  const out = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) out.push(...walk(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

async function pack(arch) {
  console.log(`Electron ${VERSION} darwin-${arch}: baixando…`);
  const source = await downloadArtifact({ version: VERSION, platform: 'darwin', arch, artifactName: 'electron' });
  fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
  const target = path.join(ROOT, 'dist', `${NAME}-mac-${arch}.zip`);
  const out = new ZipOut(target);
  const z = await openZip(source);
  const APP = `${NAME}.app/`;
  await new Promise((resolve, reject) => {
    z.on('error', reject);
    z.on('end', resolve);
    z.on('entry', async entry => {
      try {
        let name = entry.fileName;
        if (!name.startsWith('Electron.app/')) { z.readEntry(); return; } // LICENSE, version…
        name = APP + name.slice('Electron.app/'.length);
        const inner = name.slice(APP.length);
        if (inner === 'Contents/Resources/default_app.asar') { z.readEntry(); return; }
        if (inner === 'Contents/MacOS/Electron') name = `${APP}Contents/MacOS/Electron`; // o executável continua com o nome que o Info.plist aponta
        const attr = entry.externalFileAttributes;
        if (inner === 'Contents/Info.plist') {
          out.addFile(name, Buffer.from(plist((await readStream(z, entry, true)).toString('utf8')), 'utf8'), (attr >>> 16) || 0o100644);
        } else if (inner === 'Contents/Resources/electron.icns') {
          out.addFile(name, icns(fs.readFileSync(path.join(ROOT, 'build', 'icon.png'))), (attr >>> 16) || 0o100644);
        } else {
          const raw = await readStream(z, entry, false);
          out.add(name, { data: raw, method: entry.compressionMethod, crc: entry.crc32, size: entry.uncompressedSize, attr,
            time: entry.lastModFileTime, date: entry.lastModFileDate });
        }
        z.readEntry();
      } catch (e) { reject(e); }
    });
    z.readEntry();
  });
  z.close();

  // O deck: Contents/Resources/app
  const app = `${APP}Contents/Resources/app/`;
  const pkg = { name: PKG.name, productName: NAME, version: PKG.version, main: PKG.main, dependencies: PKG.dependencies };
  out.addFile(app + 'package.json', Buffer.from(JSON.stringify(pkg, null, 2)));
  for (const folder of ['src', 'build']) {
    for (const f of walk(path.join(ROOT, folder))) {
      if (folder === 'build' && !f.endsWith('.png')) continue;
      out.addFile(`${app}${folder}/${f}`, fs.readFileSync(path.join(ROOT, folder, f)));
    }
  }
  const ws = path.join(ROOT, 'node_modules', 'ws');
  for (const f of walk(ws)) out.addFile(`${app}node_modules/ws/${f}`, fs.readFileSync(path.join(ws, f)));
  out.close();
  console.log(`pronto: ${target} (${(fs.statSync(target).size / 1048576).toFixed(0)} MB)`);
}

(async () => {
  const arches = process.argv.slice(2).length ? process.argv.slice(2) : ['arm64', 'x64'];
  for (const a of arches) await pack(a);
})().catch(e => { console.error(e); process.exit(1); });
