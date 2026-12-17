import { parallelPropertyFiles, registerProperties } from "./property-locks.ts";

registerProperties(parallelPropertyFiles["bug-properties-gate-pack.test.ts"] ?? []);
