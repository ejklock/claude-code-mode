#!/usr/bin/env bash
#
# check-release-commit.sh TAG — decide whether the tagged commit may be released without running
# the tests again: it changes nothing but the version, its parent is on main, and CI passed for
# that parent.
#
# scripts/release.sh runs it before it pushes the tag, and the release workflow runs it again, so a
# tag pushed by hand on an untested commit releases nothing. It reads the repository of the current
# directory, which needs its history and origin/main, and asks gh for the workflow runs. The workflow
# runs the copy in the tagged commit, so this guards against a mistake, not against a writer who
# means harm.
#
# Exit: 0 = TAG may be released
#       1 = it may not, or the answer could not be read (one line says why)
#       2 = usage error

set -euo pipefail

scripts="$(cd "$(dirname "$0")" && pwd)"
readonly scripts

refuse() {
  printf 'check-release-commit.sh: %s\n' "$1" >&2
  exit 1
}

# refuse_unless_ci_passed COMMIT: CI, and every other workflow a push of COMMIT to main started,
# ended well. No CI run counts as a failure.
refuse_unless_ci_passed() {
  local runs name status conclusion ci=0
  runs="$(gh run list --branch main --commit "$1" --event push --limit 50 --json workflowName,status,conclusion \
    --jq '.[] | [.workflowName, .status, .conclusion] | @tsv')" || refuse "could not read the CI runs of ${1:0:12}"
  while IFS=$'\t' read -r name status conclusion; do
    [[ -n "$name" ]] || continue
    [[ "$status" == completed ]] || refuse "$name is still running for ${1:0:12} (CI has to end first); try again later"
    [[ "$conclusion" == success ]] || refuse "$name did not pass for ${1:0:12} ($conclusion), and CI has to pass on main first"
    [[ "$name" != CI ]] || ci=1
  done <<<"$runs"
  ((ci == 1)) || refuse "CI never ran for ${1:0:12} on main"
}

main() {
  [[ $# -eq 1 ]] || { printf 'usage: check-release-commit.sh TAG\n' >&2; exit 2; }
  local commit parent
  commit="$(git rev-parse --verify --quiet "refs/tags/$1^{commit}")" || refuse "$1 is not a tag here"
  parent="$(git rev-parse --verify --quiet "$commit^")" || refuse "${commit:0:12} has no parent"
  git merge-base --is-ancestor "$parent" refs/remotes/origin/main || refuse "the parent of $1 is not on main"
  node "$scripts/release-version.ts" check "$parent" "$commit" || exit 1
  refuse_unless_ci_passed "$parent"
}

main "$@"
