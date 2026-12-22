/**
 * Tests de las funciones puras de los scripts del webview (media/*.js) y de las reglas
 * de CLAUDE.md sobre ellos. Los scripts son IIFE sin módulos: cada función se extrae del
 * código fuente por su nombre y se evalúa con `new Function`, con sustitutos para lo que
 * use de fuera (DOM, estado, etc.).
 */
import './vscode-stub';
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import * as path from 'path';
import { parseDiffBlocks } from '../git';
import { diff3, parseHunks } from '../merge';
import { validateSetting, MERGE_OPTIONS } from '../core';
import { tmpDir, rm, GIT_ENV } from './helpers';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');
const MAIN = read('media/main.js');
const COMPARE = read('media/compare.js');
const MERGE = read('media/merge.js');
const DIALOG = read('media/dialog.js');

// ---------------------------------------------------------------------------
// Extracción de funciones y constantes del nivel superior de la IIFE (sangría de 2)
// ---------------------------------------------------------------------------

/**
 * Código de la declaración `function name(` o `const|let name =` con sangría de 2: desde su
 * primera línea hasta la línea de cierre con la misma sangría (o hasta la siguiente
 * declaración si cabe en una línea o sigue con más sangría).
 */
function extract(src: string, name: string): string {
  const lines = src.split(/\r?\n/);
  const re = new RegExp(`^  (?:async )?(?:function ${name}\\(|(?:const|let) ${name} = )`);
  const start = lines.findIndex(l => re.test(l));
  assert.ok(start >= 0, `${name} no encontrado`);
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '' || /^ {3,}/.test(l)) { out.push(l); continue; }
    if (/^ {2}[}\])]/.test(l)) { out.push(l); }
    break;
  }
  return out.join('\n');
}

/**
 * Evalúa varias declaraciones juntas y devuelve un objeto con ellas. stubs: variables de
 * fuera que usan (DOM, estado…); pre: código previo (p. ej. `let x = …`); expose: expresiones
 * extra que se devuelven como funciones de lectura.
 */
function sandbox(src: string, names: string[], stubs: Record<string, unknown> = {}, pre = '', expose: string[] = []): any {
  const code = names.map(n => extract(src, n)).join('\n');
  const ret = `return { ${names.join(', ')}${expose.map(e => `, get_${e}: () => ${e}, set_${e}: v => { ${e} = v; }`).join('')} };`;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(...Object.keys(stubs), `${pre}\n${code}\n${ret}`)(...Object.values(stubs));
}

const ESC = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Repo temporal para generar diffs reales con git
const tmp = tmpDir('jbgit-webview-test-');
process.on('exit', () => rm(tmp));
function git(args: string[], input?: string) {
  const r = spawnSync('git', args, { cwd: tmp, env: GIT_ENV, encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) { throw r.error; }
  return r;
}
/** git diff entre dos textos (archivos a y b en la carpeta temporal). */
function gitDiff(a: string, b: string, extra: string[] = []): string {
  writeFileSync(path.join(tmp, 'a.txt'), a);
  writeFileSync(path.join(tmp, 'b.txt'), b);
  const r = git(['diff', '--no-index', '--no-color', ...extra, '--', 'a.txt', 'b.txt']);
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  return r.stdout;
}
/** Par de textos aleatorios con cambios dispersos (y a veces sin salto de línea final). */
function randomPair(r: () => number) {
  const n = 1 + Math.floor(r() * 40);
  const base = Array.from({ length: n }, (_, i) => (r() < 0.3 ? ['x', '}', '', 'a'][Math.floor(r() * 4)] : `line ${i}`));
  const other: string[] = [];
  for (const l of base) {
    const x = r();
    if (x < 0.1) { continue; }
    if (x < 0.2) { other.push(l + ' changed'); continue; }
    if (x < 0.27) { other.push(`new ${Math.floor(r() * 100)}`); }
    other.push(l);
  }
  const nl = (ls: string[]) => ls.join('\n') + (r() < 0.8 ? '\n' : '');
  return [nl(base), nl(other)];
}

// ---------------------------------------------------------------------------
// intraLine (main.js) e intra (compare.js): regla del 40 %
// ---------------------------------------------------------------------------

describe('intraLine (Local Changes) e intra (comparación)', () => {
  const { intraLine } = sandbox(MAIN, ['esc', 'intraLine']);
  const { intra } = sandbox(COMPARE, ['esc', 'intra']);

  test('resalta lo que hay entre el prefijo y el sufijo comunes', () => {
    assert.deepEqual(intraLine('const a = 1;', 'const b = 1;'),
      ['const <span class="ch">a</span> = 1;', 'const <span class="ch">b</span> = 1;']);
  });

  test('una inserción pura: el lado viejo no lleva marca vacía', () => {
    assert.deepEqual(intraLine('foo(a)', 'foo(a, b)'), ['foo(a)', 'foo(a<span class="ch">, b</span>)']);
  });

  test('exactamente el 40 % común sí se resalta; por debajo, no', () => {
    assert.ok(intraLine('aaaaXXXXXX', 'aaaaYYYYYY'));           // 4/10
    assert.equal(intraLine('aaaXXXXXXX', 'aaaYYYYYYY'), null);  // 3/10
  });

  test('el 40 % se mide sobre la línea más larga', () => {
    assert.equal(intraLine('ab', 'abXXXXXXXX'), null);           // 2/10
    assert.ok(intraLine('abcd', 'abcdXXXXXX'));                  // 4/10
  });

  test('líneas iguales, vacías o sin nada en común: null', () => {
    assert.equal(intraLine('same', 'same'), null);
    assert.equal(intraLine('', ''), null);
    assert.equal(intraLine('', 'abc'), null);
    assert.equal(intraLine('abc', 'xyz'), null);
  });

  test('prefijo y sufijo no se solapan (aa → aaa)', () => {
    assert.deepEqual(intraLine('aa', 'aaa'), ['aa', 'aa<span class="ch">a</span>']);
  });

  test('escapa el HTML', () => {
    assert.deepEqual(intraLine('<a href="x">', '<a href="y">'),
      ['&lt;a href=&quot;<span class="ch">x</span>&quot;&gt;', '&lt;a href=&quot;<span class="ch">y</span>&quot;&gt;']);
  });

  test('el visor de comparación aplica la misma regla y el mismo resaltado', () => {
    const r = rng(7);
    const alpha = 'ab c<';
    const rnd = () => Array.from({ length: Math.floor(r() * 12) }, () => alpha[Math.floor(r() * alpha.length)]).join('');
    for (let i = 0; i < 3000; i++) {
      const a = rnd(), b = r() < 0.5 ? rnd() : a.slice(0, Math.floor(r() * a.length)) + rnd() + a.slice(Math.floor(r() * a.length));
      if (a === b) { continue; }
      const m = intraLine(a, b) ?? [ESC(a), ESC(b)];
      assert.deepEqual(intra(a, b).map((s: string) => s.replace(/<span class="ch"><\/span>/g, '')), m, `${JSON.stringify(a)} / ${JSON.stringify(b)}`);
    }
  });
});

// ---------------------------------------------------------------------------
// diffRows (vista previa de Local Changes) frente a parseDiffBlocks (git.ts)
// ---------------------------------------------------------------------------

describe('diffRows (vista previa de Local Changes)', () => {
  const ICON = { plus: '[+]', minus: '[-]', undo: '[u]' };
  const sb = sandbox(MAIN, ['esc', 'intraLine', 'blkButtons', 'dl', 'PREVIEW_MAX_LINES', 'diffRows'], { ICON },
    "let previewBlocks = []; let blkStage = '';", ['previewBlocks', 'blkStage']);
  const rows = (text: string, canRollback = true) => { const html = sb.diffRows(text, canRollback); return { html, blocks: sb.get_previewBlocks() as string[][] }; };

  test('numera los bloques igual que parseDiffBlocks en diffs reales de git', () => {
    const r = rng(11);
    for (let i = 0; i < 150; i++) {
      const [a, b] = randomPair(r);
      for (const extra of [[], ['-U0'], ['-U1']]) {
        const d = gitDiff(a, b, extra);
        assert.deepEqual(rows(d).blocks, parseDiffBlocks(d).blocks, `caso ${i} ${extra.join(' ')}`);
      }
    }
  });

  test('también con varios archivos en el mismo diff', () => {
    const d1 = gitDiff('a\nb\nc\n', 'a\nB\nc\n'), d2 = gitDiff('x\ny\n', 'x\ny\nz');
    const d = d1 + d2;
    assert.deepEqual(rows(d).blocks, parseDiffBlocks(d).blocks);
    assert.equal(rows(d).blocks.length, 2);
  });

  test('un botón de rollback por bloque, ninguno en archivos borrados', () => {
    const d = gitDiff('1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n', '1\nX\n3\n4\n5\n6\n7\n8\nY\n10\n', ['-U1']);
    assert.equal((rows(d).html.match(/data-blk-act="rollback"/g) || []).length, 2);
    assert.equal((rows(d, false).html.match(/data-blk-act="rollback"/g) || []).length, 0);
  });

  test('con blkStage, cada bloque lleva además stage / unstage', () => {
    sb.set_blkStage('stage');
    try {
      const d = gitDiff('a\nb\n', 'a\nc\n');
      assert.equal((rows(d).html.match(/data-blk-act="stage"/g) || []).length, 1);
    } finally { sb.set_blkStage(''); }
  });

  test('sin cabeceras @@ ni el aviso «No newline at end of file»; un separador entre hunks', () => {
    const a = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const b = [...a]; b[2] = 'X'; b[25] = 'Y';
    const d = gitDiff(a.join('\n') + '\n', b.join('\n'));
    assert.match(d, /No newline/);
    const { html } = rows(d);
    assert.ok(!html.includes('@@'));
    assert.ok(!html.includes('No newline'));
    assert.equal((html.match(/class="dl gap"/g) || []).length, 1);
  });

  test('números de línea antiguos y nuevos', () => {
    const d = gitDiff('a\nb\nc\n', 'a\nB\nc\nd\n');
    const { html } = rows(d);
    const lns = [...html.matchAll(/<div class="dl ([a-z]*)"[^>]*><span class="ln">([^<]*)<\/span><span class="ln">([^<]*)<\/span>/g)].map(m => [m[1], m[2], m[3]]);
    assert.deepEqual(lns, [['', '1', '1'], ['del', '2', ''], ['add', '', '2'], ['', '3', '3'], ['add', '', '4']]);
  });

  test('empareja la k-ésima «-» con la k-ésima «+» para resaltar', () => {
    const d = gitDiff('const a = 1;\nconst b = 2;\n', 'const a = 3;\nconst b = 4;\n');
    assert.equal((rows(d).html.match(/class="ch"/g) || []).length, 4);
  });

  test('mensajes sin cambios de contenido', () => {
    assert.match(rows('diff --git a/x b/x\nindex 1..2\nBinary files a/x and b/x differ\n').html, /Binary file changed/);
    assert.match(rows('diff --git a/x b/y\nsimilarity index 100%\nrename from x\nrename to y\n').html, /Renamed without content changes/);
    assert.match(rows('diff --git a/x b/x\nold mode 100644\nnew mode 100755\n').html, /Only the file mode changed/);
    assert.match(rows('').html, /No content changes/);
  });

  test('un bloque cortado por PREVIEW_MAX_LINES no se puede deshacer con líneas a medias', () => {
    const n = 6000;
    const a = Array.from({ length: n }, (_, i) => `l${i}`).join('\n') + '\n';
    const b = Array.from({ length: n }, (_, i) => `m${i}`).join('\n') + '\n';
    const d = gitDiff(a, b);
    const { html, blocks } = rows(d);
    const full = parseDiffBlocks(d).blocks;
    // O el bloque se manda entero, o no se ofrece su botón
    const shown = blocks.length - 1;
    const hasButton = html.includes(`data-blk="${shown}" data-blk-act="rollback"`);
    assert.ok(!hasButton || JSON.stringify(blocks[shown]) === JSON.stringify(full[shown]));
  });
});

// ---------------------------------------------------------------------------
// parseDiff (visor de comparación)
// ---------------------------------------------------------------------------

describe('parseDiff (visor de comparación)', () => {
  const { parseDiff } = sandbox(COMPARE, ['MAX_ROWS', 'parseDiff']);

  test('empareja borradas y añadidas en filas mod / del / add con números de línea', () => {
    const d = gitDiff('a\nb\nc\nd\n', 'a\nB\nC2\nX\nd\n', ['--unified=1000000']);
    const { out, bl, msg } = parseDiff(d);
    assert.equal(msg, '');
    assert.deepEqual(out.map((r: any) => [r.k, r.l, r.r]), [['', 1, 1], ['mod', 2, 2], ['mod', 3, 3], ['add', '', 4], ['', 4, 5]]);
    assert.deepEqual(bl, [1]);
    assert.equal(out[3].lt, null);
  });

  test('borrado puro: filas del con hueco a la derecha', () => {
    const { out } = parseDiff(gitDiff('a\nb\nc\n', 'a\nc\n', ['--unified=1000000']));
    assert.deepEqual(out[1], { k: 'del', l: 2, r: '', lt: 'b', rt: null });
  });

  test('un bloque por cada racha de cambios (los mismos que parseDiffBlocks), F7 salta entre ellos', () => {
    const r = rng(21);
    for (let i = 0; i < 150; i++) {
      const [a, b] = randomPair(r);
      const d = gitDiff(a, b, ['--unified=1000000']);
      const { out, bl } = parseDiff(d);
      assert.equal(bl.length, parseDiffBlocks(d).blocks.length, `caso ${i}`);
      // Reconstrucción de los dos lados
      const left = out.filter((x: any) => x.lt !== null && x.k !== 'gap').map((x: any) => x.lt);
      const right = out.filter((x: any) => x.rt !== null && x.k !== 'gap').map((x: any) => x.rt);
      const strip = (t: string) => t.replace(/\n$/, '').split('\n');
      if (!d) { assert.equal(a, b); continue; }   // sin cambios: git no da diff
      if (a !== '') { assert.deepEqual(left, strip(a), `izquierda ${i}`); }
      if (b !== '') { assert.deepEqual(right, strip(b), `derecha ${i}`); }
    }
  });

  test('entre hunks (con poco contexto) se pone una fila gap', () => {
    const a = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const b = [...a]; b[1] = 'X'; b[28] = 'Y';
    const { out } = parseDiff(gitDiff(a.join('\n') + '\n', b.join('\n') + '\n', ['-U1']));
    assert.equal(out.filter((x: any) => x.k === 'gap').length, 1);
  });

  test('mensajes sin contenido', () => {
    assert.equal(parseDiff('diff --git a/x b/x\nBinary files a/x and b/x differ\n').msg, 'Binary file changed.');
    assert.equal(parseDiff('').msg, 'No content changes.');
  });
});

// ---------------------------------------------------------------------------
// Atajos: eventKey, keyLabel, SHORTCUT_ACTIONS
// ---------------------------------------------------------------------------

describe('atajos de teclado', () => {
  const mk = (isMac: boolean) => sandbox(MAIN, ['SHORTCUT_SCOPES', 'SHORTCUT_ACTIONS', 'RESERVED_KEYS', 'VSCODE_KEYS', 'eventKey', 'keyLabel'], { IS_MAC: isMac });
  const sb = mk(false);
  const ev = (key: string, code: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) =>
    sb.eventKey({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

  test('eventKey: letras y números por code, modificadores en orden Ctrl, Alt, Shift', () => {
    assert.equal(ev('c', 'KeyC', { ctrlKey: true }), 'Ctrl+C');
    assert.equal(ev('c', 'KeyC', { metaKey: true }), 'Ctrl+C', 'Cmd cuenta como Ctrl');
    assert.equal(ev('C', 'KeyC', { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+C');
    assert.equal(ev('ç', 'KeyC', { altKey: true }), 'Alt+C', 'con Alt en macOS key cambia, code no');
    assert.equal(ev('!', 'Digit1', { shiftKey: true }), 'Shift+1');
    assert.equal(ev('C', 'KeyC', { ctrlKey: true, altKey: true, shiftKey: true }), 'Ctrl+Alt+Shift+C');
  });

  test('eventKey: teclas con nombre', () => {
    assert.equal(ev('Delete', 'Delete'), 'Delete');
    assert.equal(ev('F2', 'F2'), 'F2');
    assert.equal(ev('F12', 'F12', { shiftKey: true }), 'Shift+F12');
    assert.equal(ev(' ', 'Space'), 'Space');
    assert.equal(ev('`', 'Backquote', { ctrlKey: true }), 'Ctrl+`');
    assert.equal(ev('ArrowUp', 'ArrowUp', { shiftKey: true }), 'Shift+ArrowUp');
    assert.equal(ev(',', 'Comma', { ctrlKey: true }), 'Ctrl+,');
  });

  test('eventKey: solo un modificador → vacío', () => {
    for (const k of ['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Dead', 'Unidentified']) { assert.equal(ev(k, ''), ''); }
  });

  test('keyLabel: símbolos en macOS, texto en Windows / Linux', () => {
    assert.equal(sb.keyLabel('Ctrl+Shift+C'), 'Ctrl+Shift+C');
    assert.equal(sb.keyLabel(''), '');
    const mac = mk(true);
    assert.equal(mac.keyLabel('Ctrl+Shift+C'), '⌘⇧C');
    assert.equal(mac.keyLabel('Ctrl+Alt+Shift+F2'), '⌘⌥⇧F2');
    assert.equal(mac.keyLabel('Delete'), 'Delete');
  });

  test('lo que graba eventKey lo acepta validateSetting (setSetting shortcuts)', () => {
    const cases = [ev('c', 'KeyC', { ctrlKey: true, altKey: true, shiftKey: true }), ev('F12', 'F12'), ev('Delete', 'Delete', { shiftKey: true }),
      ev('`', 'Backquote', { ctrlKey: true }), ev(',', 'Comma', { ctrlKey: true }), ev('ñ', 'Semicolon', { ctrlKey: true }), ev('Insert', 'Insert')];
    for (const k of cases) { assert.deepEqual(validateSetting('shortcuts', { 'log.copyHash': k }), { 'log.copyHash': k }, k); }
  });

  test('la tecla «+» se puede grabar y guardar', () => {
    const k = ev('+', 'NumpadAdd', { ctrlKey: true });
    assert.deepEqual(validateSetting('shortcuts', { 'log.copyHash': k }), { 'log.copyHash': k });
  });

  test('SHORTCUT_ACTIONS: ids únicos y de una vista conocida', () => {
    const ids = sb.SHORTCUT_ACTIONS.map((a: string[]) => a[0]);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) {
      assert.ok(id.split('.')[0] in sb.SHORTCUT_SCOPES, id);
      assert.match(id, /^[a-zA-Z]+\.[a-zA-Z]+$/, 'clave que acepta validateSetting');
    }
  });

  test('SHORTCUT_ACTIONS: por defecto, sin teclas repetidas en una vista ni reservadas', () => {
    const seen = new Map<string, string>();
    for (const [id, , key] of sb.SHORTCUT_ACTIONS as string[][]) {
      if (!key) { continue; }
      const scope = id.split('.')[0];
      assert.ok(!sb.RESERVED_KEYS.has(key), `${id}: ${key} está reservada`);
      assert.ok(!sb.VSCODE_KEYS.has(key), `${id}: ${key} también la usa VS Code`);
      const k = `${scope}|${key}`;
      assert.ok(!seen.has(k), `${key} repetida en ${scope}: ${seen.get(k)} y ${id}`);
      seen.set(k, id);
      assert.deepEqual(validateSetting('shortcuts', { [id]: key }), { [id]: key });
    }
    // Los de CLAUDE.md
    const def = Object.fromEntries((sb.SHORTCUT_ACTIONS as string[][]).map(([id, , k]) => [id, k || '']));
    assert.equal(def['log.copyHash'], 'Ctrl+C');
    assert.equal(def['branches.copyName'], 'Ctrl+C');
    assert.equal(def['stash.drop'], 'Delete');
  });

  test('las teclas reservadas son las de CLAUDE.md', () => {
    for (const k of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', 'Tab', 'Shift+ArrowUp', 'Shift+ArrowDown', 'Ctrl+A', 'Shift+F10']) {
      assert.ok(sb.RESERVED_KEYS.has(k), k);
    }
  });

  test('shortcutOf: la tecla que puso el usuario gana al valor por defecto de otra acción de la misma vista', () => {
    const of = (shortcuts: Record<string, string>) => sandbox(MAIN, ['SHORTCUT_ACTIONS', 'SHORTCUT_DEFAULTS', 'shortcutOf'], { settings: { shortcuts } }).shortcutOf;
    assert.equal(of({})('branches.goToTip'), 'Ctrl+H');
    const mine = of({ 'branches.checkout': 'Ctrl+H' });
    assert.equal(mine('branches.checkout'), 'Ctrl+H');
    assert.equal(mine('branches.goToTip'), '');
    assert.equal(mine('log.goHead'), 'Ctrl+H', 'en otra vista no molesta');
  });

  test('cada acción de SHORTCUT_ACTIONS aparece en algún menú (sc), y cada sc existe', () => {
    const ids = new Set((sb.SHORTCUT_ACTIONS as string[][]).map(a => a[0]));
    const used = new Set([...MAIN.matchAll(/sc: '([a-zA-Z]+\.[a-zA-Z]+)'/g)].map(m => m[1]));
    for (const u of used) { assert.ok(ids.has(u), `sc '${u}' sin entrada en SHORTCUT_ACTIONS`); }
    for (const id of ids) {
      if (used.has(id)) { continue; }
      // Las de ramas se montan como `branches.${sc}` con el nombre de la acción
      const [scope, act] = id.split('.');
      assert.ok(scope === 'branches' && new RegExp(`['"]${act}['"]`).test(MAIN), `la acción ${id} no está en ningún menú`);
    }
  });
});

// ---------------------------------------------------------------------------
// ignoreEscape (.gitignore / .git/info/exclude), con git check-ignore como oráculo
// ---------------------------------------------------------------------------

describe('ignoreEscape', () => {
  const { ignoreEscape } = sandbox(MAIN, ['ignoreEscape']);

  /** Para cada ruta, ¿la ignora git con estos patrones? */
  function ignored(patterns: string[], paths: string[]): boolean[] {
    const repo = tmpDir('jbgit-ign-');
    try {
      spawnSync('git', ['init', '-q'], { cwd: repo, env: GIT_ENV });
      writeFileSync(path.join(repo, '.gitignore'), patterns.join('\n') + '\n');
      const r = spawnSync('git', ['check-ignore', '--no-index', '--stdin', '-z', '-v', '-n'], { cwd: repo, env: GIT_ENV, input: paths.join('\0') + '\0', encoding: 'utf8' });
      const f = r.stdout.split('\0');
      const res: boolean[] = [];
      for (let i = 0; i + 3 < f.length; i += 4) { res.push(f[0 + i] !== ''); }
      assert.equal(res.length, paths.length, r.stderr);
      return res;
    } finally { rm(repo); }
  }

  const NAMES = ['a*b.txt', 'q?.txt', '[ab].txt', '!important.txt', '#hash.txt', 'dir/#x', 'dir/!y', 'x]y', 'a**b', 'sp ace.txt',
    'trail ', 'two  ', 'normal.txt', 'src/main/App.java',
    // En Windows git trata «\» de la ruta como separador: la barra invertida solo se prueba fuera
    ...(process.platform === 'win32' ? [] : ['back\\slash'])];

  test('cada archivo queda ignorado por su propio patrón anclado', () => {
    const res = ignored(NAMES.map(p => '/' + ignoreEscape(p)), NAMES);
    NAMES.forEach((p, i) => assert.ok(res[i], `${JSON.stringify(p)} → ${JSON.stringify('/' + ignoreEscape(p))}`));
  });

  test('el patrón no ignora otras rutas (comodines escapados, anclado en la raíz)', () => {
    const decoys = ['aXb.txt', 'qZ.txt', 'a.txt', 'b.txt', 'important.txt', 'trail', 'two', 'two ', 'sub/normal.txt', 'aXXb', 'xy', 'dir/x', 'dir/y'];
    const res = ignored(NAMES.map(p => '/' + ignoreEscape(p)), decoys);
    decoys.forEach((p, i) => assert.ok(!res[i], `${JSON.stringify(p)} no debería quedar ignorado`));
  });

  test('carpetas: /carpeta/ ignora lo de dentro', () => {
    const res = ignored(['/' + ignoreEscape('my [dir]') + '/'], ['my [dir]/a.txt', 'my d/a.txt', 'other/my [dir]/a.txt']);
    assert.deepEqual(res, [true, false, false]);
  });
});

// ---------------------------------------------------------------------------
// fileTreeRows (Group By de Local Changes y Stash)
// ---------------------------------------------------------------------------

describe('fileTreeRows', () => {
  const ICON = { repo: '[R]', folder: '[F]', chevron: '>' };
  const repos = ['backend', 'frontend'];
  const ui = { expanded: new Set<string>() };
  const folderIcon = (name: string, open: boolean) => `[F:${name}:${open}]`;   // el icono del tema o el de siempre
  const sb = sandbox(MAIN, ['esc', 'twisty', 'fileTreeRows'], { ICON, folderIcon, ui, repoName: (i: number) => repos[i] ?? '' });
  const fileRow = (f: { path: string }, depth: number, showDir: boolean) => `<FILE ${f.path} ${depth} ${showDir}>`;
  /** Filas como texto: carpetas «D label (n files) pad» y archivos «F ruta depth showDir». */
  function render(files: { path: string; repo: number }[], groupBy: { directory: boolean; repository: boolean }, multi = false) {
    const folders = new Map<string, unknown[]>();
    const html: string = sb.fileTreeRows(files, 0, 'p:', groupBy, fileRow, folders, multi);
    const rows = [...html.matchAll(/data-fold="([^"]*)" data-pad="(\d+)">.*?<span class="label">([^<]*)<\/span><span class="hint">([^<]*)<\/span>|<FILE ([^ ]+) (\d+) (\w+)>/g)]
      .map(m => (m[1] !== undefined ? `D ${m[3]} (${m[4]}) ${m[2]}` : `F ${m[5]} ${m[6]} ${m[7]}`));
    return { rows, folders };
  }
  const F = (p: string, repo = 0) => ({ path: p, repo });

  test('Directory: junta cadenas de carpetas con una sola subcarpeta (src/main/java)', () => {
    const { rows, folders } = render([F('src/main/java/B.java'), F('src/main/java/A.java'), F('README.md')], { directory: true, repository: false });
    assert.deepEqual(rows, ['D src/main/java (2 files) 6', 'F src/main/java/A.java 1 false', 'F src/main/java/B.java 1 false', 'F README.md 0 false']);
    assert.equal(folders.get('p:dir:src/main/java')!.length, 2);
  });

  test('las carpetas llevan el icono del tema, abierto o cerrado según estén; el repo, el suyo de siempre', () => {
    const files = [F('src/main/java/A.java'), F('docs/x.md')];
    const html = (g: { directory: boolean; repository: boolean }) => sb.fileTreeRows(files, 0, 'p:', g, fileRow, new Map(), false) as string;
    const open = html({ directory: true, repository: false });
    assert.match(open, /<span class="ico-folder">\[F:src\/main\/java:true\]<\/span>/, 'la cadena compactada, con su nombre entero');
    assert.match(open, /<span class="ico-folder">\[F:docs:true\]<\/span>/);
    ui.expanded.add('closed:p:dir:docs');
    assert.match(html({ directory: true, repository: false }), /\[F:docs:false\]/, 'plegada: el icono de cerrada');
    ui.expanded.delete('closed:p:dir:docs');
    assert.match(html({ directory: true, repository: true }), /<span class="ico-folder">\[R\]<\/span>/, 'el nodo del repo conserva su icono');
  });

  test('Directory: una carpeta con archivos propios no se junta con su subcarpeta', () => {
    const { rows } = render([F('src/a.ts'), F('src/lib/b.ts'), F('src/lib/c.ts')], { directory: true, repository: false });
    assert.deepEqual(rows, ['D src (3 files) 6', 'D lib (2 files) 20', 'F src/lib/b.ts 2 false', 'F src/lib/c.ts 2 false', 'F src/a.ts 1 false']);
  });

  test('sin Directory: lista plana ordenada, con la carpeta (showDir)', () => {
    const { rows } = render([F('z/b.txt'), F('a.txt'), F('m/n/c.txt')], { directory: false, repository: false });
    assert.deepEqual(rows, ['F a.txt 0 true', 'F m/n/c.txt 0 true', 'F z/b.txt 0 true']);
  });

  test('Repository: un nodo por repo con sus archivos (claves separadas por repo)', () => {
    const { rows, folders } = render([F('src/x.ts', 1), F('src/y.ts', 0)], { directory: true, repository: true }, true);
    assert.deepEqual(rows, ['D backend (1 file) 6', 'D src (1 file) 20', 'F src/y.ts 2 false', 'D frontend (1 file) 6', 'D src (1 file) 20', 'F src/x.ts 2 false']);
    assert.ok(folders.has('p:r0:dir:src') && folders.has('p:r1:dir:src'));
  });

  test('las carpetas plegadas no muestran su contenido', () => {
    const closed = sandbox(MAIN, ['esc', 'twisty', 'fileTreeRows'], { ICON, folderIcon, ui: { expanded: new Set(['closed:p:dir:src']) }, repoName: () => '' });
    const html: string = closed.fileTreeRows([F('src/a.ts')], 0, 'p:', { directory: true, repository: false }, fileRow, new Map(), false);
    assert.ok(!html.includes('<FILE'));
  });

  // Decidido: con Repository activo sale el nodo del repo aunque solo haya uno (como JetBrains)
  test('Repository con un solo repo también añade el nodo del repo', () => {
    const { rows } = render([F('a.txt')], { directory: true, repository: true }, false);
    assert.equal(rows.length, 2);
    assert.match(rows[0], /^D .*\(1 file\)/);
    assert.match(rows[1], /^F a\.txt /);
  });
});

// ---------------------------------------------------------------------------
// Constantes: MERGE_OPTS, LOGVIEW_DEFAULTS, GROUPBY_DEFAULTS
// ---------------------------------------------------------------------------

describe('constantes del webview', () => {
  const sb = sandbox(MAIN, ['MERGE_OPTS', 'LOGVIEW_DEFAULTS', 'GROUPBY_DEFAULTS']);

  test('MERGE_OPTS: incompatibilidades simétricas y entre opciones que existen', () => {
    const opts: [string, string, string[]][] = sb.MERGE_OPTS;
    const names = new Set(opts.map(o => o[0]));
    for (const [o, , inc] of opts) {
      for (const x of inc) {
        assert.ok(names.has(x), `${o}: incompatible con ${x}, que no existe`);
        assert.ok(opts.find(p => p[0] === x)![2].includes(o), `${o} ↔ ${x} no es simétrica`);
      }
      assert.ok(!inc.includes(o), `${o} incompatible consigo misma`);
    }
  });

  test('MERGE_OPTS: las mismas opciones que acepta mergeArgs (core.ts), más -m', () => {
    const names = sb.MERGE_OPTS.map((o: string[]) => o[0]).filter((o: string) => o !== '-m').sort();
    assert.deepEqual(names, [...MERGE_OPTIONS].sort());
  });

  test('LOGVIEW_DEFAULTS: booleanos; todas las columnas y paneles visibles, Compact desactivado', () => {
    const d = sb.LOGVIEW_DEFAULTS;
    for (const v of Object.values(d)) { assert.equal(typeof v, 'boolean'); }
    for (const k of ['details', 'subject', 'author', 'date', 'hash', 'tags']) { assert.equal(d[k], true, k); }
    assert.equal(d.compact, false);
    // First Parent y Long Edges no van aquí (van a la extensión con logOption)
    assert.ok(!('firstParent' in d) && !('longEdges' in d));
  });

  test('GROUPBY_DEFAULTS: por defecto, Directory y Repository (CLAUDE.md)', () => {
    assert.deepEqual(sb.GROUPBY_DEFAULTS, { directory: true, repository: true });
  });

  test('PALETTE (main.js) tiene PALETTE_SIZE (graph.ts) colores #rrggbb', () => {
    const { PALETTE } = sandbox(MAIN, ['PALETTE']);
    const size = Number(/const PALETTE_SIZE = (\d+);/.exec(read('src/graph.ts'))![1]);
    assert.equal(PALETTE.length, size);
    for (const c of PALETTE) { assert.match(c, /^#[0-9A-Fa-f]{6}$/); }
  });
});

// ---------------------------------------------------------------------------
// merge.js: estado de los bloques del visor de conflictos
// ---------------------------------------------------------------------------

describe('merge.js (visor de conflictos)', () => {
  const el = () => ({ textContent: '', classList: { toggle() { /* nada */ } }, disabled: false });
  const make = () => sandbox(MERGE, ['init', 'isConflict', 'resolved', 'conflictIndexes', 'apply', 'ignore', 'acceptAll', 'resultText'],
    { $: el, render: () => undefined, reveal: () => undefined },
    "let segs = []; let eol = true; let labels = { ours: '', theirs: '' };", ['segs', 'eol']);
  const SEGS = [
    { kind: 'common', lines: ['c1'] },
    { kind: 'ours', base: ['b'], ours: ['O'], theirs: ['b'] },
    { kind: 'theirs', base: ['b2'], ours: ['b2'], theirs: ['T'] },
    { kind: 'same', base: ['b3'], ours: ['S'], theirs: ['S'] },
    { kind: 'conflict', base: ['base'], ours: ['mine'], theirs: ['yours'] },
    { kind: 'common', lines: ['c2'] },
  ];
  const start = (segments = SEGS, eol = true) => { const m = make(); m.init({ path: 'f', ours: 'main', theirs: 'feat', segments, eol }); return m; };

  test('init: los cambios sin conflicto se aplican solos y el conflicto empieza con la base', () => {
    const m = start();
    assert.equal(m.resultText(), 'c1\nO\nT\nS\nbase\nc2\n');
    assert.deepEqual(m.conflictIndexes(), [4]);
  });

  test('» aplica Yours; « después lo añade debajo (orden de los clics)', () => {
    const m = start();
    m.apply(4, 'left');
    assert.equal(m.resultText(), 'c1\nO\nT\nS\nmine\nc2\n');
    assert.deepEqual(m.conflictIndexes(), [4], 'sigue pendiente el otro lado');
    m.apply(4, 'right');
    assert.equal(m.resultText(), 'c1\nO\nT\nS\nmine\nyours\nc2\n');
    assert.deepEqual(m.conflictIndexes(), []);
    const m2 = start();
    m2.apply(4, 'right');
    m2.apply(4, 'left');
    assert.equal(m2.resultText(), 'c1\nO\nT\nS\nyours\nmine\nc2\n');
  });

  test('× en un lado y » en el otro: solo ese lado', () => {
    const m = start();
    m.ignore(4, 'left');
    m.apply(4, 'right');
    assert.equal(m.resultText(), 'c1\nO\nT\nS\nyours\nc2\n');
    assert.deepEqual(m.conflictIndexes(), []);
  });

  test('× en los dos lados: queda la base y cuenta como resuelto', () => {
    const m = start();
    m.ignore(4, 'left');
    m.ignore(4, 'right');
    assert.equal(m.resultText(), 'c1\nO\nT\nS\nbase\nc2\n');
    assert.deepEqual(m.conflictIndexes(), []);
  });

  test('× en un cambio sin conflicto lo deshace', () => {
    const m = start();
    m.ignore(1, 'left');
    m.ignore(2, 'right');
    assert.equal(m.resultText(), 'c1\nb\nb2\nS\nbase\nc2\n');
  });

  test('Accept Yours / Accept Theirs: solo los conflictos pendientes', () => {
    const segs = [...SEGS, { kind: 'conflict', base: ['B2'], ours: ['m2'], theirs: ['y2'] }];
    const m = start(segs);
    m.apply(6, 'right');
    m.ignore(6, 'left');   // el segundo ya está resuelto con Theirs
    m.acceptAll('left');
    assert.equal(m.resultText(), 'c1\nO\nT\nS\nmine\nc2\ny2\n');
    assert.deepEqual(m.conflictIndexes(), []);
  });

  test('resultText: sin salto final con eol = false; archivo vacío → cadena vacía', () => {
    assert.equal(start(SEGS, false).resultText(), 'c1\nO\nT\nS\nbase\nc2');
    assert.equal(start([{ kind: 'ours', base: ['x'], ours: [], theirs: ['x'] }]).resultText(), '');
  });

  test('con diff3 de git real: Accept Yours / Theirs da lo mismo que git merge-file --ours / --theirs', () => {
    const r = rng(5);
    const write = (name: string, ls: string[]) => { const p = path.join(tmp, name); writeFileSync(p, ls.length ? ls.join('\n') + '\n' : ''); return p; };
    for (let i = 0; i < 40; i++) {
      const base = Array.from({ length: Math.floor(r() * 15) }, (_, k) => (r() < 0.3 ? 'x' : `l${k}`));
      const mut = (tag: string) => base.flatMap(l => { const x = r(); return x < 0.15 ? [] : x < 0.3 ? [`${tag}${Math.floor(r() * 3)}`] : x < 0.38 ? [l, `${tag}+`] : [l]; });
      const ours = mut('o'), theirs = mut('t');
      const pb = write('mb', base), po = write('mo', ours), pt = write('mt', theirs);
      const d = (a: string, b: string) => git(['diff', '--no-index', '--no-color', '-U0', '--no-indent-heuristic', '--', a, b]).stdout;
      const segs = diff3(base, ours, theirs, parseHunks(d(pb, po), 'o'), parseHunks(d(pb, pt), 't'));
      for (const side of ['left', 'right']) {
        const m = make();
        m.init({ path: 'f', ours: '', theirs: '', segments: JSON.parse(JSON.stringify(segs)), eol: true });
        m.acceptAll(side);
        const want = git(['merge-file', '-p', side === 'left' ? '--ours' : '--theirs', po, pb, pt]).stdout;
        assert.equal(m.resultText(), want, `caso ${i} ${side}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Reglas de CLAUDE.md sobre el código del webview
// ---------------------------------------------------------------------------

/** Quita los comentarios (// y /* *\/) de forma aproximada, sin tocar las cadenas. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(l => l.replace(/(^|[^:'"`\\])\/\/.*$/, '$1')).join('\n');
}
const SCRIPTS: [string, string][] = [['main.js', MAIN], ['compare.js', COMPARE], ['merge.js', MERGE], ['dialog.js', DIALOG]];

describe('newerUiState (estado de la interfaz al cargar el Log)', () => {
  const { newerUiState } = sandbox(MAIN, ['newerUiState']);
  test('gana el más reciente, sea el del webview o el de la extensión', () => {
    assert.deepEqual(newerUiState({ tab: 'log', savedAt: 2 }, { tab: 'stash', savedAt: 1 }), { tab: 'log', savedAt: 2 });
    assert.deepEqual(newerUiState({ tab: 'log', savedAt: 1 }, { tab: 'stash', savedAt: 2 }), { tab: 'stash', savedAt: 2 });
  });
  test('sin fecha (guardado antes de savedAt) cuenta como el más antiguo', () => {
    assert.deepEqual(newerUiState({ tab: 'log' }, { tab: 'stash', savedAt: 1 }), { tab: 'stash', savedAt: 1 });
    assert.deepEqual(newerUiState({ tab: 'log' }, null), { tab: 'log' });
  });
  test('sin ninguno, vacío', () => {
    assert.deepEqual(newerUiState(undefined, null), {});
    assert.deepEqual(newerUiState(undefined, { tab: 'stash' }), { tab: 'stash' });
  });
});

describe('filtro Paths: menú de selección múltiple', () => {
  const REPOS = [{ name: 'taskly', rel: 'taskly', root: '/w/taskly' }, { name: 'api', rel: 'api', root: '/w/api' }, { name: 'tools', rel: 'tools', root: '/w/tools' }];
  const FILE = '/w/taskly/src/task.js';

  /** Una página con el filtro Paths aplicado (`applied`): el código real de main.js con el DOM y el estado de fuera simulados. */
  function page(applied = { roots: ['/w/taskly'], paths: [FILE] }) {
    const sent: any[] = [], picks: any[] = [];
    const data = { repos: REPOS, logFilterSeq: 0 };
    const pre = 'let filterChanging = false, pathsPending = null, pathsTimer = 0, pathsSeq = 0, logFilterSeq = 0;';
    const stubs = {
      vscode: { postMessage: (m: unknown) => sent.push(m) }, data, ICON: { check: '✓' },
      logFilters: () => applied, pathLabel: (p: string) => p.split('/').pop(),
      pickLogFilter: (key: string) => picks.push({ key, sentBefore: sent.length }),
    };
    const s = sandbox(MAIN, ['sendLogFilter', 'flushPaths', 'dropPaths', 'clean', 'toggleMultiItem', 'pathsFilterMenu'], stubs, pre, ['pathsPending', 'pathsTimer']);
    /** Abre el menú: sus filas marcables (repos y rutas) con un <div> falso cada una. */
    const open = () => {
      const items = s.pathsFilterMenu();
      const rows = items.filter((it: any) => it.multi).map((it: any) => {
        const check = { innerHTML: it.checked ? '✓' : '' };
        return { it, mi: { attrs: {} as Record<string, string>, check, setAttribute(k: string, v: string) { this.attrs[k] = v; }, querySelector: () => check } };
      });
      const click = (i: number, e: object = {}) => s.toggleMultiItem(rows[i].it, i, rows, e);
      return { items, rows, click, checked: () => rows.map((r: any) => r.it.checked) };
    };
    return { ...s, sent, picks, open };
  }
  const lastFilter = (p: any) => p.sent.map((m: any) => m.value);

  test('repos y rutas forman un solo grupo marcable, con lo aplicado ya marcado', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const m = page().open();
    assert.equal(m.rows.length, 4);
    assert.equal(new Set(m.rows.map((r: any) => r.it.multi)).size, 1);
    assert.deepEqual(m.checked(), [true, false, false, true]);
  });

  test('un clic marca sin cerrar el menú y manda un solo filtro tras 250 ms', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const p = page(); const m = p.open();
    m.click(1);
    assert.deepEqual(m.checked(), [true, true, false, true]);
    assert.equal(p.sent.length, 0, 'no manda al instante');
    mock.timers.tick(249);
    assert.equal(p.sent.length, 0);
    mock.timers.tick(1);
    assert.equal(p.sent.length, 1);
    assert.deepEqual(p.sent[0], { type: 'logFilter', key: 'paths', value: { roots: ['/w/taskly', '/w/api'], paths: [FILE] }, seq: 1 });
  });

  test('varios clics seguidos se juntan en un único filtro, con el estado final', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const p = page(); const m = p.open();
    m.click(1); mock.timers.tick(100); m.click(2); mock.timers.tick(100); m.click(0);   // marca api, marca tools, desmarca taskly
    mock.timers.tick(250);
    assert.equal(p.sent.length, 1);
    assert.deepEqual(lastFilter(p), [{ roots: ['/w/api', '/w/tools'], paths: [FILE] }]);
  });

  test('Ctrl+clic y Cmd+clic dejan marcado solo ese (también quitan las rutas)', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    for (const key of ['ctrlKey', 'metaKey']) {
      const p = page(); const m = p.open();
      m.click(2, { [key]: true });
      assert.deepEqual(m.checked(), [false, false, true, false], key);
      mock.timers.tick(250);
      assert.deepEqual(lastFilter(p), [{ roots: ['/w/tools'], paths: [] }], key);
    }
  });

  test('desmarcar todo manda el filtro vacío', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const p = page(); const m = p.open();
    m.click(0); m.click(3);
    mock.timers.tick(250);
    assert.deepEqual(lastFilter(p), [{ roots: [], paths: [] }]);
  });

  test('un clic solo actualiza su fila; Ctrl+clic actualiza todas las del grupo', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const m = page().open();
    m.click(1);
    assert.deepEqual(m.rows.map((r: any) => r.mi.attrs['aria-checked']), [undefined, 'true', undefined, undefined]);
    assert.equal(m.rows[1].mi.check.innerHTML, '✓');
    const m2 = page().open();
    m2.click(1, { ctrlKey: true });
    assert.deepEqual(m2.rows.map((r: any) => r.mi.attrs['aria-checked']), ['false', 'true', 'false', 'false']);
    assert.deepEqual(m2.rows.map((r: any) => r.mi.check.innerHTML), ['', '✓', '', '']);
  });

  test('reabrir el menú antes de que se aplique muestra lo pendiente, no el estado viejo', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const p = page(); const m = p.open();
    m.click(2);                                   // marca tools; aún no se ha mandado
    assert.deepEqual(p.open().checked(), [true, false, true, true]);
  });

  test('«Select Files or Folders…» manda antes lo pendiente y no deja un envío duplicado', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const p = page(); const m = p.open();
    m.click(1);
    m.items.find((it: any) => it.label?.startsWith('Select Files')).act();
    assert.equal(p.sent.length, 1);
    assert.deepEqual(p.picks, [{ key: 'paths', sentBefore: 1 }], 'el filtro pendiente sale antes de abrir el selector');
    mock.timers.tick(500);
    assert.equal(p.sent.length, 1);
  });

  test('dropPaths (Clear, doble clic en una rama) cancela lo pendiente', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const p = page(); const m = p.open();
    m.click(2);
    p.dropPaths();
    mock.timers.tick(500);
    assert.equal(p.sent.length, 0);
    assert.equal(p.get_pathsPending(), null);
    assert.equal(p.get_pathsTimer(), 0);
  });

  test('cada filtro lleva un número, uno más que el anterior', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const p = page(); const m = p.open();
    m.click(1); mock.timers.tick(250);
    m.click(2); mock.timers.tick(250);
    assert.deepEqual(p.sent.map((s: any) => s.seq), [1, 2]);
  });
});

describe('varias ramas o tags seleccionados: acción Delete', () => {
  const { multiBranchActions } = sandbox(MAIN, ['refPayload', 'multiBranchActions'], { isFavorite: () => false });
  const tag = (name: string) => ({ type: 'tag', name, full: `refs/tags/${name}`, repos: [0] });
  const local = (name: string, extra: object = {}) => ({ type: 'local', name, full: `refs/heads/${name}`, repos: [0], ...extra });
  const remote = (name: string, extra: object = {}) => ({ type: 'remote', name, full: `refs/remotes/${name}`, repos: [0], ...extra });
  const del = (sels: object[]) => multiBranchActions(sels).delete;

  test('solo tags: se pueden borrar todos (antes quedaba desactivado por «rama actual o protegida»)', () => {
    const d = del([tag('v1'), tag('v2'), tag('v3')]);
    assert.equal(d.on, true);
    assert.equal(d.title, 'Delete 3 Tags');
    assert.deepEqual(d.msg.refs.map((r: any) => r.full), ['refs/tags/v1', 'refs/tags/v2', 'refs/tags/v3']);
    assert.deepEqual(d.msg.refs.map((r: any) => r.type), ['tag', 'tag', 'tag']);
    assert.equal(d.msg.action, 'delete');
  });

  test('tags y ramas: se borran los dos, y el título lo dice', () => {
    const d = del([tag('v1'), tag('v2'), local('feature/x')]);
    assert.equal(d.title, 'Delete 3 Branches and Tags');
    assert.deepEqual(d.msg.refs.map((r: any) => r.type), ['local', 'tag', 'tag']);
  });

  test('la rama actual y las protegidas se saltan, pero los tags no', () => {
    const d = del([local('main', { current: true }), remote('origin/main', { protected: true }), tag('v1'), local('old')]);
    assert.equal(d.on, true);
    assert.equal(d.title, 'Delete 2 Branches and Tags (current and protected branches skipped)');
    assert.deepEqual(d.msg.refs.map((r: any) => r.name).sort(), ['old', 'v1']);
  });

  test('un solo elemento borrable: lo nombra', () => {
    assert.equal(del([tag('v1'), local('main', { current: true })]).title, "Delete 'v1' (current and protected branches skipped)");
  });

  test('solo la rama actual y protegidas: sigue desactivado, con su explicación', () => {
    const d = del([local('main', { current: true }), remote('origin/main', { protected: true })]);
    assert.equal(d.on, false);
    assert.equal(d.title, 'Delete (current and protected branches cannot be deleted)');
  });

  test('solo ramas: como antes', () => {
    assert.equal(del([local('a'), local('b')]).title, 'Delete 2 Branches');
    assert.equal(del([local('a'), local('b'), local('main', { current: true })]).title, 'Delete 2 Branches (current and protected branches skipped)');
  });

  test('los tags no cuentan para Update, Push ni Favorite (solo ramas)', () => {
    const a = multiBranchActions([tag('v1'), tag('v2')]);
    assert.equal(a.update.on, false);
    assert.equal(a.push.on, false);
    assert.equal(a.favorite.on, false);
  });
});

describe('búsqueda del log: lo cargado y lo que encuentra git en todo el historial', () => {
  const commit = (hash: string, subject: string, author = 'Ana García', email = 'ana@x.es') =>
    ({ hash: `0:${hash}`, sha: hash, subject, author, email });
  const loaded = [commit('abc1234', 'Arreglar login'), commit('def5678', 'Add ÑANDÚ cache', 'Luis Martín', 'luis@y.com')];
  const { matchCommit, visibleCommits } = sandbox(MAIN, ['matchCommit', 'visibleCommits']);

  test('matchCommit: principio del hash, asunto, autor y correo, sin distinguir mayúsculas', () => {
    assert.equal(matchCommit(loaded[0], 'abc12'), true);
    assert.equal(matchCommit(loaded[0], 'arreglar'), true);
    assert.equal(matchCommit(loaded[1], 'ñandú'), true);
    assert.equal(matchCommit(loaded[1], 'martín'), true);
    assert.equal(matchCommit(loaded[1], 'luis@y'), true);
    assert.equal(matchCommit(loaded[0], 'zzz'), false);
  });

  test('matchCommit: el hash solo por el principio, no por el medio', () => {
    assert.equal(matchCommit(loaded[0], 'bc123'), false);
  });

  test('visibleCommits: sin búsqueda, todo lo cargado', () => {
    assert.equal(visibleCommits(loaded, '', null), loaded);
    assert.equal(visibleCommits(loaded, '   ', { q: 'x', commits: [], truncated: false }), loaded);
  });

  test('visibleCommits: sin respuesta de git todavía, lo cargado que coincide', () => {
    assert.deepEqual(visibleCommits(loaded, 'login', null), [loaded[0]]);
    assert.deepEqual(visibleCommits(loaded, 'login', { q: 'otra', commits: [], truncated: false }), [loaded[0]]);
  });

  test('visibleCommits: con la respuesta de git para ese texto, lo que encontró (aunque no estuviera cargado)', () => {
    const old = commit('00aa99', 'Un commit muy antiguo que no estaba cargado');
    const hits = { q: 'antiguo', commits: [old], truncated: false };
    assert.deepEqual(visibleCommits(loaded, 'antiguo', hits), [old]);
    assert.deepEqual(visibleCommits(loaded, '  ANTIGUO ', hits), [old], 'sin importar mayúsculas ni espacios');
  });

  test('visibleCommits: una respuesta con error no vale (se sigue viendo lo cargado)', () => {
    assert.deepEqual(visibleCommits(loaded, 'login', { q: 'login', commits: [], truncated: false, error: 'boom' }), [loaded[0]]);
  });

  /** searchNote y onSearchResults con el estado de la página (pre) y sus dependencias simuladas. */
  function page(search = '') {
    const calls = { applied: 0, selected: [] as string[], centered: [] as string[], posted: [] as any[] };
    const stubs = {
      centerOn: (h: string) => { calls.centered.push(h); },
      applySearch: () => { calls.applied++; },
      listEl: { scrollTop: 7 },
      onSelect: (h: string) => { calls.selected.push(h); },
      vscode: { postMessage: (m: unknown) => calls.posted.push(m) },
    };
    const pre = `const select = h => { selected = h; onSelect(h); };
      let search = ${JSON.stringify(search)}, searchHits = null, searchPending = false, searchSeq = 0, searchTimer = 0, selected = null, view = [], indexByHash = new Map(), searchPick = null, pickPending = false, revealing = null, data = null;`;
    const s = sandbox(MAIN, ['searchNote', 'requestSearch', 'onSearchResults', 'settleSearchSelection', 'selectPickOrFirst', 'setSearchPick', 'acceptSearchSelection'], stubs, pre,
      ['searchPick', 'pickPending', 'revealing', 'data', 'search', 'searchHits', 'searchPending', 'searchSeq', 'selected', 'view', 'indexByHash']);
    return { ...s, calls, listEl: stubs.listEl };
  }

  test('searchNote: nada sin búsqueda; «Searching…» mientras git no contesta', () => {
    assert.equal(page('').searchNote(), '');
    const p = page('login');
    assert.equal(p.searchNote(), '');
    p.set_searchPending(true);
    assert.equal(p.searchNote(), 'Searching the whole history…');
  });

  test('searchNote: aviso si hay más resultados de los que se enseñan, y el error si falló', () => {
    const p = page('login');
    p.set_searchHits({ q: 'login', commits: new Array(5000), truncated: true });
    assert.match(p.searchNote(), /Showing the first 5000 matches/);
    p.set_searchHits({ q: 'login', commits: [], truncated: false, error: 'boom' });
    assert.match(p.searchNote(), /failed: boom/);
    p.set_searchHits({ q: 'login', commits: [], truncated: false });
    assert.equal(p.searchNote(), '');
  });

  test('requestSearch: pide a git tras 250 ms, y varias teclas seguidas piden una sola vez', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const p = page('lo');
    p.requestSearch(); mock.timers.tick(100);
    p.set_search('log'); p.requestSearch(); mock.timers.tick(100);
    p.set_search('login'); p.requestSearch();
    assert.equal(p.calls.posted.length, 0);
    assert.equal(p.get_searchPending(), true);
    mock.timers.tick(250);
    assert.deepEqual(p.calls.posted, [{ type: 'searchLog', q: 'login', seq: 1 }]);
    p.requestSearch(0); mock.timers.tick(0);
    assert.equal(p.calls.posted[1].seq, 2, 'cada petición lleva un número más');
  });

  test('requestSearch: sin texto no pide nada y borra lo que había', ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const p = page('   ');
    p.set_searchHits({ q: 'x', commits: [], truncated: false });
    p.set_searchPending(true);
    p.requestSearch();
    mock.timers.tick(1000);
    assert.equal(p.calls.posted.length, 0);
    assert.equal(p.get_searchPending(), false);
    assert.equal(p.get_searchHits(), null);
  });

  test('onSearchResults: guarda lo encontrado, repinta y deja de estar «buscando»', () => {
    const p = page('Login');
    p.set_searchSeq(3); p.set_searchPending(true);
    p.onSearchResults({ q: ' login ', seq: 3, commits: [commit('aa11', 'x')], truncated: true });
    assert.deepEqual(p.get_searchHits(), { q: 'login', commits: [commit('aa11', 'x')], truncated: true, error: undefined });
    assert.equal(p.get_searchPending(), false);
    assert.equal(p.calls.applied, 1);
  });

  test('onSearchResults: descarta las respuestas de otra petición o de otro texto', () => {
    const p = page('login');
    p.set_searchSeq(3); p.set_searchPending(true);
    p.onSearchResults({ q: 'login', seq: 2, commits: [commit('aa11', 'x')] });       // petición vieja
    p.onSearchResults({ q: 'otra', seq: 3, commits: [commit('aa11', 'x')] });        // otro texto
    assert.equal(p.get_searchHits(), null);
    assert.equal(p.get_searchPending(), true);
    assert.equal(p.calls.applied, 0);
    const empty = page('');
    empty.set_searchSeq(1);
    empty.onSearchResults({ q: '', seq: 1, commits: [] });                             // ya no hay búsqueda
    assert.equal(empty.calls.applied, 0);
  });

  test('onSearchResults: el commit seleccionado se queda si sigue en la lista; si no, el primero', () => {
    const keep = page('login');
    keep.set_searchSeq(1); keep.set_selected('0:abc'); keep.set_indexByHash(new Map([['0:abc', 0]]));
    keep.onSearchResults({ q: 'login', seq: 1, commits: [] });
    assert.deepEqual(keep.calls.selected, []);
    assert.equal(keep.listEl.scrollTop, 7, 'sin tocar el scroll');

    const first = page('login');
    first.set_searchSeq(1); first.set_selected('0:otro'); first.set_view([commit('f1f1', 'primero')]);
    first.onSearchResults({ q: 'login', seq: 1, commits: [] });
    assert.deepEqual(first.calls.selected, ['0:f1f1']);
    assert.equal(first.listEl.scrollTop, 0);
  });

  test('onSearchResults: vuelve al commit elegido si los resultados lo tienen', () => {
    const p = page('abc');
    p.set_searchSeq(1); p.set_searchPick({ hash: '0:abc', q: 'abcd' }); p.set_selected('0:otro');
    p.set_indexByHash(new Map([['0:otro', 0], ['0:abc', 1]]));
    p.onSearchResults({ q: 'abc', seq: 1, commits: [] });
    assert.deepEqual(p.calls.selected, ['0:abc']);
  });

  test('borrar la búsqueda: el commit elegido, si está cargado, queda seleccionado y centrado', () => {
    const p = page('');
    p.set_searchPick({ hash: '0:abc', q: 'abc' }); p.set_selected('0:abc'); p.set_data({ hasMore: true });
    p.set_indexByHash(new Map([['0:abc', 40]]));
    p.settleSearchSelection();
    assert.deepEqual(p.calls.centered, ['0:abc']);
    assert.deepEqual(p.calls.posted, []);
    assert.equal(p.get_searchPick(), null, 'sin búsqueda ya no hay nada que recordar');
  });

  test('borrar la búsqueda: si el commit elegido no está cargado, se pide el log hasta él', () => {
    const p = page('');
    p.set_searchPick({ hash: '0:abc', q: 'abc' }); p.set_selected('0:otro'); p.set_data({ hasMore: true });
    p.set_view([commit('f1f1', 'primero')]); p.set_indexByHash(new Map([['0:f1f1', 0]]));
    p.settleSearchSelection();
    assert.deepEqual(p.calls.posted, [{ type: 'revealCommit', hash: '0:abc' }]);
    assert.equal(p.get_revealing(), '0:abc');
    assert.deepEqual(p.calls.selected, ['0:abc'], 'no salta al primero');
  });

  test('Enter antes de que conteste git: se elige el resultado cuando llega', () => {
    const p = page('abcd1234');
    p.set_searchSeq(1); p.set_searchPending(true); p.set_selected('0:head');
    p.acceptSearchSelection();
    assert.equal(p.get_searchPick(), null);
    p.set_view([commit('abcd1234', 'viejo')]); p.set_indexByHash(new Map([['0:abcd1234', 0]]));
    p.onSearchResults({ q: 'abcd1234', seq: 1, commits: [] });
    assert.equal(p.get_searchPick()?.hash, '0:abcd1234');
    assert.equal(p.get_pickPending(), false);
  });

  test('sin Enter, el resultado que se selecciona solo no cuenta como elegido', () => {
    const p = page('abcd1234');
    p.set_searchSeq(1); p.set_view([commit('abcd1234', 'viejo')]); p.set_indexByHash(new Map([['0:abcd1234', 0]]));
    p.onSearchResults({ q: 'abcd1234', seq: 1, commits: [] });
    assert.equal(p.get_searchPick(), null);
  });

  test('lo elegido se olvida al buscar otra cosa, pero no al acortar el texto', () => {
    const p = page('abc');
    p.set_searchPick({ hash: '0:x', q: 'abcd' });
    p.settleSearchSelection();
    assert.equal(p.get_searchPick()?.hash, '0:x', 'más corto');
    p.set_searchSeq(1); p.onSearchResults({ q: 'abc', seq: 1, commits: [] });
    assert.equal(p.get_searchPick()?.hash, '0:x', 'aunque no salga en los resultados');
    p.set_search('f00d'); p.settleSearchSelection();
    assert.equal(p.get_searchPick(), null, 'otro texto');
  });

  test('al ampliar el texto, lo elegido se olvida solo si ya no sale en los resultados', () => {
    for (const still of [true, false]) {
      const p = page('fix login');
      p.set_searchPick({ hash: '0:x', q: 'fix' }); p.set_searchSeq(1);
      p.settleSearchSelection();
      assert.equal(p.get_searchPick()?.hash, '0:x', 'mientras no contesta git, se guarda');
      p.set_view([commit('y', 'y')]); p.set_indexByHash(new Map([['0:y', 0], ...(still ? [['0:x', 1] as [string, number]] : [])]));
      p.onSearchResults({ q: 'fix login', seq: 1, commits: [] });
      assert.equal(p.get_searchPick()?.hash, still ? '0:x' : undefined);
    }
  });

  test('borrar la búsqueda sin haber elegido nada: el primero, sin cargar más log', () => {
    const p = page('');
    p.set_selected('0:abc'); p.set_data({ hasMore: true });
    p.set_view([commit('f1f1', 'primero')]); p.set_indexByHash(new Map([['0:f1f1', 0]]));
    p.settleSearchSelection();
    assert.deepEqual(p.calls.posted, []);
    assert.deepEqual(p.calls.selected, ['0:f1f1']);
  });
});

describe('ir en el log al commit de una rama (goToTip)', () => {
  const main = 'refs/heads/main';
  function page(loaded: string[], search = '', hits = loaded) {
    const calls = { went: [] as string[], posted: [] as any[], cleared: 0, focused: 0, keepFocus: [] as boolean[] };
    const stubs = {
      gotoCommit: (h: string, o: any) => { calls.went.push(h); calls.keepFocus.push(o.keepFocus); },
      clearSearch: () => { calls.cleared++; },
      vscode: { postMessage: (m: unknown) => calls.posted.push(m) },
      listEl: { focus() { calls.focused++; } },
    };
    const pre = `let search = ${JSON.stringify(search)}, revealing = null, selected = null, filterChanging = false, missedTip = null;
      const indexByHash = new Map(${JSON.stringify(hits)}.map((h, i) => [h, i]));
      const data = { commits: ${JSON.stringify(loaded.map(hash => ({ hash })))}, repos: [{ included: true, head: { hash: '0:hh', branch: '' } }, { included: true, head: { hash: '1:bb', branch: 'main' } }],
        tree: [{ key: '${main}', full: '${main}', name: 'main', repos: [0, 1] }, { key: '0|refs/tags/v1', full: 'refs/tags/v1', name: 'v1', repos: [0] }],
        refs: [{ full: '${main}', repo: 0, hash: '0:aa', time: 10 }, { full: '${main}', repo: 1, hash: '1:bb', time: 20 }, { full: 'refs/tags/v1', repo: 0, hash: '0:tt' }, { full: 'refs/tags/v1', repo: 1, hash: '1:tt' }] };`;
    return { ...sandbox(MAIN, ['detachedRepos', 'tipsOf', 'goToTip'], stubs, pre, ['search', 'revealing', 'selected', 'filterChanging', 'missedTip']), calls };
  }

  test('commits de cada fila: solo los de sus repos, del más reciente al más antiguo, y HEAD el separado', () => {
    const p = page([]);
    assert.deepEqual(p.tipsOf(main), ['1:bb', '0:aa'], 'por fecha, estén o no cargados');
    assert.deepEqual(p.tipsOf('0|refs/tags/v1'), ['0:tt']);
    assert.deepEqual(p.tipsOf('HEAD'), ['0:hh']);
    assert.deepEqual(p.tipsOf('local/feature'), []);
  });

  test('en varios repos: primero el más reciente y, al repetir, el siguiente', () => {
    const p = page(['1:bb', '0:aa']);
    p.goToTip(main); p.set_selected('1:bb');
    p.goToTip(main); p.set_selected('0:aa');
    p.goToTip(main);
    assert.deepEqual(p.calls.went, ['1:bb', '0:aa', '1:bb']);
    assert.deepEqual(p.calls.posted, []);
  });

  test('si a uno no se pudo llegar, al repetir pasa al del siguiente repo y luego vuelve a él', () => {
    const p = page(['0:aa']);
    p.goToTip(main);
    assert.equal(p.get_revealing(), '1:bb');
    p.set_revealing(null); p.set_missedTip('1:bb');   // lo que hace onData si el log llega sin él
    p.goToTip(main); p.set_selected('0:aa');
    assert.deepEqual(p.calls.went, ['0:aa']);
    p.goToTip(main);
    assert.deepEqual(p.calls.posted.map((m: any) => m.hash), ['1:bb', '1:bb']);
  });

  test('cargado pero fuera de los resultados: quita la búsqueda y va', () => {
    const p = page(['0:tt'], 'algo', []);
    p.goToTip('0|refs/tags/v1');
    assert.equal(p.calls.cleared, 1);
    assert.deepEqual(p.calls.went, ['0:tt']);
  });

  test('con el atajo, el foco se queda en el árbol (para repetir)', () => {
    const p = page(['1:bb']);
    p.goToTip(main, { shortcut: true });
    assert.deepEqual(p.calls.keepFocus, [true]);
    p.goToTip('0|refs/tags/v1', { shortcut: true });
    assert.equal(p.calls.focused, 0);
    p.goToTip(main);
    assert.deepEqual(p.calls.keepFocus, [true, false]);
  });

  test('con un cambio de filtro en marcha no se fía de la lista: lo pide a la extensión', () => {
    const p = page(['0:tt']);
    p.set_filterChanging(true);
    p.goToTip('0|refs/tags/v1');
    assert.deepEqual(p.calls.went, []);
    assert.equal(p.get_revealing(), '0:tt');
  });

  test('sin cargar: pide el log hasta él y no toca la búsqueda (quizá no se llegue)', () => {
    const p = page(['1:bb'], 'algo');
    p.goToTip('0|refs/tags/v1');
    assert.equal(p.calls.cleared, 0);
    assert.equal(p.get_revealing(), '0:tt');
    assert.deepEqual(p.calls.posted, [{ type: 'revealCommit', hash: '0:tt', name: 'v1' }]);
    assert.deepEqual(p.calls.went, []);
  });
});

describe('iconos del tema de iconos de VS Code en las filas de archivos', () => {
  const ICON = { file: '[file]', folder: '[folder]' };
  const asked: unknown[][] = [];
  const withTheme = (answer: string) => sandbox(MAIN, ['fileIcon', 'folderIcon'], { ICON, jbFileIcons: { html: (...a: unknown[]) => { asked.push(a); return answer; } } });

  test('con icono del tema, ese; sin él (o sin tema), el de siempre', () => {
    const themed = withTheme('<img class="ficon">');
    assert.equal(themed.fileIcon('a.ts'), '<img class="ficon">');
    assert.equal(themed.folderIcon('src', true), '<img class="ficon">');
    const none = withTheme('');
    assert.equal(none.fileIcon('a.ts'), '[file]');
    assert.equal(none.folderIcon('src', false), '[folder]');
  });

  test('al tema se le pregunta por el nombre, si es carpeta y si está abierta', () => {
    asked.length = 0;
    const s = withTheme('x');
    s.fileIcon('src/a.ts'); s.folderIcon('src', true); s.folderIcon('docs', false);
    assert.deepEqual(asked, [['src/a.ts', false], ['src', true, true], ['docs', true, false]]);
  });

  test('la fila de un cambio de Local Changes lleva el icono del archivo, con el nombre y el estado de siempre', () => {
    const fileIcon = (p: string) => `[ICON:${p}]`;
    const s = sandbox(MAIN, ['esc', 'changeRow'], {
      fileIcon, chKey: (c: { path: string }) => c.path, chSel: new Set(), STATUS_NAME: { M: 'Modified' }, stClass: (st: string) => `st-${st}`,
    });
    const row: string = s.changeRow({ path: 'src/Task.java', status: 'M' }, 1, false);
    assert.match(row, /<span class="st-M">\[ICON:src\/Task\.java\]<\/span><span class="label st-M">Task\.java<\/span>/);
  });

  function iconThemePage() {
    const calls = { themes: [] as unknown[], details: 0, changes: [] as unknown[], stash: 0 };
    const s = sandbox(MAIN, ['onIconTheme'], {
      jbFileIcons: { setTheme: (t: unknown) => calls.themes.push(t) },
      renderDetails: () => calls.details++, renderChanges: (f: unknown) => calls.changes.push(f), renderStashFiles: () => calls.stash++,
    }, 'let details = null, changes = null, stashFiles = null;', ['details', 'changes', 'stashFiles']);
    return { ...s, calls };
  }

  test('al llegar el tema se pone, y solo se repinta lo que tiene datos', () => {
    const p = iconThemePage();
    p.onIconTheme({ theme: { id: 't' } });
    assert.deepEqual(p.calls, { themes: [{ id: 't' }], details: 0, changes: [], stash: 0 });
    p.set_details({}); p.set_changes({}); p.set_stashFiles({});
    p.onIconTheme({ theme: { id: 'u' } });
    assert.deepEqual([p.calls.details, p.calls.changes, p.calls.stash], [1, [false], 1]);
  });

  test('un tema null (None) también se pone: vuelven los iconos de siempre', () => {
    const p = iconThemePage();
    p.onIconTheme({ theme: null });
    assert.deepEqual(p.calls.themes, [null]);
  });

  /** Las filas de los detalles de un commit y del stash, con el icono simulado como «[ICON:nombre]». */
  function rows() {
    const stubs = {
      fileIcon: (n: string) => `[FILE:${n}]`, folderIcon: (n: string, open: boolean) => `[DIR:${n}:${open}]`, twisty: (o: boolean) => `<tw ${o}>`,
    };
    return sandbox(MAIN, ['esc', 'detailFolderRow', 'detailFileRow', 'stashFileRow'], stubs, 'let stashFileSel = -1;', ['stashFileSel']);
  }

  test('detalles de un commit: la carpeta lleva el icono según esté abierta, y el archivo el suyo por su nombre', () => {
    const s = rows();
    const dir: string = s.detailFolderRow('f:src/main', 'src/main', 1, false, 1);
    assert.match(dir, /data-fkey="f:src\/main" data-pad="20"><tw false><span class="ico-folder">\[DIR:src\/main:false\]<\/span><span class="label">src\/main<\/span><span class="hint">1 file<\/span>/);
    assert.match(s.detailFolderRow('k', 'x', 0, true, 3), /\[DIR:x:true\].*3 files/);
    const file: string = s.detailFileRow({ status: 'M', path: 'src/main/Task.java' }, 4, 'Task.java', 2);
    assert.match(file, /data-file="4" data-pad="34" title="src\/main\/Task\.java"><span class="twisty"><\/span><span class="st-M">\[FILE:Task\.java\]<\/span><span class="label st-M">Task\.java<\/span><\/div>$/);
    assert.match(s.detailFileRow({ status: 'R', path: 'b.txt', oldPath: 'a.txt' }, 0, 'b.txt', 1), /title="a\.txt → b\.txt".*<span class="hint">renamed<\/span>/);
  });

  test('lista de Compare / Show History: el icono va entre el estado y el nombre, y se aplican las fuentes', () => {
    const applied: unknown[] = [];
    const listEl = { innerHTML: '' };
    const files = [{ status: 'M', path: 'src/Task.java' }, { status: 'A', path: 'README.md' }];
    const s = sandbox(COMPARE, ['esc', 'base', 'dir', 'renderList'], {
      files, selected: 1, listEl, visibleFiles: () => files.map((f, i) => ({ f, i })),
      jbFileIcons: { html: (p: string, folder: boolean) => `[I:${p}:${folder}]`, apply: (el: unknown) => applied.push(el) },
    });
    s.renderList();
    assert.match(listEl.innerHTML, /<span class="st st-M">M<\/span>\[I:src\/Task\.java:false\]<span class="fname">Task\.java<\/span>/);
    assert.match(listEl.innerHTML, /class="fi selected" data-i="1".*<span class="st st-A">A<\/span>\[I:README\.md:false\]<span class="fname">README\.md<\/span>/);
    assert.deepEqual(applied, [listEl]);
  });

  test('lista de Compare: sin tema (html devuelve vacío) la fila queda como antes, sin hueco', () => {
    const listEl = { innerHTML: '' };
    const files = [{ status: 'M', path: 'a.txt' }];
    const s = sandbox(COMPARE, ['esc', 'base', 'dir', 'renderList'], {
      files, selected: -1, listEl, visibleFiles: () => [{ f: files[0], i: 0 }], jbFileIcons: { html: () => '', apply() { /* nada */ } },
    });
    s.renderList();
    assert.match(listEl.innerHTML, /<span class="st st-M">M<\/span><span class="fname">a\.txt<\/span>/);
  });

  test('ventana de Push: el icono del archivo va entre el estado y el nombre', () => {
    const el = { innerHTML: '' };
    const applied: unknown[] = [];
    const push = { sel: { hash: 'h1' }, files: null as unknown };
    const s = sandbox(DIALOG, ['esc', 'onPushFiles'], {
      push, root: { querySelector: () => el },
      jbFileIcons: { html: (p: string) => `[I:${p}]`, apply: (e: unknown) => applied.push(e) },
    });
    s.onPushFiles({ hash: 'h1', files: [{ status: 'M', path: 'src/Task.java' }, { status: 'A', path: 'x.md' }] });
    assert.match(el.innerHTML, /<span class="pd-st st-M">M<\/span>\[I:src\/Task\.java\]<span class="pd-fname">Task\.java<\/span>/);
    assert.match(el.innerHTML, /<span class="pd-st st-A">A<\/span>\[I:x\.md\]<span class="pd-fname">x\.md<\/span>/);
    assert.deepEqual(applied, [el]);
    s.onPushFiles({ hash: 'otro', files: [{ status: 'M', path: 'z' }] });
    assert.ok(!el.innerHTML.includes('[I:z]'), 'la respuesta de otro commit no repinta');
  });

  test('stash: el archivo lleva el icono de su ruta; sin seguimiento (Q) y la carpeta en gris, como antes', () => {
    const s = rows();
    s.set_stashFileSel(7);
    const tracked: string = s.stashFileRow({ i: 7, path: 'src/a.ts', status: 'M' }, 1, true);
    assert.match(tracked, /^<div class="tnode selected" data-sf="7" data-pad="20" title="src\/a\.ts"><span class="twisty"><\/span><span class="st-M">\[FILE:src\/a\.ts\]<\/span><span class="label st-M">a\.ts<\/span><span class="hint">src<\/span><\/div>$/);
    const untracked: string = s.stashFileRow({ i: 2, path: 'nuevo.txt', untracked: true }, 0, false);
    assert.match(untracked, /class="tnode" data-sf="2".*<span class="st-Q">\[FILE:nuevo\.txt\]<\/span>.*<span class="hint">unversioned<\/span>/);
  });
});

describe('reglas de CSP en media/*.js', () => {
  for (const [name, src] of SCRIPTS) {
    const code = stripComments(src);
    test(`${name}: sin atributos style="…" en el HTML generado ni setAttribute('style')`, () => {
      const hits = code.split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => /\sstyle\s*=\s*\\?["'$]|setAttribute\(\s*['"]style['"]/.test(l));
      assert.deepEqual(hits, []);
    });
    test(`${name}: sin manejadores inline (onclick=…) ni <script> en el HTML`, () => {
      const hits = code.split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => /<[a-z][^>]*\son[a-z]+\s*=|<script/i.test(l));
      assert.deepEqual(hits, []);
    });
  }
  test('los HTML de los webview cargan los scripts con nonce y sin script inline', () => {
    for (const f of ['src/extension.ts', 'src/compare.ts', 'src/merge.ts', 'src/dialog.ts']) {
      const s = read(f);
      for (const m of s.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
        assert.match(m[1], /nonce="\$\{nonce\}"/, `${f}: script sin nonce`);
        assert.match(m[1], /src="/, `${f}: script inline`);
        assert.equal(m[2].trim(), '', `${f}: script con contenido inline`);
      }
      assert.ok(!/'unsafe-inline'/.test(s), `${f}: la CSP no debe permitir unsafe-inline`);
    }
  });
});

describe('tipos de mensaje (docs/messages.md ↔ código)', () => {
  const doc = read('docs/messages.md');
  const section = /## Hacia la extensión[^\n]*\n([\s\S]*?)## Hacia el webview[^\n]*\n([\s\S]*)$/.exec(doc);
  const ticks = (s: string) => new Set([...s.matchAll(/`([a-zA-Z]+)`/g)].map(m => m[1]));
  const docToExt = ticks(section?.[1] ?? '');
  const docToWeb = ticks(section?.[2] ?? '');
  const ext = read('src/extension.ts');
  const onMsg = /private async onMessage\(m: any\) \{\n    switch \(m\.type\) \{([\s\S]*?)\n    \}\n  \}/.exec(ext)![1];
  const extHandles = new Set([...onMsg.matchAll(/case '([a-zA-Z]+)':/g)].map(m => m[1]));
  const listener = /window\.addEventListener\('message', ev => \{([\s\S]*?)\n  \}\);/.exec(MAIN)![1];
  const webHandles = new Set([...listener.matchAll(/case '([a-zA-Z]+)':/g)].map(m => m[1]));
  // Lo que manda el webview: postMessage({ type: … }), msg: { type: … }, post('…') y el ternario de los bloques
  const webSends = new Set([
    ...[...MAIN.matchAll(/(?:postMessage\(\{\s*|msg: \{ )type: '([a-zA-Z]+)'/g)].map(m => m[1]),
    ...[...MAIN.matchAll(/[^a-zA-Z.]post\('([a-zA-Z]+)'/g)].map(m => m[1]),
    ...[...MAIN.matchAll(/type: act === '[a-z]+' \? '([a-zA-Z]+)' : '([a-zA-Z]+)'/g)].flatMap(m => [m[1], m[2]]),
  ]);
  // Lo que manda la extensión a la vista: this.post({ type: … }) y dialogInPanel('…')
  const extSends = new Set([
    ...[...ext.matchAll(/this\.post\(\{\s*type: '([a-zA-Z]+)'/g)].map(m => m[1]),
    ...[...read('src/fileIcons.ts').matchAll(/this\.post\(\{\s*type: '([a-zA-Z]+)'/g)].map(m => m[1]),   // los iconos de archivos (FileIconsFeed)
    ...[...ext.matchAll(/dialogInPanel\('([a-zA-Z]+)'/g)].map(m => m[1]),
  ]);
  const minus = (a: Set<string>, b: Set<string>) => [...a].filter(x => !b.has(x)).sort();

  test('docs/messages.md tiene la lista de tipos', () => {
    assert.ok(section, 'no se encontró la lista en docs/messages.md');
    assert.ok(docToExt.size > 20 && docToWeb.size > 5);
  });

  test('todo lo que manda el webview lo atiende la extensión', () => {
    assert.deepEqual(minus(webSends, extHandles), []);
  });

  test('todo lo que manda la extensión lo atiende el webview', () => {
    assert.deepEqual(minus(extSends, webHandles), []);
  });

  test('ningún manejador de la extensión sobra (nadie lo manda)', () => {
    assert.deepEqual(minus(extHandles, webSends), []);
  });

  test('ningún manejador del webview sobra (la extensión no lo manda)', () => {
    assert.deepEqual(minus(webHandles, extSends), []);
  });

  test('los tipos hacia la extensión de docs/messages.md coinciden con los manejados', () => {
    assert.deepEqual({ faltanEnDoc: minus(extHandles, docToExt), sobranEnDoc: minus(docToExt, extHandles) }, { faltanEnDoc: [], sobranEnDoc: [] });
  });

  test('los tipos hacia el webview de docs/messages.md coinciden con los manejados', () => {
    assert.deepEqual({ faltanEnDoc: minus(webHandles, docToWeb), sobranEnDoc: minus(docToWeb, webHandles) }, { faltanEnDoc: [], sobranEnDoc: [] });
  });

  test('compare.js ↔ compare.ts y dialog.js ↔ dialog.ts / push', () => {
    const cmpTs = read('src/compare.ts');
    const cmpHandles = new Set([...cmpTs.matchAll(/case '([a-zA-Z]+)':/g)].map(m => m[1]));
    const cmpSends = new Set([...COMPARE.matchAll(/postMessage\(\{ type: '([a-zA-Z]+)'/g)].map(m => m[1]));
    assert.deepEqual(minus(cmpSends, cmpHandles), []);
    const cmpWeb = new Set([...COMPARE.matchAll(/m\.type === '([a-zA-Z]+)'/g)].map(m => m[1]));
    const cmpTsSends = new Set([...cmpTs.matchAll(/type: '([a-zA-Z]+)'/g)].map(m => m[1]));
    assert.deepEqual(minus(cmpTsSends, cmpWeb), []);
    // dialog: lo que manda la página lo atiende dialog.ts (ready/result) o el onMessage del Push
    const dlgSends = new Set([...DIALOG.matchAll(/postMessage\(\{ type: '([a-zA-Z]+)'/g)].map(m => m[1]));
    const dlgTs = read('src/dialog.ts');
    const handled = new Set([...dlgTs.matchAll(/'([a-zA-Z]+)'/g)].map(m => m[1]).concat([...ext.matchAll(/m\?\.type === '([a-zA-Z]+)'/g)].map(m => m[1])));
    assert.deepEqual(minus(dlgSends, handled), []);
  });
});

describe('formatDate del log (jbGit.dateFormat)', () => {
  // media/dateformat.js de verdad, como lo carga el webview antes que main.js, dialog.js y compare.js
  const DATES = (() => { const w: any = {}; new Function('window', read('media/dateformat.js'))(w); return w.jbDateFormat; })();
  const make = (data: unknown, jbDateFormat: unknown = DATES) =>
    sandbox(MAIN, ['formatDate'], { data, jbDateFormat, DEFAULT_DATE_PATTERN: 'dd/MM/yyyy HH:mm', relativeFormat: undefined });
  const t = new Date(2026, 8, 9, 8, 5).getTime() / 1000;

  test('custom: el patrón de los datos, o el que se pase (vista previa de Settings)', () => {
    const calls: unknown[][] = [];
    const fd = make({ dateFormat: 'custom', dateFormatPattern: 'yyyy' }, { format: (p: string, d: Date) => { calls.push([p, d.getTime()]); return `[${p}]`; } });
    assert.equal(fd.formatDate(t), '[yyyy]');
    assert.deepEqual(calls[0], ['yyyy', t * 1000]);
    assert.equal(fd.formatDate(t, 'custom', 'HH:mm'), '[HH:mm]');
  });

  test('custom sin patrón: el de por defecto', () => {
    const fd = make({ dateFormat: 'custom', dateFormatPattern: '' }, { format: (p: string) => p });
    assert.equal(fd.formatDate(t), 'dd/MM/yyyy HH:mm');
  });

  test('absolute (y sin datos) no usa el patrón', () => {
    const fd = make({ dateFormat: 'absolute', dateFormatPattern: 'yyyy' }, { ...DATES, format: () => assert.fail('no debía usar el patrón') });
    assert.equal(fd.formatDate(t), '09/09/2026, 08:05');
    assert.equal(make(null).formatDate(t), '09/09/2026, 08:05');
  });

  test('absolute: siempre dd/MM/yyyy, HH:mm (día primero, 24 horas), sea cual sea el idioma', () => {
    const fd = make({ dateFormat: 'absolute' });
    assert.equal(fd.formatDate(new Date(2026, 10, 26, 18, 40).getTime() / 1000), '26/11/2026, 18:40');
    assert.equal(fd.formatDate(new Date(2026, 11, 28, 22, 58).getTime() / 1000), '28/12/2026, 22:58');
    assert.equal(fd.formatDate(new Date(2026, 0, 1, 0, 5).getTime() / 1000), '01/01/2026, 00:05');
  });

  test('relative: hace poco, en el idioma; a partir de 30 días, la absoluta', () => {
    const fd = make({ dateFormat: 'relative' });
    const now = Date.now() / 1000;
    assert.equal(fd.formatDate(now - 2 * 3600), new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(-2, 'hour'));
    assert.equal(fd.formatDate(t), '09/09/2026, 08:05');
  });

  // Un idioma de mentira en el que la fecha más larga es la de un lunes de octubre (como
  // «poniedziałek … październik» en polaco), que no es ninguna de las fechas fijas
  const width = (measured: string[] = []) => {
    const longest = 'x'.repeat(40);
    const jbDateFormat = { format: (_p: string, d: Date) => (d.getMonth() === 9 && d.getDay() === 1 ? longest : 'x') };
    const ctx = { font: '', measureText: (s: string) => { measured.push(s); return { width: s.length }; } };
    return sandbox(MAIN, ['dateColumnWidth', 'formatDate'], {
      data: { dateFormat: 'custom', dateFormatPattern: 'EEEE d MMMM' }, jbDateFormat, DEFAULT_DATE_PATTERN: 'dd/MM/yyyy HH:mm', FS: 13,
      relativeFormat: undefined, dateCtx: undefined, dateWidths: new Map(),
      document: { createElement: () => ({ getContext: () => ctx }), body: {} },
      getComputedStyle: () => ({ fontFamily: 'x' }),
    });
  };

  test('columna Date con patrón: mide todos los meses con todos los días de la semana', () => {
    assert.equal(width().dateColumnWidth(), 40 + 22);
  });

  test('columna Date: con el mismo formato y la misma letra no se vuelve a medir', () => {
    const measured: string[] = [];
    const fd = width(measured);
    const first = fd.dateColumnWidth();
    const n = measured.length;
    assert.ok(n > 0);
    assert.equal(fd.dateColumnWidth(), first);
    assert.equal(measured.length, n, 'la segunda vez sale de la caché');
    fd.dateColumnWidth('custom', 'd/M');
    assert.ok(measured.length > n, 'con otro patrón sí se mide');
  });

  test('Push y Compare: la fecha absoluta de dateformat.js, como el Log', () => {
    for (const file of ['media/dialog.js', 'media/compare.js']) {
      const fd = sandbox(read(file), ['formatDate'], { jbDateFormat: DATES });
      assert.equal(fd.formatDate(new Date(2026, 10, 26, 18, 40).getTime() / 1000), '26/11/2026, 18:40', file);
    }
  });

  test('Push y Compare cargan dateformat.js antes que su script', () => {
    for (const file of ['src/dialog.ts', 'src/compare.ts']) {
      const src = read(file);
      assert.match(src, /joinPath\(media, 'dateformat\.js'\)/, file);
      assert.ok(src.indexOf('src="${dates}"') < src.indexOf('src="${js}"'), file);
    }
  });
});
