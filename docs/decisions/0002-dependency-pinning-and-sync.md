# 0002: Dependency pinning and synchronization

## Date

2026-12-31

## Decision

Gaurav decided that Trio pins every dependency and keeps those pins current on a monthly schedule.

### Pinning

- Every package manifest, including templates and generated starters, declares exact npm versions. Workspace and local file links remain links to the local code.
- The `.npmrc` file sets `save-exact=true`, lockfiles are committed, and CI installs from the lockfile without changing it.
- GitHub Actions are pinned to full commit SHAs, with the readable version in a trailing `# vX` comment.
- Docker base images are pinned by digest.
- pnpm is pinned by `packageManager` and `engines.pnpm`. CI uses an exact Node version, and `engines.node` records the supported Node versions.
- `pnpm gate` enforces these pins.

### Synchronization

- Dependabot opens grouped monthly pull requests for npm, GitHub Actions and Docker. Dependabot security updates are the exception: they remain enabled and open pull requests as soon as a vulnerability is reported.
- Trio always tracks upstream pstack from `cursor/plugins` (MIT). `.opencode/pstack.lock.json` records the pinned commit and file hashes. A workflow on the first day of each month opens a synchronization pull request when the vendored files changed upstream. The pull request merges automatically only when the full gate passes and it changes only `.opencode/skills/` and the lock file. If the gate fails, the pull request stays open and an issue records the failure.
- Vendored upstream files are never edited locally. Trio-specific additions stay outside `.opencode/skills/`.
- If the pin is more than 35 days behind an upstream change and no synchronization pull request is open, the workflow opens an issue and fails.

## Reason

### Pinning

Exact versions make repeated installs, builds and agent runs use the same inputs. A moved tag or a newly published dependency can otherwise change behavior or introduce a compromised release without a change to Trio.

### Synchronization

Pinned copies become outdated unless something updates them. Monthly grouped updates limit review overhead while keeping dependencies and agent skills aligned with upstream. Security fixes cannot wait for that monthly cycle, so they arrive independently. Each update lands through a pull request that runs the normal gate.

## Rejected alternatives

### Pinning

- **Version ranges with a lockfile only.** A new resolution or a generated app without an existing lockfile can select different versions, and reviewing the manifest does not show the actual version.
- **Mutable GitHub Actions tags and Docker tags.** Maintainers or attackers can move tags. A commit SHA or image digest identifies immutable content.
- **Manual updates without Dependabot.** Pins would drift until a large upgrade, and security fixes would depend on someone noticing them.

### pstack synchronization

- **One-off copy.** The copy becomes stale and there is no recorded process to update it.
- **Runtime fetch.** Agents could receive different instructions between runs, including changes that have not passed Trio's gate, and would fail when offline.
- **Git submodule.** Contributors and generated checkouts must initialize and update another repository, and the checked-out skills are easier to miss.

## Sources

- [npm: save-exact](https://docs.npmjs.com/cli/v10/using-npm/config#save-exact)
- [pnpm: frozen lockfile](https://pnpm.io/cli/install#--frozen-lockfile)
- [GitHub: securing workflows with pinned actions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions)
- [Docker documentation: images and digests](https://docs.docker.com/reference/cli/docker/image/pull/)
- [Dependabot options reference](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference)
- [Dependabot security updates](https://docs.github.com/en/code-security/dependabot/dependabot-security-updates/about-dependabot-security-updates)
- [pstack](https://github.com/cursor/plugins/tree/main/pstack)
- [OpenCode skills](https://opencode.ai/docs/skills/)
- [GitHub: triggering a workflow from a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
