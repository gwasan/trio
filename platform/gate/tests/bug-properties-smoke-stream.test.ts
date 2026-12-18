import { parallelPropertyFiles, registerProperties } from "./property-locks.ts";

registerProperties(parallelPropertyFiles["bug-properties-smoke-stream.test.ts"] ?? []);
