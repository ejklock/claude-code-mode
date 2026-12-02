---
type: Issue
title: Release prebuilt codemode-nudge binaries and fetch the pinned one from a hook shim
description: The release ships codemode-nudge for three targets with sha256 sidecars; a bash hook shim installs the pinned binary once and stays silent when it cannot.
status: open
timestamp: 2026-12-02T17:53:19Z
---

## 0037. Release prebuilt codemode-nudge binaries and fetch the pinned one from a hook shim

`claude plugin update` never runs `install.sh`, so the 0.12.0 install had no `codemode-nudge` binary and the nudges from issue 0036 stayed silent until the binary was built by hand. The release now carries prebuilt binaries, and the hooks fetch the pinned one themselves.

### Scope

Included: release assets `codemode-nudge-<target>` with `.sha256` sidecars for aarch64-apple-darwin, x86_64-unknown-linux-gnu and aarch64-unknown-linux-gnu; a hook shim `bin/codemode-nudge-shim` that runs the pinned binary, installs it once with a digest and version check, and exits 0 with no output when it cannot; a version check across the four pinned files.

Excluded: other platforms (the hooks stay silent there); a Node fallback (a missed nudge costs nothing).

### Decision

- **Prebuilt binaries in the release, as claude-secret-mask v0.2.0 ships them** (owner, 2026-12-02, via t88). The release job checks the tag against `package.json`, `.claude-plugin/plugin.json`, `shim/Cargo.toml` and the shim's `CODEMODE_NUDGE_VERSION`, runs the checks and creates a draft; one job per target builds the binary, checks `--version` against the tag and uploads it with its `.sha256`; a verify job publishes the draft only when all six assets are present and match. Not taken: building on first use with cargo (most hosts have none); committing binaries to the repository.
- **The hook shim never blocks**: with no pinned binary it starts one background install (a lock directory, retried after ten minutes) and exits 0 with no output, so the first session after an install or update may miss its session fact. Not taken: a foreground download on SessionStart, which would hold session start on the network.
- **The install checks the sidecar digest and the version the binary reports, then renames into place** under `${XDG_DATA_HOME:-~/.local/share}/codemode-nudge/<version>/`, so a racing hook never runs a half-written file. The `.sha256` comes from the same release as the binary: it guards against a corrupt or truncated download, not against a compromised release.
- **A binary built from the checkout (`shim/target/release`) answers when the pinned one is missing**, for development and for `install.sh` with cargo when no release asset is reachable.
- **`CODEMODE_NUDGE_RELEASE_URL` replaces the download base** so the tests serve a `file://` release; whoever sets a hook's environment already controls what it runs.
- **`install.sh` runs `codemode-nudge-shim install`**, falling back to `cargo build` only when the download fails.

### Acceptance

- C1: tests run the shim with `PATH=/usr/bin:/bin` (no cargo): a valid release installs and the hook answers through it; a wrong or malformed digest, a wrong version, and no release install nothing; with no binary the hook exits 0 at once and silent, and installs in the background; a checkout build answers when the pinned binary is missing.
- C2: tests pin `check-version.sh` (match, mismatch, malformed tag) and `verify-release-assets.sh` (full set, altered and missing assets named).
- C3: a run with the real binary served from a local release and no cargo on PATH installs it and answers SessionStart and PostToolBatch.
- C4: `npm test`, `npm run typecheck`, `claude plugin validate .`, `claude plugin test .`, `cargo test`, clippy, fmt and shellcheck pass.
- C5: the first tagged release publishes six valid assets, and an installed plugin fetches its binary with no manual step.
