import path from "path";
import fs from "fs";
import { build } from "vite";
import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";

const ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT, "src");
const ENTRY = path.join(SRC_DIR, "SidiAudioWorkletProcessor.ts");
const OUT_DIR = path.join(ROOT, "dist");
const OUT_FILE = "SidiAudioWorkletProcessor.js";
const LIBRARY_ENTRY = path.join(SRC_DIR, "index.ts");
const HELPER_ENTRY = path.join(SRC_DIR, "helper.ts");
const GRAMMAR_ENTRY = path.join(SRC_DIR, "Grammar.ts");
const RENDER_ENTRY = path.join(SRC_DIR, "render.ts");
const HELPER_PLACEHOLDER = "__SIDI_WORKLET_URL__";
// NB: The peer dependency is left as an import in everything but the worklet (a self-contained script, which is
// only ever handed bytes). Bundling a private copy would break `instanceof` against the consumer's own install:
// MidiInterpreter would silently ignore every event in a File they built, and Grammar's events wouldn't be
// ControllerEvents as far as their copy is concerned.
const MIDI_EXTERNAL = /^@perry-rylance\/midi(\/|$)/;
// NB: Explicit extensions so Node never has to guess the module format (package.json has no "type").
const LIBRARY_OUT_FILES = { es: "index.mjs", cjs: "index.cjs" } as const;
const GRAMMAR_OUT_FILES = { es: "grammar.mjs", cjs: "grammar.cjs" } as const;

async function buildScript() {
    await build({
        configFile: false,
        build: {
            lib: {
                entry: ENTRY,
                name: "SidiAudioWorkletProcessor",
                formats: ["iife"],
                fileName: () => OUT_FILE,
            },
            outDir: OUT_DIR,
            emptyOutDir: false,
            minify: false,
            rollupOptions: {
                // NB: libresidfp.js has Node-only fallback paths (guarded by ENVIRONMENT_IS_NODE)
                // that never run in the worklet, but the bundler still tries to resolve them.
                external: ["fs", "path"],
            },
        },
    });
}

// NB: ESM only - the helper is main-thread browser code, and is a separate entry so importing it never pulls in
// the WASM/Processor bundle. It must keep `new URL("./SidiAudioWorkletProcessor.js", import.meta.url)` intact
// for the consumer's bundler to find.
async function buildHelper() {
    await build({
        configFile: false,
        build: {
            lib: {
                entry: HELPER_ENTRY,
                formats: ["es"],
                fileName: () => "helper.mjs",
            },
            outDir: OUT_DIR,
            emptyOutDir: false,
            minify: false,
        },
    });

    const file = path.join(OUT_DIR, "helper.mjs");
    const source = fs.readFileSync(file, "utf8");
    // NB: Tolerates the bundler keeping the @vite-ignore comment, or rewriting `import.meta.url` to `"" + import.meta.url`
    const placeholder = new RegExp(`new URL\\(\\s*(?:/\\*[^*]*\\*/\\s*)?"${HELPER_PLACEHOLDER}",\\s*(?:"" \\+ )?import\\.meta\\.url\\s*\\)`);

    if (!placeholder.test(source))
        throw new Error(`dist/helper.mjs doesn't contain the worklet URL placeholder - the bundler rewrote it, so consumers' bundlers can't find the worklet`);

    fs.writeFileSync(file, source.replace(placeholder, `new URL("./${OUT_FILE}", import.meta.url)`));
}

// NB: libresidfp.js (Emscripten) detects Node and then reaches for CommonJS globals - __dirname and require -
// which don't exist in an ES module. Shim them, in Node only. A static `import "node:module"` would break
// the same file in browsers, so this goes via process.getBuiltinModule (Node 22.3+; see "engines").
const ES_NODE_SHIM = `var __sidiNode = typeof process === "object" && process.versions && process.versions.node && process.getBuiltinModule;
var require = __sidiNode ? process.getBuiltinModule("module").createRequire(import.meta.url) : undefined;
var __dirname = __sidiNode ? process.getBuiltinModule("path").dirname(process.getBuiltinModule("url").fileURLToPath(import.meta.url)) : undefined;
`;

async function buildLibrary(format: keyof typeof LIBRARY_OUT_FILES) {
    await build({
        configFile: false,
        build: {
            lib: {
                entry: LIBRARY_ENTRY,
                formats: [format],
                fileName: () => LIBRARY_OUT_FILES[format],
            },
            outDir: OUT_DIR,
            emptyOutDir: false,
            minify: false,
            rollupOptions: {
                external: ["fs", "path", MIDI_EXTERNAL],
                output: format === "es" ? { banner: ES_NODE_SHIM } : {},
            },
        },
    });
}

// NB: A separate entry (@perry-rylance/sidi/grammar) so importing the events never pulls in the WASM/Processor
// bundle - it's only a handful of small ControllerEvent subclasses.
async function buildGrammar(format: keyof typeof GRAMMAR_OUT_FILES) {
    await build({
        configFile: false,
        build: {
            lib: {
                entry: GRAMMAR_ENTRY,
                formats: [format],
                fileName: () => GRAMMAR_OUT_FILES[format],
            },
            outDir: OUT_DIR,
            emptyOutDir: false,
            minify: false,
            rollupOptions: {
                external: [MIDI_EXTERNAL],
            },
        },
    });
}

// NB: ESM only - Node-only code behind the `sidi render` command, also importable as @perry-rylance/sidi/render. Its
// import of the library entry is pointed at the built ./index.mjs next door rather than bundled, so the package
// carries one copy of the WASM, and a consumer using both entries gets the same Processor class from each.
async function buildRender() {
    await build({
        configFile: false,
        plugins: [{
            name: "sidi-library-external",
            enforce: "pre",
            resolveId(source, importer) {
                if (importer && path.resolve(path.dirname(importer), source) === LIBRARY_ENTRY.replace(/\.ts$/, ""))
                    return { id: `./${LIBRARY_OUT_FILES.es}`, external: true };
            },
        }],
        build: {
            lib: {
                entry: RENDER_ENTRY,
                formats: ["es"],
                fileName: () => "render.mjs",
            },
            outDir: OUT_DIR,
            emptyOutDir: false,
            minify: false,
            rollupOptions: {
                external: [/^node:/, MIDI_EXTERNAL],
            },
        },
    });

    const source = fs.readFileSync(path.join(OUT_DIR, "render.mjs"), "utf8");

    if (!source.includes(`from "./${LIBRARY_OUT_FILES.es}"`))
        throw new Error(`dist/render.mjs doesn't import ./${LIBRARY_OUT_FILES.es} - the library (and its WASM) was bundled into it`);
}

// NB: Declarations are bundled into self-contained files rather than emitted one-per-source-file, so the
// package exposes only what's public, ships no "../compiled/..." relative imports, and can give each module
// format its own correctly-typed file: index.d.mts (ESM) and index.d.cts (CJS). The worklet is a plain
// script with no runtime exports, so it only needs its options type, as SidiAudioWorkletProcessor.d.ts.
async function buildDeclarations() {
    const tsconfig = path.join(ROOT, "tsconfig.json");

    // NB: Stale outputs from earlier builds (e.g. one-file-per-source declarations) must not linger in the package.
    for (const file of fs.readdirSync(OUT_DIR))
        if (/\.d\.(ts|mts|cts)$/.test(file))
            fs.rmSync(path.join(OUT_DIR, file));

    const bundleOf = (input: string, name: string) => rolldown({
        input: { [name]: input },
        plugins: [dts({ emitDtsOnly: true, tsconfig })],
        // NB: Left as an import (it's a peer dependency) so consumers' File type is the same one they installed
        external: [MIDI_EXTERNAL],
    });

    // NB: rolldown-plugin-dts only bundles in "es" format. That's fine: a bundled declaration file has no relative
    // imports left, so the same text is a valid .d.cts - what matters to TypeScript is the file extension.
    const library = await bundleOf(LIBRARY_ENTRY, "index");
    await library.write({ dir: OUT_DIR, format: "es", entryFileNames: "[name].mjs" });
    fs.copyFileSync(path.join(OUT_DIR, "index.d.mts"), path.join(OUT_DIR, "index.d.cts"));

    const grammar = await bundleOf(GRAMMAR_ENTRY, "grammar");
    await grammar.write({ dir: OUT_DIR, format: "es", entryFileNames: "[name].mjs" });
    fs.copyFileSync(path.join(OUT_DIR, "grammar.d.mts"), path.join(OUT_DIR, "grammar.d.cts"));

    const helper = await bundleOf(HELPER_ENTRY, "helper");
    await helper.write({ dir: OUT_DIR, format: "es", entryFileNames: "[name].mjs" });

    const render = await bundleOf(RENDER_ENTRY, "render");
    await render.write({ dir: OUT_DIR, format: "es", entryFileNames: "[name].mjs" });

    // NB: The worklet's types are a plain .d.ts - the JS is a classic script, not an ES module or CJS module
    const worklet = await bundleOf(ENTRY, "SidiAudioWorkletProcessor");
    await worklet.write({ dir: OUT_DIR, format: "es", entryFileNames: "[name].mjs" });
    fs.renameSync(path.join(OUT_DIR, "SidiAudioWorkletProcessor.d.mts"), path.join(OUT_DIR, "SidiAudioWorkletProcessor.d.ts"));
}

async function main() {
    await buildScript();
    await buildLibrary("es");
    await buildLibrary("cjs");
    await buildGrammar("es");
    await buildGrammar("cjs");
    await buildHelper();
    await buildRender();
    await buildDeclarations();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
