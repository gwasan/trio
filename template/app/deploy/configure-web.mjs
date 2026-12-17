import { writeFileSync } from "node:fs";

import { nextConfigSource } from "./app-stack.mjs";

const team = process.env.TEAM ?? "";
const basePath = process.env.BASE_PATH ?? "";
writeFileSync(`apps/${team}/web/next.config.mjs`, nextConfigSource(team, basePath));
