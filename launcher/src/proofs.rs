//! Kani proofs of the launcher's decisions: that it runs the command only after every confinement step succeeded,
//! which sockets and other syscalls the seccomp policy lets through, and that the read list never covers the root or
//! the home.
//!
//! The proofs cover this crate's own code. They do not cover the filter program the seccomp crate generates from the
//! policy, nor the kernel; the tests that load the filter and call the kernel cover those.

use crate::lifecycle::{LandlockStatus, Outcome, Stage, Step, Steps, run};
use crate::policy::EntryFault;

/// The six steps in the order the launcher must perform them, written out so the expected order does not come from
/// the code under proof.
const EXPECTED_ORDER: [Step; 6] = [
    Step::RunDir,
    Step::NoNewPrivs,
    Step::Landlock,
    Step::Seccomp,
    Step::Descriptors,
    Step::Exec,
];

/// A stand-in for the operating system: each step's result is chosen by the prover, and every call is recorded.
struct Spy {
    /// Whether each step, in `EXPECTED_ORDER`, succeeds.
    succeeds: [bool; 6],
    landlock: LandlockStatus,
    calls: [Option<Step>; 8],
    call_count: usize,
    discards: usize,
}

impl Spy {
    fn nondeterministic() -> Spy {
        let landlock = match kani::any::<u8>() % 3 {
            0 => LandlockStatus::NotEnforced,
            1 => LandlockStatus::BaseRights,
            _ => LandlockStatus::AllRights,
        };
        Spy {
            succeeds: kani::any(),
            landlock,
            calls: [None; 8],
            call_count: 0,
            discards: 0,
        }
    }

    fn perform(&mut self, step: Step, index: usize) -> Result<(), String> {
        self.calls[self.call_count] = Some(step);
        self.call_count += 1;
        if self.succeeds[index] {
            Ok(())
        } else {
            Err(String::new())
        }
    }
}

impl Steps for Spy {
    fn create_run_dir(&mut self) -> Result<(), String> {
        self.perform(Step::RunDir, 0)
    }

    fn set_no_new_privs(&mut self) -> Result<(), String> {
        self.perform(Step::NoNewPrivs, 1)
    }

    fn enforce_landlock(&mut self) -> Result<LandlockStatus, String> {
        self.perform(Step::Landlock, 2).map(|()| self.landlock)
    }

    fn load_seccomp(&mut self) -> Result<(), String> {
        self.perform(Step::Seccomp, 3)
    }

    fn close_inherited_descriptors(&mut self) -> Result<(), String> {
        self.perform(Step::Descriptors, 4)
    }

    fn exec(&mut self) -> Result<(), String> {
        self.perform(Step::Exec, 5)
    }

    fn discard_run_dir(&mut self) {
        self.discards += 1;
    }
}

/// Whether the step at `index` lets the walk go on, given what the prover chose for it.
fn goes_on(spy: &Spy, index: usize) -> bool {
    let enforced = index != 2 || spy.landlock != LandlockStatus::NotEnforced;
    spy.succeeds[index] && enforced
}

/// For every combination of step results and Landlock status, the command runs only after every confinement step
/// succeeded, the steps run in order up to the first failure, and a refusal after the run directory exists removes it.
#[kani::proof]
#[kani::unwind(10)]
fn exec_happens_only_after_every_confinement_step() {
    let mut spy = Spy::nondeterministic();
    let first_failure = (0..EXPECTED_ORDER.len()).find(|index| !goes_on(&spy, *index));
    let performed = first_failure.map_or(EXPECTED_ORDER.len(), |index| index + 1);
    let landlock_before = spy.landlock;

    kani::cover!(first_failure.is_none());
    kani::cover!(first_failure == Some(5));
    kani::cover!(first_failure == Some(2) && spy.landlock == LandlockStatus::NotEnforced);
    let outcome = run(&mut spy);

    assert_eq!(Step::ALL, EXPECTED_ORDER);
    assert_eq!(spy.landlock, landlock_before);
    assert_eq!(spy.call_count, performed);
    for index in 0..performed {
        assert_eq!(spy.calls[index], Some(EXPECTED_ORDER[index]));
    }
    let exec_called = spy.calls[..spy.call_count].contains(&Some(Step::Exec));
    let confinement_succeeded = (0..5).all(|index| goes_on(&spy, index));
    assert_eq!(exec_called, confinement_succeeded);
    match first_failure {
        None => {
            assert_eq!(
                outcome,
                Outcome {
                    stage: Stage::NodeRunning,
                    refusal: None
                }
            );
            assert_eq!(spy.discards, 0);
        }
        Some(index) => {
            assert_eq!(outcome.stage, Stage::Refused);
            let refusal = outcome.refusal.expect("a refusal accompanies Refused");
            assert_eq!(refusal.step, EXPECTED_ORDER[index]);
            assert_eq!(spy.discards, usize::from(index != 0));
        }
    }
}

/// The syscall numbers of the socket calls the policy filters by argument, and of the calls it refuses outright, the
/// metadata changes included, as the kernel numbers them on this architecture, with the numbers of the x32 ABI on
/// x86-64.
#[cfg(target_os = "linux")]
mod socket_calls {
    /// The bit that marks an x32 syscall number on x86-64, written out so the expectation does not read the policy.
    #[cfg(target_arch = "x86_64")]
    const X32: i64 = 0x4000_0000;
    #[cfg(not(target_arch = "x86_64"))]
    const X32: i64 = 0;

    /// The calls libc does not number, written out from the kernel's syscall tables so the expectation does not read
    /// the policy.
    const SETXATTRAT: i64 = 463;
    const REMOVEXATTRAT: i64 = 466;
    const FILE_SETATTR: i64 = 469;

    pub fn creates_a_socket(syscall: i64) -> bool {
        syscall == libc::SYS_socket
            || syscall == libc::SYS_socketpair
            || (cfg!(target_arch = "x86_64")
                && (syscall == libc::SYS_socket | X32 || syscall == libc::SYS_socketpair | X32))
    }

    pub fn is_refused_outright(syscall: i64) -> bool {
        syscall == libc::SYS_connect
            || syscall == libc::SYS_io_uring_setup
            || (cfg!(target_arch = "x86_64")
                && (syscall == libc::SYS_connect | X32
                    || syscall == libc::SYS_io_uring_setup | X32))
            || changes_metadata(syscall)
    }

    /// Whether the call changes the mode, the owner, the times, the extended attributes or the inode flags of a file:
    /// the chmod, chown, utimes, setxattr and removexattr families and `file_setattr`, with their x32 numbers on
    /// x86-64.
    pub fn changes_metadata(syscall: i64) -> bool {
        let number = syscall & !X32;
        matches!(
            number,
            libc::SYS_fchmod
                | libc::SYS_fchmodat
                | libc::SYS_fchmodat2
                | libc::SYS_fchown
                | libc::SYS_fchownat
                | libc::SYS_utimensat
        ) || is_an_older_metadata_call(number)
            || changes_attributes(number)
    }

    /// The setxattr and removexattr families and `file_setattr`.
    fn changes_attributes(number: i64) -> bool {
        matches!(
            number,
            libc::SYS_setxattr
                | libc::SYS_lsetxattr
                | libc::SYS_fsetxattr
                | SETXATTRAT
                | libc::SYS_removexattr
                | libc::SYS_lremovexattr
                | libc::SYS_fremovexattr
                | REMOVEXATTRAT
                | FILE_SETATTR
        )
    }

    /// The members of the three families that only the older syscall tables number.
    #[cfg(target_arch = "x86_64")]
    fn is_an_older_metadata_call(number: i64) -> bool {
        matches!(
            number,
            libc::SYS_chmod
                | libc::SYS_chown
                | libc::SYS_lchown
                | libc::SYS_utime
                | libc::SYS_utimes
                | libc::SYS_futimesat
        )
    }

    #[cfg(not(target_arch = "x86_64"))]
    fn is_an_older_metadata_call(_number: i64) -> bool {
        false
    }
}

/// Whether the first two arguments of a socket call name an `AF_UNIX` stream socket, read as the kernel reads
/// them: the low 32 bits only, the type with `SOCK_NONBLOCK` and `SOCK_CLOEXEC` set or clear.
fn is_unix_stream(arguments: [u64; 6]) -> bool {
    let flags = (libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC) as u32;
    let domain = arguments[0] as u32;
    let kind = arguments[1] as u32;
    domain == libc::AF_UNIX as u32 && kind & !flags == libc::SOCK_STREAM as u32
}

/// For every syscall number and every value of the six arguments, the policy lets through a socket or socket pair
/// exactly when it is an `AF_UNIX` stream socket, refuses `connect`, `io_uring_setup`, the chmod, chown, utimes,
/// setxattr and removexattr families and `file_setattr`, and lets any other call through.
#[cfg(target_os = "linux")]
#[kani::proof]
#[kani::unwind(60)]
fn only_unix_stream_sockets_and_no_connect_are_allowed() {
    let syscall: i64 = kani::any();
    let arguments: [u64; 6] = kani::any();
    let expected = if socket_calls::creates_a_socket(syscall) {
        is_unix_stream(arguments)
    } else {
        !socket_calls::is_refused_outright(syscall)
    };

    let allowed = crate::policy::allows_syscall(syscall, arguments);

    assert_eq!(allowed, expected);
}

/// The proof above reaches each of its kinds of syscall: one that creates a socket, one refused outright, a change of
/// metadata among these, and any other.
#[cfg(target_os = "linux")]
#[kani::proof]
#[kani::unwind(60)]
fn the_socket_proof_reaches_every_kind_of_syscall() {
    let syscall: i64 = kani::any();
    kani::cover!(socket_calls::creates_a_socket(syscall));
    kani::cover!(socket_calls::is_refused_outright(syscall));
    kani::cover!(socket_calls::changes_metadata(syscall));
    kani::cover!(
        !socket_calls::creates_a_socket(syscall) && !socket_calls::is_refused_outright(syscall)
    );
    let arguments: [u64; 6] = kani::any();
    kani::cover!(socket_calls::creates_a_socket(syscall) && is_unix_stream(arguments));
    kani::cover!(socket_calls::creates_a_socket(syscall) && !is_unix_stream(arguments));
}

/// A list of up to three path components, each any byte, as a fixed array and a length.
#[derive(Clone, Copy)]
struct Components {
    names: [u8; 3],
    length: usize,
}

impl Components {
    fn nondeterministic() -> Components {
        let components = Components {
            names: kani::any(),
            length: kani::any(),
        };
        kani::assume(components.length <= 3);
        components
    }

    fn as_slice(&self) -> &[u8] {
        &self.names[..self.length]
    }

    /// Whether these components are `other`'s, or the first ones of them.
    fn begin(&self, other: &Components) -> bool {
        self.length <= other.length
            && (0..self.length).all(|index| self.names[index] == other.names[index])
    }
}

/// For every home directory and every read entry of up to three components, each any byte, the read list's
/// judgement of an entry is a fault exactly when the entry is the root, the home directory or an ancestor of the
/// home directory, so an entry that passes covers neither; and a path counts as under the home directory exactly when
/// the home directory is its ancestor or itself.
///
/// `build_read_list` checks every entry with these two decisions before it keeps it, and keeps only the prefix,
/// the requested paths and the system paths it was given. Reading a `Path` into components is not proved: Kani does
/// not finish the path parser's loops within minutes, even for two components, so that step has example tests.
#[kani::proof]
#[kani::unwind(6)]
fn the_read_list_never_covers_the_root_or_the_home() {
    use crate::policy::{entry_fault, lies_under};

    let home = Components::nondeterministic();
    let entry = Components::nondeterministic();

    let fault = entry_fault(home.as_slice(), entry.as_slice());

    cover_every_verdict(fault, &home, &entry);
    assert_fault_is_root_or_cover(fault, &home, &entry);
    assert_eq!(
        lies_under(home.as_slice(), entry.as_slice()),
        home.begin(&entry)
    );
}

/// The proof reaches each verdict, and an entry above, beside and below the home directory.
fn cover_every_verdict(fault: Option<EntryFault>, home: &Components, entry: &Components) {
    kani::cover!(fault == Some(EntryFault::Root));
    kani::cover!(fault == Some(EntryFault::CoversHome) && entry.length < home.length);
    kani::cover!(fault == Some(EntryFault::CoversHome) && entry.length == home.length);
    kani::cover!(fault.is_none() && entry.length > home.length);
    kani::cover!(fault.is_none() && entry.length > 0 && !home.begin(entry) && !entry.begin(home));
}

/// A fault is `Root` exactly for an entry with no components and `CoversHome` exactly for a non-empty entry that
/// begins the home directory's components.
fn assert_fault_is_root_or_cover(fault: Option<EntryFault>, home: &Components, entry: &Components) {
    let expected = if entry.length == 0 {
        Some(EntryFault::Root)
    } else if entry.begin(home) {
        Some(EntryFault::CoversHome)
    } else {
        None
    };
    assert_eq!(fault, expected);
}
