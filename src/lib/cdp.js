'use strict';
// O DevTools de uma página (o mesmo que o WebView2 chama de CallDevToolsProtocolMethod).

class Cdp {
  constructor(wc) {
    this.wc = wc;
    this.handlers = new Map();
    this.scripts = [];
    this.attached = false;
    wc.debugger.on('message', (_e, method, params) => {
      const list = this.handlers.get(method);
      if (list) for (const f of list) { try { f(params); } catch { /* um evento estranho não derruba o deck */ } }
    });
    wc.debugger.on('detach', () => { this.attached = false; });
  }

  attach() {
    if (this.attached || this.wc.isDestroyed()) return this.attached;
    try {
      if (!this.wc.debugger.isAttached()) this.wc.debugger.attach('1.3');
      this.attached = true;
    } catch {
      this.attached = this.wc.debugger.isAttached();
    }
    return this.attached;
  }

  async send(method, params = {}) {
    if (this.wc.isDestroyed()) throw new Error('a página fechou');
    if (!this.attached) this.attach();
    // Um comando sem resposta (página trocando de processo, fechando) não pode travar quem espera.
    let timer;
    try {
      return await Promise.race([
        this.wc.debugger.sendCommand(method, params),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${method}: sem resposta`)), 15000); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }

  /** Um script que roda em toda página nova (antes dos do site). Devolve o id para tirar depois. */
  async addScript(source) {
    const r = await this.send('Page.addScriptToEvaluateOnNewDocument', { source });
    return r.identifier;
  }

  async removeScript(id) {
    try { await this.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: id }); } catch { /* fechando */ }
  }
}

/** Roda um script na página com um limite de tempo (null quando não respondeu ou deu erro). */
async function evaluate(wc, script, ms = 30000) {
  if (!wc || wc.isDestroyed()) return null;
  let timer;
  try {
    return await Promise.race([
      wc.executeJavaScript(script, true),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { Cdp, evaluate };
