import { readFileSync } from "node:fs";

import { parse } from "yaml";

import { isComponentName, type ComponentName } from "./protocol.ts";

export type Phrase = {
  readonly id: string;
  readonly text: string;
  readonly component: ComponentName;
};

export type CatalogAction = {
  readonly name: string;
  readonly component: ComponentName;
};

export type SizeRule = {
  readonly field: string;
  readonly big: string;
  readonly small: string;
  readonly threshold: number;
};

export type IntentCatalog = {
  readonly version: number;
  readonly windowDays: number;
  readonly size: SizeRule;
  readonly components: readonly ComponentName[];
  readonly phrases: readonly Phrase[];
  readonly actions: readonly CatalogAction[];
};

export function normaliseRequest(text: string): string {
  return text.trim().replaceAll(/\s+/g, " ").toLowerCase();
}

export function loadCatalog(file: string): IntentCatalog {
  const parsed = parse(readFileSync(file, "utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null) throw new Error("Fix: the intent catalog is not an object.");
  const record = parsed as Record<string, unknown>;
  const size = record.size_rule;
  if (record.version !== 1 || typeof record.state_window_days !== "number" || typeof size !== "object" || size === null) {
    throw new Error("Fix: the intent catalog is missing its version, window, or size rule.");
  }
  const rule = size as Record<string, unknown>;
  const values = rule.values;
  const threshold = rule.big_when_checks_at_least;
  if (rule.field !== "size" || !Array.isArray(values) || values[0] !== "big" || values[1] !== "small" || typeof threshold !== "number") {
    throw new Error("Fix: the intent catalog size rule is not big, small, and a check threshold.");
  }
  const components = componentNames(record.components);
  const phrases = arrayOf(record.phrases, readPhrase);
  const actions = arrayOf(record.actions, readAction);
  for (const phrase of phrases) {
    if (!components.includes(phrase.component)) throw new Error("Fix: a catalog phrase uses a component that is not listed.");
  }
  for (const action of actions) {
    if (!components.includes(action.component)) throw new Error("Fix: a catalog action uses a component that is not listed.");
  }
  return {
    version: 1,
    windowDays: record.state_window_days,
    size: { field: "size", big: "big", small: "small", threshold },
    components,
    phrases,
    actions,
  };
}

function componentNames(value: unknown): ComponentName[] {
  if (!Array.isArray(value)) throw new Error("Fix: the intent catalog is missing components.");
  const names: ComponentName[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) throw new Error("Fix: a catalog component is not an object.");
    const id = (item as { id?: unknown }).id;
    if (typeof id !== "string" || !isComponentName(id)) throw new Error("Fix: the intent catalog names an unknown component.");
    names.push(id);
  }
  return names;
}

function arrayOf<T>(value: unknown, read: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new Error("Fix: the intent catalog is missing a list.");
  return value.map((item) => read(item));
}

function readPhrase(value: unknown): Phrase {
  if (typeof value !== "object" || value === null) throw new Error("Fix: a catalog phrase is not an object.");
  const phrase = value as Record<string, unknown>;
  if (typeof phrase.intent !== "string" || typeof phrase.text !== "string" || typeof phrase.component !== "string" || !isComponentName(phrase.component)) {
    throw new Error("Fix: a catalog phrase is missing an intent, text, or component.");
  }
  return { id: phrase.intent, text: phrase.text, component: phrase.component };
}

function readAction(value: unknown): CatalogAction {
  if (typeof value !== "object" || value === null) throw new Error("Fix: a catalog action is not an object.");
  const action = value as Record<string, unknown>;
  if (typeof action.name !== "string" || typeof action.component !== "string" || !isComponentName(action.component)) {
    throw new Error("Fix: a catalog action is missing a name or component.");
  }
  return { name: action.name, component: action.component };
}

export function matchPhrase(catalog: IntentCatalog, text: string): Phrase | undefined {
  const asked = normaliseRequest(text);
  return catalog.phrases.find((phrase) => normaliseRequest(phrase.text) === asked);
}

export function matchAction(catalog: IntentCatalog, name: string): CatalogAction | undefined {
  return catalog.actions.find((action) => action.name === name);
}
