import { createHmac, timingSafeEqual } from "./scheduler.js";
import type { Trigger } from "./state-machine.js";

export interface GithubEffect {
  team: string;
  identifier: string;
  trigger: Trigger;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function verifyGithubSignature(body: Buffer, header: string | undefined, secret: string): boolean {
  if (!header || !header.startsWith("sha256=") || secret.length === 0) return false;
  const given = header.slice("sha256=".length);
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const givenBuffer = Buffer.from(given);
  const expectedBuffer = Buffer.from(expected);
  if (givenBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(givenBuffer, expectedBuffer);
}

function parseRef(ref: string): { kind: "spec" | "work"; team: string; identifier: string } | null {
  const match = /^(spec|work)\/([a-z][a-z0-9-]*)\/([a-z0-9-]+)$/.exec(ref);
  if (!match || !match[1] || !match[2] || !match[3]) return null;
  return { kind: match[1] as "spec" | "work", team: match[2], identifier: match[3] };
}

function headRef(pull: Record<string, unknown>): string | undefined {
  if (!isRecord(pull.head)) return undefined;
  return typeof pull.head.ref === "string" ? pull.head.ref : undefined;
}

/**
 * Reads the GitHub webhook shapes this spike wakes on.
 * Unrecognised deliveries return null and do not wake an agent.
 */
export function parseGithubWebhook(body: unknown): GithubEffect | null {
  if (!isRecord(body) || typeof body.action !== "string") return null;

  if (isRecord(body.pull_request) && isRecord(body.review) && body.action === "submitted") {
    const ref = headRef(body.pull_request);
    if (!ref) return null;
    const parsed = parseRef(ref);
    if (!parsed) return null;
    const reviewState = typeof body.review.state === "string" ? body.review.state : "";
    if (reviewState !== "changes_requested") return null;
    const text = typeof body.review.body === "string" ? body.review.body.trim().toLowerCase() : "";
    if (text === "cancel") {
      return { team: parsed.team, identifier: parsed.identifier, trigger: "cancel" };
    }
    if (text === "send back") {
      return { team: parsed.team, identifier: parsed.identifier, trigger: "send_back" };
    }
    return {
      team: parsed.team,
      identifier: parsed.identifier,
      trigger: parsed.kind === "spec" ? "owner_no_spec" : "owner_no_deploy",
    };
  }

  if (isRecord(body.pull_request) && body.action === "closed" && body.pull_request.merged === true) {
    const ref = headRef(body.pull_request);
    if (!ref) return null;
    const parsed = parseRef(ref);
    if (!parsed) return null;
    return {
      team: parsed.team,
      identifier: parsed.identifier,
      trigger: parsed.kind === "spec" ? "owner_yes_spec" : "owner_yes_deploy",
    };
  }

  if (isRecord(body.check_run) && body.action === "completed" && body.check_run.name === "gate") {
    const pulls = body.check_run.pull_requests;
    const first = Array.isArray(pulls) ? pulls[0] : undefined;
    if (!isRecord(first)) return null;
    const ref = headRef(first);
    if (!ref) return null;
    const parsed = parseRef(ref);
    if (!parsed || parsed.kind !== "work") return null;
    if (body.check_run.conclusion === "success") {
      return { team: parsed.team, identifier: parsed.identifier, trigger: "gate_pass" };
    }
    if (body.check_run.conclusion === "failure") {
      return { team: parsed.team, identifier: parsed.identifier, trigger: "gate_fail" };
    }
    return null;
  }

  if (
    isRecord(body.workflow_run) &&
    body.action === "completed" &&
    body.workflow_run.name === "production-check" &&
    typeof body.workflow_run.display_title === "string"
  ) {
    const match = /^([a-z][a-z0-9-]*)\/([a-z0-9-]+)$/.exec(body.workflow_run.display_title);
    if (!match || !match[1] || !match[2]) return null;
    if (body.workflow_run.conclusion === "success") {
      return { team: match[1], identifier: match[2], trigger: "production_pass" };
    }
    if (body.workflow_run.conclusion === "failure") {
      return { team: match[1], identifier: match[2], trigger: "production_fail" };
    }
  }

  return null;
}
