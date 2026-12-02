#!/usr/bin/env bash
#
# check-version.sh TAG — decide whether TAG may release this repository.
#
# The plugin manifest, package.json, the shim crate and the hook shim's CODEMODE_NUDGE_VERSION
# line must all carry the tag's version, because the hook shim downloads the release assets of
# the version it pins and checks that the binary reports it.
#
# Exit: 0 = TAG is v plus the version in all four files
#       1 = TAG is well formed but a file differs (one line names the file and both values)
#       2 = TAG is missing or not vMAJOR.MINOR.PATCH (one line)

set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
tag="${1:-}"

if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  printf 'usage: check-version.sh vMAJOR.MINOR.PATCH (got "%s")\n' "$tag" >&2
  exit 2
fi

# refuse_unless_equal FILE VERSION: one line and exit 1 when FILE's version is not TAG's.
refuse_unless_equal() {
  if [[ "$tag" != "v$2" ]]; then
    printf 'tag %s does not match %s version "%s"\n' "$tag" "$1" "$2" >&2
    exit 1
  fi
}

json_version() {
  node -p "require(process.argv[1]).version ?? ''" "$1"
}

refuse_unless_equal .claude-plugin/plugin.json "$(json_version "$root/.claude-plugin/plugin.json")"
refuse_unless_equal package.json "$(json_version "$root/package.json")"
refuse_unless_equal shim/Cargo.toml "$(awk '
  /^\[/ { in_section = ($0 == "[package]") }
  in_section && /^version[[:space:]]*=/ { gsub(/^[^"]*"|".*$/, ""); print; exit }
' "$root/shim/Cargo.toml")"
refuse_unless_equal bin/codemode-nudge-shim "$(awk -F'"' '/^CODEMODE_NUDGE_VERSION=/ { print $2; exit }' "$root/bin/codemode-nudge-shim")"
