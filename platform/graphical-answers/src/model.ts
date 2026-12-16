import { matchPhrase, type IntentCatalog } from "./catalog.ts";
import { isComponentName, type ComponentName } from "./protocol.ts";

export type ModelClient = {
  pick(text: string, components: readonly string[]): Promise<string>;
};

export type Resolved = {
  readonly intent: string;
  readonly component: ComponentName;
};

const keyName = /^[A-Z][A-Z0-9_]{0,63}$/;

export function liveModel(): ModelClient | undefined {
  const key = modelKey();
  const base = process.env.TRIO_BASE_URL;
  if (key === undefined || base === undefined || base === "") return undefined;
  return {
    pick(text, components) {
      return pickLive(base, key, text, components);
    },
  };
}

function modelKey(): string | undefined {
  const named = process.env.TRIO_API_KEY_ENV;
  if (named !== undefined && keyName.test(named)) {
    const value = process.env[named];
    if (value !== undefined && value !== "") return value;
  }
  const direct = process.env.TRIO_API_KEY;
  if (direct !== undefined && direct !== "") return direct;
  return undefined;
}

async function pickLive(base: string, key: string, text: string, components: readonly string[]): Promise<string> {
  const endpoint = base.endsWith("/") ? `${base}chat/completions` : `${base}/chat/completions`;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: process.env.TRIO_MODEL ?? "default",
        temperature: 0,
        messages: [
          {
            role: "user",
            content: `Reply with JSON only: {"component":"<one of ${components.join(", ")}>"} Request: ${text}`,
          },
        ],
      }),
    });
    if (!response.ok) return "";
    const body = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") return "";
    const match = /"component"\s*:\s*"([A-Za-z]+)"/.exec(content);
    return match?.[1] ?? "";
  } catch {
    return "";
  }
}

export function fixtureModel(catalog: IntentCatalog): ModelClient {
  return {
    async pick(text) {
      return matchPhrase(catalog, text)?.component ?? "Unknown";
    },
  };
}

/**
 * A configured model may only return the component the catalog assigns to the phrase.
 * Any other pick is rejected and is not rendered.
 */
export async function resolveComponent(
  catalog: IntentCatalog,
  text: string,
  model: ModelClient | undefined,
): Promise<Resolved | undefined> {
  const phrase = matchPhrase(catalog, text);
  if (phrase === undefined) return undefined;
  if (model === undefined) return { intent: phrase.id, component: phrase.component };
  const picked = await model.pick(text, catalog.components);
  if (!isComponentName(picked) || picked !== phrase.component) return undefined;
  return { intent: phrase.id, component: phrase.component };
}
