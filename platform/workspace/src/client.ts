import { workspaceClientChanges } from "./ui/client-changes.ts";
import { workspaceClientChat } from "./ui/client-chat.ts";
import { workspaceClientCore } from "./ui/client-core.ts";
import { workspaceClientMarkdown } from "./ui/client-markdown.ts";
import { workspaceClientMemory } from "./ui/client-memory.ts";
import { workspaceClientTasks } from "./ui/client-tasks.ts";

export function workspaceClientSource(): string {
  return [
    workspaceClientCore(),
    workspaceClientMarkdown(),
    workspaceClientChat(),
    workspaceClientTasks(),
    workspaceClientChanges(),
    workspaceClientMemory(),
  ].join("\n");
}
