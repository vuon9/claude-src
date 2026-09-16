# claude-src

Extract and pretty-print the source of the Claude Code CLI.

Claude Code ships as a single Bun executable with its JavaScript compiled in. `claude-src` reads that executable, pulls out every embedded file, and writes the JavaScript back out as readable source you can grep, read, and diff between releases.

Nothing here is decompiled or guessed at. The JavaScript really is in the binary, just minified and packed into a Bun module graph. This tool unpacks the container and runs the code through a formatter.

## Why

- Read what a command, flag, or tool actually does, instead of inferring it from behavior.
- Diff two releases to see what changed, including things no changelog mentions.
- Find the docs, templates, and prompts that ship as compressed assets.
- Debug against the real code path when something surprising happens.

## Requirements

- **Node 24.** The hard floor is zstd support in `node:zlib` (Node 22.15 / 23.8). Check yours:
  `node -p "typeof require('node:zlib').zstdDecompressSync"` should print `function`.
- **A native Claude Code install** at `~/.local/share/claude/versions/<version>`, with `~/.local/bin/claude` pointing at one of them. The npm package no longer ships `cli.js`, so an npm-only install has nothing to dump. You can also point `claude-src` at any Bun standalone binary by path.
- **esbuild**, installed by `npm install`. It does the pretty-printing, and everything except `--no-format` needs it. If your npm is configured to block install scripts, esbuild will not fetch its platform binary; run `npm install-scripts approve esbuild && npm rebuild esbuild`. prettier is optional and only used with `--prettier`.
- **git** on your PATH for `claude-src diff`, which shells out to `git diff --no-index`.
- **Platform.** The container parser handles Mach-O (arm64 and x64, including fat binaries), ELF64, and PE, and falls back to scanning for Bun's trailer. Only macOS arm64 has been exercised in practice.

## Install

```sh
git clone https://github.com/vuon9/claude-src.git
cd claude-src
npm install
```

Optionally put it on your PATH:

```sh
ln -s "$PWD/bin/claude-src" ~/.local/bin/claude-src
```

## Usage

```
claude-src                      # dump the currently linked version
claude-src 2.1.271              # a specific installed version, or a path to a binary
claude-src --prettier           # slower, nicer line breaking
claude-src --no-format          # raw modules only, no esbuild needed
claude-src --out DIR            # write somewhere other than out/<version>
claude-src --force              # redo an existing dump
claude-src list                 # installed versions, * = current, (dumped) = already extracted
claude-src diff 2.1.271 2.1.272 [--stat] [--all]
```

A dump takes a few seconds. `diff` dumps either version on demand if it has not been dumped already.

## Output

```
out/<version>/
  manifest.json                 module list, sizes, timings
  raw/                          every embedded file, byte for byte
    cli
    chunk-011yg9b2.js
    ...
  src/
    cli.js                      entry point, start here
    chunk-011yg9b2.js           one readable file per JS module
    chunk-7zw20x5h.js.chunks/   oversized modules, also split into ~5k-line pieces
    assets/                     decompressed docs, templates, prompts
    SYMBOLS.md                  every top-level symbol, sorted, with file:line
```

Start from `src/cli.js` and `src/SYMBOLS.md`.

## How it works

A Bun standalone executable carries a `StandaloneModuleGraph` in a dedicated section: a run of concatenated files followed by an offset table ending in a `---- Bun! ----` trailer.

- `lib/extract.js` finds that section (Mach-O, ELF, or PE, with a trailer scan as backup), walks the module table, and writes each embedded file out untouched. No dependencies.
- `lib/format.js` runs each JS module through esbuild with minification off, rewrites Bun's virtual `$bunfs` import paths to relative ones, splits oversized modules at top-level statement boundaries, and indexes the top-level symbols. With `--prettier` it additionally formats each file in a worker pool, falling back to the esbuild output if prettier stalls or throws.

Formatting only changes whitespace and import specifiers. Identifiers are never renamed, because the originals are gone and inventing names would just be noise.

## Caveats

- Identifiers are minified and module file names are content hashes, so both churn between releases. `diff` skips `chunk-*.js` by default for that reason; the stable files (`cli.js`, workers, assets, `SYMBOLS.md`) carry the useful signal. Use `--all` to see everything.
- JSC bytecode (`.jsc`) and native `.node` libraries are extracted but not decompiled.
- Chunk files under `src/*.chunks/` are split at statement boundaries, so each one parses on its own, and concatenating them (minus the header comment) reproduces the module byte for byte.

## Legal

This repository contains no Anthropic code. It is a tool that unpacks a binary you already have installed.

Claude Code is Anthropic's proprietary software, all rights reserved. Anything it produces is for reading on your own machine. Do not redistribute dumps or publish extracted source. `out/` is gitignored so dumps do not end up in version control by accident.

## License

MIT, see [LICENSE](LICENSE). That covers this tool. It does not cover anything the tool extracts.
