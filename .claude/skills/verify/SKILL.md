---
name: verify
description: Run the real Git Log webview (media/main.js + GitLogViewProvider with real git) in headless Chrome and drive it with mouse/keyboard to verify a change.
---

# Verificar el webview del Log sin abrir VS Code

`bridge.js` crea el `GitLogViewProvider` real (git real; el módulo `vscode` es el stub de
`out/test/vscode-stub.js`) y sirve su HTML real por HTTP, quitando la CSP e inyectando un
`acquireVsCodeApi` que reenvía los mensajes: webview→extensión por `POST /send`,
extensión→webview por SSE (`/events`). `GET /log` devuelve los mensajes, los comandos que la
extensión ejecutó (p. ej. `vscode.diff` con sus URIs) y los errores mostrados.
`cdp.mjs` maneja Chrome por CDP (Node ≥ 22, WebSocket global): `click(sel, mods)` con
eventos de ratón reales (mods 2 = Ctrl, 8 = Shift), `ev(expr)`, `shot(file)`.

```bash
npx tsc -p ./                                   # out/ debe estar al día
S=.claude/skills/verify
node $S/bridge.js "$PWD" /ruta/a/un/repo/de/prueba 8765 &
google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir=$(mktemp -d) \
  --remote-debugging-port=9333 about:blank &
```

Los scripts de pasos se escriben junto a `cdp.mjs` (o lo importan con ruta absoluta):

```js
import { send, ev, sleep, shot, click, row, close } from './cdp.mjs';
await send('Page.navigate', { url: 'http://localhost:8765/' }); await sleep(2500);
await click({ css: '.tab[data-tab="log"]' });
await click(row('asunto del commit')); await click(row('otro'), 2);   // Ctrl+clic
console.log(await ev(`document.querySelector('#commit-info').innerText`));
```

Gotchas:
- Sin tema de VS Code la fila seleccionada apenas se ve en la captura: comprobar `.row.selected`.
- `window.__sent` guarda lo que mandó la página (útil para ver peticiones con debounce).
- Repo de prueba: fechas con `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` para fijar el orden del log.
- Parar al final solo los procesos lanzados (bridge y el Chrome con ese `--user-data-dir`).
