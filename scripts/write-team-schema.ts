import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { teamSchema } from "../platform/workspace/src/team-schema.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
writeFileSync(join(root, "config/schema/team.schema.json"), JSON.stringify(teamSchema, null, 2) + "\n");
