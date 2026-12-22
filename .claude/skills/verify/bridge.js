// Servidor puente: GitLogViewProvider real (git real, vscode stub) <-> HTML/JS real del webview en Chrome.
const ROOT = process.argv[2], REPO = process.argv[3], PORT = Number(process.argv[4] || 8765);
const { stubState } = require(ROOT + '/out/test/vscode-stub.js');
const { GitLogViewProvider } = require(ROOT + '/out/extension.js');
const http = require('http'), fs = require('fs'), path = require('path');
stubState.reset(); stubState.folders = [REPO];
class Mem { constructor() { this.d = new Map(); } get(k, def) { return this.d.has(k) ? this.d.get(k) : def; } async update(k, v) { this.d.set(k, v); } keys() { return [...this.d.keys()]; } }
const ctx = { extensionUri: { fsPath: ROOT, path: ROOT, scheme: 'file' }, workspaceState: new Mem(), globalState: new Mem(), subscriptions: [] };
const provider = new GitLogViewProvider(ctx);
let onMsg; const queue = []; let sse = null; const log = [];
const webview = {
  options: {}, html: '', cspSource: 'http://localhost:' + PORT,
  asWebviewUri: u => '/media/' + path.basename(u.path),
  postMessage: m => { log.push({ dir: 'ext->wv', type: m.type, m }); const s = 'data: ' + JSON.stringify(m) + '\n\n'; if (sse) sse.write(s); else queue.push(s); return Promise.resolve(true); },
  onDidReceiveMessage: cb => { onMsg = cb; return { dispose() {} }; },
};
provider.resolveWebviewView({ visible: true, webview, onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }), show() {} });
const SHIM = `<script>
const es = new EventSource('/events'); es.onmessage = e => window.dispatchEvent(new MessageEvent('message', { data: JSON.parse(e.data) }));
let __st; window.__sent = [];
window.acquireVsCodeApi = () => ({ postMessage: m => { window.__sent.push(m); fetch('/send', { method: 'POST', body: JSON.stringify(m) }); }, getState: () => __st, setState: s => { __st = s; } });
</script>`;
http.createServer((req, res) => {
  if (req.url === '/') {
    let h = webview.html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '').replace('<head>', '<head>' + SHIM);
    res.writeHead(200, { 'content-type': 'text/html' }); return res.end(h);
  }
  if (req.url.startsWith('/media/')) { const f = path.join(ROOT, 'media', path.basename(req.url)); res.writeHead(200, { 'content-type': f.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(f)); }
  if (req.url === '/events') { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); sse = res; queue.splice(0).forEach(s => res.write(s)); return; }
  // Solo la propia página: ni otras webs abiertas en el navegador ni (ver listen) otros equipos de la red
  if (req.url === '/send' && ![`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`].includes(req.headers.origin)) { res.writeHead(403); return res.end(); }
  if (req.url === '/send') { let b = ''; req.on('data', c => b += c); req.on('end', () => { const m = JSON.parse(b); log.push({ dir: 'wv->ext', type: m.type, m }); Promise.resolve(onMsg && onMsg(m)).catch(e => log.push({ err: String(e) })); res.end('ok'); }); return; }
  if (req.url === '/log') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ log, commands: stubState.commands.map(a => [a[0], ...a.slice(1).map(x => x && x.toString ? (typeof x === 'object' ? x.toString() : x) : x)]), errors: stubState.errors })); }
  res.writeHead(404); res.end();
}).listen(PORT, '127.0.0.1', () => console.log('bridge on', PORT));
