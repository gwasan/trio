import { teamsTouched } from "./areas.ts";
import { repoRoot } from "./repo-root.ts";
import { configuredTeams } from "./teams.ts";

export type Identity =
  | { readonly kind: "user"; readonly login: string }
  | { readonly kind: "github_app"; readonly slug: string };

export type OwnedIdentity = Identity & {
  readonly owns: "all" | readonly string[];
};

export type ScopeInput = {
  readonly files: readonly string[];
  readonly author: Identity;
  readonly approvals: readonly Identity[];
  readonly identities: readonly OwnedIdentity[];
};

export type ScopeResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

export function identityFromGithub(login: string, type: string): Identity {
  if (type === "Bot" && login.endsWith("[bot]")) {
    return { kind: "github_app", slug: login.slice(0, -"[bot]".length) };
  }
  return { kind: "user", login };
}

export function formatIdentity(identity: Identity): string {
  return identity.kind === "user" ? `@${identity.login}` : `${identity.slug}[bot]`;
}

export function sameIdentity(left: Identity, right: Identity): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "user" && right.kind === "user") {
    return left.login.toLowerCase() === right.login.toLowerCase();
  }
  if (left.kind === "github_app" && right.kind === "github_app") {
    return left.slug.toLowerCase() === right.slug.toLowerCase();
  }
  return false;
}

function ownsTeam(identity: OwnedIdentity, team: string): boolean {
  return identity.owns === "all" || identity.owns.includes(team);
}

function ownersOf(identities: readonly OwnedIdentity[], team: string): readonly OwnedIdentity[] {
  return identities.filter((identity) => ownsTeam(identity, team));
}

/**
 * A pull request that touches more than one team fails unless every team
 * the author does not own has an approval from one of its owners.
 * The author's own review never counts. A GitHub App is an identity kind
 * in config, so it can be added later without changing this check.
 */
export function checkScope(
  input: ScopeInput,
  approved: readonly string[] = configuredTeams(repoRoot(import.meta.url)),
): ScopeResult {
  const { teams, unknown } = teamsTouched(input.files, approved);
  if (unknown.length > 0) {
    return {
      ok: false,
      message: `Fix: ${unknown.join(", ")} is not an approved team folder or a platform path. Move it under a team in platform/gate/src/teams.ts or under a platform-owned path.`,
    };
  }
  if (teams.length < 2) return { ok: true };

  const problems: string[] = [];
  const countedApprovals = input.approvals.filter((approval) => !sameIdentity(approval, input.author));

  for (const team of teams) {
    const owners = ownersOf(input.identities, team);
    if (owners.length === 0) {
      problems.push(
        `${team} has no configured owner. Fix: add an identities entry in config/base.yaml that owns ${team}.`,
      );
      continue;
    }
    if (owners.some((owner) => sameIdentity(owner, input.author))) continue;
    const approved = countedApprovals.some((approval) => owners.some((owner) => sameIdentity(owner, approval)));
    if (!approved) {
      const names = owners.map((owner) => formatIdentity(owner)).join(", ");
      problems.push(
        `${team} (owners: ${names}). Fix: get an approval from one of those owners. ${formatIdentity(input.author)} authored this pull request, so their review does not count. Add a kind: github_app identity in config/base.yaml when that app exists. Do not create the app in this step.`,
      );
    }
  }

  if (problems.length === 0) return { ok: true };
  return {
    ok: false,
    message: `This pull request touches ${teams.join(", ")} and is missing approval for another team.\n${problems.join("\n")}`,
  };
}
