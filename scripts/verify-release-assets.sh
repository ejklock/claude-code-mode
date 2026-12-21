#!/usr/bin/env bash
#
# verify-release-assets.sh [--assets-dir DIR] TAG — publish a draft release only when every
# expected codemode-nudge and codemode-launcher asset is present and its checksum matches, and
# each launcher passes the provenance check an install runs on it: bin/codemode-launcher-shim
# verify, against its bundle. A check that cannot run counts as a failed one.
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
# The launcher confines with Landlock and seccomp, so only Linux has one.
readonly LAUNCHER_TARGETS=(x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu)
LAUNCHER_SHIM="$(cd "$(dirname "$0")/.." && pwd)/bin/codemode-launcher-shim"
readonly LAUNCHER_SHIM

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

# check_binary DIR ASSET: prints the name of the binary or sidecar that is missing or differs.
check_binary() {
  local dir="$1" asset="$2" expected
  [[ -f "$dir/$asset" ]] || { printf '%s\n' "$asset"; return; }
  [[ -f "$dir/$asset.sha256" ]] || { printf '%s\n' "$asset.sha256"; return; }
  expected="$(awk '{print $1}' "$dir/$asset.sha256")"
  [[ "$expected" =~ ^[0-9a-f]{64}$ && "$expected" == "$(sha256_of "$dir/$asset")" ]] || printf '%s\n' "$asset"
}

# check_launcher DIR ASSET: check_binary, then the bundle, then the provenance of a launcher that
# passed both. The shim says on standard error why a provenance check failed.
check_launcher() {
  local dir="$1" asset="$2" problem
  problem="$(check_binary "$dir" "$asset")"
  [[ -z "$problem" ]] || printf '%s\n' "$problem"
  if [[ ! -s "$dir/$asset.sigstore.json" ]]; then
    printf '%s\n' "$asset.sigstore.json"
  elif [[ -z "$problem" ]] && ! bash "$LAUNCHER_SHIM" verify "$dir/$asset" >&2; then
    printf '%s\n' "$asset"
  fi
}

# Prints the name of every asset in DIR that is missing, whose checksum differs or whose provenance
# does not verify.
problems() {
  local dir="$1" target
  for target in "${TARGETS[@]}"; do
    check_binary "$dir" "codemode-nudge-$target"
  done
  for target in "${LAUNCHER_TARGETS[@]}"; do
    check_launcher "$dir" "codemode-launcher-$target"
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
    if ! gh release download "$tag" --pattern 'codemode-nudge-*' --pattern 'codemode-launcher-*' --dir "$dir" >/dev/null 2>&1; then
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

  printf 'verified %s assets for %s\n' "$((${#TARGETS[@]} * 2 + ${#LAUNCHER_TARGETS[@]} * 3))" "$tag"
  [[ $live -eq 0 ]] || gh release edit "$tag" --draft=false >/dev/null
}

main "$@"
