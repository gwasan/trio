import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

const server = new McpServer({ name: "trio-tiny", version: "0.0.1" });

server.registerTool(
  "ping",
  {
    description: "Returns pong and the token",
    inputSchema: { token: z.string() },
  },
  async ({ token }) => ({
    content: [{ type: "text", text: `pong:${token}` }],
  }),
);

await server.connect(new StdioServerTransport());
