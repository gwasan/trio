#!/bin/sh
# Required status checks for this repository's main branch.
# The gate does not run this script. Run it with a token that can edit branch protection.
gh api --method PATCH \
  -H "Accept: application/vnd.github+json" \
  /repos/gwasan/trio/branches/main/protection/required_status_checks \
  -F strict=true \
  -f checks[][context]=gate \
  -f checks[][context]=playwright-mcp
