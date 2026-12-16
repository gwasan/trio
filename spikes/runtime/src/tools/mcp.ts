import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { envValue, readAt, writeAt } from "../scheduler.js";

export type AgentRole = "chief_of_staff" | "engineer" | "tester";

const ROLES: readonly AgentRole[] = ["chief_of_staff", "engineer", "tester"];

export interface McpStdioServer {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface McpHttpServer {
  name: string;
  url: string;
}

export type McpServerConfig = McpStdioServer | McpHttpServer;

export interface ListedMcpTool {
  server: string;
  name: string;
  description: string;
}

export interface LoadedMcpTools {
  tools: ListedMcpTool[];
  call(name: string, args: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

interface Session {
  server: string;
  client: Client;
  listed: ListedMcpTool[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseServer(value: unknown, where: string): McpServerConfig {
  if (!isRecord(value)) throw new Error(`${where} must be a Model Context Protocol server`);
  const name = value.name;
  if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(name)) {
    throw new Error(`${where}.name must be a short lowercase identifier`);
  }
  const hasCommand = "command" in value;
  const hasUrl = "url" in value;
  if (hasCommand === hasUrl) {
    throw new Error(`${where} needs a stdio command or an HTTP url, not both and not neither`);
  }
  if (hasUrl) {
    if (typeof value.url !== "string" || !/^https?:\/\/\S+$/.test(value.url)) {
      throw new Error(`${where}.url must be an http or https URL`);
    }
    return { name, url: value.url };
  }
  if (typeof value.command !== "string" || !/^\S+$/.test(value.command)) {
    throw new Error(`${where}.command must be one executable path, not a shell line`);
  }
  let args: string[] | undefined;
  if (value.args !== undefined) {
    if (!Array.isArray(value.args) || value.args.some((arg) => typeof arg !== "string")) {
      throw new Error(`${where}.args must be a list of strings`);
    }
    args = value.args;
  }
  let env: Record<string, string> | undefined;
  if (value.env !== undefined) {
    if (!isRecord(value.env)) throw new Error(`${where}.env must be a mapping of env: references`);
    env = {};
    for (const [key, entry] of Object.entries(value.env)) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof entry !== "string" || !/^env:[A-Z_][A-Z0-9_]*$/.test(entry)) {
        throw new Error(`${where}.env.${key} must be an env:NAME reference`);
      }
      writeAt(env, key, entry);
    }
  }
  const server: McpStdioServer = { name, command: value.command };
  if (args !== undefined) server.args = args;
  if (env !== undefined) server.env = env;
  return server;
}

/**
 * Reads the `tools` value from a team overlay. `[]` means no servers.
 * The shape is config/schema/team.schema.json.
 */
export function mcpServersFor(tools: unknown, agent: AgentRole): McpServerConfig[] {
  if (tools === undefined) return [];
  if (Array.isArray(tools)) {
    if (tools.length === 0) return [];
    throw new Error("tools must be empty or a mapping of agent to Model Context Protocol servers");
  }
  if (!isRecord(tools)) throw new Error("tools must be a mapping of agent to Model Context Protocol servers");
  for (const key of Object.keys(tools)) {
    if (!(ROLES as readonly string[]).includes(key)) throw new Error(`Unknown agent in tools: ${key}`);
  }
  const list = readAt<unknown>(tools, agent);
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error(`tools.${agent} must be a list`);
  return list.map((entry, index) => parseServer(entry, `tools.${agent}[${index}]`));
}

function resolveEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  const resolved: Record<string, string> = { ...getDefaultEnvironment() };
  for (const [key, value] of Object.entries(env)) {
    const name = value.slice("env:".length);
    const actual = envValue(name);
    if (actual === undefined) throw new Error(`tools env ${key} references ${name}, which is not set`);
    writeAt(resolved, key, actual);
  }
  return resolved;
}

async function connectServer(server: McpServerConfig): Promise<Session> {
  const client = new Client({ name: "trio", version: "0.0.1" });
  if ("url" in server) {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
  } else {
    const env = resolveEnv(server.env);
    await client.connect(
      new StdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        ...(env === undefined ? {} : { env }),
      }),
    );
  }
  const listed = await client.listTools();
  return {
    server: server.name,
    client,
    listed: listed.tools.map((tool) => ({
      server: server.name,
      name: tool.name,
      description: tool.description ?? "",
    })),
  };
}

function textOf(result: unknown): string {
  if (!isRecord(result)) return "";
  if (result.isError === true) throw new Error("Model Context Protocol tool call failed");
  if (!Array.isArray(result.content)) return "";
  const texts: string[] = [];
  for (const part of result.content) {
    if (
      typeof part === "object" &&
      part !== null &&
      "type" in part &&
      part.type === "text" &&
      "text" in part &&
      typeof part.text === "string"
    ) {
      texts.push(part.text);
    }
  }
  return texts.join("");
}

export async function loadMcpTools(servers: readonly McpServerConfig[]): Promise<LoadedMcpTools> {
  const sessions: Session[] = [];
  try {
    for (const server of servers) sessions.push(await connectServer(server));
  } catch (error) {
    await Promise.all(sessions.map((session) => session.client.close()));
    throw error;
  }
  const tools = sessions.flatMap((session) => session.listed);
  return {
    tools,
    async call(name: string, args: Record<string, unknown>): Promise<string> {
      const owners = sessions.filter((session) => session.listed.some((tool) => tool.name === name));
      const owner = owners[0];
      if (owner === undefined) throw new Error(`No Model Context Protocol tool named ${name}`);
      if (owners.length > 1) throw new Error(`More than one server lists ${name}`);
      const result = await owner.client.callTool({ name, arguments: args });
      return textOf(result);
    },
    async close(): Promise<void> {
      await Promise.all(sessions.map((session) => session.client.close()));
    },
  };
}
