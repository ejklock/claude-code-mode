#!/bin/sh
# Installs the codemode plugin and its runtime dependency.
# Environment: SCOPE (user, project or local; default user),
# MARKETPLACE (default ejklock/claude-code-mode; a local clone path also works),
# ALLOW_RULES (ask, yes, no or print; default ask): whether to merge the allow rules
# codemode scripts need into permissions.allow of the SCOPE's settings file.
set -eu

SCOPE="${SCOPE:-user}"
ALLOW_RULES="${ALLOW_RULES:-ask}"
MARKETPLACE="${MARKETPLACE:-ejklock/claude-code-mode}"
PLUGIN_ID="codemode@codemode"

fail() {
  printf 'install.sh: %s\n' "$1" >&2
  exit 1
}

case "$SCOPE" in
  user | project | local) ;;
  *) fail "SCOPE must be user, project or local (got '$SCOPE')." ;;
esac

case "$ALLOW_RULES" in
  ask | yes | no | print) ;;
  *) fail "ALLOW_RULES must be ask, yes, no or print (got '$ALLOW_RULES')." ;;
esac

command -v claude >/dev/null 2>&1 || fail "claude not found. Install Claude Code first: https://claude.com/claude-code"
command -v node >/dev/null 2>&1 || fail "node not found. Install Node.js 22.19 or newer."
command -v npm >/dev/null 2>&1 || fail "npm not found. Install Node.js 22.19 or newer, which includes npm."

node -e '
const [major, minor] = process.versions.node.split(".").map(Number);
process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1);
' || fail "Node.js $(node -v) is too old. Install Node.js 22.19 or newer."

# Empty output counts as "none registered": a claude with no marketplaces may print nothing.
REGISTERED="$(claude plugin marketplace list --json | node -e '
const raw = require("fs").readFileSync(0, "utf8");
if (raw.trim() === "") process.exit(0);
let list;
try {
  list = JSON.parse(raw);
} catch {
  process.exit(3);
}
const hit = Array.isArray(list) ? list.find((m) => m?.name === "codemode") : undefined;
if (hit) process.stdout.write(String(hit.source || "unknown") + (hit.repo || hit.url || hit.path ? " " + (hit.repo || hit.url || hit.path) : "") + (hit.ref ? "@" + hit.ref : ""));
')" || fail "could not read 'claude plugin marketplace list --json' output; cannot tell whether the codemode marketplace is registered."

if [ -n "$REGISTERED" ]; then
  printf 'install.sh: reusing the registered codemode marketplace (%s); MARKETPLACE is ignored.\n' "$REGISTERED"
  claude plugin install "$PLUGIN_ID" --scope "$SCOPE"
else
  claude plugin install codemode --marketplace "$MARKETPLACE" --scope "$SCOPE"
fi

INSTALL_PATH="$(claude plugin list --json | node -e '
const fs = require("fs");
let list;
try {
  list = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  process.exit(3);
}
const matches = list.filter((p) => p.id === process.argv[1]);
const hit = matches.find((p) => p.scope === process.argv[2]) || matches[0];
if (hit && hit.installPath) process.stdout.write(hit.installPath);
' "$PLUGIN_ID" "$SCOPE")" || fail "could not read 'claude plugin list --json' output; cannot locate the install folder."

[ -n "$INSTALL_PATH" ] || fail "$PLUGIN_ID not found in 'claude plugin list --json'; cannot locate the install folder."
[ -d "$INSTALL_PATH" ] || fail "install folder '$INSTALL_PATH' does not exist."

(cd "$INSTALL_PATH" && npm ci --omit=dev) ||
  fail "npm ci failed in '$INSTALL_PATH'. Run 'npm ci --omit=dev' there by hand."

# On Linux codemode refuses every script without its confinement launcher, so a launcher that can
# be neither downloaded and checked nor built fails the install.
if [ "$(uname -s)" = Linux ]; then
  bash "$INSTALL_PATH/bin/codemode-launcher-shim" install ||
    fail "the confinement launcher step failed. Fix what it names above, then run 'bash $INSTALL_PATH/bin/codemode-launcher-shim install'."
fi

# The nudge hooks run a prebuilt binary of the pinned release; the hooks also install it on
# their own the first time they run. Without it, they stay silent and codemode works as before.
if ! bash "$INSTALL_PATH/bin/codemode-nudge-shim" install; then
  if command -v cargo >/dev/null 2>&1 &&
    cargo build --release --quiet --manifest-path "$INSTALL_PATH/shim/Cargo.toml"; then
    printf 'install.sh: built the nudge hooks with cargo; no prebuilt binary was available.\n' >&2
  else
    printf 'install.sh: the nudge hooks are not installed yet; they install themselves when a release binary is reachable. codemode works without them.\n' >&2
  fi
fi

SCOPE="$SCOPE" ALLOW_RULES="$ALLOW_RULES" node "$INSTALL_PATH/scripts/allow-rules.ts" ||
  printf 'install.sh: the allow rules were not added; the install itself is done. Rerun with ALLOW_RULES=print to see them.\n' >&2

printf '\ncodemode is installed in %s\n' "$INSTALL_PATH"
printf 'To start: run "claude", then ask it to use codemode.\n'
