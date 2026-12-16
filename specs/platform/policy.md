# Policy mapping

XACML and AuthZEN roles, and the trio file that fills each one.

| Role | trio | Path |
| --- | --- | --- |
| Policy information point | Acceptance checks are the facts | `platform/gate/src/check-acceptance.ts` |
| Policy decision point | The CI gate is the single decision point | `.github/workflows/gate.yml` |
| Policy rules | Tests | `platform/gate/src/run-tests.ts` |
| Policy administration point | The gate workflow on main, owned by the platform team | `.github/workflows/gate.yml` |
| Policy administration point owner | Platform ownership of that workflow | `CODEOWNERS` |
| Policy enforcement point | Branch protection | `README.md` |
| Subject | The builder agent | `platform/agent-runtime/briefs/engineer.md` |

Branch protection on main should require the status checks `gate` and `tester`. `gate` is the workflow job. `tester` is the commit status the tester posts. This repository does not change branch protection.
