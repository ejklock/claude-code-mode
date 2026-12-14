//! The codemode plugin's command hooks. Reads one hook input on stdin and
//! answers on stdout; any failure answers nothing and exits 0, never blocking.
//!
//! - `SessionStart`: the session fact.
//! - `PostToolBatch`: the run fact, after two separate read-only calls in a row
//!   in one prompt, at most once per prompt per loop (main or a subagent).

mod bash;
mod run;

use std::io::Read;
use std::path::PathBuf;

use serde_json::{Value, json};

use run::Run;

const SESSION_FACT: &str = "Reading or editing several files, or chaining independent tool calls, is one codemode script, not one shell or Read call per file: each call costs a round trip, a script costs one. A single lookup stays a direct call. A Bash call inside a script may use pipes, `&&` and redirections such as `2>&1`. Refused there, each with its rewrite: a shell variable, loop or `$(…)` (keep it in JavaScript), a relative path after a `cd` (use an absolute path), a redirection into a project file (use `tools.Write`), and git in another checkout or a command no allow rule covers (make the call directly).";

const RUN_FACT: &str = "These were separate read-only calls. The next batch of reads, searches or edits is one codemode script (`tools.Read`, `tools.Grep`, `tools.Bash`), whose output alone comes back.";

/// Whether one call the model made only reads: Read, Grep, Glob, or a read-only Bash command.
/// codemode itself, like any other tool, is not a separate read and breaks the run.
fn call_reads_only(call: &Value) -> bool {
    match call["tool_name"].as_str() {
        Some("Read" | "Grep" | "Glob") => true,
        Some("Bash") => call["tool_input"]["command"]
            .as_str()
            .is_some_and(bash::reads_only),
        _ => false,
    }
}

/// An id safe as a file name part, or `None`.
fn safe_id(id: &str) -> Option<&str> {
    let ok = !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    ok.then_some(id)
}

fn state_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("CODEMODE_NUDGE_STATE") {
        return PathBuf::from(dir);
    }
    let base = std::env::var_os("CLAUDE_PLUGIN_DATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("codemode-nudge")
}

fn context(event: &str, text: &str) -> Value {
    json!({ "hookSpecificOutput": { "hookEventName": event, "additionalContext": text } })
}

/// The answer to one hook input, if any. The run lives in one file per session
/// and loop; PostToolBatch fires once per model step, so one loop never races itself.
fn answer(input: &Value) -> Option<Value> {
    match input["hook_event_name"].as_str()? {
        "SessionStart" => Some(context("SessionStart", SESSION_FACT)),
        "PostToolBatch" => {
            let session = safe_id(input["session_id"].as_str()?)?;
            let agent = match input["agent_id"].as_str() {
                Some(id) => safe_id(id)?,
                None => "main",
            };
            let calls = input["tool_calls"].as_array()?;
            let prompt = input["prompt_id"].as_str().unwrap_or("");
            let dir = state_dir();
            let path = dir.join(format!("{session}.{agent}"));
            let mut run =
                Run::decode(&std::fs::read_to_string(&path).unwrap_or_default()).for_prompt(prompt);
            let mut tell = false;
            for call in calls {
                tell |= run.record(call_reads_only(call));
            }
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::write(&path, run.encode());
            tell.then(|| context("PostToolBatch", RUN_FACT))
        }
        _ => None,
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let mut raw = String::new();
    if std::io::stdin().read_to_string(&mut raw).is_err() {
        return;
    }
    let Ok(input) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    if let Some(out) = answer(&input) {
        println!("{out}");
    }
}
