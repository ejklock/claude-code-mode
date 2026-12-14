//! The binary as Claude Code runs it: one hook input on stdin, the answer on stdout.

use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

struct Session {
    dir: std::path::PathBuf,
}

impl Session {
    fn new(name: &str) -> Session {
        let dir =
            std::env::temp_dir().join(format!("codemode-nudge-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        Session { dir }
    }

    fn raw(&self, stdin: &[u8]) -> String {
        let mut child = Command::new(env!("CARGO_BIN_EXE_codemode-nudge"))
            .env("CODEMODE_NUDGE_STATE", &self.dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(stdin).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap()
    }

    fn hook(&self, input: Value) -> Option<Value> {
        let text = self.raw(input.to_string().as_bytes());
        (!text.trim().is_empty()).then(|| serde_json::from_str(&text).unwrap())
    }

    /// One model step's calls; true when the run fact came back.
    fn batch(&self, prompt: &str, agent: Option<&str>, calls: &[Value]) -> bool {
        let mut input = json!({
            "hook_event_name": "PostToolBatch", "session_id": "s1", "prompt_id": prompt,
            "transcript_path": "", "cwd": "/", "tool_calls": calls,
        });
        if let Some(agent) = agent {
            input["agent_id"] = json!(agent);
        }
        match self.hook(input) {
            None => false,
            Some(out) => {
                assert_eq!(out["hookSpecificOutput"]["hookEventName"], "PostToolBatch");
                let text = out["hookSpecificOutput"]["additionalContext"]
                    .as_str()
                    .unwrap();
                assert!(text.contains("codemode script"));
                true
            }
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn read() -> Value {
    json!({ "tool_name": "Read", "tool_input": { "file_path": "/a.md" }, "tool_use_id": "x" })
}
fn bash(command: &str) -> Value {
    json!({ "tool_name": "Bash", "tool_input": { "command": command }, "tool_use_id": "x" })
}
fn codemode() -> Value {
    json!({ "tool_name": "mcp__codemode__codemode", "tool_input": { "code": "" }, "tool_use_id": "x" })
}
fn write() -> Value {
    json!({ "tool_name": "Write", "tool_input": { "file_path": "/b", "content": "" }, "tool_use_id": "x" })
}

#[test]
fn session_start_carries_the_fact_with_the_bash_rewrite() {
    let s = Session::new("start");
    let out = s
        .hook(json!({ "hook_event_name": "SessionStart", "session_id": "s1", "source": "startup" }))
        .unwrap();
    assert_eq!(out["hookSpecificOutput"]["hookEventName"], "SessionStart");
    let text = out["hookSpecificOutput"]["additionalContext"]
        .as_str()
        .unwrap();
    assert!(text.contains("one codemode script"));
    assert!(text.ends_with(
        "A Bash call inside a script may use pipes, `&&` and redirections such as `2>&1`. Refused there, each with its rewrite: a shell variable, loop or `$(…)` (keep it in JavaScript), a relative path after a `cd` (use an absolute path), a redirection into a project file (use `tools.Write`), and git in another checkout or a command no allow rule covers (make the call directly)."
    ));
    assert!(!text.contains("a compound one is refused"));
}

#[test]
fn one_read_no_fact_two_reads_one_fact_third_none() {
    let s = Session::new("two");
    assert!(!s.batch("p1", None, &[read()]));
    assert!(s.batch("p1", None, &[bash("cat /a.md")]));
    assert!(!s.batch("p1", None, &[read()]));
}

#[test]
fn two_reads_in_one_batch_are_two_separate_calls() {
    let s = Session::new("parallel");
    assert!(s.batch("p1", None, &[read(), bash("grep -n x /a.md")]));
}

#[test]
fn a_codemode_call_between_reads_breaks_the_run() {
    let s = Session::new("codemode");
    assert!(!s.batch("p1", None, &[read()]));
    assert!(!s.batch("p1", None, &[codemode()]));
    assert!(!s.batch("p1", None, &[read()]));
}

#[test]
fn a_write_or_a_test_run_resets_the_run() {
    let s = Session::new("reset");
    assert!(!s.batch("p1", None, &[read(), write(), read()]));
    assert!(!s.batch("p1", None, &[bash("npm test"), read()]));
    assert!(s.batch("p1", None, &[read()]));
}

#[test]
fn a_new_prompt_tells_again() {
    let s = Session::new("prompt");
    assert!(s.batch("p1", None, &[read(), read()]));
    assert!(s.batch("p2", None, &[read(), read()]));
}

#[test]
fn each_loop_counts_its_own_run() {
    let s = Session::new("loops");
    assert!(!s.batch("p1", None, &[read()]));
    assert!(!s.batch("p1", Some("agent-1"), &[read()]));
    assert!(s.batch("p1", None, &[read()]));
    assert!(s.batch("p1", Some("agent-1"), &[read()]));
}

#[test]
fn hostile_or_malformed_input_answers_nothing_and_writes_nothing() {
    let s = Session::new("hostile");
    for input in [
        json!({ "hook_event_name": "PostToolBatch", "session_id": "../../etc", "tool_calls": [read(), read()] }),
        json!({ "hook_event_name": "PostToolBatch", "session_id": "s1", "agent_id": "../x", "tool_calls": [read(), read()] }),
        json!({ "hook_event_name": "PostToolBatch", "session_id": "s1", "tool_calls": "nope" }),
        json!({ "hook_event_name": "Stop", "session_id": "s1" }),
    ] {
        assert!(s.hook(input).is_none());
    }
    assert!(s.raw(b"not json").is_empty());
    assert!(!s.dir.exists());
}
