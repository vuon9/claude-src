// format.js: pretty-print minified ESM with esbuild, split at top-level statement
// boundaries, and index the top-level symbols.
//
//   import { formatBundle, formatModules } from './lib/format.js'
//   await formatBundle('bundle.js', 'out/src', { prettier: false })
//   await formatModules([{ name: 'chunk-abc.js', path: 'raw/chunk-abc.js' }, ...], 'out/src', { prettier, entryPoint })
//
//   node lib/format.js <bundle.js> <outdir> [--prettier]
//   node lib/format.js --modules <rawdir> <outdir> [--prettier]     (every *.js/*.mjs + `cli` in rawdir)
//
// formatBundle output (one huge bundle):
//   <outDir>/index.js        whole bundle, readable
//   <outDir>/chunks/NNN.js   index.js split into ~5000-line files (header line + exact slice)
//   <outDir>/SYMBOLS.md      top-level function/class/var/let/const bindings -> chunk:line
// formatModules output (many code-split modules):
//   <outDir>/<name>[.js]           each module, readable; "/$bunfs/root/x.js" imports rewritten to "./x.js"
//   <outDir>/<name>.chunks/NNN.js  only for modules over 20k lines
//   <outDir>/SYMBOLS.md            bindings across all modules -> file:line

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { transform } from 'esbuild';

const CHUNK_LINES = 5000;
const PRETTIER_TIMEOUT_MS = 60_000;
const DECL_PREVIEW = 80;
const MODULE_CHUNK_THRESHOLD = 20_000;
const MODULE_PARALLEL = 8;

// Words after which a `/` starts a regex literal rather than a division.
const REGEX_AFTER_WORD = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await',
]);

const DECL_RE = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(function\s*\*?|class|var|let|const)\s+([A-Za-z_$][\w$]*)/;

function isIdentStart(c) {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36 || c > 127;
}
function isIdentPart(c) {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

// Single pass over the pretty-printed code. A top-level statement starts at every
// newline that sits at nesting depth 0 outside strings, templates, regexes and
// comments (esbuild/prettier put each top-level statement at column 0 and indent
// everything nested; this tracker only exists to ignore raw newlines inside
// template literals and block comments).
//
// Returns { statements: [{ start, end, line, names }], lines }.
// `names` holds the var/let/const declarator names found after depth-0 commas of
// that statement (the first one DECL_RE extracts from the first line), each with
// its line offset from the statement's first line.
function scanStatements(code) {
  const n = code.length;
  const statements = [];
  const stack = []; // '(', '[', '{' or 'T' (a `${` inside a template literal)
  let line = 1;
  let lastWord = ''; // last identifier/keyword seen, for regex detection
  let last = 0; // last significant char code (0 = none)
  let stmtStart = 0;
  let stmtLine = 1;
  let stmtIsVar = false;
  let extraNames = [];

  function closeStatement(end) {
    if (end > stmtStart) statements.push({ start: stmtStart, end, line: stmtLine, names: extraNames });
  }
  function openStatement(pos) {
    stmtStart = pos;
    stmtLine = line;
    extraNames = [];
    // Cheap lookahead: is this a var/let/const statement?
    const c = code.charCodeAt(pos);
    stmtIsVar = false;
    if (c === 118 || c === 108 || c === 99 || c === 101) { // v l c e
      const head = code.slice(pos, pos + 16);
      stmtIsVar = /^(?:export\s+)?(?:var|let|const)\s/.test(head);
    }
  }

  openStatement(0);
  let i = 0;
  while (i < n) {
    const c = code.charCodeAt(i);

    if (c === 10) { // \n
      line++;
      i++;
      // New top-level statement: depth 0 and the next line starts at column 0
      // (prettier indents continuation lines of a statement; esbuild never wraps).
      if (stack.length === 0 && i < n) {
        const d = code.charCodeAt(i);
        if (d !== 32 && d !== 9 && d !== 10 && d !== 13) {
          closeStatement(i);
          openStatement(i);
        }
      }
      continue;
    }
    if (c === 32 || c === 9 || c === 13) { i++; continue; }

    // Comments
    if (c === 47 && i + 1 < n) { // /
      const d = code.charCodeAt(i + 1);
      if (d === 47) { // line comment
        const e = code.indexOf('\n', i);
        i = e === -1 ? n : e;
        continue;
      }
      if (d === 42) { // block comment
        let e = code.indexOf('*/', i + 2);
        if (e === -1) e = n - 2;
        for (let k = i; k < e; k++) if (code.charCodeAt(k) === 10) line++;
        i = e + 2;
        continue;
      }
    }
    if (c === 35 && i === 0 && code.charCodeAt(1) === 33) { // #! hashbang
      const e = code.indexOf('\n');
      i = e === -1 ? n : e;
      continue;
    }

    // Strings
    if (c === 34 || c === 39) { // " '
      let k = i + 1;
      while (k < n) {
        const q = code.charCodeAt(k);
        if (q === 92) { k += 2; continue; }
        if (q === c || q === 10) break;
        k++;
      }
      i = k + 1;
      last = c;
      lastWord = '';
      continue;
    }

    // Template literal (entered fresh, or resumed after a `}` closing a `${`)
    if (c === 96) {
      i = scanTemplate(i + 1);
      continue;
    }

    // Regex literal
    if (c === 47) {
      const regexOk = last === 0 || (last !== 41 && last !== 93 && last !== 125 && !isIdentPart(last) && last !== 34 && last !== 39 && last !== 96)
        || (isIdentPart(last) && REGEX_AFTER_WORD.has(lastWord));
      if (regexOk) {
        let k = i + 1, inClass = false, ok = false;
        while (k < n) {
          const q = code.charCodeAt(k);
          if (q === 92) { k += 2; continue; }
          if (q === 10) break;
          if (inClass) { if (q === 93) inClass = false; }
          else if (q === 91) inClass = true;
          else if (q === 47) { ok = true; break; }
          k++;
        }
        if (ok) {
          k++;
          while (k < n && isIdentPart(code.charCodeAt(k))) k++;
          i = k;
          last = 41; // behaves like a closed expression
          lastWord = '';
          continue;
        }
      }
      i++;
      last = c;
      lastWord = '';
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(c)) {
      let k = i + 1;
      while (k < n && isIdentPart(code.charCodeAt(k))) k++;
      lastWord = code.slice(i, k);
      last = c;
      i = k;
      continue;
    }
    // Numbers
    if (c >= 48 && c <= 57) {
      let k = i + 1;
      while (k < n) {
        const q = code.charCodeAt(k);
        if (isIdentPart(q) || q === 46) k++; else break;
      }
      i = k;
      last = 48;
      lastWord = '';
      continue;
    }

    // Brackets
    if (c === 40 || c === 91 || c === 123) { stack.push(c); i++; last = c; lastWord = ''; continue; }
    if (c === 41 || c === 93) { stack.pop(); i++; last = c; lastWord = ''; continue; }
    if (c === 125) {
      const top = stack.pop();
      i++;
      if (top === 84) { i = scanTemplate(i); continue; } // back into template text
      last = c;
      lastWord = '';
      continue;
    }

    if (c === 44 && stmtIsVar && stack.length === 0) { // depth-0 comma in a var statement
      const m = /^(\s*)([A-Za-z_$][\w$]*)/.exec(code.slice(i + 1, i + 80));
      if (m) extraNames.push({ name: m[2], lineOffset: line - stmtLine + (m[1].match(/\n/g) || []).length });
    }

    i++;
    last = c;
    lastWord = '';
  }
  closeStatement(n);

  // Scan template text starting at `from`; returns index after the closing backtick,
  // or after a `${` (having pushed 'T') so the main loop parses the expression.
  function scanTemplate(from) {
    let k = from;
    while (k < n) {
      const q = code.charCodeAt(k);
      if (q === 92) { k += 2; continue; }
      if (q === 10) { line++; k++; continue; }
      if (q === 96) { last = 96; lastWord = ''; return k + 1; }
      if (q === 36 && code.charCodeAt(k + 1) === 123) { stack.push(84); last = 123; lastWord = ''; return k + 2; }
      k++;
    }
    return n;
  }

  return { statements, lines: line - (code.endsWith('\n') ? 1 : 0) };
}

// Group statements into chunks of about CHUNK_LINES lines (never splitting a statement).
function planChunks(code, statements) {
  const chunks = [];
  let cur = null;
  for (const st of statements) {
    if (!cur) cur = { start: st.start, end: st.end, line: st.line, statements: [] };
    cur.end = st.end;
    cur.statements.push(st);
    const nextLine = st.line + countNewlines(code, st.start, st.end);
    if (nextLine - cur.line >= CHUNK_LINES) { chunks.push(cur); cur = null; }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

function countNewlines(code, start, end) {
  let k = 0, p = code.indexOf('\n', start);
  while (p !== -1 && p < end) { k++; p = code.indexOf('\n', p + 1); }
  return k;
}

function firstLine(code, st) {
  let e = code.indexOf('\n', st.start);
  if (e === -1 || e > st.end) e = st.end;
  return code.slice(st.start, e);
}

// Symbols declared by one statement: [{ name, kind, decl }]
function symbolsOf(code, st) {
  const head = firstLine(code, st);
  const m = DECL_RE.exec(head);
  if (!m) return [];
  const kind = m[1].startsWith('function') ? 'function' : m[1];
  const decl = head.length > DECL_PREVIEW ? head.slice(0, DECL_PREVIEW) + '…' : head;
  const out = [{ name: m[2], kind, decl, lineOffset: 0 }];
  for (const { name, lineOffset } of st.names) out.push({ name, kind, decl: `${kind} ${name} (same ${kind} list as ${m[2]})`, lineOffset });
  return out;
}

function chunkName(idx) {
  return String(idx).padStart(3, '0') + '.js';
}

// --- prettier (persistent worker threads; a hung job kills and replaces its worker) ---

const PRETTIER_WORKER = `
  const { parentPort, workerData } = require('node:worker_threads');
  const ready = import(workerData.prettierUrl);
  parentPort.on('message', async ({ id, code }) => {
    try {
      const prettier = await ready;
      const out = await prettier.format(code, { parser: 'babel', printWidth: 100 });
      parentPort.postMessage({ id, ok: true, code: out });
    } catch (err) {
      parentPort.postMessage({ id, ok: false, error: String(err && err.message || err) });
    }
  });
`;

class PrettierPool {
  constructor(size) {
    this.size = size;
    this.idle = [];
    this.queue = [];
    this.nextId = 0;
    this.workers = new Set();
    for (let i = 0; i < size; i++) this.spawn();
  }
  spawn() {
    const worker = new Worker(PRETTIER_WORKER, { eval: true, workerData: { prettierUrl: import.meta.resolve('prettier') } });
    worker.job = null;
    worker.on('message', (msg) => this.finish(worker, msg));
    worker.on('error', (err) => this.finish(worker, { ok: false, error: String(err) }, true));
    worker.on('exit', () => { if (this.workers.has(worker)) this.finish(worker, { ok: false, error: 'worker exited' }, true); });
    this.workers.add(worker);
    this.idle.push(worker);
    this.pump();
  }
  finish(worker, msg, dead = false) {
    const job = worker.job;
    if (!job) return;
    worker.job = null;
    clearTimeout(job.timer);
    job.resolve(msg);
    if (dead) { this.workers.delete(worker); worker.terminate(); this.spawn(); }
    else { this.idle.push(worker); this.pump(); }
  }
  pump() {
    while (this.idle.length && this.queue.length) {
      const worker = this.idle.pop();
      const job = this.queue.shift();
      worker.job = job;
      job.timer = setTimeout(() => {
        // kill the worker; its 'exit' handler resolves the job and spawns a replacement
        this.workers.delete(worker);
        worker.terminate();
        const j = worker.job; worker.job = null;
        if (j) j.resolve({ ok: false, error: `timeout after ${PRETTIER_TIMEOUT_MS} ms` });
        this.spawn();
      }, PRETTIER_TIMEOUT_MS);
      worker.postMessage({ id: this.nextId++, code: job.code });
    }
  }
  // Resolves to formatted code, or the input text if prettier failed (and reports why).
  format(code, log, label) {
    return new Promise((resolve) => {
      this.queue.push({ code, resolve: (msg) => {
        if (msg.ok) resolve(msg.code.endsWith('\n') ? msg.code : msg.code + '\n');
        else { this.failed++; log(`prettier: ${label} kept as esbuild output (${msg.error})`); resolve(code); }
      } });
      this.pump();
    });
  }
  failed = 0;
  async close() {
    for (const w of this.workers) await w.terminate();
    this.workers.clear();
  }
}

function newPool() {
  return new PrettierPool(Math.max(1, Math.min(4, os.cpus().length - 1)));
}

async function prettierChunks(code, chunks, pool, log) {
  const parts = await Promise.all(chunks.map((ch, idx) => pool.format(code.slice(ch.start, ch.end), log, `chunk ${chunkName(idx)}`)));
  return parts.join('');
}

// esbuild pretty-print of one minified ESM source.
async function pretty(source) {
  const result = await transform(source, {
    minify: false,
    format: 'esm',
    platform: 'node',
    target: 'esnext',
    treeShaking: false,
    legalComments: 'inline',
    charset: 'utf8',
    loader: 'js',
    logLevel: 'silent',
  });
  let code = result.code;
  if (!code.endsWith('\n')) code += '\n';
  return { code, warnings: result.warnings.length };
}

function symbolRow(s, loc) {
  return `| ${s.name} | ${s.kind} | ${loc} | \`${s.decl.replace(/`/g, "'").replace(/\|/g, '\\|')}\` |`;
}

// --- main ---

export async function formatBundle(inputPath, outDir, { prettier = false, log = () => {} } = {}) {
  const timings = {};
  const t0 = performance.now();
  let t = t0;
  const lap = (name) => { const now = performance.now(); timings[name] = Math.round(now - t); t = now; };

  const source = fs.readFileSync(inputPath, 'utf8');
  lap('read');

  let { code, warnings } = await pretty(source);
  lap('esbuild');

  let { statements } = scanStatements(code);
  let chunks = planChunks(code, statements);
  lap('scan');

  let prettierFailed = 0;
  if (prettier) {
    const pool = newPool();
    code = await prettierChunks(code, chunks, pool, log);
    prettierFailed = pool.failed;
    await pool.close();
    lap('prettier');
    ({ statements } = scanStatements(code));
    chunks = planChunks(code, statements);
    lap('rescan');
  }

  fs.mkdirSync(path.join(outDir, 'chunks'), { recursive: true });
  for (const f of fs.readdirSync(path.join(outDir, 'chunks'))) if (/^\d+\.js$/.test(f)) fs.unlinkSync(path.join(outDir, 'chunks', f));

  // index.js, written chunk by chunk to avoid one giant Buffer.
  const fd = fs.openSync(path.join(outDir, 'index.js'), 'w');
  for (const ch of chunks) fs.writeSync(fd, code.slice(ch.start, ch.end));
  fs.closeSync(fd);

  // chunks + symbols
  const symbols = [];
  chunks.forEach((ch, idx) => {
    const name = chunkName(idx);
    const chunkSyms = [];
    let lineInChunk = 2; // line 1 is the header
    for (const st of ch.statements) {
      for (const s of symbolsOf(code, st)) {
        chunkSyms.push(s);
        symbols.push({ ...s, chunk: name, line: lineInChunk + s.lineOffset, indexLine: st.line + s.lineOffset });
      }
      lineInChunk += countNewlines(code, st.start, st.end);
    }
    const lastLine = ch.line + (lineInChunk - 2) - 1;
    const range = chunkSyms.length
      ? `symbols ${chunkSyms[0].name} .. ${chunkSyms[chunkSyms.length - 1].name} (${chunkSyms.length})`
      : 'no top-level symbols';
    const header = `// chunk ${name} | index.js lines ${ch.line}-${lastLine} | ${range}\n`;
    fs.writeFileSync(path.join(outDir, 'chunks', name), header + code.slice(ch.start, ch.end));
  });

  const totalLines = chunks.length ? chunks[chunks.length - 1].line + countNewlines(code, chunks[chunks.length - 1].start, chunks[chunks.length - 1].end) - 1 : 0;

  symbols.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.indexLine - b.indexLine));
  const md = [
    `# Top-level symbols (${symbols.length})`,
    '',
    `Source: ${path.basename(inputPath)}; ${totalLines} lines in index.js across ${chunks.length} chunks. Line numbers are within the chunk file (header line included) and in index.js.`,
    '',
    '| symbol | kind | chunk:line | index.js | declaration |',
    '|---|---|---|---|---|',
    ...symbols.map((s) => symbolRow(s, `${s.chunk}:${s.line} | ${s.indexLine}`)),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'SYMBOLS.md'), md);
  lap('write');
  timings.total = Math.round(performance.now() - t0);

  return { lines: totalLines, chunks: chunks.length, symbols: symbols.length, timings, prettierFailed, esbuildWarnings: warnings };
}

// Symbols of a whole module (line numbers 1-based within `code`).
function moduleSymbols(code, statements) {
  const out = [];
  for (const st of statements) for (const s of symbolsOf(code, st)) out.push({ name: s.name, kind: s.kind, decl: s.decl, line: st.line + s.lineOffset });
  return out;
}

// Rewrite Bun's virtual import paths so the output tree is navigable.
function rewriteImports(code) {
  return code.replaceAll('"/$bunfs/root/', '"./');
}

export async function formatModules(modules, outDir, { prettier = false, entryPoint, log = () => {} } = {}) {
  const t0 = performance.now();
  const timings = { read: 0, esbuild: 0, scan: 0, prettier: 0, write: 0 };
  const pool = prettier ? newPool() : null;
  fs.mkdirSync(outDir, { recursive: true });

  const files = new Array(modules.length);
  let next = 0;
  let totalLines = 0, esbuildWarnings = 0, chunkedFiles = 0;
  const failed = [];

  const runOne = async (idx) => {
    const mod = modules[idx];
    const outName = path.extname(mod.name) ? mod.name : mod.name + '.js';
    let t = performance.now();
    const lap = (k) => { const now = performance.now(); timings[k] += now - t; t = now; };

    let raw = fs.readFileSync(mod.path);
    if (raw.readUInt32LE(0) === 0xfd2fb528) raw = zlib.zstdDecompressSync(raw); // zstd-compressed asset with a .js name
    const source = raw.toString('utf8');
    lap('read');
    let code, warnings = 0;
    try {
      ({ code, warnings } = await pretty(source));
      code = rewriteImports(code);
    } catch (err) {
      log(`esbuild: ${mod.name} written unformatted (${String(err.message || err).split('\n')[0]})`);
      failed.push(mod.name);
      code = source.endsWith('\n') ? source : source + '\n';
    }
    esbuildWarnings += warnings;
    lap('esbuild');
    let { statements, lines } = scanStatements(code);
    lap('scan');
    if (pool) {
      code = await prettierChunks(code, planChunks(code, statements), pool, log);
      lap('prettier');
      ({ statements, lines } = scanStatements(code));
      lap('scan');
    }

    const outPath = path.join(outDir, outName);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, code);
    const symbols = moduleSymbols(code, statements);
    const entries = [];
    if (lines > MODULE_CHUNK_THRESHOLD) {
      chunkedFiles++;
      const chunkDir = outPath + '.chunks';
      fs.rmSync(chunkDir, { recursive: true, force: true });
      fs.mkdirSync(chunkDir);
      const chunks = planChunks(code, statements);
      let si = 0;
      chunks.forEach((ch, ci) => {
        const chunkFile = `${outName}.chunks/${chunkName(ci)}`;
        const lastStmt = ch.statements[ch.statements.length - 1];
        const endLine = lastStmt.line + countNewlines(code, lastStmt.start, lastStmt.end) - 1;
        const mine = [];
        while (si < symbols.length && symbols[si].line <= endLine) mine.push(symbols[si++]);
        const range = mine.length ? `symbols ${mine[0].name} .. ${mine[mine.length - 1].name} (${mine.length})` : 'no top-level symbols';
        fs.writeFileSync(path.join(chunkDir, chunkName(ci)), `// chunk ${chunkName(ci)} of ${outName} | lines ${ch.line}-${endLine} | ${range}\n` + code.slice(ch.start, ch.end));
        for (const s of mine) entries.push({ ...s, loc: `${chunkFile}:${s.line - ch.line + 2}` });
      });
    } else {
      for (const s of symbols) entries.push({ ...s, loc: `${outName}:${s.line}` });
    }
    totalLines += lines;
    files[idx] = { name: outName, lines, symbols: entries };
    lap('write');
  };

  const worker = async () => { while (next < modules.length) await runOne(next++); };
  await Promise.all(Array.from({ length: Math.min(MODULE_PARALLEL, modules.length) }, worker));
  if (pool) await pool.close();

  const t = performance.now();
  const all = files.flatMap((f) => f.symbols);
  all.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0));
  const entryName = entryPoint ? (path.extname(entryPoint) ? entryPoint : entryPoint + '.js') : null;
  const md = [
    `# Top-level symbols (${all.length})`,
    '',
    `${files.length} modules, ${totalLines} lines${entryName ? `; entry point: ${entryName}` : ''}. Locations are file:line; modules over ${MODULE_CHUNK_THRESHOLD} lines also exist split as <name>.chunks/NNN.js and are located there (header line included).`,
    '',
    '| symbol | kind | file:line | declaration |',
    '|---|---|---|---|',
    ...all.map((s) => symbolRow(s, s.loc)),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'SYMBOLS.md'), md);
  timings.write += performance.now() - t;
  for (const k of Object.keys(timings)) timings[k] = Math.round(timings[k]);
  timings.total = Math.round(performance.now() - t0);

  return { lines: totalLines, files: files.length, symbols: all.length, timings, chunkedFiles, failed, prettierFailed: pool ? pool.failed : 0, esbuildWarnings };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const prettier = args.includes('--prettier');
  const modulesMode = args.includes('--modules');
  const [input, outDir] = args.filter((a) => !a.startsWith('--'));
  if (!input || !outDir) {
    console.error('usage: node lib/format.js <bundle.js> <outdir> [--prettier]\n       node lib/format.js --modules <rawdir> <outdir> [--prettier]');
    process.exit(2);
  }
  const log = (m) => console.error(m);
  let r;
  if (modulesMode) {
    const modules = fs.readdirSync(input)
      .filter((f) => f === 'cli' || /\.m?js$/.test(f))
      .map((f) => ({ name: f, path: path.join(input, f) }));
    r = await formatModules(modules, outDir, { prettier, entryPoint: 'cli', log });
  } else {
    r = await formatBundle(input, outDir, { prettier, log });
  }
  console.log(JSON.stringify(r));
}
