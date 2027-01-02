import { isDirectRun } from "../../gate/src/is-main.ts";
import { startWorkspaceMcp } from "./mcp.ts";
import { prepareMonorepoBaseline } from "./scaffold-prepare.ts";
import { workspaceChatTool, workspaceSelectTool, workspaceSnapshotTool } from "./tools.ts";

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Fix: ${name} needs a value.`);
  return value;
}

function required(args: readonly string[], name: string): string {
  const value = flag(args, name);
  if (value === undefined || value === "") throw new Error(`Fix: ${name} is required.`);
  return value;
}

export async function runWorkspaceCli(args: readonly string[]): Promise<number> {
  const command = args[0];
  try {
    if (command === "mcp") {
      await startWorkspaceMcp();
      return 0;
    }
    if (command === "prepare") {
      const root = flag(args, "--root") ?? process.cwd();
      const written = prepareMonorepoBaseline(root);
      console.log(JSON.stringify({ written }));
      return 0;
    }
    const team = required(args, "--team");
    const root = flag(args, "--root") ?? process.cwd();
    const dataDir = flag(args, "--data-dir");
    const base = { team, root, ...(dataDir === undefined ? {} : { dataDir }) };
    if (command === "chat") {
      const snapshot = await workspaceChatTool({
        ...base,
        bot: flag(args, "--bot") ?? "chief-of-staff",
        message: required(args, "--message"),
      });
      console.log(JSON.stringify(snapshot));
      return 0;
    }
    if (command === "select") {
      const optionIds = (flag(args, "--options") ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
      const snapshot = await workspaceSelectTool({
        ...base,
        bot: flag(args, "--bot") ?? "chief-of-staff",
        cardId: required(args, "--card"),
        optionIds,
        ...(flag(args, "--text") === undefined ? {} : { customText: flag(args, "--text") }),
        ...(args.includes("--skip") ? { skip: true } : {}),
      });
      console.log(JSON.stringify(snapshot));
      return 0;
    }
    if (command === "snapshot") {
      const bot = flag(args, "--bot");
      console.log(JSON.stringify(workspaceSnapshotTool({ ...base, ...(bot === undefined ? {} : { bot }) })));
      return 0;
    }
    console.error("Fix: use workspace chat, workspace select, workspace snapshot, or workspace mcp.");
    return 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the workspace command failed.");
    return 1;
  }
}

if (isDirectRun(import.meta.url)) {
  runWorkspaceCli(process.argv.slice(2)).then((status) => {
    process.exitCode = status;
  });
}
