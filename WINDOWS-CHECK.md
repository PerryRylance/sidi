# Windows check: `sidi render --watch` following imports

## Context
In `sidi-web` (package `@perry-rylance/sidi`), `sidi render <file> --watch` used to re-render only when
the input file itself changed. It now also re-renders when any file the script imports changes. This was
built and tested on Linux (WSL) only. Your job is to verify it on Windows and report back; don't change
the implementation unless asked - report failures with output instead.

How it works (all in `src/render.ts`):
- Each render runs in a child Node process. When spawned by a watcher, the child registers a
  `module.registerHooks` resolve hook and records every `file:` module resolved outside `node_modules`.
- On exit the child synchronously writes that list as JSON to file descriptor 3, an extra stdio pipe the
  watcher opened (`reportDependencies` in the child, `renderInChildProcess` in the parent, env var
  `SIDI_RENDER_DEPENDENCIES=3`).
- The watcher (`watchAndRender`) keeps one `fs.watch` per directory containing a reported file. A
  successful render replaces the watched set; a failed render only adds to it.
- After each render the watcher also re-renders if any watched file's mtime is newer than the render's
  start time (covers saves made mid-render).

## Setup
1. Node must be 22.15 or later (`node -v`). The package's `engines` now requires it.
2. In `sidi-web`: `npm install`, then build `dist/` as the README's "Building" section describes
   (`npm run build:worklet`; if it complains the compiled WASM module is missing, the WASM build has to
   happen first - say so rather than working around it).
3. Set `NODE_OPTIONS` to empty for all commands if an IDE debugger bootloader is attached.

## Checks, in order

### 1. Automated tests
- `npm run typecheck` - expect no errors.
- `npm test` - expect all unit tests to pass (406 on Linux).

## What to look for specifically on Windows
- **Imports never trigger a re-render, but editing the input file does**: the dependency list isn't
  arriving. Suspect the fd 3 pipe - `fs.writeFileSync(3, ...)` in the child's `exit` handler may throw
  (it's swallowed by a try/catch) or the parent may read nothing. Temporarily log the caught error in
  `reportDependencies` and the raw `report` string in `renderInChildProcess` to confirm which side.
- **Reported paths don't match watch events**: paths come from `fileURLToPath`, and events are matched
  with `watched.has(path.join(dir, changedFilename))`. Check for drive-letter case or separator
  mismatches between the two.
- **Two renders for one save**, or a render loop: note which file was saved and the editor used.
- **Watcher process crashes** on an `fs.watch` error.

## Report back
For each numbered check: pass or fail, the Node version, and for any failure the exact command, full
output, and (if you added the temporary logging) what the child wrote and what the parent received.
Remove any temporary logging before finishing.
