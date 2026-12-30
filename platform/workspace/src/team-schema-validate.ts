import { Ajv2020 } from "ajv/dist/2020.js";

import { teamSchema } from "./team-schema.ts";
import type { TargetRepo } from "./schema.ts";

const ajv = new Ajv2020({ allErrors: true, strict: false });
const validateTargetRepo = ajv.compile(teamSchema.properties.targetRepos.items);
const validateTeam = ajv.compile(teamSchema);

export function targetRepoMatchesSchema(entry: unknown): entry is TargetRepo {
  return validateTargetRepo(entry) === true;
}

export function teamConfigMatchesSchema(document: unknown): boolean {
  return validateTeam(document) === true;
}
