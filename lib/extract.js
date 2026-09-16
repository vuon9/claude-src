// Extract every embedded file from a Bun single-file executable
// (Bun StandaloneModuleGraph, format per bun-v1.4.x src/standalone_graph/StandaloneModuleGraph.rs).
//
// Container layout (all platforms): a `.bun` / `__BUN,__bun` section holding
//   [u64 LE payload_len][payload]
// Payload layout:
//   ...regions addressed by StringPointer {u32 offset, u32 length} relative to payload start...
//   Offsets (32 bytes, repr(C)):
//     u64 byte_count            length of everything before Offsets
//     StringPointer modules_ptr  table of CompiledModuleGraphFile (52 bytes each)
//     u32 entry_point_id
//     StringPointer compile_exec_argv_ptr
//     u32 flags
//   "\n---- Bun! ----\n" (16 bytes)
// CompiledModuleGraphFile: name, contents, sourcemap, bytecode, module_info, bytecode_origin_path
//   (6 StringPointers) then u8 encoding, u8 loader, u8 module_format, u8 side.

import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const TRAILER = Buffer.from('\n---- Bun! ----\n', 'latin1');
const OFFSETS_SIZE = 32;
const MODULE_RECORD_SIZE = 52;

const LOADERS = ['jsx', 'js', 'ts', 'tsx', 'css', 'file', 'json', 'jsonc', 'toml', 'wasm', 'napi',
  'base64', 'dataurl', 'text', 'bunsh', 'sqlite', 'sqlite_embedded', 'html', 'yaml', 'json5', 'md', 'xml'];
const ENCODINGS = ['binary', 'latin1', 'utf16'];
const FORMATS = ['none', 'esm', 'cjs'];
const FLAG_NAMES = ['disable_default_env_files', 'disable_autoload_bunfig', 'disable_autoload_tsconfig',
  'disable_autoload_package_json', 'source_text_contiguous', 'has_source_hashes', 'has_builtin_bytecode',
  'has_bytecode_string_table', 'has_startup_module_count', 'has_module_info_string_table', 'cross_compiled_bytecode'];

// ---------- container parsing ----------

const CPU_TYPES = { arm64: 0x0100000c, x64: 0x01000007 };

function cstr(buf, at, max) {
  const end = buf.indexOf(0, at);
  return buf.toString('latin1', at, end === -1 || end > at + max ? at + max : end);
}

function machoSection(buf, base, segName, sectName) {
  const magic = buf.readUInt32LE(base);
  if (magic !== 0xfeedfacf) return null; // only 64-bit little-endian
  const ncmds = buf.readUInt32LE(base + 16);
  let off = base + 32;
  for (let i = 0; i < ncmds; i++) {
    const cmd = buf.readUInt32LE(off);
    const cmdsize = buf.readUInt32LE(off + 4);
    if (cmd === 0x19 && cstr(buf, off + 8, 16) === segName) {
      const nsects = buf.readUInt32LE(off + 64);
      for (let s = 0; s < nsects; s++) {
        const sec = off + 72 + s * 80;
        if (cstr(buf, sec, 16) === sectName) {
          const size = Number(buf.readBigUInt64LE(sec + 32));
          const fileoff = buf.readUInt32LE(sec + 48);
          return { offset: base + fileoff, size };
        }
      }
    }
    off += cmdsize;
  }
  return null;
}

function findMacho(buf) {
  const magic = buf.readUInt32BE(0);
  if (magic === 0xcafebabe) { // fat, big-endian header
    const n = buf.readUInt32BE(4);
    const want = CPU_TYPES[process.arch];
    let pick = null;
    for (let i = 0; i < n; i++) {
      const a = 8 + i * 20;
      const cputype = buf.readUInt32BE(a);
      const offset = buf.readUInt32BE(a + 8);
      if (pick === null || cputype === want) pick = offset;
      if (cputype === want) break;
    }
    return pick === null ? null : machoSection(buf, pick, '__BUN', '__bun');
  }
  if (buf.readUInt32LE(0) === 0xfeedfacf) return machoSection(buf, 0, '__BUN', '__bun');
  return null;
}

function findElf(buf) {
  if (buf.readUInt32BE(0) !== 0x7f454c46 || buf[4] !== 2 || buf[5] !== 1) return null; // ELF64 LE
  const shoff = Number(buf.readBigUInt64LE(0x28));
  const shentsize = buf.readUInt16LE(0x3a);
  const shnum = buf.readUInt16LE(0x3c);
  const shstrndx = buf.readUInt16LE(0x3e);
  if (!shoff || shstrndx >= shnum) return null;
  const strtab = Number(buf.readBigUInt64LE(shoff + shstrndx * shentsize + 0x18));
  for (let i = 0; i < shnum; i++) {
    const sh = shoff + i * shentsize;
    const name = cstr(buf, strtab + buf.readUInt32LE(sh), 64);
    if (name === '.bun') {
      return { offset: Number(buf.readBigUInt64LE(sh + 0x18)), size: Number(buf.readBigUInt64LE(sh + 0x20)) };
    }
  }
  return null;
}

function findPe(buf) {
  if (buf.readUInt16LE(0) !== 0x5a4d) return null;
  const pe = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(pe) !== 0x00004550) return null;
  const nsect = buf.readUInt16LE(pe + 6);
  const optsize = buf.readUInt16LE(pe + 20);
  let sh = pe + 24 + optsize;
  for (let i = 0; i < nsect; i++, sh += 40) {
    if (cstr(buf, sh, 8) === '.bun') {
      return { offset: buf.readUInt32LE(sh + 20), size: buf.readUInt32LE(sh + 16) };
    }
  }
  return null;
}

// Locate the payload (the bytes the Offsets/StringPointers are relative to).
function findPayload(buf) {
  for (const [container, finder] of [['macho', findMacho], ['elf', findElf], ['pe', findPe]]) {
    let sec = null;
    try { sec = finder(buf); } catch { sec = null; }
    if (!sec) continue;
    const len = Number(buf.readBigUInt64LE(sec.offset));
    const payload = buf.subarray(sec.offset + 8, sec.offset + 8 + len);
    if (payload.length === len && payload.subarray(-TRAILER.length).equals(TRAILER)) {
      return { container, payload, offset: sec.offset + 8 };
    }
  }
  // Fallback: scan for the trailer from the end, derive the start from byte_count.
  const idx = buf.lastIndexOf(TRAILER);
  if (idx < OFFSETS_SIZE) throw new Error('not a Bun standalone executable (trailer not found)');
  const end = idx + TRAILER.length;
  const byteCount = Number(buf.readBigUInt64LE(end - TRAILER.length - OFFSETS_SIZE));
  const start = end - TRAILER.length - OFFSETS_SIZE - byteCount;
  if (start < 0) throw new Error('corrupt trailer: byte_count exceeds file size');
  return { container: 'scan', payload: buf.subarray(start, end), offset: start };
}

// ---------- graph parsing ----------

function ptr(buf, at) {
  return { offset: buf.readUInt32LE(at), length: buf.readUInt32LE(at + 4) };
}

function slice(payload, p) {
  if (p.offset + p.length > payload.length) throw new Error(`StringPointer out of bounds: ${p.offset}+${p.length}`);
  return payload.subarray(p.offset, p.offset + p.length);
}

function decodeFlags(flags) {
  return FLAG_NAMES.filter((_, i) => flags & (1 << i));
}

export async function extract(binaryPath) {
  const buf = await readFile(binaryPath);
  const { container, payload, offset: payloadOffset } = findPayload(buf);

  const offAt = payload.length - TRAILER.length - OFFSETS_SIZE;
  const byteCount = Number(payload.readBigUInt64LE(offAt));
  const modulesPtr = ptr(payload, offAt + 8);
  const entryPointId = payload.readUInt32LE(offAt + 16);
  const argvPtr = ptr(payload, offAt + 20);
  const flags = payload.readUInt32LE(offAt + 28);
  if (byteCount !== offAt) throw new Error(`byte_count ${byteCount} does not match payload length ${offAt}`);

  const table = slice(payload, modulesPtr);
  const count = Math.floor(table.length / MODULE_RECORD_SIZE);
  const modules = [];
  const extras = [];
  for (let i = 0; i < count; i++) {
    const r = modulesPtr.offset + i * MODULE_RECORD_SIZE;
    const name = slice(payload, ptr(payload, r)).toString('latin1');
    const contentsPtr = ptr(payload, r + 8);
    const sourcemap = ptr(payload, r + 16);
    const bytecode = ptr(payload, r + 24);
    const moduleInfo = ptr(payload, r + 32);
    const originPath = ptr(payload, r + 40);
    const encoding = ENCODINGS[payload[r + 48]] ?? `encoding${payload[r + 48]}`;
    const loader = LOADERS[payload[r + 49]] ?? `loader${payload[r + 49]}`;
    const format = FORMATS[payload[r + 50]] ?? `format${payload[r + 50]}`;
    const side = payload[r + 51] === 1 ? 'client' : 'server';

    let bytes = slice(payload, contentsPtr);
    // Non-ASCII text modules are stored as UTF-16LE; convert back to UTF-8.
    if (encoding === 'utf16') bytes = Buffer.from(bytes.toString('utf16le'), 'utf8');

    modules.push({
      name, offset: payloadOffset + contentsPtr.offset, size: bytes.length, storedSize: contentsPtr.length,
      kind: loader, encoding, format, side, bytes,
      bytecodeOriginPath: originPath.length ? slice(payload, originPath).toString('latin1') : undefined,
    });
    for (const [p, kind, suffix] of [[sourcemap, 'sourcemap', '.sourcemap.bin'], [bytecode, 'bytecode', '.jsc'], [moduleInfo, 'module_info', '.module-info.bin']]) {
      if (p.length) {
        const b = slice(payload, p);
        extras.push({ name: name + suffix, offset: payloadOffset + p.offset, size: b.length, kind, of: name, bytes: b });
      }
    }
  }

  // Optional records chained after the module table, in flag-bit order.
  let at = modulesPtr.offset + modulesPtr.length;
  if (flags & (1 << 5)) at += count * 4; // source hashes
  if (flags & (1 << 6)) {
    const n = payload.readUInt32LE(at); at += 4;
    for (let i = 0; i < n; i++) {
      const id = payload.readUInt32LE(at);
      const p = ptr(payload, at + 4); at += 12;
      const b = slice(payload, p);
      extras.push({ name: `__bun_builtin_bytecode/${id}.jsc`, offset: payloadOffset + p.offset, size: b.length, kind: 'builtin_bytecode', bytes: b });
    }
  }
  if (flags & (1 << 7)) {
    const p = ptr(payload, at); at += 8;
    const b = slice(payload, p);
    extras.push({ name: '__bun_bytecode_string_table.bin', offset: payloadOffset + p.offset, size: b.length, kind: 'bytecode_string_table', bytes: b });
  }
  let startupModuleCount;
  if (flags & (1 << 8)) { startupModuleCount = payload.readUInt32LE(at); at += 4; }
  if (flags & (1 << 9)) {
    const p = ptr(payload, at); at += 8;
    if (p.length) {
      const b = slice(payload, p);
      extras.push({ name: '__bun_module_info_string_table.bin', offset: payloadOffset + p.offset, size: b.length, kind: 'module_info_string_table', bytes: b });
    }
  }

  if (entryPointId >= modules.length) throw new Error(`entry_point_id ${entryPointId} out of range`);

  const m = /Bun v(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(buf.subarray(0, Math.min(buf.length, payloadOffset)).toString('latin1'));

  return {
    bunVersion: m?.[1],
    container,
    entryPoint: modules[entryPointId].name,
    entryPointId,
    compileExecArgv: argvPtr.length ? slice(payload, argvPtr).toString('latin1') : '',
    flags: decodeFlags(flags),
    startupModuleCount,
    modules: [...modules, ...extras],
  };
}

// ---------- output ----------

const ROOT_PREFIXES = ['/$bunfs/root/', '/$bunfs/', 'B:/~BUN/root/', 'B:\\~BUN\\root\\', 'B:/~BUN/', 'B:\\~BUN\\'];

export function sanitizeName(name) {
  let n = name;
  for (const p of ROOT_PREFIXES) if (n.startsWith(p)) { n = n.slice(p.length); break; }
  const parts = n.split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..');
  return parts.join('/');
}

export async function writeModules(result, outDir) {
  const root = resolve(outDir);
  const used = new Set();
  const written = [];
  for (const [i, mod] of result.modules.entries()) {
    let rel = sanitizeName(mod.name) || `_unnamed_${i}`;
    if (used.has(rel)) rel = `${rel}.${i}`;
    used.add(rel);
    const target = resolve(root, rel);
    if (target !== root && !target.startsWith(root + sep)) throw new Error(`refusing to write outside outDir: ${mod.name}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, mod.bytes);
    written.push({ name: mod.name, path: target, size: mod.size, kind: mod.kind });
  }
  return written;
}

// ---------- CLI ----------

async function main(argv) {
  const [bin, outDir] = argv;
  if (!bin) {
    console.error('usage: node extract.js <binary> [outdir]');
    process.exit(2);
  }
  const t0 = performance.now();
  const result = await extract(bin);
  const width = Math.max(...result.modules.map((m) => m.name.length));
  for (const m of result.modules) {
    console.log(`${m.name.padEnd(width)}  ${String(m.size).padStart(10)}  ${m.kind}${m.name === result.entryPoint ? '  <- entry' : ''}`);
  }
  console.log(`\nbun ${result.bunVersion ?? '?'} (${result.container}); ${result.modules.length} entries; flags: ${result.flags.join(',')}`);
  console.log(`entry point: ${result.entryPoint} (id ${result.entryPointId})`);
  if (outDir) {
    const w = await writeModules(result, outDir);
    console.log(`wrote ${w.length} files to ${resolve(outDir)}`);
  }
  console.log(`done in ${(performance.now() - t0).toFixed(0)} ms`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(e); process.exit(1); });
}
