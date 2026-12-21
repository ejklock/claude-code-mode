//! `codemode-launcher [--read PATH]... -- COMMAND [ARGS]...`
//!
//! Runs COMMAND confined by Landlock and seccomp. When any confinement step cannot be applied, COMMAND does not run:
//! the launcher prints one `codemode-launcher: refused: REASON` line to stderr and exits with 125.
//!
//! `codemode-launcher --version` prints the version and exits 0 without confining anything.

use std::ffi::OsString;
use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

use codemode_launcher::lifecycle;
use codemode_launcher::system::{self, Environment, Request};

/// The exit code that means the command was refused.
const REFUSED_EXIT_CODE: u8 = 125;

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if asks_for_version(&args) {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    match confine(args.into_iter()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => refuse(&reason),
    }
}

/// Parse the command line, prepare the confinement and walk the lifecycle.
///
/// # Arguments
/// * `args` - The command line without the program name.
///
/// # Errors
/// The reason the command was refused. On success the process was replaced by the command, so a return of `Ok`
/// only happens when no step failed and the launcher itself was left running.
fn confine(args: impl Iterator<Item = OsString>) -> Result<(), String> {
    let request = parse_command_line(args)?;
    let mut launch = system::prepare(&request, &Environment::capture())?;
    match lifecycle::run(&mut launch).refusal {
        Some(refusal) => Err(refusal.to_string()),
        None => Ok(()),
    }
}

/// Split the command line at the first `--` into the launcher's options and the command.
///
/// # Arguments
/// * `args` - The command line without the program name.
///
/// # Returns
/// The paths to allow reading and the command with its arguments.
///
/// # Errors
/// A description of the first problem: an unknown option, a `--read` without a path, a missing `--`, or no command.
fn parse_command_line(args: impl Iterator<Item = OsString>) -> Result<Request, String> {
    let mut args = args;
    let mut reads: Vec<PathBuf> = Vec::new();
    loop {
        let Some(argument) = args.next() else {
            return Err("the command line has no -- before the command".to_string());
        };
        if argument == "--" {
            break;
        }
        if argument == "--read" {
            let path = args.next().ok_or("--read needs a path")?;
            reads.push(PathBuf::from(path));
        } else {
            return Err(format!("unknown option {}", argument.to_string_lossy()));
        }
    }
    let command = args
        .next()
        .ok_or("the command line has no command after --")?;
    Ok(Request {
        reads,
        command,
        args: args.collect(),
    })
}

/// Whether the command line asks the launcher for its own version: `--version` as the first argument, so one after
/// `--` stays the command's.
///
/// # Arguments
/// * `args` - The command line without the program name.
///
/// # Returns
/// `true` when the launcher has only its version to print.
fn asks_for_version(args: &[OsString]) -> bool {
    args.first().is_some_and(|argument| argument == "--version")
}

fn refuse(reason: &str) -> ExitCode {
    let one_line: String = reason
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect();
    let _ = writeln!(std::io::stderr(), "codemode-launcher: refused: {one_line}");
    ExitCode::from(REFUSED_EXIT_CODE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::ffi::OsStringExt;

    fn parse(items: &[&str]) -> Result<Request, String> {
        parse_command_line(items.iter().map(OsString::from))
    }

    fn asks(items: &[&str]) -> bool {
        asks_for_version(&items.iter().map(OsString::from).collect::<Vec<_>>())
    }

    #[test]
    fn a_leading_version_option_asks_for_the_version() {
        assert!(asks(&["--version"]));
    }

    #[test]
    fn a_version_option_after_the_separator_belongs_to_the_command() {
        assert!(!asks(&["--", "node", "--version"]));
        assert_eq!(
            parse(&["--", "node", "--version"]).unwrap().args,
            ["--version"]
        );
        assert!(!asks(&[]));
    }

    #[test]
    fn the_command_and_its_arguments_follow_the_separator_untouched() {
        let request =
            parse(&["--read", "/a", "--read", "/b", "--", "node", "--read", "x"]).unwrap();

        assert_eq!(request.reads, [PathBuf::from("/a"), PathBuf::from("/b")]);
        assert_eq!(request.command, "node");
        assert_eq!(request.args, ["--read", "x"]);
    }

    #[test]
    fn an_option_the_launcher_does_not_know_is_refused() {
        assert_eq!(
            parse(&["--write", "/a", "--", "node"]).unwrap_err(),
            "unknown option --write"
        );
    }

    #[test]
    fn a_read_option_without_a_path_is_refused() {
        assert_eq!(parse(&["--read"]).unwrap_err(), "--read needs a path");
    }

    #[test]
    fn a_command_line_without_the_separator_is_refused() {
        assert!(parse(&["node", "-e", "1"]).is_err());
    }

    #[test]
    fn a_command_line_without_a_command_is_refused() {
        assert!(parse(&["--"]).is_err());
    }

    #[test]
    fn a_path_that_is_not_utf8_is_kept_as_given() {
        let raw = OsString::from_vec(vec![b'/', 0xff, b'x']);

        let request = parse_command_line(
            vec![
                OsString::from("--read"),
                raw.clone(),
                OsString::from("--"),
                OsString::from("node"),
            ]
            .into_iter(),
        )
        .unwrap();

        assert_eq!(request.reads, [PathBuf::from(raw)]);
    }
}
