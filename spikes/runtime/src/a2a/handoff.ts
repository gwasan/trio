import { handOff as deliver, parseResult } from "@trio/runtime";

import { traceHandoff } from "../telemetry.js";

export { parseResult };

export function handOff(options: { name: string; cardUrl: string; task: unknown }): Promise<string> {
  return traceHandoff(options.name, () => deliver(options));
}
