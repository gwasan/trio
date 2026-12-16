import { createElement } from "react";
import { createRoot } from "react-dom/client";

import { A2uiSurface } from "@a2ui/react";
import { MessageProcessor } from "@a2ui/web_core/v0_9";

import { acceptForRender } from "./schema-core.ts";
import { bindAction, trioCatalog } from "./components.ts";

declare const __TRIO_CATALOG_SCHEMA__: object;

const shown = /^[A-Za-z0-9 .,'’:-]{1,200}$/;

function boot(): void {
  const form = document.querySelector("#graphical-form");
  const log = document.querySelector("#graphical-log");
  const field = document.querySelector("#message");
  if (!(form instanceof HTMLFormElement) || !(log instanceof HTMLElement) || !(field instanceof HTMLTextAreaElement)) return;
  const team = form.dataset.team ?? "";
  bindAction((name, context) => {
    void post(team, log, {
      version: "v0.9",
      action: {
        name,
        surfaceId: "graphical",
        sourceComponentId: "root",
        timestamp: new Date().toISOString(),
        context,
      },
    });
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = field.value;
    if (text.trim() === "") return;
    void post(team, log, { text });
  });
  const button = form.querySelector("button");
  if (button instanceof HTMLButtonElement) button.disabled = false;
}

async function post(team: string, log: HTMLElement, body: unknown): Promise<void> {
  let payload: unknown;
  try {
    const response = await fetch(`/team/${team}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    payload = await response.json();
  } catch {
    note(log, "The answer could not be built.");
    return;
  }
  if (typeof payload !== "object" || payload === null) {
    note(log, "The answer could not be built.");
    return;
  }
  const record = payload as { intent?: unknown; messages?: unknown; error?: unknown };
  if (!Array.isArray(record.messages)) {
    note(log, typeof record.error === "string" && shown.test(record.error) ? record.error : "The answer could not be built.");
    return;
  }
  const intent = typeof record.intent === "string" && /^[a-z0-9_-]{1,64}$/.test(record.intent) ? record.intent : "answer";
  const section = document.createElement("section");
  section.dataset.answer = intent;
  log.append(section);
  let rendered = false;
  const accepted = acceptForRender(__TRIO_CATALOG_SCHEMA__, record.messages, () => {
    rendered = true;
  });
  if (!accepted || !rendered) {
    note(section, "The answer did not match the catalog and was not rendered.");
    return;
  }
  try {
    const processor = new MessageProcessor([trioCatalog()]);
    processor.processMessages(record.messages as never);
    const surface = processor.getSurface("graphical");
    if (surface === undefined) {
      note(section, "The answer did not match the catalog and was not rendered.");
      return;
    }
    createRoot(section).render(createElement(A2uiSurface, { surface }));
  } catch {
    note(section, "The answer did not match the catalog and was not rendered.");
  }
}

function note(parent: HTMLElement, text: string): void {
  const paragraph = document.createElement("p");
  paragraph.textContent = text;
  parent.append(paragraph);
}

boot();
