// NB: Node-only entry point (@perry-rylance/sidi/render) behind the `sidi render` command: renders a MIDI file, or a
// script whose default export is one, to a WAV on disk, optionally re-rendering whenever the input changes.
// Deliberately free of runtime dependencies (the WAV header is written by hand, arguments parsed by node:util)
// so shipping it costs consumers of the browser entries nothing.

import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import nodeModule, { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { File, SetTempoEvent } from "@perry-rylance/midi";
// NB: Via the library entry rather than the individual sources, so the build can leave this as an import of
// dist/index.mjs instead of bundling a second copy of the WASM (see buildRender in scripts/build-worklet.ts).
import { createSIDModule, Processor, SidChipAdapter } from "./index";

export interface RenderOptions
{
    /** Sample rate of the WAV, in Hz (default 44100). */
    sampleRate?: number;

    /** Called as the render goes (about once per second of audio), with how many samples are done, out of how many. */
    onProgress?: (samplesRendered: number, totalSamples: number) => void;
}

export interface RenderFileOptions extends RenderOptions
{
    /** Directory the WAV is written to, created if missing (default `./rendered`). */
    outDir?: string;

    /** Exact path of the WAV. Overrides `outDir`; by default it's the input's name with a .wav extension. */
    output?: string;
}

// NB: No onProgress - a watcher's renders happen in other processes, which draw their own progress
export interface WatchOptions extends Omit<RenderFileOptions, "onProgress">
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
// NB: Set on a render spawned by a watcher, to the file descriptor of a pipe back to that watcher, on which the
// render should list the modules it loaded
const DEPENDENCIES_ENV = "SIDI_RENDER_DEPENDENCIES";
const DEPENDENCIES_FD = 3;
// NB: src/ and dist/ sit at the same depth, so this finds the bin from either
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "sidi.mjs");

// NB: An error whose message is the whole story - the command line was wrong, or a render process failed having
// already said why - so the command line reports it without a stack trace, which would only point back in here.
class CliError extends Error
{
    override name = "CliError";
}

const USAGE = `Usage: sidi render <file> [options]

Renders a .mid file, or a script (.ts, .js, .mjs...) whose default export is a File
from @perry-rylance/midi, to a WAV. TypeScript needs tsx installed in your project.

Options:
  --watch               Re-render whenever the file, or anything it imports, changes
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

    if (isMidi(absolutePath))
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

// NB: How many samples a (flattened) file comes to, for reporting progress against. Has to agree with Processor's
// Timeline, which rounds each delta against a running unrounded position - so the total is that position, rounded.
function countSamples(midi: File, sampleRate: number): number
{
    let bpm = 120;
    let seconds = 0;

    for (const event of midi.tracks[0].events)
    {
        seconds += event.delta / midi.resolution.ticksPerQuarterNote * 60 / bpm;

        if (event instanceof SetTempoEvent)
            bpm = event.bpm;
    }

    return Math.round(seconds * sampleRate);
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
    const totalSamples = options.onProgress ? countSamples(midi, sampleRate) : 0;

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

            options.onProgress?.(dataBytes / buffer.BYTES_PER_ELEMENT, totalSamples);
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

const PROGRESS_BAR_WIDTH = 30;

/** Milliseconds as M:ss, eg. 0:07 or 12:34. */
function formatDuration(milliseconds: number): string
{
    const seconds = Math.round(milliseconds / 1000);

    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// NB: Redrawn in place on one line, which only a terminal can do - piped or redirected, there's no bar, just
// the line saying it's done. The returned function draws it; call its clear() before printing anything else.
function createProgressBar(label: string): ((samplesRendered: number, totalSamples: number) => void) & { clear(): void }
{
    const stream = process.stdout;
    let lastLine = "";

    const draw = (samplesRendered: number, totalSamples: number) =>
    {
        if (!stream.isTTY)
            return;

        const fraction = totalSamples > 0 ? Math.min(samplesRendered / totalSamples, 1) : 0;
        const filled = Math.round(fraction * PROGRESS_BAR_WIDTH);
        const line = `${label} [${"█".repeat(filled)}${"░".repeat(PROGRESS_BAR_WIDTH - filled)}] ${String(Math.floor(fraction * 100)).padStart(3)}%`;

        if (line === lastLine)
            return;

        lastLine = line;
        stream.cursorTo(0);
        stream.write(line);
        stream.clearLine(1);
    };

    return Object.assign(draw, {
        clear()
        {
            if (!stream.isTTY || !lastLine)
                return;

            stream.cursorTo(0);
            stream.clearLine(0);
            lastLine = "";
        },
    });
}

function isMidi(filename: string): boolean
{
    return path.extname(filename).toLowerCase() === ".mid";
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

// NB: How a watcher learns what else to watch. Rather than guess at the input's imports by parsing it (which
// would mean reimplementing resolution - extensions, tsconfig paths, package exports - for whatever loader is
// in play), the render process notes every module that actually gets resolved, by whichever loader resolved
// it (Node, tsx...), and lists them on its way out, down a pipe the watcher opened for the purpose (so nothing
// is left on disk, whichever end dies first). Written synchronously on exit so that the list survives a render
// that fails part way through loading, eg. on a syntax error in an import - that's the very file the watcher
// needs to know about, to try again once it's fixed.
//
// NB: module.registerHooks arrived in Node 22.15, which is why that's the oldest Node supported.
function reportDependencies(fd: number): void
{
    const urls = new Set<string>();

    nodeModule.registerHooks({
        resolve(specifier, context, nextResolve)
        {
            const resolved = nextResolve(specifier, context);

            if (resolved.url.startsWith("file:"))
                urls.add(resolved.url);

            return resolved;
        },
    });

    process.on("exit", () =>
    {
        // NB: Installed packages aren't edited between renders, and there can be thousands of files in them
        const files = [...new Set([...urls].map((url) => fileURLToPath(url)))]
            .filter((file) => !file.split(path.sep).includes("node_modules"));

        try
        {
            fs.writeFileSync(fd, JSON.stringify(files));
        }
        catch
        {
            // NB: eg. the watcher has gone. If not, it carries on with the files it already knows about.
        }
    });
}

function parseDependencies(report: string): string[]
{
    try
    {
        const files: unknown = JSON.parse(report);

        return Array.isArray(files) ? files.filter((file) => typeof file === "string") : [];
    }
    catch
    {
        // NB: Never written - the render couldn't track its imports, or died before it could say
        return [];
    }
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
//
// NB: `onDependencies`, if given, is called once the render has finished - whether or not it worked - with the
// files it loaded (see reportDependencies).
function renderInChildProcess(command: string[], args: string[], inheritExecArgv: boolean, onDependencies?: (files: string[]) => void): Promise<void>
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
            stdio: ["inherit", "inherit", "inherit", ...(onDependencies ? ["pipe" as const] : [])],
            env: { ...process.env, [CHILD_ENV]: "1", ...(onDependencies ? { [DEPENDENCIES_ENV]: String(DEPENDENCIES_FD) } : {}) },
        });

        let report = "";

        const pipe = child.stdio[DEPENDENCIES_FD];

        if (pipe instanceof Readable)
            pipe.setEncoding("utf8").on("data", (chunk: string) => report += chunk);

        child.on("error", reject);
        // NB: "close" rather than "exit", which can arrive before the last of the report has been read
        child.on("close", (code) =>
        {
            onDependencies?.(parseDependencies(report));

            if (code === 0)
                resolve();
            else
                reject(new CliError(`Render exited with code ${code}`));
        });
    });
}

function modifiedSince(file: string, time: number): boolean
{
    try
    {
        return fs.statSync(file).mtimeMs > time;
    }
    catch
    {
        // NB: Deleted. Its directory is watched, so it'll be noticed if it comes back.
        return false;
    }
}

// NB: Changes whenever the file does - rewritten in place, replaced by another (an atomic save), or deleted
function fileState(file: string): string | null
{
    try
    {
        const stats = fs.statSync(file);

        return [stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(":");
    }
    catch
    {
        return null;
    }
}

type TrackedRender = (onDependencies: (files: string[]) => void) => Promise<void>;

function watchAndRender(input: string, render: TrackedRender, onRender: (error?: Error) => void): Watcher
{
    const entry = path.resolve(input);
    const watchers = new Map<string, fs.FSWatcher>();

    // NB: The input, plus whatever the last render said it loaded
    let watched = new Set([entry]);
    // NB: How each watched file stood when the latest render started
    let rendered = new Map<string, string | null>();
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

        // NB: Whatever change is waiting out its debounce has already happened, so this render covers it.
        // Letting the timer run on would render the same change twice.
        if (debounceTimer)
        {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }

        const startedAt = Date.now();
        rendered = new Map([...watched].map((file) => [file, fileState(file)]));
        let dependencies: string[] = [];
        let error: Error | undefined;

        try
        {
            await render((files) => dependencies = files);
        }
        catch (thrown)
        {
            error = thrown instanceof Error ? thrown : new Error(String(thrown));
        }

        // NB: A render that worked loaded everything it depends on, so its list replaces the last one (dropping
        // imports that have since been removed). One that failed may have stopped part way through loading, so
        // its list can only add to what's watched - else fixing a file it never reached wouldn't re-render.
        watched = new Set([entry, ...dependencies, ...(error ? watched : [])]);
        watch();

        // NB: Which files matter is only known once a render has finished, so a change made to one of them
        // while that render was running went unnoticed (nothing was watching it yet, or its event was for a
        // file not then of interest) - and the render may have loaded it either side of the change.
        if (!closed && [...watched].some((file) => modifiedSince(file, startedAt)))
            rerenderQueued = true;

        try
        {
            onRender(error);
        }
        finally
        {
            pending = false;

            if (rerenderQueued)
                rerender();
        }
    };

    // NB: Watches the containing directories rather than the files themselves - editors that save atomically
    // (write to a temp file, then rename over the target) replace the file's inode, which breaks a watch held
    // on the file path directly. One watcher per directory, however many of its files are of interest.
    const watch = () =>
    {
        if (closed)
            return;

        const dirs = new Set([...watched].map((file) => path.dirname(file)));

        for (const [dir, watcher] of watchers)
        {
            if (dirs.has(dir))
                continue;

            watcher.close();
            watchers.delete(dir);
        }

        for (const dir of dirs)
        {
            if (watchers.has(dir))
                continue;

            let watcher: fs.FSWatcher;

            try
            {
                watcher = fs.watch(dir, { persistent: true }, (_eventType, changedFilename) =>
                {
                    if (!changedFilename)
                        return;

                    const file = path.join(dir, changedFilename);

                    if (!watched.has(file))
                        return;

                    // NB: Events arrive some time after the change they're for, which can be after a render that
                    // covers it has started (eg. one queued because the file changed during the last render) -
                    // in which case the file is just as that render found it, and rendering again would only
                    // repeat it.
                    if (rendered.has(file) && rendered.get(file) === fileState(file))
                        return;

                    if (debounceTimer)
                        clearTimeout(debounceTimer);

                    debounceTimer = setTimeout(rerender, 100);
                });
            }
            catch (thrown)
            {
                // NB: Not being able to watch the input itself is fatal. An import's directory can come and go
                // (it's looked for again after the next render).
                if (dir === path.dirname(entry))
                    throw thrown;

                continue;
            }

            // NB: eg. the directory was deleted. Unhandled, this would take the whole process down.
            watcher.on("error", () =>
            {
                watcher.close();

                if (watchers.get(dir) === watcher)
                    watchers.delete(dir);
            });

            watchers.set(dir, watcher);
        }
    };

    watch();
    rerender();

    return {
        close()
        {
            closed = true;

            if (debounceTimer)
                clearTimeout(debounceTimer);

            for (const watcher of watchers.values())
                watcher.close();

            watchers.clear();
        },
    };
}

/**
 * Renders `input` now, and again every time it - or, for a script, any file it imports from outside
 * node_modules - changes, until the returned watcher is closed. Each render runs `sidi render` in a fresh
 * process, so edits are always picked up and TypeScript works whenever tsx is installed.
 *
 * NB: Only imports are followed. A file the script loads some other way (eg. reads with fs) isn't watched.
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

    return watchAndRender(input, (onDependencies) => renderInChildProcess([BIN, "render"], args, false, onDependencies), options.onRender ?? ((error) =>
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
        throw new CliError(`Please supply a .mid or script file as the first argument\n\n${USAGE}`);

    const options: RenderFileOptions = {};

    if (typeof values["out-dir"] === "string")
        options.outDir = values["out-dir"];

    if (typeof values.output === "string")
        options.output = values.output;

    if (values["sample-rate"] !== undefined)
    {
        options.sampleRate = Number(values["sample-rate"]);

        if (!Number.isInteger(options.sampleRate) || options.sampleRate <= 0)
            throw new CliError(`--sample-rate must be a positive whole number, got "${values["sample-rate"]}"`);
    }

    const isChild = process.env[CHILD_ENV] === "1";

    // NB: Said up front, once, rather than left to be worked out from whatever Node makes of the file
    if (!isChild && isTypeScript(input) && !isTsxActive() && !resolveTsx(input))
        console.error(`sidi render: tsx isn't installed, so Node is loading ${input} by itself - that only works for simple files. Install it with: npm install --save-dev tsx\n`);

    if (!isChild && values.watch)
    {
        console.log(`Watching ${path.resolve(input)}${isMidi(input) ? "" : " and its imports"} for changes...`);

        watchAndRender(input, (onDependencies) => renderInChildProcess(rerun, args, true, onDependencies), (error) =>
        {
            if (error)
                console.error(error.message);
        });

        return;
    }

    // NB: This process can't import TypeScript, but one started with tsx can
    if (!isChild && getLoaderArgs(input).length)
        return renderInChildProcess(rerun, args, true);

    if (isChild && process.env[DEPENDENCIES_ENV] && !isMidi(input))
        reportDependencies(Number(process.env[DEPENDENCIES_ENV]));

    const progress = createProgressBar(`Rendering ${path.basename(input)}`);
    const startedAt = performance.now();
    let samplesRendered = 0;

    progress(0, 0);

    try
    {
        const outputPath = await renderFile(input, {
            ...options,
            onProgress(done, total)
            {
                samplesRendered = done;
                progress(done, total);
            },
        });

        // NB: How long it took, then how much audio that made and how many times faster than real time that is
        const elapsed = performance.now() - startedAt;
        const audio = samplesRendered / (options.sampleRate ?? DEFAULT_SAMPLE_RATE) * 1000;
        const speed = elapsed > 0 ? audio / elapsed : 0;

        progress.clear();
        console.log(`Rendered ${outputPath} in ${formatDuration(elapsed)} (${formatDuration(audio)} @ ${speed.toFixed(2)}x)`);
    }
    catch (error)
    {
        // NB: So the error starts on a line of its own, not on the end of the bar
        progress.clear();
        throw error;
    }
}
