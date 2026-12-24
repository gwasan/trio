// One scripted exchange with a booted workspace portal. No model and no forge is called.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadTargetRepos } from "../../workspace/src/config.ts";
import { optionCardSchema, type OptionCard } from "../../workspace/src/schema.ts";

const fact = "the scripted gate turn ran";
const issueUrl = "https://github.com/trio-gate/scripted-turn/issues/1";

type Snapshot = {
  readonly messages: readonly {
    readonly role: string;
    readonly text: string;
    readonly blocks: readonly { readonly kind: string; readonly payload: unknown }[];
  }[];
  readonly memory: readonly { readonly text: string }[];
  readonly handoffs: readonly { readonly issueUrl: string; readonly sourceTeam: string; readonly targetTeam: string }[];
};

/**
 * A `gh` that records its arguments. The portal gets a PATH holding only this
 * directory and a token that cannot sign in, so the turn cannot open an issue.
 */
export function scriptedForge(scratch: string): { readonly env: NodeJS.ProcessEnv; readonly capture: string } {
  const bin = join(scratch, "bin");
  const capture = join(scratch, "gh-arguments.json");
  mkdirSync(bin, { recursive: true });
  const script = join(scratch, "gh.cjs");
  writeFileSync(
    script,
    `require("node:fs").writeFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)));\nconsole.log(${JSON.stringify(issueUrl)});\n`,
  );
  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(gh, 0o755);
  return {
    env: { PATH: bin, GH_TOKEN: "scripted-turn", GITHUB_TOKEN: "scripted-turn", TRIO_DELIVERY_MODE: "github" },
    capture,
  };
}

function cardProblem(card: OptionCard): string | undefined {
  const ranks = card.options.map((option) => option.rank);
  if (ranks.some((rank, index) => rank !== index + 1)) return `ranks are ${ranks.join(", ")}, not 1 upward`;
  const recommended = card.options.filter((option) => option.recommended);
  if (recommended.length !== 1 || recommended[0]?.rank !== 1) return "the option ranked 1 is not the only recommended one";
  if (card.purpose !== "handoff" || card.options[0]?.id !== "approve-handoff") return "it does not offer the written handoff first";
  return undefined;
}

export async function scriptedTurnProblems(input: {
  readonly base: string;
  readonly appRoot: string;
  readonly team: string;
  readonly peer: string;
  readonly password: string;
  readonly capture: string;
}): Promise<string[]> {
  const { team, peer } = input;
  const request = async (path: string, body?: unknown): Promise<Snapshot> => {
    const response = await fetch(`${input.base}/team/${team}/${path}`, {
      headers: { authorization: `Bearer ${input.password}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (response.status !== 200) throw new Error(`Fix: scripted turn: /team/${team}/${path} answered ${response.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as Snapshot;
  };

  await request("chat", { message: `Remember ${fact}` });
  const message = `Write a cross-team handoff to ${peer}.`;
  const asked = await request("chat", { message });
  const block = asked.messages.at(-1)?.blocks.find((item) => item.kind === "option-card");
  const card = optionCardSchema.safeParse(block?.payload);
  if (!card.success) return ["Fix: scripted turn: the handoff request did not return a valid option card."];
  const unranked = cardProblem(card.data);
  if (unranked !== undefined) return [`Fix: scripted turn: the handoff card is wrong, ${unranked}.`];
  await request("select", { cardId: card.data.id, optionIds: [card.data.options[0]?.id] });

  const problems: string[] = [];
  const stored = await request("workspace");
  if (!stored.memory.some((entry) => entry.text === fact)) problems.push("Fix: scripted turn: team memory did not keep the remembered line.");
  if (!stored.messages.some((entry) => entry.role === "user" && entry.text === message)) {
    problems.push("Fix: scripted turn: the chat history did not keep the request.");
  }
  if (!stored.handoffs.some((item) => item.sourceTeam === team && item.targetTeam === peer && item.issueUrl === issueUrl)) {
    problems.push("Fix: scripted turn: the team state did not keep the handoff and its issue link.");
  }
  const expected = [
    "issue",
    "create",
    "--repo",
    loadTargetRepos(input.appRoot, team)[0]?.repo,
    "--title",
    `Handoff ${team} -> ${peer}`,
    "--body",
    `${message}\n\nContract: Written issue handoff. No shared chat.\n\nSource team: ${team}\nTarget team: ${peer}`,
  ];
  const written = existsSync(input.capture) ? readFileSync(input.capture, "utf8") : "nothing";
  if (written !== JSON.stringify(expected)) {
    problems.push(`Fix: scripted turn: the handoff issue is not in the written format. gh received ${written}`);
  }
  return problems;
}
