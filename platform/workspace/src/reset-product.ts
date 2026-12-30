import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { generateWorkspaceProducts, productCheckoutPath } from "./generate-products.ts";
import { loadProductWorkspace } from "./product-config.ts";

export interface ResetRequest {
  readonly root: string;
  readonly product: string;
  readonly yes: boolean;
  readonly confirm?: (question: string) => Promise<string>;
}

function git(cwd: string, args: readonly string[]): { status: number; out: string } {
  const ran = spawnSync("git", [...args], { cwd, encoding: "utf8" });
  return { status: ran.status ?? 1, out: String(ran.stdout ?? "") + String(ran.stderr ?? "") };
}

async function askOnTerminal(question: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve) => rl.question(question, (answer) => resolve(answer)));
  } finally {
    rl.close();
  }
}

export async function resetProductRepo(request: ResetRequest): Promise<{ status: number; message: string }> {
  const workspace = loadProductWorkspace(request.root);
  const product = workspace.products.find((item) => item.name === request.product);
  if (product === undefined) {
    return { status: 1, message: "Fix: trio generate --reset needs a product named in trio.config.yaml. Unknown product " + request.product + "." };
  }
  const checkout = productCheckoutPath(request.root, product);
  if (!existsSync(checkout)) {
    return { status: 1, message: "Fix: product " + product.name + " has no checkout at " + checkout + ". Run trio generate first." };
  }
  const inside = git(checkout, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0) {
    return { status: 1, message: "Fix: product " + product.name + " is not a git repository, so reset cannot keep its history." };
  }
  const top = git(checkout, ["rev-parse", "--show-toplevel"]).out.trim();
  const status = git(checkout, ["status", "--porcelain", "--untracked-files=all", "--", "."]);
  if (status.out.trim() !== "") {
    return { status: 1, message: "Fix: product " + product.name + " has uncommitted changes. Commit or stash them before trio generate --reset.\n" + status.out.trim() };
  }
  const identityName = git(checkout, ["config", "user.name"]);
  const identityEmail = git(checkout, ["config", "user.email"]);
  if (identityName.status !== 0 || identityName.out.trim() === "" || identityEmail.status !== 0 || identityEmail.out.trim() === "") {
    return { status: 1, message: "Fix: git has no configured identity for " + checkout + ". Set user.name and user.email (git config user.name and git config user.email) before trio generate --reset." };
  }
  const warning = [
    "Warning: trio generate --reset " + product.name + " replaces every tracked and untracked file in " + checkout + " with the current starter.",
    "The .git history is kept, and the replacement is saved as a new commit on the current branch.",
  ].join("\n");
  console.log(warning);
  if (!request.yes) {
    const answer = await (request.confirm ?? askOnTerminal)("Type the product name (" + product.name + ") to confirm: ");
    if (answer.trim() !== product.name) {
      return { status: 1, message: "Fix: reset of " + product.name + " was not confirmed. Type the product name or pass --yes." };
    }
  }
  const ownRepo = top !== "" && git(checkout, ["rev-parse", "--show-prefix"]).out.trim() === "";
  for (const entry of readdirSync(checkout)) {
    if (entry === ".git") continue;
    if (!ownRepo) {
      const tracked = git(checkout, ["ls-files", "--", entry]).out.trim();
      if (tracked === "" && entry !== ".trio") continue;
    }
    rmSync(join(checkout, entry), { recursive: true, force: true });
  }
  generateWorkspaceProducts(request.root, product.name);
  git(checkout, ["add", "-A", "--", "."]);
  const committed = spawnSync("git", ["commit", "-q", "-m", "Reset " + product.name + " from the current starter"], { cwd: checkout, encoding: "utf8" });
  if (committed.status !== 0) {
    const text = String(committed.stdout ?? "") + String(committed.stderr ?? "");
    if (!/nothing to commit/.test(text)) {
      return { status: 1, message: "Fix: could not commit the reset of " + product.name + ".\n" + text.trim() };
    }
  }
  return { status: 0, message: "reset " + product.name };
}
