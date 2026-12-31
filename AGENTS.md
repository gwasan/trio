# Agents

Coding agents in this repository follow [poteto's pstack principles](https://github.com/cursor/plugins/blob/main/pstack/docs/guide/08-principles.md).

Use the principles. Do not restate them as a substitute for the check.

- **Determinism first.** [Build the Lever](https://github.com/cursor/plugins/blob/main/pstack/skills/principle-build-the-lever/SKILL.md). If a step can be a script, run the script. `config/transitions.yaml` is the work-item list. The statecharts in the platform spec and the README are generated from it. Do not hand-edit a generated chart.
- **Fix the design, then add a check, then write a rule.** [Encode Lessons in Structure](https://github.com/cursor/plugins/blob/main/pstack/skills/principle-encode-lessons-in-structure/SKILL.md). Change the design so the mistake cannot be written. Then add a deterministic check. A written rule is the last resort. Section 4 of `specs/platform/2026-12-16-prototype-design.md` records the same order.
- **Minimal diffs.** [Laziness Protocol](https://github.com/cursor/plugins/blob/main/pstack/skills/principle-laziness-protocol/SKILL.md). Make the smallest change that solves the problem. Leave unrelated code alone.
- **Prove it works.** [Prove It Works](https://github.com/cursor/plugins/blob/main/pstack/skills/principle-prove-it-works/SKILL.md). Run the check and show the output. A passing claim without that run is not done.

## Rules of this repository

- `pnpm gate` must pass. Do not weaken, skip, or delete a test to make a change pass.
- A team changes only its own folders: `apps/<team>/api/`, `apps/<team>/web/`, `specs/<team>/`, and `config/teams/<team>/`. `platform/`, `deploy/`, `config/base.yaml`, `config/schema/`, `config/transitions.yaml`, `config/stacks/`, `turbo.json`, `pnpm-workspace.yaml`, `specs/platform/`, and `.github/` are platform-owned. A pull request that touches a second team needs that team's owner to approve it.
- Land changes through a pull request. Do not push to `main`.
- No secrets in the repository. A password or a key stays outside, named with a `secret://` reference.
- No employer names in code, configuration, tests, or docs.

Decision records live in docs/decisions/. Every record has these sections: Status, Date, Context, Decision, Evidence, Consequences, Supersedes.
