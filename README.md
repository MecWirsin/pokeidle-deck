# PokeIdle Deck (Mac e Windows)

O mesmo deck da pasta `PokeIdleMulti`, refeito em Electron para rodar no **macOS** (e também no Windows).
Tem tudo o que o deck do Windows tem: as 4 contas, os layouts, o zoom, o ULTRA e o menos animações, o Eco,
a recompra, o PvP, as lives da Twitch e da Kick (com o baú, os resgates, a guarda do bônus, o resgate em lote e o registro),
o voto do IdleHub, as extensões (do Chrome, da Web Store ou de uma pasta) com o Rotom Sniper, e o diagnóstico.

Os dados ficam separados do deck do Windows:

- Mac: `~/Library/Application Support/PokeIdleDeck`
- Windows: `%APPDATA%\PokeIdleDeck`

O `deck.json`, os logs, o registro dos resgates e os perfis das contas ficam nessa pasta.

## Baixar e usar no Windows (sem instalar nada)

Não precisa de Node.js nem de instalador.

1. Abra a página de [versões](https://github.com/MecWirsin/pokeidle-deck/releases) e, na versão mais de cima que tiver
   **`PokeIdleDeck-windows-x64.zip`**, baixe esse arquivo.
2. Clique com o botão direito no zip → **Extrair tudo…** e extraia para uma pasta sua, por exemplo
   `Documentos\PokeIdleDeck`. Não use `Arquivos de Programas`: lá o deck não consegue se atualizar sozinho.
3. Abra a pasta e dê dois cliques em **`PokeIdleDeck.exe`**.
4. Se aparecer **"O Windows protegeu o computador"**, clique em **Mais informações** → **Executar assim mesmo**.
   Isso só aparece na primeira vez: o app não tem assinatura paga da Microsoft.
5. Para ter um atalho: botão direito no `PokeIdleDeck.exe` → **Mostrar mais opções** → **Enviar para** →
   **Área de trabalho (criar atalho)**.
6. Entre no jogo, na Twitch e na Kick uma vez em cada conta. Depois fica tudo salvo.

Os logins e a config ficam em `%APPDATA%\PokeIdleDeck`, fora da pasta do app.

## Baixar e usar no Mac (sem instalar nada)

1. Descubra o tipo do seu Mac: maçã () → **Sobre Este Mac**. "Chip Apple M1/M2/M3/M4" = chip Apple; "Processador Intel" = Intel.
2. Na página [Releases](../../releases/latest), baixe:
   - chip Apple: `PokeIdleDeck-mac-arm64.zip`
   - Intel: `PokeIdleDeck-mac-x64.zip`
3. Dê dois cliques no zip e arraste o **PokeIdleDeck** para **Aplicativos**.
4. Só na primeira vez: abra o **Terminal** (⌘ Espaço → Terminal), cole a linha abaixo e aperte Enter.
   O app não tem assinatura paga da Apple, e é isso que libera ele.

   ```
   xattr -cr /Applications/PokeIdleDeck.app && codesign --force --deep --sign - /Applications/PokeIdleDeck.app
   ```

   Se aparecer *Permission denied*, ponha `sudo ` antes de `xattr` e de `codesign` e digite a senha do Mac.
5. Abra o PokeIdleDeck em Aplicativos. Se ainda aparecer um aviso: **Ajustes do Sistema → Privacidade e Segurança → Abrir Mesmo Assim**.

Se der problema: o app abre e fecha na hora → baixou o zip do tipo errado de Mac. O jogo não carrega → **Gerar diagnóstico**
na barra de baixo salva um .zip na Mesa (sem senha, token nem cookie) para mandar a quem cuida do deck.

## Atualização automática (Mac e Windows)

O app pronto (Mac ou Windows) confere o GitHub ao abrir e a cada 6 horas. Quando sai uma release nova, ele mostra o que mudou e
pergunta: **Instalar**, **Agora não** ou **Pular esta versão**. Em "Instalar" ele baixa o .zip certo (Windows, Mac
Apple Silicon ou Intel), fecha, troca o app e abre de novo, com os logins e a config como estavam.
Cada sistema só vê as atualizações feitas para ele: o deck procura a release mais nova que tenha o zip do sistema dele.

Para publicar uma versão: suba o `version` do package.json e gere só os zips dos sistemas que mudaram
(`node scripts/pack-mac.js` para o Mac, `npm run pack-win` para o Windows). Crie a release `v<versão>` com esses zips.
Release **sem** os zips do Mac vai com `--latest=false` (`gh release create ... --latest=false`): o "Latest" do GitHub fica
sempre na última versão do Mac, que é para onde aponta o link de download do Mac. Os apps do Mac até a 2026.12.10 só
olham a "Latest".

## Trazer tudo do deck antigo do Windows

No mesmo PC onde roda o deck antigo (PokeIdleMulti), com **os dois decks fechados**:

```
npm run migrar
```

Traz os logins de cada conta (jogo, Twitch, Kick, Google, Discord), o Local Storage e o IndexedDB, a config (`deck.json`),
o registro dos resgates e as extensões. O deck antigo não muda. O que o deck novo já tinha vai para uma pasta
`backup-antes-da-migracao-…` dentro da pasta de dados dele.

## Gerar os apps do Mac pelo Windows

```
npm install
node scripts/pack-mac.js
```

Saem em `dist/` os dois zips (chip Apple e Intel), já com o deck dentro.

## Gerar o app do Mac num Mac

Rode isto **num Mac**, com o [Node.js](https://nodejs.org) 20 ou mais novo instalado, dentro desta pasta:

```
npm install
npm run dist:mac
```

Saem em `dist/` o `.dmg` e o `.zip`, para Mac com chip Apple (arm64) e para Mac Intel (x64).

## Abrir no Mac pela primeira vez

O app não é assinado pela Apple, então o macOS bloqueia a primeira abertura. Para liberar:

- clique no app com o **botão direito → Abrir → Abrir**; ou
- se o Mac disser que o app "está danificado", rode no Terminal:

  ```
  xattr -cr /Applications/PokeIdleDeck.app
  ```

## Testar sem gerar o app

```
npm install
npm start
```

## Diferenças do Mac

- Tela cheia: F11 ou ⌃⌘F.
- Zoom: ⌘+ e ⌘− (no Windows, Ctrl+ e Ctrl−).
- "Importar do meu Chrome" procura em `~/Library/Application Support/Google/Chrome`.
- O diagnóstico vai para a Mesa (Desktop).
