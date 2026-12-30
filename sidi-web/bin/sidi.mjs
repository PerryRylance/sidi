#!/usr/bin/env node

// The package's command line. Usage: sidi <command> [...]
//   sidi publish <destination>    Copy the worklet script out of the package, for your app to serve
//   sidi render <file> [options]  Render a MIDI file, or a script that exports one, to a WAV

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `Usage: sidi <command> [...]

Commands:
  publish <destination>     Copy the worklet script out of the package, for your app to serve
  render <file> [options]   Render a .mid file, or a script that exports one, to a WAV

Run sidi <command> --help for more on a command.`;

const WORKLET_FILE_NAME = "SidiAudioWorkletProcessor.js";

const PUBLISH_USAGE = `Usage: sidi publish <destination>

Copies ${WORKLET_FILE_NAME} to <destination> so your app can serve it and load it with
audioWorklet.addModule(). <destination> is a directory (e.g. public/) unless it
ends in .js or .mjs, in which case it is the exact file path to write.`;

function fail(message)
{
    console.error(message);
    process.exit(1);
}

// Copies the self-contained worklet script out of the package, for apps that can't (or won't) let their bundler
// handle it.
//   <destination> ending in .js/.mjs  -> written to exactly that file path
//   anything else                     -> treated as a directory, file keeps its name (created if missing)
function publish(args)
{
    const source = fileURLToPath(new URL(`../dist/${WORKLET_FILE_NAME}`, import.meta.url));

    if(args.includes("-h") || args.includes("--help"))
    {
        console.log(PUBLISH_USAGE);
        return;
    }

    if(args.length !== 1)
        fail(PUBLISH_USAGE);

    if(!fs.existsSync(source))
        fail(`sidi publish: ${source} not found - the package is missing its build output.`);

    const destination = path.resolve(args[0]);
    const isFile = /\.m?js$/i.test(destination);
    const target = isFile ? destination : path.join(destination, WORKLET_FILE_NAME);

    if(!isFile && fs.existsSync(destination) && !fs.statSync(destination).isDirectory())
        fail(`sidi publish: ${destination} exists and is not a directory.`);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);

    console.log(`Wrote ${path.relative(process.cwd(), target) || target}`);
    console.log(`Load it with: createSidiNode(context, midi, { workletUrl: "/${path.basename(target)}" })  (adjust to the URL your server exposes it at)`);
}

// NB: The renderer lives in src/render.ts (shipped as dist/render.mjs, and importable as
// @perry-rylance/sidi/render). It's only loaded for this command, so `sidi publish` never touches the emulator.
async function render(args)
{
    let runCli;

    try
    {
        ({ runCli } = await import("../dist/render.mjs"));
    }
    catch(error)
    {
        fail(`sidi render: couldn't load the renderer - ${error instanceof Error ? error.message : error}`);
    }

    try
    {
        // NB: The second argument is how a render re-runs itself in a child process: this script, this command
        await runCli(args, [process.argv[1], "render"]);
    }
    catch(error)
    {
        // NB: The stack (which leads with the message), so a failure inside a script can be traced to its line.
        // Not for a CliError (see src/render.ts), whose message is all there is to say.
        fail(`sidi render: ${error instanceof Error ? (error.name === "CliError" ? error.message : error.stack ?? error.message) : error}`);
    }
}

const [command, ...args] = process.argv.slice(2);

switch(command)
{
    case "publish":
        publish(args);
        break;

    case "render":
        await render(args);
        break;

    case "-h":
    case "--help":
    case "help":
        console.log(USAGE);
        break;

    default:
        fail(command ? `sidi: unknown command "${command}"\n\n${USAGE}` : USAGE);
}
