'use strict';
// Atualização do app do Mac pelo GitHub: confere a última versão publicada, pergunta e, se a pessoa deixar,
// baixa o .zip certo (Apple Silicon ou Intel), libera o app novo (xattr + assinatura local) e troca o app
// depois que o deck fecha, abrindo de novo sozinho.
// No Windows, rodando pelo código (npm start), não faz nada: lá quem atualiza é o próprio código.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { app, net, shell } = require('electron');

const REPO = 'MecWirsin/pokeidle-deck';
const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const FIRST_CHECK = 20 * 1000;
const EVERY = 6 * 60 * 60 * 1000;

/** "v2026.12.10" → [2026, 12, 10]. */
const parts = v => String(v || '').replace(/^v/i, '').split(/[.\-]/).map(n => parseInt(n, 10) || 0);
function newer(remote, local) {
  const a = parts(remote), b = parts(local);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

const run = (file, args) => new Promise((resolve, reject) =>
  execFile(file, args, { maxBuffer: 1 << 24 }, (e, out, err) => (e ? reject(new Error(`${path.basename(file)}: ${err || e.message}`)) : resolve(out))));

/** A pasta PokeIdleDeck.app de onde o deck está rodando (só no app empacotado do Mac). */
function appBundle() {
  if (process.platform !== 'darwin' || !app.isPackaged) return null;
  const bundle = path.resolve(process.execPath, '..', '..', '..');
  return bundle.endsWith('.app') ? bundle : null;
}

class Updater {
  constructor(deck, log = () => {}) {
    this.deck = deck;
    this.log = log;
    this.file = path.join(deck.root, 'atualizacao.json');
    this.asked = null;
    this.busy = false;
  }

  get enabled() { return !!appBundle() || process.env.POKEIDLE_UPDATE_TEST === '1'; }

  state() { try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return {}; } }
  saveState(s) { try { fs.writeFileSync(this.file, JSON.stringify(s, null, 2)); } catch { /* fica sem */ } }

  start() {
    if (!this.enabled) return;
    setTimeout(() => this.check(), FIRST_CHECK);
    this.timer = setInterval(() => this.check(), EVERY);
  }

  stop() { clearInterval(this.timer); }

  async latest() {
    const res = await net.fetch(LATEST, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PokeIdleDeck' } });
    if (!res.ok) throw new Error(`GitHub respondeu ${res.status}`);
    return res.json();
  }

  async check(current = app.getVersion()) {
    if (this.busy) return;
    let release;
    try { release = await this.latest(); } catch (e) { this.log(`atualização: não consegui conferir (${e.message})`); return; }
    const version = String(release.tag_name || '').replace(/^v/i, '');
    if (!version || !newer(version, current)) return;
    if (this.asked === version || this.state().skip === version) return;
    this.asked = version;
    this.log(`atualização: versão ${version} disponível (esta é ${current})`);

    const notes = String(release.body || '').replace(/\*\*|`{1,3}/g, '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 8).join('\n');
    const canInstall = !!this.target(release);
    const text = `Tem uma versão nova do PokeIdle Deck: ${version} (a sua é ${current}).` +
      (notes ? `\n\nO que mudou:\n${notes}` : '') +
      (canInstall ? '\n\nInstalar agora? O deck baixa, fecha e abre de novo sozinho, com os logins e a config como estão.'
        : '\n\nNão dá para instalar sozinho daqui: abro a página para baixar?');
    const answer = await this.deck.boxAsk(text, 'Atualização disponível', [
      { label: 'Agora não', value: 0 },
      { label: 'Pular esta versão', value: 2 },
      { label: canInstall ? 'Instalar' : 'Abrir página', value: 1, kind: 'primary' },
    ]);
    if (answer === 2) { this.saveState({ ...this.state(), skip: version }); return; }
    if (answer !== 1) return;
    if (!canInstall) { shell.openExternal(release.html_url); return; }
    this.install(release, version).catch(e => {
      this.busy = false;
      this.log('atualização: ERRO ' + e.message);
      this.deck.message(`Não consegui instalar a versão ${version}:\n${e.message}\n\nAbro a página para baixar na mão.`, 'Atualização')
        .then(() => shell.openExternal(release.html_url));
    });
  }

  /** O .zip desta máquina e onde o app está, se dá para trocar sozinho. */
  target(release) {
    const bundle = appBundle();
    if (!bundle) return null;
    try { fs.accessSync(path.dirname(bundle), fs.constants.W_OK); } catch { return null; }
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const asset = (release.assets || []).find(a => a.name === `PokeIdleDeck-mac-${arch}.zip`);
    return asset ? { bundle, asset } : null;
  }

  async install(release, version) {
    const { bundle, asset } = this.target(release);
    this.busy = true;
    this.deck.message(`Baixando a versão ${version}…\nO deck fecha e abre de novo sozinho quando terminar.`, 'Atualização');

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pokeidle-update-'));
    const zip = path.join(temp, asset.name);
    const res = await net.fetch(asset.browser_download_url);
    if (!res.ok) throw new Error(`download respondeu ${res.status}`);
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    if (asset.size && fs.statSync(zip).size !== asset.size) throw new Error('o download veio incompleto');

    const out = path.join(temp, 'novo');
    fs.mkdirSync(out);
    await run('/usr/bin/ditto', ['-x', '-k', zip, out]); // mantém links simbólicos e permissões
    const fresh = path.join(out, 'PokeIdleDeck.app');
    if (!fs.existsSync(fresh)) throw new Error('o .zip não tem o PokeIdleDeck.app');
    await run('/usr/bin/xattr', ['-cr', fresh]);
    await run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', fresh]);

    const script = path.join(temp, 'trocar.sh');
    fs.writeFileSync(script, swapScript(process.pid, bundle, fresh, temp), { mode: 0o755 });
    spawn('/bin/sh', [script], { detached: true, stdio: 'ignore' }).unref();
    this.log(`atualização: ${version} pronta, trocando o app`);
    setTimeout(() => app.quit(), 500);
  }
}

/** Espera o deck fechar, troca o .app (voltando o antigo se algo falhar) e abre de novo. */
function swapScript(pid, bundle, fresh, temp) {
  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const old = bundle + '.antigo';
  return `#!/bin/sh
n=0
while kill -0 ${pid} 2>/dev/null && [ $n -lt 120 ]; do sleep 0.5; n=$((n+1)); done
rm -rf ${q(old)}
if mv ${q(bundle)} ${q(old)}; then
  if mv ${q(fresh)} ${q(bundle)}; then rm -rf ${q(old)}; else mv ${q(old)} ${q(bundle)}; fi
fi
open ${q(bundle)}
rm -rf ${q(temp)}
`;
}

module.exports = { Updater, newer, swapScript };
