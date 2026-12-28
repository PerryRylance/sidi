import { describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";

const ROOT = path.resolve(__dirname, "..", "..");
const FIXTURE = path.join(ROOT, "tests", "fixtures", "boots-and-cats.mid");

// NB: Spawns a plain `node` rather than importing inside Vitest - vite-node transforms imported files and
// injects its own __dirname/require, which would mask exactly the Node-only failures this is here to catch.
// The consumer script renders a few seconds of audio through the exported API and prints a JSON summary.
const BODY = `
    const { readFileSync } = require("fs");
    const buffer = readFileSync(${JSON.stringify(FIXTURE)});
    const midi = midiPkg.File.fromArrayBuffer(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
    const module = await api.createSIDModule();
    const sid = new api.SidChipAdapter(new module.SID());
    const write = sid.write.bind(sid);
    let registerWrites = 0;
    sid.write = (...args) => { registerWrites++; return write(...args); };
    const processor = new api.Processor(sid, midi);
    // NB: The fixture's first note lands after the first second, so render enough to reach it
    const out = new Int16Array(44100 * 4);
    const written = processor.process(out);
    console.log(JSON.stringify({ written, registerWrites, nonSilent: out.some((s) => s !== 0), pal: api.ClockFrequencyHz.Pal }));
`;

function run(args: string[]): { status: number | null; stdout: string; stderr: string }
{
    const result = spawnSync(process.execPath, args, {
        cwd: ROOT,
        encoding: "utf8",
        // NB: Don't inherit an IDE debugger bootloader
        env: { ...process.env, NODE_OPTIONS: "" },
    });

    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function expectRendered({ status, stdout, stderr }: ReturnType<typeof run>)
{
    expect(stderr).not.toMatch(/Error/);
    expect(status).toBe(0);

    const summary = JSON.parse(stdout.trim().split("\n").pop()!);

    expect(summary.pal).toBe(985248);
    expect(summary.written).toBeGreaterThan(0);
    expect(summary.nonSilent).toBe(true);
    // NB: The chip's DC offset alone is "non silent". Register writes prove the consumer's own File - built with
    // their install of @perry-rylance/midi, not a copy bundled into dist/ - was actually interpreted.
    expect(summary.registerWrites).toBeGreaterThan(0);
}

describe("built library in Node (dist/)", () =>
{
    it("works when imported as an ES module (dist/index.mjs)", () =>
    {
        const url = pathToFileURL(path.join(ROOT, "dist", "index.mjs")).href;
        const script = `
            import midiPkg from "@perry-rylance/midi";
            import * as api from ${JSON.stringify(url)};
            const require = (await import("module")).createRequire(import.meta.url);
            ${BODY}
        `;

        expectRendered(run(["--input-type=module", "-e", script]));
    });

    it("works when required as CommonJS (dist/index.cjs)", () =>
    {
        const file = path.join(ROOT, "dist", "index.cjs");
        const script = `
            (async () => {
                const midiPkg = require("@perry-rylance/midi");
                const api = require(${JSON.stringify(file)});
                ${BODY}
            })().catch((e) => { console.error(e); process.exit(1); });
        `;

        expectRendered(run(["-e", script]));
    });
});

// NB: The events must extend the consumer's own ControllerEvent, not a bundled copy - see MIDI_EXTERNAL in
// scripts/build-worklet.ts.
const GRAMMAR_BODY = `
    const event = new grammar.PulseWidthEvent(0, 1, 0x40);
    const toggle = new grammar.SawEvent(0, 2).enabled();
    console.log(JSON.stringify({
        isControllerEvent: event instanceof midiPkg.ControllerEvent,
        channel: Number(event.channel), controller: Number(event.controller), value: Number(event.value),
        toggleValue: Number(toggle.value),
    }));
`;

function expectGrammar({ status, stdout, stderr }: ReturnType<typeof run>)
{
    expect(stderr).not.toMatch(/Error/);
    expect(status).toBe(0);
    expect(JSON.parse(stdout.trim().split("\n").pop()!)).toEqual({ isControllerEvent: true, channel: 1, controller: 75, value: 0x40, toggleValue: 0x7f });
}

describe("built grammar in Node (dist/)", () =>
{
    it("works when imported as an ES module (dist/grammar.mjs)", () =>
    {
        const url = pathToFileURL(path.join(ROOT, "dist", "grammar.mjs")).href;
        const script = `
            import midiPkg from "@perry-rylance/midi";
            import * as grammar from ${JSON.stringify(url)};
            ${GRAMMAR_BODY}
        `;

        expectGrammar(run(["--input-type=module", "-e", script]));
    });

    it("works when required as CommonJS (dist/grammar.cjs)", () =>
    {
        const file = path.join(ROOT, "dist", "grammar.cjs");
        const script = `
            const midiPkg = require("@perry-rylance/midi");
            const grammar = require(${JSON.stringify(file)});
            ${GRAMMAR_BODY}
        `;

        expectGrammar(run(["-e", script]));
    });

    it.each(["grammar.mjs", "grammar.cjs"])("doesn't bundle @perry-rylance/midi or the WASM into %s", (file) =>
    {
        expect(fs.statSync(path.join(ROOT, "dist", file)).size).toBeLessThan(20_000);
    });
});
