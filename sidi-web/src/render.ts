// NB: Node-only entry point (@perry-rylance/sidi/render) behind the `sidi render` command: renders a MIDI file, or a
// script whose default export is one, to a WAV on disk, optionally re-rendering whenever the input changes.
// Deliberately free of runtime dependencies (the WAV header is written by hand, arguments parsed by node:util)
// so shipping it costs consumers of the browser entries nothing.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { File } from "@perry-rylance/midi";
// NB: Via the library entry rather than the individual sources, so the build can leave this as an import of
// dist/index.mjs instead of bundling a second copy of the WASM (see buildRender in scripts/build-worklet.ts).
import { createSIDModule, Processor, SidChipAdapter } from "./index";

export interface RenderOptions
{
    /** Sample rate of the WAV, in Hz (default 44100). */
    sampleRate?: number;
}

export interface RenderFileOptions extends RenderOptions
{
    /** Directory the WAV is written to, created if missing (default `./rendered`). */
    outDir?: string;

    /** Exact path of the WAV. Overrides `outDir`; by default it's the input's name with a .wav extension. */
    output?: string;
}

export interface WatchOptions extends RenderFileOptions
{
    /** Extra command line arguments for the input script, which can read them from `process.argv`. */
    args?: string[];

    /** Called after every render attempt, with the error if it failed. */
    onRender?: (error?: Error) => void;
}

export interface Watcher
{
    close(): void;
}

const DEFAULT_SAMPLE_RATE = 44100;
const DEFAULT_OUT_DIR = "rendered";
const WAV_HEADER_BYTES = 44;
const TYPESCRIPT_EXTENSIONS = [".ts", ".mts", ".cts", ".tsx"];
// NB: Marks a process as a render spawned by this module - it must render once, in-process, and exit.
const CHILD_ENV = "SIDI_RENDER_CHILD";
// NB: src/ and dist/ sit at the same depth, so this finds the bin from either
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "sidi.mjs");

const USAGE = `Usage: sidi render <file> [options]

Renders a .mid file, or a script (.ts, .js, .mjs...) whose default export is a File
from @perry-rylance/midi, to a WAV. TypeScript needs tsx installed in your project.

Options:
  --watch               Re-render whenever the file changes
  --out-dir <dir>       Directory to write to (default: ./rendered)
  --output <file>       Exact path of the WAV, instead of <out-dir>/<name>.wav
  --sample-rate <hz>    Sample rate (default: 44100)
  -h, --help            Show this

<file> must come before any other argument. Options not listed here are left for
the input script, which can read them from process.argv.`;

/** Loads a .mid file, or imports a script and takes its default export (a File, or a promise of one). */
export async function loadMidiFile(filename: string): Promise<File>
{
    const absolutePath = path.resolve(filename);

    if (!fs.existsSync(absolutePath))
        throw new Error(`File not found: ${absolutePath}`);

    if (path.extname(absolutePath).toLowerCase() === ".mid")
    {
        const buffer = fs.readFileSync(absolutePath);
        return File.fromArrayBuffer(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
    }

    const imported = await import(pathToFileURL(absolutePath).href);
    let midi = await imported.default;

    // NB: A script compiled to CommonJS arrives as { default: module.exports }, with its own default export nested
    if (!(midi instanceof File) && midi && typeof midi === "object" && "default" in midi)
        midi = await midi.default;

    if (!(midi instanceof File))
        throw new Error(`${absolutePath} must have a default export of type File, from @perry-rylance/midi`);

    return midi;
}

function wavHeader(dataBytes: number, sampleRate: number): Buffer
{
    const header = Buffer.alloc(WAV_HEADER_BYTES);
    const bytesPerSample = Int16Array.BYTES_PER_ELEMENT;

    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(WAV_HEADER_BYTES - 8 + dataBytes, 4);
    header.write("WAVE", 8, "ascii");
    header.write("fmt ", 12, "ascii");
    header.writeUInt32LE(16, 16);                           // fmt chunk size
    header.writeUInt16LE(1, 20);                            // PCM
    header.writeUInt16LE(1, 22);                            // mono
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * bytesPerSample, 28);  // byte rate
    header.writeUInt16LE(bytesPerSample, 32);               // block align
    header.writeUInt16LE(bytesPerSample * 8, 34);           // bits per sample
    header.write("data", 36, "ascii");
    header.writeUInt32LE(dataBytes, 40);

    return header;
}

/**
 * Renders `midi` to a 16-bit mono WAV at `outputPath`, creating its directory if needed. Tracks are flattened
 * into one first (in place), since that's what the emulator plays.
 */
export async function renderMidiToWavFile(midi: File, outputPath: string, options: RenderOptions = {}): Promise<void>
{
    const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;

    midi.tracks.flatten();

    const module = await createSIDModule();
    const sid = new SidChipAdapter(new module.SID());
    const processor = new Processor(sid, midi, sampleRate);
    const buffer = new Int16Array(sampleRate);

    fs.mkdirSync(path.dirname(outputPath), { recursive: true });

    // NB: Streamed a second at a time, so a long render never sits in memory whole. The header needs the final
    // length, so a placeholder goes down first and is overwritten once that's known.
    const fd = fs.openSync(outputPath, "w");

    try
    {
        let dataBytes = 0;
        let numSamplesWritten: number;

        fs.writeSync(fd, wavHeader(0, sampleRate));

        while ((numSamplesWritten = processor.process(buffer)))
        {
            // NB: WAV is little-endian, as is an Int16Array on every platform Node supports
            const byteLength = numSamplesWritten * buffer.BYTES_PER_ELEMENT;

            fs.writeSync(fd, Buffer.from(buffer.buffer, buffer.byteOffset, byteLength));
            dataBytes += byteLength;
        }

        fs.writeSync(fd, wavHeader(dataBytes, sampleRate), 0, WAV_HEADER_BYTES, 0);
    }
    finally
    {
        fs.closeSync(fd);
    }
}

function getOutputPath(input: string, options: RenderFileOptions): string
{
    if (options.output)
        return path.resolve(options.output);

    return path.join(path.resolve(options.outDir ?? DEFAULT_OUT_DIR), `${path.basename(input, path.extname(input))}.wav`);
}

/**
 * Renders a .mid file, or a script whose default export is a File, to a WAV. Resolves to the path written.
 *
 * NB: The script is imported into this process, so it needs to be something this process can import (TypeScript
 * needs a loader such as tsx), and - modules being cached - a second call won't see changes made to it. Use
 * `watchFile`, or the `sidi render` command, for either.
 */
export async function renderFile(input: string, options: RenderFileOptions = {}): Promise<string>
{
    const outputPath = getOutputPath(input, options);

    await renderMidiToWavFile(await loadMidiFile(input), outputPath, options);

    return outputPath;
}

function isTypeScript(filename: string): boolean
{
    return TYPESCRIPT_EXTENSIONS.includes(path.extname(filename).toLowerCase());
}

function isTsxActive(): boolean
{
    return process.execArgv.some((arg) => /(^|[\\/=])tsx([\\/]|$)/.test(arg));
}

// NB: tsx is an optional peer dependency. It's looked for where the consumer would have installed it - their
// working directory, then alongside the input - before falling back to wherever this package can see one.
function resolveTsx(input: string): string | null
{
    for (const from of [process.cwd(), path.dirname(path.resolve(input)), path.dirname(BIN)])
    {
        try
        {
            return pathToFileURL(createRequire(path.join(from, "noop.js")).resolve("tsx")).href;
        }
        catch
        {
            // NB: Not installed there, try the next place
        }
    }

    return null;
}

function getLoaderArgs(input: string, tsxActive: boolean = isTsxActive()): string[]
{
    if (!isTypeScript(input) || tsxActive)
        return [];

    const tsx = resolveTsx(input);

    // NB: Without tsx the render is still attempted - recent Node can run simple TypeScript by itself
    return tsx ? ["--import", tsx] : [];
}

// NB: Renders run in a fresh child process, one per render, rather than re-importing the input in this one.
// Node's ESM loader (and tsx's, which ignores cache-busting query strings) caches modules for the lifetime of
// the process, so an in-process re-import would keep returning the stale, first-loaded version of the input. A
// fresh process also sidesteps createSIDModule() registering a new process-level "uncaughtException" listener
// on every call (see compiled/libresidfp.js) - reusing one process across many renders would otherwise leak
// listeners until Node's MaxListeners warning fires. It's also where tsx gets switched on for TypeScript input.
//
// NB: `command` is the script to run, plus any arguments that go ahead of the render's own (eg. the bin's
// "render"). `inheritExecArgv` hands the child this process's own Node flags. That's right when re-running the
// script this process is running (they're what got it running - under `tsx scripts/render.ts` they are tsx),
// and wrong for anything else: flags such as `-e <code>` or `--input-type` would have the child run the
// caller's program again instead of `command`, each copy spawning the next.
function renderInChildProcess(command: string[], args: string[], inheritExecArgv: boolean): Promise<void>
{
    // NB: A render never needs to spawn another. Refusing outright means a mistake here can't become a fork bomb.
    if (process.env[CHILD_ENV] === "1")
        return Promise.reject(new Error("A render process can't start another render"));

    const nodeArgs = inheritExecArgv
        ? [...process.execArgv, ...getLoaderArgs(args[0])]
        : getLoaderArgs(args[0], false);

    return new Promise((resolve, reject) =>
    {
        const child = spawn(process.execPath, [...nodeArgs, ...command, ...args], {
            stdio: "inherit",
            env: { ...process.env, [CHILD_ENV]: "1" },
        });

        child.on("error", reject);
        child.on("exit", (code) =>
        {
            if (code === 0)
                resolve();
            else
                reject(new Error(`Render exited with code ${code}`));
        });
    });
}

function watchAndRender(input: string, render: () => Promise<void>, onRender: (error?: Error) => void): Watcher
{
    const absolutePath = path.resolve(input);
    const dir = path.dirname(absolutePath);
    const base = path.basename(absolutePath);

    let pending = false;
    let rerenderQueued = false;
    let closed = false;
    let debounceTimer: NodeJS.Timeout | null = null;

    const rerender = async () =>
    {
        if (closed)
            return;

        if (pending)
        {
            rerenderQueued = true;
            return;
        }

        pending = true;
        rerenderQueued = false;

        try
        {
            await render();
            onRender();
        }
        catch (error)
        {
            onRender(error instanceof Error ? error : new Error(String(error)));
        }
        finally
        {
            pending = false;

            if (rerenderQueued)
                rerender();
        }
    };

    // NB: Watches the containing directory rather than the file itself - editors that save atomically (write
    // to a temp file, then rename over the target) replace the file's inode, which breaks a watch held on the
    // file path directly.
    const watcher = fs.watch(dir, { persistent: true }, (_eventType, changedFilename) =>
    {
        if (changedFilename !== base)
            return;

        if (debounceTimer)
            clearTimeout(debounceTimer);

        debounceTimer = setTimeout(rerender, 100);
    });

    rerender();

    return {
        close()
        {
            closed = true;

            if (debounceTimer)
                clearTimeout(debounceTimer);

            watcher.close();
        },
    };
}

/**
 * Renders `input` now, and again every time it changes, until the returned watcher is closed. Each render runs
 * `sidi render` in a fresh process, so edits to a script are always picked up and TypeScript works
 * whenever tsx is installed.
 */
export function watchFile(input: string, options: WatchOptions = {}): Watcher
{
    const args = [input];

    if (options.outDir !== undefined)
        args.push("--out-dir", options.outDir);

    if (options.output !== undefined)
        args.push("--output", options.output);

    if (options.sampleRate !== undefined)
        args.push("--sample-rate", String(options.sampleRate));

    args.push(...(options.args ?? []));

    return watchAndRender(input, () => renderInChildProcess([BIN, "render"], args, false), options.onRender ?? ((error) =>
    {
        if (error)
            console.error(error.message);
    }));
}

/**
 * The `sidi render` command line. `args` are its own arguments (the file onwards). `rerun` is the command that
 * got here, less those arguments - a render in a child process is this same command, run again.
 */
export async function runCli(args: string[], rerun: string[] = [process.argv[1]]): Promise<void>
{
    // NB: Unknown options are deliberately allowed: anything this doesn't consume is for the input script, which
    // can parse process.argv itself (eg. examples/snare.example.ts takes --patch). parseArgs can't know whether
    // an unknown option takes a value, so such a value comes back as a positional - hence <file> must be first.
    const { values, positionals } = parseArgs({
        args,
        strict: false,
        allowPositionals: true,
        options: {
            "watch": { type: "boolean" },
            "out-dir": { type: "string" },
            "output": { type: "string" },
            "sample-rate": { type: "string" },
            "help": { type: "boolean", short: "h" },
        },
    });

    if (values.help)
    {
        console.log(USAGE);
        return;
    }

    const input = positionals[0];

    if (!input || args[0] !== input)
        throw new Error(`Please supply a .mid or script file as the first argument\n\n${USAGE}`);

    const options: RenderFileOptions = {};

    if (typeof values["out-dir"] === "string")
        options.outDir = values["out-dir"];

    if (typeof values.output === "string")
        options.output = values.output;

    if (values["sample-rate"] !== undefined)
    {
        options.sampleRate = Number(values["sample-rate"]);

        if (!Number.isInteger(options.sampleRate) || options.sampleRate <= 0)
            throw new Error(`--sample-rate must be a positive whole number, got "${values["sample-rate"]}"`);
    }

    const isChild = process.env[CHILD_ENV] === "1";

    // NB: Said up front, once, rather than left to be worked out from whatever Node makes of the file
    if (!isChild && isTypeScript(input) && !isTsxActive() && !resolveTsx(input))
        console.error(`sidi render: tsx isn't installed, so Node is loading ${input} by itself - that only works for simple files. Install it with: npm install --save-dev tsx\n`);

    if (!isChild && values.watch)
    {
        console.log(`Watching ${path.resolve(input)} for changes...`);

        watchAndRender(input, () => renderInChildProcess(rerun, args, true), (error) =>
        {
            if (error)
                console.error(error.message);
        });

        return;
    }

    // NB: This process can't import TypeScript, but one started with tsx can
    if (!isChild && getLoaderArgs(input).length)
        return renderInChildProcess(rerun, args, true);

    console.log(`Rendered ${await renderFile(input, options)}`);
}
