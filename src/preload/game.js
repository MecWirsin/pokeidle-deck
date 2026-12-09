'use strict';
// A página do jogo fala com o deck por aqui (o chrome.webview.postMessage da versão Windows).
const { contextBridge, ipcRenderer } = require('electron');

try {
  contextBridge.exposeInMainWorld('deckBridge', { post: message => ipcRenderer.send('deck:page', String(message)) });
} catch {
  // Página sem isolamento (não acontece nas contas do deck).
}
