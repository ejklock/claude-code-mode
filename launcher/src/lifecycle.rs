//! The order in which the launcher confines a command, and the rule that it refuses when any step fails.
//!
//! The states match the codemode child lifecycle view: the launcher walks them in order and runs the command only
//! after every confinement step succeeded. This module makes no operating-system call; the effects sit behind
//! [`Steps`].

use std::fmt;

/// A state of the launcher process, in the order the lifecycle view lists them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    /// The process exists and has applied no restriction yet.
    Spawned,
    /// `PR_SET_NO_NEW_PRIVS` is set.
    NoNewPrivs,
    /// The Landlock ruleset is enforced.
    Landlocked,
    /// The seccomp filter is loaded.
    Seccomped,
    /// The command was exec'd.
    NodeRunning,
    /// The command exited. The launcher never reaches it: exec replaces the process.
    Done,
    /// A step failed; the command never runs.
    Refused,
}

/// An effectful step, in the order the launcher performs them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// Create the only writable directory.
    RunDir,
    /// Set `PR_SET_NO_NEW_PRIVS`.
    NoNewPrivs,
    /// Enforce the Landlock ruleset.
    Landlock,
    /// Load the seccomp filter.
    Seccomp,
    /// Mark every inherited descriptor above the standard three close-on-exec.
    Descriptors,
    /// Replace the process with the command.
    Exec,
}

impl Step {
    /// Every step, in the order the launcher performs them.
    pub const ALL: [Step; 6] = [
        Step::RunDir,
        Step::NoNewPrivs,
        Step::Landlock,
        Step::Seccomp,
        Step::Descriptors,
        Step::Exec,
    ];
}

impl fmt::Display for Step {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = match self {
            Step::RunDir => "create the run directory",
            Step::NoNewPrivs => "set no_new_privs",
            Step::Landlock => "enforce Landlock",
            Step::Seccomp => "load the seccomp filter",
            Step::Descriptors => "close inherited descriptors on exec",
            Step::Exec => "exec the command",
        };
        formatter.write_str(name)
    }
}

/// How far the kernel enforced the Landlock ruleset.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LandlockStatus {
    /// The kernel enforced nothing.
    NotEnforced,
    /// The rights every Landlock kernel has are enforced; newer rights the kernel lacks were left out.
    BaseRights,
    /// Every right the ruleset asks for is enforced.
    AllRights,
}

/// Why a step ended the run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    /// The step that failed.
    pub step: Step,
    /// What the step reported.
    pub detail: String,
}

impl fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "could not {}: {}", self.step, self.detail)
    }
}

/// Where the walk ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outcome {
    /// The final state.
    pub stage: Stage,
    /// Why the run was refused; present exactly when `stage` is [`Stage::Refused`].
    pub refusal: Option<Refusal>,
}

/// The effects of the launcher, one method per [`Step`].
pub trait Steps {
    /// Create the only writable directory and export it as `CODEMODE_RUN_DIR`.
    ///
    /// # Errors
    /// A description of why the directory could not be made.
    fn create_run_dir(&mut self) -> Result<(), String>;

    /// Set `PR_SET_NO_NEW_PRIVS` on the process.
    ///
    /// # Errors
    /// A description of why the kernel refused.
    fn set_no_new_privs(&mut self) -> Result<(), String>;

    /// Enforce the Landlock ruleset on the process.
    ///
    /// # Returns
    /// How far the kernel enforced the ruleset.
    ///
    /// # Errors
    /// A description of why the ruleset could not be built or enforced.
    fn enforce_landlock(&mut self) -> Result<LandlockStatus, String>;

    /// Load the seccomp filter on the process.
    ///
    /// # Errors
    /// A description of why the filter could not be built or loaded.
    fn load_seccomp(&mut self) -> Result<(), String>;

    /// Mark every file descriptor from 3 up close-on-exec, so the command does not inherit one that Landlock never
    /// checked. The one kept open is the launcher's own write end of the pipe whose end removes the run directory.
    ///
    /// # Errors
    /// A description of why the descriptors could not be marked.
    fn close_inherited_descriptors(&mut self) -> Result<(), String>;

    /// Replace the process with the command. A real implementation returns only when the exec failed.
    ///
    /// # Errors
    /// A description of why the command could not start.
    fn exec(&mut self) -> Result<(), String>;

    /// Remove the run directory after a refusal that came once it existed. A directory that cannot be removed stays.
    fn discard_run_dir(&mut self);
}

/// Walk the steps in order and stop at the first failure.
///
/// # Arguments
/// * `steps` - The effects to perform.
///
/// # Returns
/// [`Stage::NodeRunning`] when every step succeeded, else [`Stage::Refused`] with the first failure; no step after
/// a failed one runs, and `exec` runs only when all the others succeeded. A refusal after the run directory was
/// created removes it.
pub fn run(steps: &mut impl Steps) -> Outcome {
    let outcome = walk(steps);
    if outcome
        .refusal
        .as_ref()
        .is_some_and(|refusal| refusal.step != Step::RunDir)
    {
        steps.discard_run_dir();
    }
    outcome
}

fn walk(steps: &mut impl Steps) -> Outcome {
    if let Err(detail) = steps.create_run_dir() {
        return refused(Step::RunDir, detail);
    }
    if let Err(detail) = steps.set_no_new_privs() {
        return refused(Step::NoNewPrivs, detail);
    }
    match steps.enforce_landlock() {
        Err(detail) => return refused(Step::Landlock, detail),
        Ok(LandlockStatus::NotEnforced) => {
            return refused(
                Step::Landlock,
                "the kernel did not enforce the ruleset".to_string(),
            );
        }
        Ok(LandlockStatus::BaseRights | LandlockStatus::AllRights) => {}
    }
    if let Err(detail) = steps.load_seccomp() {
        return refused(Step::Seccomp, detail);
    }
    if let Err(detail) = steps.close_inherited_descriptors() {
        return refused(Step::Descriptors, detail);
    }
    match steps.exec() {
        Ok(()) => Outcome {
            stage: Stage::NodeRunning,
            refusal: None,
        },
        Err(detail) => refused(Step::Exec, detail),
    }
}

fn refused(step: Step, detail: String) -> Outcome {
    Outcome {
        stage: Stage::Refused,
        refusal: Some(Refusal { step, detail }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fake of the effects that records the calls and fails at the step it was told to.
    struct Recorder {
        calls: Vec<Step>,
        fail_at: Option<Step>,
        landlock: LandlockStatus,
        discarded: bool,
    }

    impl Recorder {
        fn clean() -> Recorder {
            Recorder {
                calls: Vec::new(),
                fail_at: None,
                landlock: LandlockStatus::AllRights,
                discarded: false,
            }
        }

        fn failing_at(step: Step) -> Recorder {
            Recorder {
                fail_at: Some(step),
                ..Recorder::clean()
            }
        }

        fn perform(&mut self, step: Step) -> Result<(), String> {
            self.calls.push(step);
            if self.fail_at == Some(step) {
                Err(format!("injected failure of {step}"))
            } else {
                Ok(())
            }
        }
    }

    impl Steps for Recorder {
        fn create_run_dir(&mut self) -> Result<(), String> {
            self.perform(Step::RunDir)
        }

        fn set_no_new_privs(&mut self) -> Result<(), String> {
            self.perform(Step::NoNewPrivs)
        }

        fn enforce_landlock(&mut self) -> Result<LandlockStatus, String> {
            self.perform(Step::Landlock).map(|()| self.landlock)
        }

        fn load_seccomp(&mut self) -> Result<(), String> {
            self.perform(Step::Seccomp)
        }

        fn close_inherited_descriptors(&mut self) -> Result<(), String> {
            self.perform(Step::Descriptors)
        }

        fn exec(&mut self) -> Result<(), String> {
            self.perform(Step::Exec)
        }

        fn discard_run_dir(&mut self) {
            self.discarded = true;
        }
    }

    #[test]
    fn the_run_directory_is_discarded_exactly_when_a_step_after_creating_it_fails() {
        for failing in Step::ALL {
            let mut steps = Recorder::failing_at(failing);

            run(&mut steps);

            assert_eq!(
                steps.discarded,
                failing != Step::RunDir,
                "failing {failing}"
            );
        }
    }

    #[test]
    fn a_run_directory_is_kept_when_every_step_succeeded() {
        let mut steps = Recorder::clean();

        run(&mut steps);

        assert!(!steps.discarded);
    }

    #[test]
    fn a_ruleset_the_kernel_did_not_enforce_discards_the_run_directory() {
        let mut steps = Recorder {
            landlock: LandlockStatus::NotEnforced,
            ..Recorder::clean()
        };

        run(&mut steps);

        assert!(steps.discarded);
    }

    #[test]
    fn a_clean_run_performs_every_step_in_order_and_ends_with_the_command_running() {
        let mut steps = Recorder::clean();

        let outcome = run(&mut steps);

        assert_eq!(steps.calls, Step::ALL);
        assert_eq!(
            outcome,
            Outcome {
                stage: Stage::NodeRunning,
                refusal: None
            }
        );
    }

    #[test]
    fn a_failure_at_any_step_refuses_names_that_step_and_runs_nothing_after_it() {
        for (index, failing) in Step::ALL.into_iter().enumerate() {
            let mut steps = Recorder::failing_at(failing);

            let outcome = run(&mut steps);

            assert_eq!(outcome.stage, Stage::Refused, "failing {failing}");
            let refusal = outcome
                .refusal
                .unwrap_or_else(|| panic!("no refusal when failing {failing}"));
            assert_eq!(refusal.step, failing);
            assert!(
                refusal.to_string().contains(&failing.to_string()),
                "reason: {refusal}"
            );
            assert!(
                refusal.to_string().contains("injected failure"),
                "reason: {refusal}"
            );
            assert_eq!(steps.calls, Step::ALL[..=index], "failing {failing}");
        }
    }

    #[test]
    fn exec_runs_only_after_every_confinement_step_succeeded() {
        for failing in Step::ALL.into_iter().filter(|step| *step != Step::Exec) {
            let mut steps = Recorder::failing_at(failing);

            run(&mut steps);

            assert!(
                !steps.calls.contains(&Step::Exec),
                "exec ran after {failing} failed"
            );
        }
    }

    #[test]
    fn a_ruleset_the_kernel_did_not_enforce_refuses_before_the_filter_and_the_command() {
        let mut steps = Recorder {
            landlock: LandlockStatus::NotEnforced,
            ..Recorder::clean()
        };

        let outcome = run(&mut steps);

        assert_eq!(outcome.stage, Stage::Refused);
        assert_eq!(
            outcome.refusal.map(|refusal| refusal.step),
            Some(Step::Landlock)
        );
        assert_eq!(
            steps.calls,
            [Step::RunDir, Step::NoNewPrivs, Step::Landlock]
        );
    }

    #[test]
    fn a_ruleset_enforced_without_the_newer_rights_still_runs_the_command() {
        let mut steps = Recorder {
            landlock: LandlockStatus::BaseRights,
            ..Recorder::clean()
        };

        let outcome = run(&mut steps);

        assert_eq!(outcome.stage, Stage::NodeRunning);
        assert_eq!(steps.calls, Step::ALL);
    }

    #[test]
    fn the_stages_are_the_states_of_the_lifecycle_view_in_order() {
        let view = [
            Stage::Spawned,
            Stage::NoNewPrivs,
            Stage::Landlocked,
            Stage::Seccomped,
            Stage::NodeRunning,
            Stage::Done,
            Stage::Refused,
        ];
        let names: Vec<String> = view.iter().map(|stage| format!("{stage:?}")).collect();

        assert_eq!(
            names,
            [
                "Spawned",
                "NoNewPrivs",
                "Landlocked",
                "Seccomped",
                "NodeRunning",
                "Done",
                "Refused"
            ]
        );
    }
}
