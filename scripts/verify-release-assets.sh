#!/usr/bin/env bash
#
# verify-release-assets.sh [--assets-dir DIR] TAG — publish a draft release only when every
# expected codemode-nudge asset is present and its checksum matches.
#
# Without --assets-dir the script downloads the assets of release TAG with gh, then publishes
# the release (gh release edit --draft=false) on success or keeps it a draft on failure. With
# --assets-dir it only checks the files already in DIR and touches no release.
#
# Anything not positively verified (missing asset, empty or malformed checksum, unreadable
# release) exits 1 and leaves the release a draft.
#
# Exit: 0 = every asset present and valid
#       1 = an asset is missing or differs (output names each one), or the release is unreadable
#       2 = usage error

set -euo pipefail

readonly TARGETS=(aarch64-apple-darwin x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu)

usage() {
  printf 'usage: verify-release-assets.sh [--assets-dir DIR] TAG\n' >&2
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Prints the name of every asset in DIR that is missing or whose checksum differs.
problems() {
  local dir="$1" target asset expected
  for target in "${TARGETS[@]}"; do
    asset="codemode-nudge-$target"
    [[ -f "$dir/$asset" ]] || { printf '%s\n' "$asset"; continue; }
    [[ -f "$dir/$asset.sha256" ]] || { printf '%s\n' "$asset.sha256"; continue; }
    expected="$(awk '{print $1}' "$dir/$asset.sha256")"
    [[ "$expected" =~ ^[0-9a-f]{64}$ && "$expected" == "$(sha256_of "$dir/$asset")" ]] || printf '%s\n' "$asset"
  done
}

main() {
  local dir="" tag=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --assets-dir) [[ $# -ge 2 ]] || { usage; exit 2; }; dir="$2"; shift ;;
      -h | --help) usage; exit 0 ;;
      *) tag="$1" ;;
    esac
    shift
  done
  [[ -n "$tag" ]] || { usage; exit 2; }

  local live=0 bad
  if [[ -z "$dir" ]]; then
    live=1
    dir="$(mktemp -d)"
    # shellcheck disable=SC2064
    trap "rm -rf $(printf '%q' "$dir")" EXIT
    if ! gh release download "$tag" --pattern 'codemode-nudge-*' --dir "$dir" >/dev/null 2>&1; then
      printf 'release %s not found or unreadable\n' "$tag" >&2
      gh release edit "$tag" --draft >/dev/null 2>&1 || true
      exit 1
    fi
  fi

  bad="$(problems "$dir")"
  if [[ -n "$bad" ]]; then
    printf '%s\n' "$bad"
    [[ $live -eq 0 ]] || gh release edit "$tag" --draft >/dev/null || true
    exit 1
  fi

  printf 'verified %s assets for %s\n' "$((${#TARGETS[@]} * 2))" "$tag"
  [[ $live -eq 0 ]] || gh release edit "$tag" --draft=false >/dev/null
}

main "$@"
