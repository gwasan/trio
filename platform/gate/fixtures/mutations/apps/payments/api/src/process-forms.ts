import proc from "node:process";
import { binding } from "process";
import * as ns from "node:process";

export const a = proc.binding;
export const b = binding;
export const c = ns.binding;
