// NB: The `sidi render` command line, run straight from src/ rather than the built dist/ (which is what
// bin/sidi.mjs runs). Usage: npm run midi:render -- <file> [--watch] [...]

import { runCli } from "../src/render";

runCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? (error.name === "CliError" ? error.message : error.stack ?? error.message) : error);
    process.exit(1);
});
