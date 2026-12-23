import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isDirectRun } from "../../gate/src/is-main.ts";
import {
  workspaceChatTool,
  workspaceChatToolSchema,
  workspaceSelectTool,
  workspaceSelectToolSchema,
  workspaceSnapshotTool,
  workspaceSnapshotToolSchema,
} from "./tools.ts";

function textResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

export function createWorkspaceMcpServer(): McpServer {
  const server = new McpServer({ name: "trio-workspace", version: "0.3.0" });
  server.registerTool(
    "workspace_chat",
    {
      description: "Send a plain-language message to one team's isolated bot chat.",
      inputSchema: workspaceChatToolSchema.shape,
    },
    async (input) => textResult(await workspaceChatTool(input)),
  );
  server.registerTool(
    "workspace_select",
    {
      description: "Record a ranked option-card tap and resume that team's workflow.",
      inputSchema: workspaceSelectToolSchema.shape,
    },
    async (input) => textResult(await workspaceSelectTool(input)),
  );
  server.registerTool(
    "workspace_snapshot",
    {
      description: "Read one team's chat, memory, tasks, bots, and customer-first graph.",
      inputSchema: workspaceSnapshotToolSchema.shape,
    },
    async (input) => textResult(workspaceSnapshotTool(input)),
  );
  return server;
}

export async function startWorkspaceMcp(): Promise<void> {
  const server = createWorkspaceMcpServer();
  await server.connect(new StdioServerTransport());
}

if (isDirectRun(import.meta.url)) {
  startWorkspaceMcp().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Fix: the workspace MCP server failed.";
    console.error(message);
    process.exitCode = 1;
  });
}