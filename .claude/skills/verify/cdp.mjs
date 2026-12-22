// Mini driver CDP: node cdp.mjs <script.json-like steps file>
const targets = await (await fetch('http://localhost:9333/json')).json();
const page = targets.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
let id = 0; const pend = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
export const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
export const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails)); return r.result.result.value; };
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const shot = async f => { const r = await send('Page.captureScreenshot', { format: 'png' }); (await import('fs')).writeFileSync(f, Buffer.from(r.result.data, 'base64')); };
// Clic real (eventos de ratón de Chrome) en el centro de un elemento; mods: 2=Ctrl, 8=Shift
export async function click(sel, mods = 0, button = 'left', count = 1) {
  const p = await ev(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel.css)})].find(e => ${sel.filter || 'true'}); if (!el) return null; el.scrollIntoView({block:'nearest'}); const r = el.getBoundingClientRect(); return { x: r.x + Math.min(r.width/2, 200), y: r.y + r.height/2 }; })()`);
  if (!p) throw new Error('no encontrado: ' + JSON.stringify(sel));
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: type === 'mouseMoved' ? 'none' : button, clickCount: count, modifiers: mods });
}
export const row = subj => ({ css: '#log .row', filter: `e.textContent.includes(${JSON.stringify(subj)})` });
export const close = () => ws.close();
