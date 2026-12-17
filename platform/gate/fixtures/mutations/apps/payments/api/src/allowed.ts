import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

export const ready = readFileSync.name.length + test.name.length + assert.strictEqual.name.length;
