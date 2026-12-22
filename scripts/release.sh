#!/usr/bin/env bash
#
# release.sh [--dry-run] patch|minor|major — release the main branch of origin.
# release.sh --resume vX.Y.Z — go on with a release whose tag is already pushed.
#
# It commits the next version on top of origin/main, pushes only the tag, waits for the release
# workflow, and moves main to that commit once the release is published. Until then main pins the
# previous version, whose binaries exist. It works in a temporary worktree, so the caller's branch
# and uncommitted work are left alone; a local main that can follow does.
#
# --dry-run prints the version change and pushes nothing. --resume waits for the release of a
# pushed tag and moves main: it is how to go on after an interruption, a lost connection or a rerun.
#
# Needs git, gh (logged in, with push access) and Node.js 22.19 or newer. RELEASE_POLL_SECONDS is the pause between
# two readings of the release (default 10).
#
# Exit: 0 = released and main is at it, or the dry run ended
#       1 = anything else (the lines say what to do)
#       2 = usage error

set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
readonly root
readonly poll_seconds="${RELEASE_POLL_SECONDS:-10}"
# At the default pause: half an hour in all, two minutes with no answer, two with no run.
readonly max_readings=180 max_unreadable=12 max_without_run=12
work=""
# A local tag that origin does not have; deleted on exit.
unpushed_tag=""
# A tag whose release this run started or resumed, until an outcome was printed.
open_tag=""
# Of the release run, as the last reading found them.
run_id=""
run_url=""

say() { printf 'release.sh: %s\n' "$1" >&2; }

fail() {
  say "$1"
  exit 1
}

say_resume() { say "to go on: bash scripts/release.sh --resume $1"; }

usage() {
  printf 'usage: release.sh [--dry-run] patch|minor|major\n       release.sh --resume vMAJOR.MINOR.PATCH\n' >&2
  exit 2
}

# shellcheck disable=SC2329 # the EXIT trap runs it
finish() {
  local status=$?
  trap - EXIT INT TERM
  [[ -z "$unpushed_tag" ]] || git tag -d "$unpushed_tag" >/dev/null 2>&1 || true
  if [[ -n "$work" ]]; then
    git worktree remove --force "$work/tree" >/dev/null 2>&1 || true
    rm -rf "$work"
  fi
  case "$status" in
    0 | 1 | 2 | 130 | 143) ;;
    *)
      say "stopped by the error above"
      status=1
      ;;
  esac
  if [[ -n "$open_tag" ]]; then
    say "stopped before main moved; the release of $open_tag may still be published"
    say_resume "$open_tag"
  fi
  exit "$status"
}

next_version() {
  local major minor patch
  IFS=. read -r major minor patch <<<"$1"
  case "$2" in
    major) printf '%s.0.0\n' "$((major + 1))" ;;
    minor) printf '%s.%s.0\n' "$major" "$((minor + 1))" ;;
    patch) printf '%s.%s.%s\n' "$major" "$minor" "$((patch + 1))" ;;
  esac
}

# Prints the commit origin has for a tag, or nothing when it has none; fails when origin cannot be read.
tag_on_origin() {
  local answer
  answer="$(git ls-remote origin "refs/tags/$1")" || return 1
  printf '%s' "${answer%%[[:space:]]*}"
}

# read_run COMMIT: sets run_state to none, running, ended or unreadable, and run_id and run_url.
read_run() {
  local answer status _conclusion
  run_state=unreadable
  answer="$(gh run list --workflow release.yml --commit "$1" --limit 1 --json databaseId,status,conclusion,url \
    --jq '.[] | [.databaseId, .status, .conclusion, .url] | join("\t")' 2>/dev/null)" || return 0
  if [[ -z "$answer" ]]; then
    run_state=none
    return 0
  fi
  # A tab is white space to read, which would join the empty conclusion of a running run.
  IFS='|' read -r run_id status _conclusion run_url <<<"${answer//$'\t'/|}"
  if [[ "$status" == completed ]]; then run_state=ended; else run_state=running; fi
}

# read_release TAG: sets release_state to published, unpublished (a draft, or none) or unreadable.
read_release() {
  local answer
  if answer="$(gh release view "$1" --json isDraft --jq .isDraft 2>&1)"; then
    case "$answer" in
      false) release_state=published ;;
      true) release_state=unpublished ;;
      *) release_state=unreadable ;;
    esac
  elif [[ "$answer" == *'release not found'* ]]; then
    release_state=unpublished
  else
    release_state=unreadable
  fi
}

# wait_until_published TAG COMMIT: 0 = published, 1 = its run ended and it is not, 2 = not known.
# The release itself decides, never the run: a run can fail after it published, and a reading can
# be lost. The run is read first, so the state read after a run that ended is the last one.
wait_until_published() {
  local reading unreadable=0 without_run=0 run_state release_state
  for ((reading = 0; reading < max_readings; reading++)); do
    ((reading == 0)) || sleep "$poll_seconds"
    read_run "$2"
    read_release "$1"
    [[ "$release_state" != published ]] || return 0
    if [[ "$run_state" == unreadable || "$release_state" == unreadable ]]; then
      unreadable=$((unreadable + 1))
      ((unreadable < max_unreadable)) || return 2
      continue
    fi
    unreadable=0
    [[ "$run_state" != ended ]] || return 1
    if [[ "$run_state" == none ]]; then
      without_run=$((without_run + 1))
      ((without_run < max_without_run)) || return 2
    fi
  done
  return 2
}

# move_main TAG COMMIT: puts main of origin at the commit, unless it already holds it.
move_main() {
  local readable=1
  open_tag="$1"
  if git fetch --quiet origin main && git merge-base --is-ancestor "$2" refs/remotes/origin/main; then
    open_tag=""
    return
  fi
  if ! git push --quiet origin "$2:refs/heads/main"; then
    git fetch --quiet origin main || readable=0
    open_tag=""
    if ((!readable)); then
      say "$1 is published, but origin cannot be read, so main may not hold it yet"
      say_resume "$1"
      exit 1
    elif git merge-base --is-ancestor "$2" refs/remotes/origin/main; then
      : # The push arrived, or someone merged the tag.
    elif git merge-base --is-ancestor refs/remotes/origin/main "$2"; then
      say "$1 is published, but the push of main failed for the reason above"
      say_resume "$1"
      exit 1
    else
      say "$1 is published, but main moved meanwhile and does not hold its version yet"
      fail "to finish: git switch main && git pull && git fetch origin tag $1 && git merge $1 && git push"
    fi
  fi
  open_tag=""
}

# A local main follows only when that changes nothing the caller has open.
update_local_main() {
  git fetch --quiet origin main || return 0
  git rev-parse --verify --quiet refs/heads/main >/dev/null || return 0
  if [[ "$(git branch --show-current)" == main ]]; then
    git merge --quiet --ff-only origin/main >/dev/null 2>&1 || say "your main did not follow; run git pull when your work is saved"
  else
    git fetch --quiet . refs/remotes/origin/main:refs/heads/main 2>/dev/null || true
  fi
}

# finish_release TAG COMMIT: from a pushed tag to main.
finish_release() {
  local outcome=0
  open_tag="$1"
  say "waiting for the release of $1"
  wait_until_published "$1" "$2" || outcome=$?
  open_tag=""
  case "$outcome" in
    0) ;;
    1)
      say "$1 is not published, and main did not change. The run that ended: $run_url"
      say "to retry: gh run rerun $run_id --failed"
      say_resume "$1"
      say "to give it up: gh release delete $1 --yes; git push origin :refs/tags/$1; git tag -d $1"
      exit 1
      ;;
    *)
      say "could not tell whether $1 was published; main did not change. See: gh release view $1"
      say_resume "$1"
      exit 1
      ;;
  esac
  move_main "$1" "$2"
  update_local_main
  say "$1 is published, and main is at it"
}

# The tag is read from origin: the local one may be missing, or another commit. A tag made by hand
# may be annotated, and then it names a tag object that holds the commit.
resume() {
  local commit found
  found="$(tag_on_origin "$1")" || fail "origin cannot be read; try again"
  [[ -n "$found" ]] || fail "$1 is not a tag of origin"
  git fetch --quiet --no-tags origin "refs/tags/$1" || fail "the commit of $1 cannot be fetched; try again"
  commit="$(git rev-parse --verify --quiet "$found^{commit}")" || fail "$1 does not name a commit"
  finish_release "$1" "$commit"
}

# push_tag TAG COMMIT: a push can arrive and still report an error, or be interrupted, so from here
# on the tag counts as pushed until origin says that it does not have it.
push_tag() {
  local found
  unpushed_tag=""
  open_tag="$1"
  if ! git push --quiet origin "refs/tags/$1"; then
    found="$(tag_on_origin "$1")" || fail "origin cannot be read, so $1 may or may not be pushed"
    if [[ "$found" != "$2" ]]; then
      unpushed_tag="$1"
      open_tag=""
      fail "the push of $1 failed for the reason above; nothing was released"
    fi
  fi
}

release() {
  local dry_run="$1" part="$2" old new tag tree commit found
  git fetch --quiet origin main
  work="$(mktemp -d "${TMPDIR:-/tmp}/codemode-release.XXXXXX")"
  tree="$work/tree"
  git worktree add --quiet --detach "$tree" refs/remotes/origin/main
  # In the worktree, because node reads the package.json of the directory it starts in.
  old="$(cd "$tree" && node -p 'require("./package.json").version')"
  new="$(next_version "$old" "$part")"
  tag="v$new"
  found="$(tag_on_origin "$tag")" || fail "origin cannot be read; nothing was released"
  if [[ -n "$found" ]]; then
    say "$tag is already tagged on origin, by a release that did not reach main"
    say_resume "$tag"
    exit 1
  fi
  ! git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null || fail "$tag is already tagged here, not on origin; to remove it: git tag -d $tag"

  node "$tree/scripts/release-version.ts" set "$tree" "$new" || exit 1
  (cd "$tree" && bash scripts/check-version.sh "$tag") || exit 1
  git -C "$tree" commit --quiet --all --message "chore: release $new"
  commit="$(git -C "$tree" rev-parse HEAD)"
  if ((dry_run)); then
    printf '%s -> %s on %s\n' "v$old" "$tag" "$(git log -1 --format='%h %s' refs/remotes/origin/main)"
    git --no-pager diff --unified=0 refs/remotes/origin/main "$commit"
    return
  fi

  git -c tag.gpgSign=false tag "$tag" "$commit"
  unpushed_tag="$tag"
  # From the caller's directory, not the worktree: gh may choose its account by directory.
  bash "$tree/scripts/check-release-commit.sh" "$tag" || exit 1
  push_tag "$tag" "$commit"
  finish_release "$tag" "$commit"
}

main() {
  local dry_run=0
  if [[ "${1:-}" == --resume ]]; then
    [[ $# -eq 2 && "$2" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
  else
    [[ "${1:-}" != --dry-run ]] || { dry_run=1; shift; }
    [[ $# -eq 1 && "$1" =~ ^(patch|minor|major)$ ]] || usage
  fi
  cd "$root"
  trap finish EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if [[ "$1" == --resume ]]; then resume "$2"; else release "$dry_run" "$1"; fi
}

main "$@"
