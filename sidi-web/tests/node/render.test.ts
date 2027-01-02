import { afterEach, describe, expect, it, vi } from "vitest";
import { ChildProcess, spawn, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

const ROOT = path.resolve(__dirname, "..", "..");
const CLI = path.join(ROOT, "bin", "sidi.mjs");
const RENDER = path.join(ROOT, "dist", "render.mjs");
const MIDI_FIXTURE = path.join(ROOT, "tests", "fixtures", "boots-and-cats.mid");
const TS_FIXTURE = path.join(ROOT, "tests", "fixtures", "grammar-song.ts");

// NB: Don't inherit an IDE debugger bootloader
const ENV = { ...process.env, NODE_OPTIONS: "" };

// NB: Every test here starts at least one Node process, and the .mid fixture is half a minute of audio
vi.setConfig({ testTimeout: 60_000 });

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "sidi-render-"));

function run(...args: string[])
{
    // NB: A plain `node`, as a consumer would run the bin - nothing here has tsx (or Vitest) loaded
    const result = spawnSync(process.execPath, [CLI, "render", ...args], { cwd: ROOT, encoding: "utf8", env: ENV });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function readWav(file: string)
{
    const bytes = fs.readFileSync(file);
    const samples = new Int16Array(bytes.buffer.slice(bytes.byteOffset + 44, bytes.byteOffset + bytes.length));
    let min = 0, max = 0;

    for (const sample of samples)
    {
        min = Math.min(min, sample);
        max = Math.max(max, sample);
    }

    return {
        riff: bytes.toString("ascii", 0, 4),
        riffSize: bytes.readUInt32LE(4),
        wave: bytes.toString("ascii", 8, 16),
        format: bytes.readUInt16LE(20),
        channels: bytes.readUInt16LE(22),
        sampleRate: bytes.readUInt32LE(24),
        bitsPerSample: bytes.readUInt16LE(34),
        dataSize: bytes.readUInt32LE(40),
        fileSize: bytes.length,
        numSamples: samples.length,
        // NB: The chip idles at a negative DC offset, so only actual notes swing the output well above zero
        hasAudio: max > 1000 && min < -1000,
    };
}

function expectWav(file: string, sampleRate: number = 44100)
{
    const wav = readWav(file);

    expect(wav).toMatchObject({ riff: "RIFF", wave: "WAVEfmt ", format: 1, channels: 1, sampleRate, bitsPerSample: 16, hasAudio: true });
    expect(wav.dataSize).toBe(wav.fileSize - 44);
    expect(wav.riffSize).toBe(wav.fileSize - 8);
    expect(wav.numSamples).toBeGreaterThan(sampleRate / 4);

    return wav;
}

describe("sidi render", () =>
{
    it("renders a .mid file to <out-dir>/<name>.wav", () =>
    {
        const outDir = path.join(tmp(), "nested");
        const { status, stdout, stderr } = run(MIDI_FIXTURE, "--out-dir", outDir);

        expect(stderr).toBe("");
        expect(status).toBe(0);
        expect(stdout).toContain(path.join(outDir, "boots-and-cats.wav"));
        // NB: Not a terminal, so no progress bar - just the one line, ending with how long it took (M:ss), how
        // much audio that made and how that compares
        const summary = stdout.match(/^Rendered .+boots-and-cats\.wav in \d+:\d{2} \((\d+):(\d{2}) @ \d+\.\d{2}x\)\n$/);

        expect(summary).not.toBeNull();

        const wav = expectWav(path.join(outDir, "boots-and-cats.wav"));

        expect(Number(summary![1]) * 60 + Number(summary![2])).toBe(Math.round(wav.numSamples / 44100));
    });

    it("renders a TypeScript file's default export, switching tsx on itself", () =>
    {
        const output = path.join(tmp(), "song.wav");
        const { status, stderr } = run(TS_FIXTURE, "--output", output);

        expect(stderr).toBe("");
        expect(status).toBe(0);
        expectWav(output);
    });

    it("honours --sample-rate", () =>
    {
        const output = path.join(tmp(), "song.wav");
        const { status } = run(TS_FIXTURE, "--output", output, "--sample-rate", "22050");

        expect(status).toBe(0);
        expectWav(output, 22050);
    });

    it("leaves options it doesn't know for the input script", () =>
    {
        const output = path.join(tmp(), "song.wav");
        const { status, stderr } = run(TS_FIXTURE, "--patch", "toosh", "--output", output);

        expect(stderr).toBe("");
        expect(status).toBe(0);
        expectWav(output);
    });

    it("fails with usage when there's no file", () =>
    {
        const { status, stderr } = run();

        expect(status).toBe(1);
        expect(stderr).toContain("Usage: sidi render");
    });

    it("fails when the file doesn't exist", () =>
    {
        const { status, stderr } = run(path.join(tmp(), "missing.mid"));

        expect(status).toBe(1);
        expect(stderr).toContain("File not found");
    });

    it("fails when a script's default export isn't a File", () =>
    {
        const script = path.join(tmp(), "not-midi.mjs");
        fs.writeFileSync(script, "export default 42;\n");

        const { status, stderr } = run(script);

        expect(status).toBe(1);
        expect(stderr).toContain("must have a default export of type File");
    });

    it("prints usage for --help", () =>
    {
        const { status, stdout } = run("--help");

        expect(status).toBe(0);
        expect(stdout).toContain("Usage: sidi render");
    });

    describe("--watch", () =>
    {
        let child: ChildProcess | undefined;

        afterEach(() => child?.kill());

        const midiUrl = pathToFileURL(path.join(ROOT, "node_modules", "@perry-rylance", "midi", "dist", "index.js")).href;

        // NB: A longer note makes a longer WAV, so a stale (cached) module would show up as an unchanged size
        const song = (ticks: string | number, imports: string = "") => `
            import midi from ${JSON.stringify(midiUrl)};
            ${imports}
            export default new midi.File().tracks([
                new midi.Track().events([new midi.NoteOnEvent(0, 0, 60, 127), new midi.NoteOffEvent(${ticks}, 0, 60, 0)]),
            ]);
        `;

        function watch(script: string, output: string)
        {
            child = spawn(process.execPath, [CLI, "render", script, "--watch", "--output", output], { cwd: ROOT, env: ENV });

            const watching = child;
            const out = { stdout: "", stderr: "" };

            watching.stdout!.on("data", (chunk) => out.stdout += chunk);
            watching.stderr!.on("data", (chunk) => out.stderr += chunk);

            const waitFor = async (what: string, count: () => number, expected: number) =>
            {
                const deadline = Date.now() + 20_000;

                while (count() < expected)
                {
                    if (Date.now() > deadline)
                        throw new Error(`Timed out waiting for ${what} ${expected}.\nstdout: ${out.stdout}\nstderr: ${out.stderr}`);

                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
            };

            return {
                out,
                child: watching,
                waitForRenders: (count: number) => waitFor("render", () => out.stdout.split("Rendered ").length - 1, count),
                waitForFailures: (count: number) => waitFor("failure", () => out.stderr.split("Render exited with code").length - 1, count),
            };
        }

        it("re-renders when the file changes, picking up the new contents", async () =>
        {
            const dir = tmp();
            const script = path.join(dir, "song.mjs");
            const output = path.join(dir, "song.wav");

            fs.writeFileSync(script, song(480));

            const { out, child, waitForRenders } = watch(script, output);

            await waitForRenders(1);
            const first = readWav(output).numSamples;

            fs.writeFileSync(script, song(1920));

            await waitForRenders(2);

            expect(readWav(output).numSamples).toBeGreaterThan(first);
            expect(child.exitCode).toBeNull();
            expect(out.stderr).toBe("");
        });

        it("re-renders when a file it imports changes, however deep, in JavaScript", async () =>
        {
            const dir = tmp();
            const script = path.join(dir, "song.mjs");
            const output = path.join(dir, "song.wav");

            fs.mkdirSync(path.join(dir, "lib"));
            fs.writeFileSync(script, song("ticks", `import { ticks } from "./lib/length.mjs";`));
            fs.writeFileSync(path.join(dir, "lib", "length.mjs"), `export { ticks } from "../ticks.mjs";`);
            fs.writeFileSync(path.join(dir, "ticks.mjs"), `export const ticks = 480;`);

            const { out, child, waitForRenders } = watch(script, output);

            await waitForRenders(1);
            const first = readWav(output).numSamples;

            fs.writeFileSync(path.join(dir, "ticks.mjs"), `export const ticks = 1920;`);

            await waitForRenders(2);
            const second = readWav(output).numSamples;

            expect(second).toBeGreaterThan(first);

            // NB: A file in a directory of its own, so this is a second directory being watched
            fs.writeFileSync(path.join(dir, "lib", "length.mjs"), `export const ticks = 3840;`);

            await waitForRenders(3);

            expect(readWav(output).numSamples).toBeGreaterThan(second);
            expect(child.exitCode).toBeNull();
            expect(out.stderr).toBe("");
        });

        it("re-renders when a file it imports changes, in TypeScript", async () =>
        {
            const dir = tmp();
            const script = path.join(dir, "song.ts");
            const output = path.join(dir, "song.wav");

            // NB: As ES modules, so the song's default import of the MIDI library means the same as it does in .mjs
            fs.writeFileSync(path.join(dir, "package.json"), `{ "type": "module" }`);

            // NB: Extensionless, and an enum - only tsx can resolve and run this, so it's tsx's resolution being followed
            fs.writeFileSync(script, song("Length.Note", `import { Length } from "./length";`));
            fs.writeFileSync(path.join(dir, "length.ts"), `export enum Length { Note = 480 }`);

            const { out, child, waitForRenders } = watch(script, output);

            await waitForRenders(1);
            const first = readWav(output).numSamples;

            fs.writeFileSync(path.join(dir, "length.ts"), `export enum Length { Note = 1920 }`);

            await waitForRenders(2);

            expect(readWav(output).numSamples).toBeGreaterThan(first);
            expect(child.exitCode).toBeNull();
            expect(out.stderr).toBe("");
        });

        it("renders once a broken import is fixed, even if it has never rendered", async () =>
        {
            const dir = tmp();
            const script = path.join(dir, "song.mjs");
            const output = path.join(dir, "song.wav");

            fs.writeFileSync(script, song("ticks", `import { ticks } from "./ticks.mjs";`));
            fs.writeFileSync(path.join(dir, "ticks.mjs"), `export const ticks = ;`);

            const { child, waitForRenders, waitForFailures } = watch(script, output);

            await waitForFailures(1);

            expect(fs.existsSync(output)).toBe(false);

            fs.writeFileSync(path.join(dir, "ticks.mjs"), `export const ticks = 480;`);

            await waitForRenders(1);

            expectWav(output);
            expect(child.exitCode).toBeNull();
        });

        it("stops watching a file that's no longer imported", async () =>
        {
            const dir = tmp();
            const script = path.join(dir, "song.mjs");
            const output = path.join(dir, "song.wav");

            fs.writeFileSync(script, song("ticks", `import { ticks } from "./ticks.mjs";`));
            fs.writeFileSync(path.join(dir, "ticks.mjs"), `export const ticks = 480;`);

            const { out, waitForRenders } = watch(script, output);
            const renders = () => out.stdout.split("Rendered ").length - 1;

            await waitForRenders(1);

            fs.writeFileSync(script, song(480));

            await waitForRenders(2);

            // NB: "Rendered" is the render process talking. The watcher only drops the import once that process
            // has exited and reported what it loaded, a moment later.
            await new Promise((resolve) => setTimeout(resolve, 1000));

            expect(renders()).toBe(2);

            fs.writeFileSync(path.join(dir, "ticks.mjs"), `export const ticks = 1920;`);

            await new Promise((resolve) => setTimeout(resolve, 1500));

            expect(renders()).toBe(2);
        });
    });
});

describe("built renderer (dist/render.mjs)", () =>
{
    it("imports the library next door rather than bundling a second copy of the WASM", () =>
    {
        expect(fs.readFileSync(RENDER, "utf8")).toContain('from "./index.mjs"');
        expect(fs.statSync(RENDER).size).toBeLessThan(30_000);
    });

    it("renders programmatically", () =>
    {
        const outDir = tmp();
        const script = `
            import { loadMidiFile, renderFile, renderMidiToWavFile } from ${JSON.stringify(pathToFileURL(RENDER).href)};
            const progress = [];
            const written = await renderFile(${JSON.stringify(MIDI_FIXTURE)}, { outDir: ${JSON.stringify(outDir)}, onProgress: (done, total) => progress.push([done, total]) });
            const second = ${JSON.stringify(path.join(outDir, "second.wav"))};
            await renderMidiToWavFile(await loadMidiFile(${JSON.stringify(MIDI_FIXTURE)}), second, { sampleRate: 22050 });
            console.log(JSON.stringify({ written, progress }));
        `;

        const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", env: ENV });

        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        const { written, progress } = JSON.parse(result.stdout.trim().split("\n").pop()!);

        expect(written).toBe(path.join(outDir, "boots-and-cats.wav"));

        const full = expectWav(path.join(outDir, "boots-and-cats.wav"));

        // NB: Progress climbs, a chunk at a time, to exactly the total it was measured against all along
        expect(progress.length).toBeGreaterThan(1);
        expect(progress.every(([done, total]: number[], i: number) => total === full.numSamples && done > (progress[i - 1]?.[0] ?? 0))).toBe(true);
        expect(progress.at(-1)).toEqual([full.numSamples, full.numSamples]);
        const half = expectWav(path.join(outDir, "second.wav"), 22050);

        expect(Math.abs(full.numSamples - half.numSamples * 2)).toBeLessThan(44100);
    });

    it("watches programmatically, rendering in a child process until closed", async () =>
    {
        const output = path.join(tmp(), "song.wav");
        const script = `
            import { watchFile } from ${JSON.stringify(pathToFileURL(RENDER).href)};
            const watcher = watchFile(${JSON.stringify(TS_FIXTURE)}, {
                output: ${JSON.stringify(output)},
                onRender(error) {
                    watcher.close();
                    console.log(JSON.stringify({ error: error ? error.message : null }));
                },
            });
        `;

        // NB: Exiting by itself proves close() released the watcher - nothing else ends this process. Started with
        // `-e`, it also proves the render child is the bin, not this process's own flags (and so program) again.
        const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", env: ENV, timeout: 30_000, killSignal: "SIGKILL" });

        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout.trim().split("\n").pop()!)).toEqual({ error: null });
        expectWav(output);
    });
});
