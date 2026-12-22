# codemode for Claude Code: a bridge to Pi's code mode

**Code mode for Claude Code:** one tool that lets the model write a JavaScript script that calls the session's own tools (`Read`, `Bash`, `Write`, `Edit`, the MCP resource tools, and the session's MCP tools), and returns only the script's output. Many tool calls become one, and large intermediate results stay out of the context window.

**Inspired by [Pi's codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md)**, by Earendil. Earendil's post [**"You Said No MCP!"**](https://earendil.com/posts/you-said-no-mcp/) explains the idea and why it works, and Armin Ronacher's [**"What is Codemode"**](https://lucumr.pocoo.org/2026/10/6/codemode/) describes it from the harness side. This project does not reimplement it. **It is a bridge:** it runs Pi's own script runtime, [`@earendil-works/pi-codemode`](https://github.com/earendil-works/pi/tree/main/packages/codemode) (QuickJS in WebAssembly), and connects each `tools.*` call the script makes to Claude Code's own tool call. Your permission rules, prompts and hooks still apply to every one of them, and a script written for Pi's codemode reads the same here.

> **Status: pilot.** It exposes `Read`, `Bash`, `Write`, `Edit`, the three MCP resource tools, `WebFetch`, `WebSearch`, and every MCP tool connected in the session. The design is in [ADR 0001](docs/adr/0001-a-claude-code-mod-hosts-the-pi-codemode-runtime-in-a-node-child-process-and-routes-every-nested-call-through-the-session-s-tool-call.md), which is still *Proposed*. The bridge overhead and the task-level savings are measured — see [Benchmarks](#benchmarks) and [issue 0005](docs/issues/0005-benchmarks-show-the-bridge-overhead-and-the-token-turn-and-time-savings-of-codemode-per-task.md).

![Claude Code picks the codemode tool on its own: one script lists the TypeScript files with git, reads all five in parallel, filters the TODO lines, and only the filtered output returns](docs/media/codemode-demo.gif)

*The prompt never mentions codemode. Claude writes one script that runs `git ls-files`, reads five files in parallel with `Promise.allSettled`, and keeps only the TODO lines. The nested calls are listed live as they run, and only the script's output returns to the model.*

## What it is and where it shines

**What it is:** one tool, `codemode`. The model sends a short JavaScript script. The script runs in a sandbox and calls the session's tools as `tools.Read(...)`, `tools.Bash(...)`, `tools.Write(...)`, `tools.Edit(...)`, the MCP resource tools (`tools.ListMcpResourcesTool(...)`, `tools.ReadMcpResourceTool(...)`, `tools.ReadMcpResourceDirTool(...)`), the web tools (`tools.WebFetch(...)`, `tools.WebSearch(...)`) and `tools.mcp__server__tool(...)`. Only what the script prints returns to the model. Every nested call still meets your permission rules, prompts and hooks.

**What it is for:** work that takes many tool calls, where each call needs a model turn and each result fills the context.

**Where it shines:**
- **Batching:** read or search many files at once with `Promise.allSettled`, instead of one call per file.
- **Filtering:** keep the matching lines and drop the rest, so a large result never reaches the context window.
- **Chaining:** use the result of one call as the input of the next, such as a `git` listing followed by a read of each file, in one turn.
- **MCP tools:** call several tools of a server, or of different servers, from one script.

**Where it does not:** a single command, such as one `git grep`. Claude still calls `Bash` directly, which is the right choice.

### Benchmarks

Measured with no model in the loop and instant answers ([`node scripts/overhead.ts`](scripts/overhead.ts), 2026-10-06, 15 runs per size): the bridge costs **~98 ms to open** (child start, sandbox, socket, close) and **~0.1–0.3 ms per nested call** — 100 sequential calls add ~3 ms, within run-to-run noise. The bridge is expensive to open and nearly free to use.

In a real session, the time goes to what Claude Code does around each nested call, not to the bridge. Measured on 2026-12-22 on a busy 14-core Linux machine (Claude Code 2.1.354, medians, [issue 0045](docs/issues/0045-the-first-script-of-a-session-starts-without-a-hidden-bash-call-and-nested-calls-do-not-wait-for-the-progress-drawing.md)):

| One nested `Bash` call of `echo` | Time |
|---|---|
| With Claude Code's Bash sandbox, the user's hooks and plugins | 716 to 776 ms |
| The same without the sandbox | 68 to 87 ms |
| Without the sandbox, the user's hooks and other plugins | 36 to 43 ms |

So, with the sandbox on, prefer `tools.Read` to a `cat`, and join related commands in one `tools.Bash` call (`git status && git log -3`). The first Bash call of a session also loads your shell profile, which can take seconds; since 0.16.1 codemode no longer makes that call itself for a script that does not use `TMPDIR`, and the first script of a fresh session (two reads) went from 5.4–9.6 s to 0.7–1.2 s.

The same tasks, with and without the plugin ([`node scripts/savings.ts`](scripts/savings.ts), 2026-10-06, Claude Code 2.1.292, claude-opus-5-5, 3 runs per side after one discarded warm-up, medians over all-correct runs, the prompt never naming codemode):

| Task | Turns with / without | Cache-read tokens with / without | Output tokens with / without | Cost with / without |
|---|---|---|---|---|
| read 5 tracked files, report their TODOs | 2 / 7 | 38,188 / 54,286 | 574 / 966 | $0.023 / $0.039 |
| `git log` → read each changed file | 2 / 4 | 38,222 / 55,041 | 443 / 414 | $0.021 / $0.024 |
| write 3 files | 6 / 8 | 111,935 / 93,581 | 1,229 / 1,321 | $0.062 / $0.059 |
| one `git grep` | 2 / 2 | 38,329 / 32,780 | 164 / 259 | $0.011 / $0.029 |

Why turns matter more than output tokens: every turn sends the whole context to the model again. With the prompt cache, that reread is billed as cache-read tokens, not as input, which is why the input column is near zero and the cache-read column carries the reread. Fewer turns mean fewer rereads, and the nested results a script handles never enter the context, so the turns that remain are smaller too.

Where many reads batch into one script, codemode cut the turns to less than a third, the cache-read tokens by ~30%, the output tokens to ~60% and the cost to ~60%, and the wall time fell with the turns (7.7 s against 11.9 s). On the write task the turns fell a quarter, but the cache reads rose (likely because the tool's schema and the script's confirmation output ride every remaining turn), so tokens and cost were level. On the single `git grep` — where codemode should not help — the model never used it (0 of 3 runs) and called `Bash` directly; that row's differences are run-to-run noise, not a saving or a cost of the tool. Input tokens are near zero on both sides because the context rides the prompt cache; the codemode tool's own schema (~430 tokens) is inside the with-side numbers. Ranges, method and the honest caveats are in [issue 0005](docs/issues/0005-benchmarks-show-the-bridge-overhead-and-the-token-turn-and-time-savings-of-codemode-per-task.md); with 3 runs per side, only the large differences above are claimed.

When a script fails, the result also lists the nested calls that already ran (`#<id> <tool> <args> — <state>: <detail>`), so a retry redoes only what did not. A call that threw, or never answered, is marked `unknown` rather than `failed`: it may have taken effect, so check before redoing it. In headless checks ([`node scripts/partial.ts`](scripts/partial.ts), 3 runs, a store whose create tool fails once, and with `--task ambiguous` one whose fourth create is stored but never answered) the model duplicated no write, before or after the change, so no saving is claimed; see [issue 0006](docs/issues/0006-a-failed-codemode-script-reports-which-nested-calls-already-ran-so-a-retry-does-not-repeat-side-effects.md).

**Read more:** Earendil's [Pi codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md) and ["You Said No MCP!"](https://earendil.com/posts/you-said-no-mcp/); Armin Ronacher's ["What is Codemode"](https://lucumr.pocoo.org/2026/10/6/codemode/); [Cloudflare's Code Mode](https://blog.cloudflare.com/code-mode/); [Anthropic's Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp).

## Why code mode

Calling tools one at a time costs a model turn per call, and every result, however large, lands in the context. In code mode the model writes a short program instead:

```js
const root = (await tools.Bash({ command: 'pwd' })).trim()
const files = (await tools.Bash({ command: 'git diff --name-only main' })).split('\n').filter(Boolean)
for (const file of files) {
  const source = await tools.Read({ file_path: `${root}/${file}` })
  if (source.includes('TODO')) text(file)
}
```

One tool call runs the whole loop, and only the matching file names come back.

The pattern is known as *code mode*: see [Cloudflare's Code Mode](https://blog.cloudflare.com/code-mode/) and [Anthropic's Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp). This plugin makes it native to Claude Code.

## How it works

```mermaid
sequenceDiagram
    participant M as Model
    participant Mod as codemode mod (hooks module)
    participant C as Node child (pi-codemode)
    participant CC as Claude Code tool call
    M->>Mod: codemode({ code })
    Mod->>C: spawn node child/launch.mjs (on Linux through codemode-launcher; checks the Node.js version, then loads the child), send the script
    C-->>Mod: listening on a Unix socket
    loop each tools.X(args) in the script
        C-->>Mod: call { id, tool, input } (stdout line)
        Mod->>CC: $.tool.call (permission check, hooks)
        CC-->>Mod: result or denial
        Mod->>C: POST the answer over the socket
    end
    C-->>Mod: done { output }
    Mod-->>M: only the script's output
```

- **The tool:** the mod registers the tool, which the model sees as `mcp__codemode__codemode`.
- **Separate process:** a mod's hooks module has no WebAssembly and no `eval`. So each script runs in a short-lived Node child process that hosts `pi-codemode`, pinned to an exact version.
- **Confinement (Linux):** the child starts through `codemode-launcher`, which applies Landlock and seccomp before it runs Node: the child reads only the system, Node, the plugin directory and its own run directory, writes only in that run directory (where it listens on its socket, `CODEMODE_RUN_DIR`; it can make files, folders and sockets there, but no symlink, FIFO or device), and can create only Unix stream sockets and never connect one. The chmod, chown, utimes, setxattr and removexattr families and `file_setattr` fail with `EPERM` on every path, its run directory included. The launcher removes the run directory when the child ends, however it ends. The mod answers a confined child only on a path that lands, every link followed, on `codemode-run-XXXXXX/bridge.sock` under the resolved `TMPDIR`, in a path of at most 107 bytes (the Unix socket limit), and posts the answer there. On any other path the first nested call is refused before it runs, with a line that says why, and a script that makes no nested call ends as usual. The mod gives that check 10 seconds from the child's announcement; one that has not ended by then, because the host does not answer, refuses the run the same way. A confined run can read another run's socket path in `/proc/self/net/unix`, so the path is not what keeps runs apart: each run has its own random 128-bit token, sent to its child only on standard input, and a child accepts an answer only with its own token (any other gets 403 and delivers nothing). The mod looks for the launcher at `${XDG_DATA_HOME:-$HOME/.local/share}/codemode-launcher/<version>/codemode-launcher`, then at `launcher/target/release/codemode-launcher` in the plugin directory (`cargo build --release --locked --manifest-path launcher/Cargo.toml`). A lookup that has not ended in 10 seconds, because the host does not answer, refuses the script and starts no child. With no launcher (the refusal names `bin/codemode-launcher-shim install`, or says an install is under way), with a platform `uname -s` cannot name as Linux or Darwin, or when the launcher refuses (for example because the kernel lacks Landlock), the script is refused with a line that says why; for a refusal by the launcher the line carries the launcher's own reason. The platform, a launcher found and the resolved `TMPDIR` are kept for the session, so a run after the first starts no probe; when a confined child fails to start, the mod drops the kept launcher and looks it up again, so a launcher deleted during the session gives the same refusal, with the install command; one that is still there gives the error of its start. On macOS the child still runs unconfined. A script's output past 20,480 characters is cut to its head and tail around a marker, and the mod, outside the confinement, writes the whole output to a file the marker names; when it cannot save the file the marker says so with the reason, and past 4 MiB it says the whole output was too large to save.
- **Permissions:** every nested call runs through `$.tool.call`, never `$.mcp.call`. Before each one the bridge asks the engine's own verdict (`$.tool.check`) and runs the call only on `allow`; a `deny`, an `ask` or a check that fails refuses it with the reason, and the script sees a rejection (for `ask`, unless the `askDialog` option below is on; an `ask` refusal also says the call did not run and may be made directly outside codemode, with a ToolSearch `select:<name>` step first for an MCP tool and a note on rewriting the command for a Bash call). The bridge decides nothing itself and reads no settings. Your `PreToolUse` hooks still see each call that runs. One call is the mod's own: before a script whose text contains `TMPDIR` runs, until the session has an answer (a value, or an allowed read that gave none), the bridge asks the same verdict about `printenv TMPDIR` in the Bash tool, because the mod's environment does not hold the Bash tool's temporary directory. Only on `allow` does it run the command (no dialog is ever opened for it, even with `askDialog`), keeping a one-line absolute path as the script's `TMPDIR`; any other answer leaves `TMPDIR` undefined and the script runs as before. A read that ran and gave no value is not repeated before the next session start; any other answer is asked again on the next such run. It needs an allow rule `Bash(printenv TMPDIR)`, and the run's progress draws it as a Bash call, though it is not one of the script's.
- **Tool hints:** read as an MCP tool, `codemode` is not read-only, may be destructive, is not idempotent and is open-world, because a script does whatever its nested calls do. These are the MCP defaults for an undeclared tool, and the mods API (`$.tool.register`, builds 2.1.291 to 2.1.296) takes no annotations yet, so the tool declares none; a check in the test suite fails on the first build whose declarations take them ([issue 0016](docs/issues/0016-the-codemode-tool-declares-the-four-mcp-tool-hints-once-the-mods-api-takes-them-and-a-check-tells-the-day-it-does.md)). The warning a host would base on those hints happens here per nested call, at its own permission check.
- **Denials:** a denied or failed call throws an `Error` inside the script, and the script can catch it and continue.

## Requirements

- Claude Code with mods support (first tested on 2.1.291, last on 2.1.354; the mods API is early access).
- Node.js 22.19 or newer (tested on Node 26). The child starts with the first `node` on your `PATH`, which a project that switches Node versions may point at an older one; below 22.19 the codemode run fails with one line naming the version and path it found. Set the `nodePath` plugin option to a newer node to start the child with it instead.
- `bash` and `curl`, for the nudge hooks: a fact at session start, and one after two separate read-only calls in a row, that the next batch belongs in one codemode script. Their binary is downloaded from the pinned release the first time a hook runs and checked against its `.sha256`; on another platform, or with no network, they stay silent and codemode works as before.
- On Linux, the confinement launcher. The install script installs it, and after a plugin update a session-start hook installs the new version in the background. A download is installed only when its `.sha256` matches and `gh attestation verify --bundle` accepts the build provenance that this repository's release workflow signed at that tag (needs `bash`, `curl`, `gh` and `timeout`, with no login). Without `gh`, when that check cannot run (as on a `PATH` with no `timeout` to bound it), or when the checked binary does not run on the machine, `bin/codemode-launcher-shim install` builds the launcher with `cargo` instead; a download that fails the check is refused.

## Install

Run one command:

```sh
curl -fsSL https://raw.githubusercontent.com/ejklock/claude-code-mode/main/install.sh | sh
```

The script adds the marketplace, installs the plugin, installs its dependency and, on Linux, the confinement launcher. It is safe to run again; a second run updates the plugin. If a marketplace named `codemode` is already registered, for example pinned to a tag in your `settings.json`, the script installs from it and says so.

To choose where the plugin is installed, set `SCOPE` to `user` (the default), `project` or `local`:

```sh
curl -fsSL https://raw.githubusercontent.com/ejklock/claude-code-mode/main/install.sh | SCOPE=project sh
```

A script's nested call of a tool runs only when a permission rule allows that tool. After the install the script lists the allow rules codemode scripts need and asks `Add these to permissions.allow? [y/N]`; on `y` it merges them into `permissions.allow` of the settings file for the `SCOPE` (`$CLAUDE_CONFIG_DIR/settings.json` or `~/.claude/settings.json` for `user`, `.claude/settings.json` for `project`, `.claude/settings.local.json` for `local`, both under the current directory). The rules are `Read`, `Glob`, `Grep`, `ListMcpResourcesTool`, `ReadMcpResourceTool`, `ReadMcpResourceDirTool` and `WebSearch`, plus one rule for each entry of `mcpCodemode` in that file: a server `codegraph` gives `mcp__codegraph__*`, a tool `server__tool` gives `mcp__server__tool`, and `server__prefix*` gives `mcp__server__prefix*`. Every tool of a listed server is allowed, the ones that write included. It touches nothing but `permissions.allow`, keeps the old file next to it as `<file name>.bak-<timestamp>` (`settings.local.json.bak-<timestamp>` under `local`), adds a rule only once, and refuses a file that is not valid JSON or is a symlink. A failure ends in one `allow-rules:` line and leaves the file as it was. An `mcpCodemode` entry with a glob in the server part (`claude_ai_*`) gets no rule, because an allow rule cannot glob a server name; the script names it so you add rules for those servers by hand. Set `ALLOW_RULES` to `yes` to merge without asking, `no` to skip, or `print` to only list the rules; with no terminal, `ask` skips and says how to rerun:

```sh
curl -fsSL https://raw.githubusercontent.com/ejklock/claude-code-mode/main/install.sh | ALLOW_RULES=yes sh
```

If you prefer not to pipe a script, install by hand. From Claude Code:

```
/plugin install codemode --marketplace ejklock/claude-code-mode
```

Answer `y` to add the marketplace, then pick a scope.

> **Known gap:** the child needs `@earendil-works/pi-codemode`, and `node_modules` is not in the repository. For the manual route, run `npm ci --omit=dev` in the installed plugin's folder after you install. The install script does this for you.

To develop or try it from a clone:

```sh
git clone https://github.com/ejklock/claude-code-mode
cd claude-code-mode
npm ci
claude --plugin-dir .
```

## Use

Give Claude a task with many steps. Like Pi, the plugin keeps the tool declared up front, describes the script API to the model, and adds one line to the system prompt and one note to the end of Bash's description. With that, Claude picks codemode on its own when batching, chaining or filtering helps: in a measured run of a "read every file and report its TODOs" task, it chose codemode in 5 of 5 runs, against 0 of 5 without these hints ([issue 0004](docs/issues/0004-the-model-picks-codemode-on-its-own-because-the-tool-is-declared-up-front-described-like-pi-s-and-named-in-one-system-prompt-line.md)). For a single command, such as one `git grep`, it still calls `Bash` directly.

The transcript draws each call as two boxes. The first holds the highlighted script and its nested calls, each with its state and duration. The second holds a summary and the output:

![The codemode tool in the Claude Code transcript: the highlighted script, six nested calls with durations, then a green summary box with the filtered output](docs/media/codemode-screenshot.png)

In a script:

| API | What it does |
|---|---|
| `await tools.Read({ file_path, offset?, limit? })` | Resolves to the file's text. |
| `await tools.Bash({ command, timeout? })` | Resolves to the command's output. |
| `await tools.Write({ file_path, content })` | Writes the file; resolves to a confirmation. |
| `await tools.Edit({ file_path, old_string, new_string, replace_all? })` | Replaces text in the file; resolves to a confirmation. |
| `await tools.ListMcpResourcesTool({ server? })` | Lists the resources MCP servers offer; resolves to the list. |
| `await tools.ReadMcpResourceTool({ server, uri })` | Reads an MCP resource; resolves to its text. |
| `await tools.ReadMcpResourceDirTool({ server, uri })` | Lists the resources under an MCP resource directory; resolves to the list. |
| `await tools.WebFetch({ url, prompt, offset? })` | Fetches a web page and answers the prompt about it; resolves to the answer. |
| `await tools.WebSearch({ query, allowed_domains?, blocked_domains? })` | Searches the web; the domain lists are arrays of strings; resolves to the results. |
| `await tools.mcp__server__tool(args)` / `await tools["mcp__server__tool"](args)` | Calls an MCP tool by its full name; resolves to its text. A call to a tool the script's tool list lacks, such as one of a server that connects while the script runs, waits up to 15 seconds for the session to list it, then runs under the same permission check as any call. It is rejected at once when its server is connected and shows another tool but not this one, which holds only for a name of the shape `mcp__<server>__<tool>` with no further `__`, and rejected after 15 seconds, naming the tool, when it never appears. A hidden tool is rejected in both ways: at once when its server shows another tool, after 15 seconds otherwise. |
| `TMPDIR` | The Bash tool's temporary directory, as a string, for building file paths by interpolation instead of writing `$TMPDIR`. It is `undefined` when it could not be read, for instance when the session does not allow the mod's own `printenv TMPDIR` call (see Permissions above) or when the script builds the name (`'TMP' + 'DIR'`) instead of writing it; a script may still declare its own `TMPDIR`. |
| `await api('<server or tool name>')` / `await api({ query })` | Answers the connected tools that match, with their descriptions; `ALL_TOOLS` lists them all. A tool's parameters are not in the answer. |
| `text(value)` / `console.log(value)` | Adds to the output that returns to the model. |

The script is the body of an async function, so top-level `await` works. `return` and `exit()` end the script; only what it prints with `text()` or `console.log()` comes back. Scripts time out after 120 seconds. Every `tools.*` call is first checked against the session's permission mode and rules through the engine's verdict, so `Write` and `Edit` follow `acceptEdits`, allow rules and deny rules; a call the verdict does not allow, one that would ask included, never runs, and the refusal reaches the script as a rejection; for `ask` it adds that the call did not run and may be made directly, outside codemode, where the session's permission mode decides it (an MCP tool first needs ToolSearch `select:<name>`, and a refused Bash call also gets a note on what is refused there and the rewrite of each: a shell variable, loop or `$(…)` moves to JavaScript, a relative path after a `cd` becomes an absolute path, a redirection into a project file becomes `tools.Write`, and git in another checkout or a command no allow rule covers is the direct call; pipes, `&&` and redirections such as `2>&1` are fine). The `askDialog` option changes that for `ask` only.

### Choosing the Node.js that starts the child

The child runs on the first `node` on the session's `PATH`. A project that switches Node versions by directory (nvm, fnm, volta) can put one older than 22.19 first; the codemode run then fails at once with one line, for example `codemode needs Node.js 22.19 or newer, but /home/you/.nvm/versions/node/v18.20.0/bin/node is 18.20.0; set the codemode plugin option nodePath to a newer node, or put one first on PATH.` Set the plugin option `nodePath` to the command that starts the child, a path or a name on `PATH`; empty, the default, uses `node` from `PATH`. In `settings.json`, under the plugin's name:

```json
{
  "pluginConfigs": {
    "codemode": {
      "options": { "nodePath": "/opt/node26/bin/node" }
    }
  }
}
```

### Asking about a call the session would ask about

Set the plugin option `askDialog` to `true` (off by default) and a nested call whose verdict is `ask` opens the engine's own question dialog, once for that call: it shows the tool and the call's whole input as JSON with the keys sorted, every character outside printable ASCII written as a `\uXXXX` escape and nothing cut, so a script cannot hide or forge any part of it, then the engine's reason, escaped the same way and cut at 120 characters; a call whose shown text passes 1500 characters is not asked and is refused with a reason saying it is too long to show safely; it offers `Allow` and `Deny`. The call runs only on `Allow`; the press is what the engine reads as your consent, and the consent quotes the same escaped text of the call. `Deny`, dismissing the dialog, or a non-interactive (`-p`) run, where no one can be asked, refuses the call with a reason the script sees as a rejection. Two calls that both need asking open two dialogs, one after the other. An answer that arrives after the script has ended (its closing line came, its process exited, or the run failed) never runs the call; the API offers no way to close a dialog, so one can stay open after its script ended, and pressing `Allow` there does nothing. A script that closes while a dialog is open stops waiting for the answer after 2 seconds; its run then ends as a failure that lists the unanswered call, because the refusal can no longer reach the script. The option asks in every permission mode, auto mode included, and a `deny` verdict never asks. With the option off, an `ask` verdict is refused, with the direct-call text described above, and no dialog opens.

### MCP exposure modes

Each MCP server, or each of its tools, takes one of Pi's four exposure modes. The modes set what the model sees and what a script can do:

| Mode | What the model sees | In a script |
|---|---|---|
| `codemode` | The tool is not declared up front. Its description tells the model to use it only through the codemode tool, and the codemode description lists its server on one line. | Callable. |
| `deferred` | The tool is not declared until tool search loads it. | Callable. |
| `direct` | The tool is declared with its full schema every turn, like a built-in tool. | Callable. |
| `hidden` | Nothing. A direct call is refused. | Refused, and left out of `ALL_TOOLS`. |

A server named in no list keeps Claude Code's own placement and stays callable from scripts. Installing the plugin changes no server until you name it. This differs from Pi, where the default is `codemode`.

Four settings hold the entries, one list for each mode: `mcpCodemode`, `mcpDeferred`, `mcpDirect` and `mcpHidden`. An entry is a server name (`codegraph`), one tool (`claude_ai_Gmail__trash_message`), or a server and a tool pattern, where `*` matches any characters (`claude_ai_Gmail__trash_*`). Write the name without the `mcp__` prefix.

`/plugin configure codemode` draws each setting as one text line and stores what you type as one comma-separated string, such as `codegraph, claude_ai_Gmail`. To set them by hand, put the lists in `settings.json`, under the plugin's name:

```json
{
  "pluginConfigs": {
    "codemode": {
      "options": {
        "mcpCodemode": ["claude_ai_Gmail", "codegraph"],
        "mcpHidden": ["claude_ai_Gmail__trash_*"]
      }
    }
  }
}
```

When more than one entry matches a tool, an exact tool name wins over a pattern, and a pattern wins over a server name. When two patterns match, the lists are read in the order `mcpHidden`, `mcpCodemode`, `mcpDeferred`, `mcpDirect`, and the first match wins. The same entry in two lists, or twice in one, fails the load with a message that names it. In the example, every Gmail tool is in `codemode` mode except the `trash_*` tools, which are hidden.

Limits:

- `deferred` takes effect only for a tool the engine is willing to defer. With `ENABLE_TOOL_SEARCH=auto`, the engine can keep a tool's schema in the request, and the model can call it directly.
- A direct call to a `codemode` tool still runs, as in Pi. The mode keeps the model from seeing the tool; it does not refuse the call.
- A `hidden` tool is refused for the model and missing from scripts.
- The codemode description lists each connected MCP server on one line, with its tool names while the budget allows, and not its tools' descriptions; a script reads those with `api()`.

The measurements, including the adoption runs and the subagent view, are in [issue 0011](docs/issues/0011-each-mcp-server-takes-one-of-pi-s-four-exposure-modes-from-the-plugin-settings-and-an-unset-server-keeps-claude-code-s-default.md).

## Develop

```sh
npm ci
claude plugin validate .   # manifest and hooks module
claude plugin test .       # the mod's side, with a stand-in child
cargo build --release --locked --manifest-path launcher/Cargo.toml   # the confinement launcher, which npm test runs the child through
npm test                   # the real child on a real socket, and invariants
npm run typecheck
cargo test --manifest-path shim/Cargo.toml   # the nudge hooks
cargo test --locked --manifest-path launcher/Cargo.toml   # the confinement launcher
node scripts/e2e.ts        # builds shim/, then headless end to end with claude -p (spends model tokens)
node scripts/e2e.ts 'mcp late tool'  # one scenario alone, by its name
node scripts/tasks-check.ts # whether the session declares the MCP tasks extension; run after a Claude Code upgrade (spends model tokens)
sh scripts/install-check.sh # runs install.sh for real into a throwaway config (slow)
bash scripts/release.sh --dry-run minor  # shows the next version's commit; without --dry-run it releases main (patch, minor or major); --resume vX.Y.Z goes on after an interruption
node scripts/partial.ts --runs 3  # duplicated writes after a failed script, headless (spends model tokens)
bash scripts/tlc.sh         # TLC checks the child's lifecycle view against its properties (needs Java; downloads a pinned tla2tools.jar)
bash scripts/tlc.sh --mutants  # each forbidden transition added to the view must fail the property it breaks
```

`npm test` and the end-to-end run open a Unix socket, so run them outside a sandbox that blocks socket `listen()`.

Decisions and open work live in [`docs/`](docs/index.md): the [constitution](docs/constitution.md), the ADRs, the issues and the research.

## Roadmap

- Every built-in tool and the Agent tool as typed `tools.*`.
- `store()` / `load()`, and parity with Pi's lower-case names.
- Re-measure the task savings at five or more runs per side once the rate window allows ([issue 0005](docs/issues/0005-benchmarks-show-the-bridge-overhead-and-the-token-turn-and-time-savings-of-codemode-per-task.md)).

## Credits

- The idea and the script API come from [Pi's codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md) by Earendil. Read ["You Said No MCP!"](https://earendil.com/posts/you-said-no-mcp/) for the reasoning behind it, and Armin Ronacher's ["What is Codemode"](https://lucumr.pocoo.org/2026/10/6/codemode/) for what it adds beyond CLI-based tools.
- The script runtime is [`@earendil-works/pi-codemode`](https://github.com/earendil-works/pi/tree/main/packages/codemode) by Earendil Works, under the MIT license. This project only bridges it to Claude Code.

This project is not affiliated with Anthropic or Earendil.

## License

[MIT](LICENSE) © 2026 Evaldo Klock
