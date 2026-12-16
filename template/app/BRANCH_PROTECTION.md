# Branch protection

Require the status check named `gate` on `main`. If GitHub lists it as `gate / gate`, select that one.

The `gate` job calls `gwasan/trio/.github/workflows/gate-reusable.yml` pinned to the `trio` version in `trio.config.yaml`. An app cannot replace those steps. `trio upgrade` moves the pin.

This repository is public. GitHub Free includes branch protection and required code owner review on public repositories. Private personal repositories on the free plan do not include them.

The cross-team check runs in that same job. A pull request that touches a second team's folders fails unless an owner of that team approves. The author's own review does not count.
