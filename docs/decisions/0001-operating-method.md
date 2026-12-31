# 0001: Operating method

## Date

2026-12-31

## Decision

Gaurav decided that Trio and the teams that build with it follow the operating method below. Agents work under mechanical checks that favour structure, proven tools and evidence from the running system.

## Reason

Agents repeat mistakes unless those mistakes become constraints. Agents should prove their own work before the loop is automated further, and changes should land through a single controlled path.

This is distilled from Lauren Tan's (poteto) own posts, her 29 Dec 2026 slides and her MIT-licensed pstack. Gaurav made it binding on 31 Dec 2026. It was fact-checked against her @poteto timeline from 3 Sep to 31 Dec 2026; her talk and livestream videos were not checked. Each rule is labelled [her words], [her slides], [pstack], [third-party] or [Gaurav's rule].

## Method

### 1. Don't automate a bad loop
- [her words] "if your agents write slop then you're just automating more slop to be written" (https://x.com/poteto/status/2130306877506679129).
- [Gaurav's rule, from his screenshot of her talk slide "don't automate a bad loop"] There are three stages:
  - Low trust: the agent writes slop and a human verifies it.
  - High trust: the agent writes good code and verifies it itself.
  - "Factory": automated triggers on top of that.
  The slide says: improve your loop before automating. She calls "factory" a weasel word, so judge by the trust stage, not the label.
- Before each step, ask which stage the loop is in and whether this step improves the loop before automating it. Reject any step that adds teams, triggers or automation while humans are still catching the builder's mistakes.
- [third-party, 0xCodez] Build order: lint every mistake, delete old code agents copy, let one agent prove its own work, only then add agents. [her words] She supports each step separately.

### 2. Teams, monorepos and merge
- [Gaurav's rule; matches Turborepo practice and her single repo] ONE monorepo holds every product built with Trio. Each product is new apps under apps/<product>-web and apps/<product>-api, plus its own packages. Never create a new repo per product or per app; separate repos only if access or licence must be isolated. Enforced by a config check (single shared monorepo target).
- [her slides] Parallel work runs as separate Projects split by concern (Coordinator, Feature Engine, Performance Engine), with "No PRs, direct to main". One merge queue is the sole writer: batches of 3 or fewer, exact-commit CI, fail-closed bisect (https://x.com/poteto/status/2137749795133354178).
- [Gaurav's rule, our inference, not hers] One team builds a product end to end until its loop is proven. Split teams by separate product, never one product across teams.
- All teams land through one merge queue. Each team owns only its product's folders. Shared root files (lockfile, turbo.json, CI, root package.json) follow automatic rules, not chat hand-offs.
- [her words] In a monorepo, prefilter directories so CI runs only the affected subset (https://x.com/poteto/status/2107601625804378182).

### 3. Structure over prose
- [her words] Order of effort: codebase improvements, then static analysis, then prose ("use it minimally"), then human review. "Make the easy thing the right thing" (https://x.com/poteto/status/2111133080526495985).
- [her words] "whenever you find yourself correcting your agent, tell it to 'shift left'" (https://x.com/poteto/status/2134680206749352047). "every mistake and bad pattern you observe from agents, needs to turn into a constraint" (https://x.com/poteto/status/2109699980248408574). "turn every scuffed bug into a permanent property test" (https://x.com/poteto/status/2131783153215766591). [pstack correct] Prove each new check fails on the real past mistake.
- [her words] Very light on skills and unstructured text, heavy mechanical enforcement. Comments are banned by a lint rule, except ones that must exist, such as explaining a browser quirk (https://x.com/poteto/status/2117043478140276847, https://x.com/poteto/status/2110149626133438732). [her slides] "Skills hold only durable judgment."
- [her words] "your codebase is the shared memory for your team" (https://x.com/poteto/status/2130101150418346219). Lessons live in checks, issue history and dated decision records.
- [her words] In 2027 you'll probably need only three core skills: design principles, project goals and empirical research (https://x.com/poteto/status/2137630422595231887).

### 4. Adopt before inventing [Gaurav's rule]
Use proven, freely licensed tools before building anything custom: pstack, typescript-eslint strict, dependency-cruiser, official create-turbo, Playwright, axe-core, gitleaks, fast-check, TLA+. Custom code must justify why no proven equivalent fits. Subtract before you add. Pin every dependency version (see 0002).

### 5. Proof and verification
- [her words] Agents verify their own work by running it like a real user, producing video and screenshots for UI work; "those artifacts are what i primarily review these days" (https://x.com/poteto/status/2107529532144234937). Run features end to end on a real test user against the real backend (https://x.com/poteto/status/2109436202554372476). "verify it empirically" (https://x.com/poteto/status/2107584297351970839). [third-party] "No video or screenshot, no merge" is 0xCodez's phrasing; Trio enforces it as a gate.
- Verify on the real target. Anything that needed a stand-in (stub model, dev layout) stays unverified until a real-target run covers it [pstack verification]. Release rehearsals use the real builder, real wording and the live layout.
- [her words] Layer the checks: types and lint, then empirical runs, then formal methods such as TLA+ where it matters; plus mutation testing, deterministic simulation and fail-closed gates (https://x.com/poteto/status/2118416074601545968, https://x.com/poteto/status/2130046873268334977).
- Shift left: reproduce the full build locally against the real target before any deploy. Live runs confirm; they don't discover.

### 6. Review discipline
- [her slides] Split build and review: independent models, no self-review ("2 Blinded Builders, 2 Blinded Reviewers, 4 independent models"). Block only on live repros, 1 to 2 rounds max.
- [her words] "adversarial reviews mostly a waste of tokens"; spend them on empirical and formal verification. Multiple rounds of abstract review "overcook" a PR (https://x.com/poteto/status/2117437607940681849, https://x.com/poteto/status/2117445316043825393).
- Fix whole kinds of mistakes at once and batch them into one release. No one-bug releases.

### 7. Attack the premise
[her words] A pstack principle, because agents never question the premise (https://x.com/poteto/status/2097380152703615396). [pstack] Trigger: when two or more fixes sharing one premise fail the same gate, stop, write the premise down, test it, change approach.

### 8. Improve the method itself
- [her slides] Eval every skill or rule edit: turn real friction into edits, gate with blinded A/B evals (https://x.com/poteto/status/2128595523787431957), delete rules with zero lift.
- [her words] For hard design calls, prototype several versions in parallel, keep the best, delete the rest (https://x.com/poteto/status/2131783153215766591).
- [her words] Track loop health: % of agent-written code merged, revert/rework rate, human messages per accepted change (https://x.com/poteto/status/2107923381001781362). Also: an issue tracker "as a queue and as a form of memory" (https://x.com/poteto/status/2107513933838065821).

## Sources

- 29 Dec post with slides: https://x.com/poteto/status/2137749795133354178
- Third-party summary: https://x.com/0xCodez/status/2136936459206623630
- pstack (MIT, (c) 2026 Lauren Tan): https://github.com/cursor/plugins/tree/main/pstack
- Tracking: gwasan/trio#294
