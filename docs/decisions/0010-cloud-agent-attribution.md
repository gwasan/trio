# Engine code lands only from cloud coding agents

## Status

Accepted

## Date

2027-01-01

## Context

Engine changes to this repository are written by cloud coding agents. Human and bot engineers write briefs, review, run proofs, and release. A reminder is weaker than a check on commit attribution.

## Decision

Every commit that touches code must carry a cloud-agent identity. The accepted signal is the commit author name and email, or a Co-authored-by trailer with that same name and email. Those identities live in config/cloud-agent-identities.json. The current cloud coding agent authors commits as Cursor Agent <cursoragent@cursor.com>. Squash merges keep a human author and add Co-authored-by: Cursor Agent <cursoragent@cursor.com>, which the check accepts. Commits that change only docs/ or recorded fixtures do not need that attribution. An override needs a dated decision record that contains Attribution override: followed by the full 40-character commit hash and the reason. Short hashes, date cutoffs, and wildcards are not accepted. Engine development uses cloud coding agents. Product building goes only through Trio team chats.

## Evidence

Local commits 53cff50 and bdbe463 are authored by a human identity and have no cloud-agent trailer. Cloud-agent commits in this repository are authored as Cursor Agent <cursoragent@cursor.com>, and squash merges of those commits carry the matching Co-authored-by trailer.

## Consequences

A pull request to main or a release branch fails the attribution check when a code commit lacks that author identity and that trailer. Adding a required status still needs the repository rules for those branches.

## Supersedes

None.
