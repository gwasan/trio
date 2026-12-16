#!/usr/bin/env node
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = pathToFileURL(join(here, "../../../dist/packages/cli/src/cli.js")).href;
const { main } = await import(entry);
const status = await main(["new", ...process.argv.slice(2)]);
process.exit(status);
