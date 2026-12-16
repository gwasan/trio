import { parallelPropertyFiles, registerProperties } from "./property-locks.ts";

registerProperties(parallelPropertyFiles["bug-properties-cli.test.ts"] ?? []);
