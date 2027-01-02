# @perry-rylance/sidi

## Usage (browser)

SIDI plays MIDI through an emulated SID chip, inside an [AudioWorklet](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet) so the emulation runs off the main thread. The worklet is one self-contained script, which the browser has to be pointed at by URL.

```
npm install @perry-rylance/sidi
```

The worklet and helper run in the browser. If you use the library entry (`Processor` and friends) from Node, it supports the LTS lines: Node 22 (22.15 or later), 24 and 26.

```ts
import { createSidiNode } from "@perry-rylance/sidi/helper";

const context = new AudioContext();
const midi = await (await fetch("/song.mid")).arrayBuffer();

const node = await createSidiNode(context, midi, { loop: true });

node.connect(context.destination);
await context.resume(); // NB: Browsers only allow this after a user gesture, e.g. a click
```

`midi` is the raw bytes of a MIDI file, as an `ArrayBuffer`. You don't need to parse it first. If you want to build or edit MIDI in your app, [`@perry-rylance/midi`](https://www.npmjs.com/package/@perry-rylance/midi) pairs with this.

### Without the helper

If your build setup can't resolve the worklet for you, copy it somewhere your server serves statically, using the `sidi publish` command with a destination path:

```
npx sidi publish public/
```

- If the destination is a directory (it's created if it doesn't exist), the file keeps its name: `public/SidiAudioWorkletProcessor.js`.
- If the destination ends in `.js` or `.mjs`, it's written to exactly that path: `npx sidi publish public/js/sidi.js`.

Then load it from wherever your server exposes it. The helper accepts the URL:

```ts
const node = await createSidiNode(context, midi, { workletUrl: "/SidiAudioWorkletProcessor.js" });
```

or you can skip the helper entirely, since the worklet is a standard AudioWorklet module:

```ts
await context.audioWorklet.addModule("/SidiAudioWorkletProcessor.js");

const node = new AudioWorkletNode(context, "sidi-audio-worklet-processor", {
    processorOptions: { midi, loop: true },
});
```

If you build the `AudioWorkletNode` yourself, the worklet reports over `node.port`: `{ type: "ready" }` once the emulator has loaded, or `{ type: "error", message }` if it fails. Listen for these, because an async failure inside a worklet is otherwise silent. A processor that throws while starting (for example on invalid MIDI data) fires `node.onprocessorerror` instead.

The copied file is a snapshot of the installed version, so run `sidi publish` again after upgrading the package. To do that automatically, add it to a script in your own `package.json`, for example `"postinstall": "sidi publish public/"`.

### API

All exported from `@perry-rylance/sidi/helper`:

| Export | |
|---|---|
| `createSidiNode(context, midi, options?)` | Loads the worklet into `context` (once per context) and resolves to an `AudioWorkletNode` playing `midi`, once the emulator has finished loading. Rejects with a `SidiWorkletError` if the worklet fails to start (see [Errors](#errors)). |
| `loadSidiWorklet(context, workletUrl?)` | Just the loading step, if you want to construct the `AudioWorkletNode` yourself. Cached per context and URL; a failed load can be retried. |
| `getWorkletUrl()` | The default worklet `URL`. |
| `PROCESSOR_NAME` | The registered processor name, `"sidi-audio-worklet-processor"`. |
| `SidiWorkletError` | The error `createSidiNode` rejects with. |

`options`:

| Option | Default | |
|---|---|---|
| `loop` | `false` | Restart the file when it ends. `true` repeats all of it. `{ from: ticks }` plays it through once, then repeats from that point (in MIDI ticks from the start of the file) to the end. See [Looping](#looping). |
| `workletUrl` | `getWorkletUrl()` | Load the worklet from this URL instead. |
| `readyTimeoutMs` | `10000` | How long to wait for the worklet to report ready before rejecting. `Infinity` waits forever. |

### Looping

`loop: true` plays the file over and over. To play an intro once and then repeat the rest, give the point the loop goes back to, in MIDI ticks from the start of the file:

```ts
// 480 ticks per quarter note, 4/4: loop from the start of bar 3
const node = await createSidiNode(context, midi, { loop: { from: 480 * 4 * 2 } });
```

The loop always runs to the end of the file. Each pass plays the events that start on or after `from`, and nothing before it:

- A note that starts before `from` and ends after it isn't restarted. Only its note off is in the loop.
- Tempo, patch and controller changes before `from` aren't reapplied. Each pass starts with whatever the last one left set, so put anything the loop depends on at or after `from`.
- If `from` is at or beyond the end of the file there's nothing to loop, and the file plays once.

The same option works in `processorOptions`, and as the third argument to `Processor.process()`.

### Errors

Failures inside an AudioWorklet are easy to miss: an async error there doesn't reject `addModule()` and doesn't fire `processorerror`, so the node would just sit there playing silence. The worklet reports its own startup success or failure, and `createSidiNode` turns that into a promise you can `await`, so there's nothing to wire up:

```ts
try {
    const node = await createSidiNode(context, midi);
    node.connect(context.destination);
} catch (error) {
    if (error instanceof SidiWorkletError) // the emulator failed to load, the MIDI data was invalid, or the worklet never reported ready
        console.error(error.message);
}
```

"Never reported ready" most often means the worklet file is from an older version than the helper, for example a copy made by `sidi publish` before an upgrade.

## Grammar

The SID's parameters (waveforms, ADSR, pulse width, filter...) are driven by MIDI controller events. `@perry-rylance/sidi/grammar` exports a named event class for each, so you don't have to remember controller numbers:

```ts
import { File, Track, NoteOnEvent } from "@perry-rylance/midi";
import { PulseEvent, PulseWidthEvent, FilterCutoffEvent } from "@perry-rylance/sidi/grammar";

const midi = new File().tracks([
    new Track().events([
        new PulseEvent(0, 0, true),         // delta, oscillator (0-2), enable
        new PulseWidthEvent(0, 0, 0x40),    // delta, oscillator, value
        new FilterCutoffEvent(0, 0x60),     // delta, value
        new NoteOnEvent(0, 0, 60, 127),
    ]),
]);
```

These are ordinary `ControllerEvent`s from [`@perry-rylance/midi`](https://www.npmjs.com/package/@perry-rylance/midi), which you need installed. It's a small separate entry, so importing it doesn't pull in the emulator.

It also exports `FrequencyEventsFactory`, which sets an oscillator's frequency to an exact register value, a frequency in Hz or a fractional MIDI pitch, with none of the granularity of a note and a pitch wheel:

```ts
import { FrequencyEventsFactory } from "@perry-rylance/sidi/grammar";

track.events([
    new NoteOnEvent(0, 0, 60, 127),
    ...FrequencyEventsFactory.createFromMidiPitch(0, 60.5), // oscillator, pitch - a quarter tone above middle C
]);
```

See [direct frequency control](../README.md#direct-frequency-control) in the main README for how it behaves alongside notes and pitch bends, and what the three controllers behind it carry.

## Usage (Node)

The library entry needs [`@perry-rylance/midi`](https://www.npmjs.com/package/@perry-rylance/midi) installed alongside it (the browser helper and worklet don't).

If you would prefer to generate PCM data directly:

```ts
import { File } from "@perry-rylance/midi";
import { createSIDModule, SidChipAdapter, Processor } from "@perry-rylance/sidi";

const midi = new File();
const module = await createSIDModule();
const sid = new SidChipAdapter(new module.SID());
const processor = new Processor(sid, midi);
const buffer = new Int16Array(44100);

let numSamplesWritten: number;

while(numSamplesWritten = processor.process(buffer))
{
    // Do something with the audio in the buffer
}
```

Please note that this example won't render anything, you need to:

- Supply some MIDI data, rather than a blank file
- Size your buffer accordingly
- Do something with the buffered data (eg write to disk)

## Rendering to WAV

The package ships a `sidi render` command, which renders a `.mid` file - or a script whose default export is a `File` from `@perry-rylance/midi` - to a 16-bit mono WAV:

```
npx sidi render song.ts --watch
```

| Option | |
| --- | --- |
| `--watch` | Re-render whenever the file changes - or, for a script, anything it imports (outside `node_modules`). |
| `--out-dir <dir>` | Directory to write to. Defaults to `./rendered`; the file is named after the input. |
| `--output <file>` | Exact path of the WAV, instead of `<out-dir>/<name>.wav`. |
| `--sample-rate <hz>` | Defaults to 44100. |

In a terminal, a progress bar is drawn while the render runs. Either way it finishes by printing the path written, how long the render took and, in brackets, how much audio that produced and how many times faster than real time that is - e.g. `Rendered /path/to/rendered/song.wav in 0:07 (3:05 @ 26.43x)`. Times are `M:ss`.

The file must be the first argument after `render`. Any option not listed is left for your script, which can read it from `process.argv`, e.g. `npx sidi render snare.ts --patch toosh --watch`.

`--watch` follows what your script imports (`import`, `import()` and `require`), however deep. Files it loads any other way - read with `fs`, say, or fetched - aren't watched, so changing one won't re-render until you save the script (or something it imports) again.

To render TypeScript, install [tsx](https://www.npmjs.com/package/tsx) in your project (`npm install --save-dev tsx`) - `sidi render` finds and uses it by itself. JavaScript and `.mid` files need nothing extra.

Your script is loaded by Node, not your bundler, so Node's module rules apply even with tsx. In particular, in a `"type": "module"` project a named import from a CommonJS dependency only works if Node can detect that export; if it can't, you'll get `Named export '…' not found`, and need `import pkg from "…"` instead (or an ESM build of the dependency).

The same thing is available from code, in Node, as `@perry-rylance/sidi/render`:

```ts
import { renderFile, watchFile } from "@perry-rylance/sidi/render";

await renderFile("song.mid", { outDir: "rendered" });    // resolves to the path written

const watcher = watchFile("song.ts", { outDir: "rendered", onRender: (error) => console.log(error ?? "Rendered") });
// ...
watcher.close();
```

| Export | |
| --- | --- |
| `renderFile(input, options?)` | Renders a `.mid` or script to a WAV, in this process. Options: `outDir`, `output`, `sampleRate`, and `onProgress(samplesRendered, totalSamples)`, called about once per second of audio. |
| `watchFile(input, options?)` | Renders now and on every change to the file or the files it imports (as `--watch` does), each time in a fresh process (so edits are always picked up, and tsx is used for TypeScript). Also takes `args` for your script, and `onRender`. |
| `renderMidiToWavFile(midi, outputPath, options?)` | Renders a `File` you already have. |
| `loadMidiFile(filename)` | Loads a `.mid`, or a script's default export, as a `File`. |

If you want samples rather than a file, `renderMidiToPcm(midi, sampleRate?)` from the main entry resolves to a `Float32Array`.

Within this repo, `npm run midi:render -- examples/song.example.ts --watch` runs the same command from source.

For a composition workflow in VS Code, I highly recommend getting the [AudioLens](https://marketplace.visualstudio.com/items?itemName=simzhou.audiolens) extension.

## Building

### reSID (libresidfp)

`libresidfp-main` (at the repo root) is a git submodule of [libsidplayfp/libresidfp](https://github.com/libsidplayfp/libresidfp), pinned to a specific commit. After cloning, or after resetting the submodule, run from the repo root:
```
git submodule update --init
node scripts/setup-libresidfp.js
```
This applies the Emscripten single-threaded filter-init patch and generates the config headers (`siddefs-fp.h`, `residfp/sidversion.h`) that libresidfp's autotools build would normally produce.

### Building the WASM module
Requires an [Emscripten SDK](https://emscripten.org/docs/getting_started/downloads.html) on your `PATH`. From `sidi-web`, run:
```
npm run build:wasm
```
This compiles `agents/SID_bindings.cpp` against `../libresidfp-main/src` into `compiled/libresidfp.js`.

## Tests

### Requirements
- You'll need to have run `npm install`
- The compiled WASM module must exist at `compiled/libresidfp.js` (see above)

### Running
- `npm test` runs the unit tests against `src/`.
- `npm run typecheck` type-checks the whole project.
- `npm run test:dist` builds the package, then checks the built output the way a consumer would: `attw` for type resolution, then real Chromium, Firefox and WebKit, and real Node on each supported version: 22, 24 and 26 (the worklet and library load and render, the Vite asset URL resolves, the `sidi` CLI publishes the worklet and renders WAVs). The browser and Node tests run in Docker containers (`docker compose`), so you'll need Docker running. `npm run test:dist:node` runs just the Node matrix.

`npm publish` runs all three first (`prepublishOnly`), and stops if any fail.
