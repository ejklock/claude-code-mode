//! The launcher's effects on the real machine: resolving the command, making the run directory, and applying the
//! kernel's confinement. Every operating-system call of the launcher lives here.

use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::lifecycle::{LandlockStatus, Steps};
use crate::policy::{ReadSources, build_read_list};

/// The directory name prefix of the run directory.
const RUN_DIR_PREFIX: &str = "codemode-run-";

/// The environment variable that tells the command where its run directory is.
pub const RUN_DIR_VARIABLE: &str = "CODEMODE_RUN_DIR";

/// The directory for the run directory when `TMPDIR` is not usable.
const FALLBACK_TMPDIR: &str = "/tmp";

/// The system paths the command may read besides its install prefix: the shared libraries and the runtime
/// configuration a dynamically linked program needs, its own process entry, the two random and empty devices, and
/// the total memory Node reads to size its heap. A few files of the process's own cgroup are added separately.
const SYSTEM_READ_PATHS: [&str; 8] = [
    "/usr",
    "/lib",
    "/lib64",
    "/etc",
    "/proc/self",
    "/proc/meminfo",
    "/dev/null",
    "/dev/urandom",
];

/// The root of the cgroup version 2 hierarchy.
const CGROUP_ROOT: &str = "/sys/fs/cgroup";

/// The files of the process's own cgroup directory that Node reads to size its heap and its thread pool; the rest of
/// the directory, such as the list of processes, stays unreadable.
const CGROUP_FILES: [&str; 5] = [
    "memory.max",
    "memory.high",
    "memory.current",
    "cpu.max",
    "cgroup.controllers",
];

/// Variables that point a process at a service the owner is logged in to, removed from the command's environment.
const DROPPED_VARIABLES: [&str; 2] = ["SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS"];

/// What the caller asked the launcher to run.
#[derive(Clone, Debug)]
pub struct Request {
    /// Paths the command may read besides the defaults.
    pub reads: Vec<PathBuf>,
    /// The command name or path.
    pub command: OsString,
    /// The arguments of the command.
    pub args: Vec<OsString>,
}

/// The parts of the process environment the launcher depends on.
#[derive(Clone, Debug, Default)]
pub struct Environment {
    /// The owner's home directory.
    pub home: Option<OsString>,
    /// The command search path.
    pub path: Option<OsString>,
    /// The directory that holds temporary files.
    pub tmpdir: Option<OsString>,
}

impl Environment {
    /// Read the variables from the current process.
    pub fn capture() -> Environment {
        Environment {
            home: std::env::var_os("HOME"),
            path: std::env::var_os("PATH"),
            tmpdir: std::env::var_os("TMPDIR"),
        }
    }
}

/// A confinement ready to be applied to this process, then to replace it with the command.
#[derive(Debug)]
pub struct Launch {
    reads: Vec<PathBuf>,
    executable: PathBuf,
    argv0: OsString,
    args: Vec<OsString>,
    tmpdir: PathBuf,
    run_dir: Option<PathBuf>,
    remover: Option<Remover>,
    helper_fork: ForkFn,
}

impl Launch {
    /// The paths the command may read.
    pub fn reads(&self) -> &[PathBuf] {
        &self.reads
    }
}

/// Resolve the command and build the read list, before anything is created or restricted.
///
/// # Arguments
/// * `request` - What to run and which extra paths it may read.
/// * `environment` - The home directory, command search path and temporary directory.
///
/// # Returns
/// The launch to apply.
///
/// # Errors
/// A description of why the request cannot be confined: the command is not found, the home directory is unknown,
/// a requested path cannot be resolved, or the read list is not acceptable.
pub fn prepare(request: &Request, environment: &Environment) -> Result<Launch, String> {
    if !cfg!(target_os = "linux") {
        return Err("confinement is available on Linux only".to_string());
    }
    let executable = find_executable(&request.command, environment.path.as_deref())?;
    let canonical = fs::canonicalize(&executable).map_err(|error| {
        format!(
            "cannot resolve the command {}: {error}",
            executable.display()
        )
    })?;
    let prefix = install_prefix(&canonical);
    let home = resolve_home(environment.home.as_deref())?;
    let requested = request
        .reads
        .iter()
        .map(|path| canonical_or_unchanged(path))
        .collect::<Result<Vec<_>, _>>()?;
    let own_cgroup_files: Vec<PathBuf> = fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|contents| own_cgroup_directory(&contents))
        .into_iter()
        .flat_map(|directory| CGROUP_FILES.map(|name| directory.join(name)))
        .filter_map(|path| fs::canonicalize(path).ok())
        .collect();
    let system: Vec<PathBuf> = SYSTEM_READ_PATHS
        .iter()
        .filter_map(|path| fs::canonicalize(path).ok())
        .chain(own_cgroup_files)
        .collect();
    let reads = build_read_list(&ReadSources {
        home: &home,
        prefix: &prefix,
        requested: &requested,
        system: &system,
    })
    .map_err(|error| error.to_string())?;
    Ok(Launch {
        reads,
        executable,
        argv0: request.command.clone(),
        args: request.args.clone(),
        tmpdir: usable_tmpdir(environment.tmpdir.as_deref()),
        run_dir: None,
        remover: None,
        helper_fork: real_fork,
    })
}

/// The directory of the process's own cgroup, from the contents of `/proc/self/cgroup`. The root cgroup yields
/// nothing, since reading it would expose every other cgroup.
fn own_cgroup_directory(contents: &str) -> Option<PathBuf> {
    let relative = contents
        .lines()
        .find_map(|line| line.strip_prefix("0::"))?
        .trim_start_matches('/');
    let candidate = Path::new(relative);
    let is_plain = candidate
        .components()
        .all(|part| matches!(part, std::path::Component::Normal(_)));
    if relative.is_empty() || !is_plain {
        return None;
    }
    Some(Path::new(CGROUP_ROOT).join(candidate))
}

fn find_executable(command: &OsStr, search_path: Option<&OsStr>) -> Result<PathBuf, String> {
    if command.as_bytes().contains(&b'/') {
        let path = PathBuf::from(command);
        return if is_executable_file(&path) {
            Ok(path)
        } else {
            Err(format!(
                "the command {} is not an executable file",
                path.display()
            ))
        };
    }
    let found = search_path
        .into_iter()
        .flat_map(std::env::split_paths)
        .map(|directory| directory.join(command))
        .find(|candidate| is_executable_file(candidate));
    found.ok_or_else(|| {
        format!(
            "the command {} was not found on PATH",
            Path::new(command).display()
        )
    })
}

fn is_executable_file(path: &Path) -> bool {
    fs::metadata(path)
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

/// The parent of the `bin` directory that holds the executable, or the executable's own directory when it is not in
/// a `bin` directory.
fn install_prefix(canonical_executable: &Path) -> PathBuf {
    let directory = canonical_executable.parent().unwrap_or(Path::new("/"));
    match directory.file_name() {
        Some(name) if name == "bin" => directory.parent().unwrap_or(directory).to_path_buf(),
        _ => directory.to_path_buf(),
    }
}

fn resolve_home(home: Option<&OsStr>) -> Result<PathBuf, String> {
    let home = home
        .filter(|value| !value.is_empty())
        .ok_or("HOME is not set")?;
    fs::canonicalize(home)
        .map_err(|error| format!("cannot resolve HOME {}: {error}", Path::new(home).display()))
}

/// A requested path is resolved through its symlinks before the policy sees it. A relative path is left as given,
/// so the policy refuses it.
fn canonical_or_unchanged(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Ok(path.to_path_buf());
    }
    fs::canonicalize(path)
        .map_err(|error| format!("cannot resolve the read path {}: {error}", path.display()))
}

fn usable_tmpdir(tmpdir: Option<&OsStr>) -> PathBuf {
    match tmpdir {
        Some(value) if Path::new(value).is_absolute() => PathBuf::from(value),
        _ => PathBuf::from(FALLBACK_TMPDIR),
    }
}

impl Steps for Launch {
    fn create_run_dir(&mut self) -> Result<(), String> {
        let template = self.tmpdir.join(format!("{RUN_DIR_PREFIX}XXXXXX"));
        let template = CString::new(template.into_os_string().into_vec())
            .map_err(|_| "the temporary directory path contains a NUL byte".to_string())?;
        let mut bytes = template.into_bytes_with_nul();
        // SAFETY: `bytes` is a writable NUL-terminated buffer that ends in the six `X` characters mkdtemp replaces,
        // and it outlives the call.
        let made = unsafe { libc::mkdtemp(bytes.as_mut_ptr().cast()) };
        if made.is_null() {
            return Err(format!(
                "{}: {}",
                self.tmpdir.display(),
                std::io::Error::last_os_error()
            ));
        }
        bytes.pop();
        let run_dir = PathBuf::from(OsString::from_vec(bytes));
        match Remover::start(&run_dir, self.helper_fork) {
            Ok(remover) => self.remover = Some(remover),
            Err(error) => {
                let _ = fs::remove_dir(&run_dir);
                return Err(error);
            }
        }
        self.run_dir = Some(run_dir);
        Ok(())
    }

    fn set_no_new_privs(&mut self) -> Result<(), String> {
        kernel::set_no_new_privs()
    }

    fn enforce_landlock(&mut self) -> Result<LandlockStatus, String> {
        let run_dir = self
            .run_dir
            .as_deref()
            .ok_or("the run directory does not exist yet")?;
        kernel::enforce_landlock(&self.reads, run_dir)
    }

    fn load_seccomp(&mut self) -> Result<(), String> {
        kernel::load_seccomp()
    }

    fn close_inherited_descriptors(&mut self) -> Result<(), String> {
        let kept = self.remover.as_ref().map(Remover::inherited_descriptor);
        kernel::close_inherited_descriptors(kept)
    }

    fn exec(&mut self) -> Result<(), String> {
        let run_dir = self
            .run_dir
            .as_deref()
            .ok_or("the run directory does not exist yet")?;
        let mut command = Command::new(&self.executable);
        command
            .arg0(&self.argv0)
            .args(&self.args)
            .env(RUN_DIR_VARIABLE, run_dir);
        for name in DROPPED_VARIABLES {
            command.env_remove(name);
        }
        let error = command.exec();
        Err(format!("{}: {error}", self.executable.display()))
    }

    fn discard_run_dir(&mut self) {
        self.run_dir = None;
        if let Some(remover) = self.remover.take() {
            remover.remove();
        }
    }
}

/// A helper process, started before the confinement, that removes the run directory when the command is over.
///
/// Landlock refuses the removal from the confined process, because removing a directory needs the right on its
/// parent. The helper is forked twice so that init adopts it, and it starts a session of its own so that a signal
/// sent to the launcher's process group does not reach it. The first child's exit status says whether the second
/// fork worked, and the helper reports its process id once it has released every descriptor but its pipe ends.
///
/// The helper holds the read end of a pipe whose write end the launcher keeps open across the exec, so the command
/// holds it, and so does each process the command passes it to: a shell's children inherit it, while Node usually
/// marks the descriptors it was started with close-on-exec, so its children usually do not hold it. The end of that
/// pipe, which comes when the last holder is gone however it ended, is the helper's cue to remove the directory tree; a
/// byte on the pipe is the same cue after a refusal.
#[derive(Debug)]
struct Remover {
    command: OwnedFd,
    done: OwnedFd,
    /// The helper's process id, which the tests read its descriptors by.
    #[cfg(test)]
    helper: libc::pid_t,
}

/// The `fork` the helper's first child uses to start the helper itself, replaceable so a test can make it fail.
type ForkFn = unsafe fn() -> libc::pid_t;

unsafe fn real_fork() -> libc::pid_t {
    // SAFETY: forwards to `fork`; the callers uphold its contract.
    unsafe { libc::fork() }
}

impl Remover {
    fn start(run_dir: &Path, second_fork: ForkFn) -> Result<Remover, String> {
        let path = CString::new(run_dir.as_os_str().as_bytes())
            .map_err(|_| "the run directory path contains a NUL byte".to_string())?;
        let (command_read, command_write) = close_on_exec_pipe()?;
        let (done_read, done_write) = close_on_exec_pipe()?;
        // SAFETY: the launcher has one thread, so no lock can be left held by another one and both children below may
        // go on running; the helper also allocates. Both end with `_exit`, never returning into the caller.
        let first = unsafe { libc::fork() };
        if first < 0 {
            return Err(format!("fork: {}", std::io::Error::last_os_error()));
        }
        if first == 0 {
            // SAFETY: as above.
            let second = unsafe { second_fork() };
            if second == 0 {
                remove_when_told(command_read.as_raw_fd(), done_write.as_raw_fd(), &path);
            }
            // The exit status tells the launcher whether the helper was started.
            // SAFETY: `_exit` ends the process without running the parent's destructors.
            unsafe { libc::_exit(if second < 0 { 1 } else { 0 }) };
        }
        let started = wait_for(first) == Some(0);
        // The helper holds its own copies; the launcher keeps only the write end of the commands and the read end
        // of the completion signal, which is the helper's copy of `done_write` closing when it exits.
        drop(command_read);
        drop(done_write);
        if !started {
            return Err("the cleanup helper could not be started".to_string());
        }
        let mut pid = [0u8; std::mem::size_of::<libc::pid_t>()];
        if read_exactly(done_read.as_raw_fd(), &mut pid).is_none() {
            return Err("the cleanup helper did not report that it started".to_string());
        }
        Ok(Remover {
            command: command_write,
            done: done_read,
            #[cfg(test)]
            helper: libc::pid_t::from_ne_bytes(pid),
        })
    }

    /// The write end of the command pipe, which stays open in the command that replaces the launcher.
    fn inherited_descriptor(&self) -> RawFd {
        self.command.as_raw_fd()
    }

    /// Tell the helper to remove the directory and wait until it is gone.
    fn remove(self) {
        write_one_byte(self.command.as_raw_fd());
        drop(self.command);
        let mut byte = 0u8;
        while read_one_byte(self.done.as_raw_fd(), &mut byte).is_some_and(|read| read > 0) {}
    }
}

/// The body of the helper: start a session of its own, release every descriptor but its two pipe ends, report its
/// process id, wait until a byte arrives on the command pipe or its last write end closes, remove the directory tree
/// by its path, and exit.
///
/// The tree is removed with `remove_dir_all`, which unlinks a symlink the command planted instead of following it.
/// The launcher has a single thread, so this forked child may allocate.
fn remove_when_told(command_read: RawFd, done_write: RawFd, path: &CStr) -> ! {
    // SAFETY: `setsid` takes no arguments; the helper is not a process group leader because it was just forked.
    unsafe { libc::setsid() };
    close_all_except(command_read, done_write);
    // SAFETY: `getpid` takes no arguments.
    let pid = unsafe { libc::getpid() }.to_ne_bytes();
    // SAFETY: `pid` is a valid buffer of the length given.
    unsafe { libc::write(done_write, pid.as_ptr().cast(), pid.len()) };
    let mut byte = 0u8;
    let _ = read_one_byte(command_read, &mut byte);
    let _ = fs::remove_dir_all(Path::new(OsStr::from_bytes(path.to_bytes())));
    // SAFETY: `_exit` ends the helper; the kernel closes its descriptors, which tells the launcher it is done.
    unsafe { libc::_exit(0) }
}

fn close_on_exec_pipe() -> Result<(OwnedFd, OwnedFd), String> {
    let mut descriptors = [0 as libc::c_int; 2];
    // SAFETY: `descriptors` has room for the two descriptors `pipe` writes.
    if unsafe { libc::pipe(descriptors.as_mut_ptr()) } != 0 {
        return Err(format!("pipe: {}", std::io::Error::last_os_error()));
    }
    // SAFETY: `pipe` returned two open descriptors that nothing else owns.
    let (read, write) = unsafe {
        (
            OwnedFd::from_raw_fd(descriptors[0]),
            OwnedFd::from_raw_fd(descriptors[1]),
        )
    };
    for end in [&read, &write] {
        // SAFETY: F_SETFD takes an integer flag and the descriptor is open.
        if unsafe { libc::fcntl(end.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
            return Err(format!("fcntl: {}", std::io::Error::last_os_error()));
        }
    }
    Ok((read, write))
}

/// Read one byte, retrying when a signal interrupts; `None` when the read fails.
fn read_one_byte(descriptor: RawFd, byte: &mut u8) -> Option<isize> {
    loop {
        // SAFETY: `byte` is a valid one-byte buffer.
        let read = unsafe { libc::read(descriptor, std::ptr::from_mut(byte).cast(), 1) };
        if read >= 0 {
            return Some(read);
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return None;
        }
    }
}

fn write_one_byte(descriptor: RawFd) {
    let byte = b'r';
    loop {
        // SAFETY: `byte` is a valid one-byte buffer.
        let written = unsafe { libc::write(descriptor, std::ptr::from_ref(&byte).cast(), 1) };
        if written >= 0 || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
        {
            return;
        }
    }
}

/// Wait for a child this process started; `Some(code)` when it exited normally, `None` otherwise.
fn wait_for(child: libc::pid_t) -> Option<libc::c_int> {
    loop {
        let mut status: libc::c_int = 0;
        // SAFETY: `status` is a valid location and `child` is a process this one started.
        let waited = unsafe { libc::waitpid(child, &raw mut status, 0) };
        if waited >= 0 {
            return libc::WIFEXITED(status).then(|| libc::WEXITSTATUS(status));
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return None;
        }
    }
}

/// Read until `buffer` is full; `None` when the pipe ends first or the read fails.
fn read_exactly(descriptor: RawFd, buffer: &mut [u8]) -> Option<()> {
    let mut filled = 0;
    while filled < buffer.len() {
        // SAFETY: the pointer and length describe the unfilled part of `buffer`.
        let read = unsafe {
            libc::read(
                descriptor,
                buffer[filled..].as_mut_ptr().cast(),
                buffer.len() - filled,
            )
        };
        if read > 0 {
            filled += read as usize;
        } else if read == 0
            || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
        {
            return None;
        }
    }
    Some(())
}

/// Close every descriptor of this process except the two given.
fn close_all_except(first: RawFd, second: RawFd) {
    let (low, high) = (first.min(second), first.max(second));
    for standard in 0..3 {
        if standard != low && standard != high {
            // SAFETY: closing a descriptor of this process.
            unsafe { libc::close(standard) };
        }
    }
    close_span(3, low - 1);
    close_span((low + 1).max(3), high - 1);
    close_span((high + 1).max(3), libc::c_int::MAX);
}

/// Close the descriptors from `first` to `last`, both included.
fn close_span(first: RawFd, last: RawFd) {
    if first > last {
        return;
    }
    #[cfg(target_os = "linux")]
    {
        // SAFETY: close_range takes integers only.
        let closed = unsafe {
            libc::syscall(
                libc::SYS_close_range,
                first as libc::c_uint,
                last as libc::c_uint,
                0 as libc::c_uint,
            )
        };
        if closed == 0 {
            return;
        }
    }
    for descriptor in first..=last.min(FALLBACK_CLOSE_LIMIT) {
        // SAFETY: closing a descriptor of this process; one that is not open fails harmlessly.
        unsafe { libc::close(descriptor) };
    }
}

/// The highest descriptor number the one-by-one fallback closes when `close_range` is unavailable.
const FALLBACK_CLOSE_LIMIT: RawFd = 4096;

#[cfg(target_os = "linux")]
mod kernel {
    use std::collections::{BTreeMap, BTreeSet};
    use std::os::fd::RawFd;
    use std::path::{Path, PathBuf};

    use landlock::{
        ABI, Access, AccessFs, BitFlags, CompatLevel, Compatible, PathBeneath, PathFd, Ruleset,
        RulesetAttr, RulesetCreatedAttr, RulesetStatus, Scope,
    };
    use seccompiler::{
        BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompFilter,
        SeccompRule,
    };

    use crate::lifecycle::LandlockStatus;
    use crate::policy::{Comparison, DENIED_ERRNO, DENY_RULES, DenyRule};

    /// The newest Landlock ABI whose rights and scopes the ruleset asks for when the kernel offers them.
    const NEWEST_RIGHTS: ABI = ABI::V9;

    /// The `close_range` flag that sets close-on-exec instead of closing.
    const CLOSE_RANGE_CLOEXEC: libc::c_uint = 1 << 2;

    pub fn set_no_new_privs() -> Result<(), String> {
        // SAFETY: PR_SET_NO_NEW_PRIVS takes constant arguments and touches no memory.
        let result = unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) };
        if result == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error().to_string())
        }
    }

    pub fn enforce_landlock(reads: &[PathBuf], run_dir: &Path) -> Result<LandlockStatus, String> {
        let mut ruleset = Ruleset::default()
            .set_compatibility(CompatLevel::HardRequirement)
            .handle_access(AccessFs::from_all(ABI::V1))
            .map_err(describe)?
            .set_compatibility(CompatLevel::BestEffort)
            .handle_access(AccessFs::from_all(NEWEST_RIGHTS))
            .map_err(describe)?
            .scope(Scope::from_all(NEWEST_RIGHTS))
            .map_err(describe)?
            .create()
            .map_err(describe)?;
        for path in reads {
            let rights = read_rights(path);
            let fd = PathFd::new(path).map_err(|error| format!("{}: {error}", path.display()))?;
            ruleset = ruleset
                .add_rule(PathBeneath::new(fd, rights))
                .map_err(describe)?;
        }
        let fd = PathFd::new(run_dir).map_err(|error| format!("{}: {error}", run_dir.display()))?;
        ruleset = ruleset
            .add_rule(PathBeneath::new(fd, run_dir_rights()))
            .map_err(describe)?;
        let status = ruleset.restrict_self().map_err(describe)?;
        Ok(match status.ruleset {
            RulesetStatus::FullyEnforced => LandlockStatus::AllRights,
            RulesetStatus::PartiallyEnforced => LandlockStatus::BaseRights,
            RulesetStatus::NotEnforced => LandlockStatus::NotEnforced,
        })
    }

    /// The rights the command has in its run directory: everything except making a symlink, a FIFO, a block device
    /// or a character device. A symlink the command made could point the process that connects to the directory's
    /// socket at a socket elsewhere on the machine.
    fn run_dir_rights() -> BitFlags<AccessFs> {
        AccessFs::from_all(NEWEST_RIGHTS)
            & !(AccessFs::MakeSym | AccessFs::MakeFifo | AccessFs::MakeBlock | AccessFs::MakeChar)
    }

    fn read_rights(path: &Path) -> BitFlags<AccessFs> {
        let rights = AccessFs::from_read(NEWEST_RIGHTS);
        if path.is_dir() {
            rights
        } else {
            rights & AccessFs::from_file(NEWEST_RIGHTS)
        }
    }

    pub fn load_seccomp() -> Result<(), String> {
        let filter = build_filter()?;
        seccompiler::apply_filter(&filter).map_err(|error| error.to_string())
    }

    /// Mark every descriptor from 3 up close-on-exec with one `close_range` call, or one by one from
    /// `/proc/self/fd` when the kernel lacks the call, then let the one descriptor to keep survive the exec.
    pub fn close_inherited_descriptors(kept: Option<RawFd>) -> Result<(), String> {
        // SAFETY: close_range takes integers only and touches no memory.
        let result = unsafe {
            libc::syscall(
                libc::SYS_close_range,
                3 as libc::c_uint,
                libc::c_uint::MAX,
                CLOSE_RANGE_CLOEXEC,
            )
        };
        if result != 0 {
            mark_each_descriptor()?;
        }
        match kept {
            Some(descriptor) => keep_across_exec(descriptor),
            None => Ok(()),
        }
    }

    /// Clear the close-on-exec flag of one descriptor.
    fn keep_across_exec(descriptor: RawFd) -> Result<(), String> {
        // SAFETY: F_GETFD takes an integer only.
        let flags = unsafe { libc::fcntl(descriptor, libc::F_GETFD) };
        // SAFETY: F_SETFD takes an integer flag only.
        let cleared = flags >= 0
            && unsafe { libc::fcntl(descriptor, libc::F_SETFD, flags & !libc::FD_CLOEXEC) } == 0;
        if cleared {
            Ok(())
        } else {
            Err(format!(
                "descriptor {descriptor}: {}",
                std::io::Error::last_os_error()
            ))
        }
    }

    fn mark_each_descriptor() -> Result<(), String> {
        let listing = std::fs::read_dir("/proc/self/fd")
            .map_err(|error| format!("/proc/self/fd: {error}"))?;
        let descriptors: Vec<libc::c_int> = listing
            .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
            .filter(|descriptor| *descriptor >= 3)
            .collect();
        for descriptor in descriptors {
            // SAFETY: F_GETFD and F_SETFD take integers only.
            let flags = unsafe { libc::fcntl(descriptor, libc::F_GETFD) };
            if flags < 0 {
                // The descriptor of the directory listing itself is already closed.
                continue;
            }
            // SAFETY: as above.
            let marked =
                unsafe { libc::fcntl(descriptor, libc::F_SETFD, flags | libc::FD_CLOEXEC) };
            if marked < 0 {
                return Err(format!(
                    "descriptor {descriptor}: {}",
                    std::io::Error::last_os_error()
                ));
            }
        }
        Ok(())
    }

    /// The filter that carries out the policy's deny rules and allows every other syscall. A call from another
    /// architecture ends the process.
    fn build_filter() -> Result<BpfProgram, String> {
        build_filter_from(DENY_RULES)
    }

    fn build_filter_from(rules: &[DenyRule]) -> Result<BpfProgram, String> {
        let arch = std::env::consts::ARCH.try_into().map_err(describe)?;
        let filter = SeccompFilter::new(
            translate_rules(rules)?,
            SeccompAction::Allow,
            SeccompAction::Errno(DENIED_ERRNO as u32),
            arch,
        )
        .map_err(describe)?;
        filter.try_into().map_err(describe)
    }

    /// Group the policy's rules by syscall, each rule one seccompiler rule that matches when all its conditions do.
    fn translate_rules(rules: &[DenyRule]) -> Result<BTreeMap<i64, Vec<SeccompRule>>, String> {
        let mut by_syscall: BTreeMap<i64, Vec<SeccompRule>> = BTreeMap::new();
        let mut always: BTreeSet<i64> = BTreeSet::new();
        for rule in rules {
            let conditions = rule
                .conditions
                .iter()
                .map(|condition| {
                    let operator = match condition.comparison {
                        Comparison::Equals => SeccompCmpOp::Eq,
                        Comparison::NotEquals => SeccompCmpOp::Ne,
                    };
                    SeccompCondition::new(
                        condition.argument,
                        SeccompCmpArgLen::Dword,
                        operator,
                        u64::from(condition.value),
                    )
                    .map_err(describe)
                })
                .collect::<Result<Vec<_>, _>>()?;
            let chain = by_syscall.entry(rule.syscall).or_default();
            if conditions.is_empty() {
                always.insert(rule.syscall);
            } else {
                chain.push(SeccompRule::new(conditions).map_err(describe)?);
            }
        }
        // An empty chain makes the syscall match whatever its arguments are.
        for syscall in always {
            by_syscall.insert(syscall, Vec::new());
        }
        Ok(by_syscall)
    }

    fn describe(error: impl ToString) -> String {
        error.to_string()
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::policy::{
            Condition, SYS_FILE_SETATTR, SYS_REMOVEXATTRAT, SYS_SETXATTRAT, allows_syscall,
        };
        use std::os::fd::AsRawFd;

        #[test]
        fn the_filter_has_exactly_the_rules_of_the_policy() {
            let translated = translate_rules(DENY_RULES).unwrap();

            let mut expected: BTreeMap<i64, usize> = BTreeMap::new();
            for rule in DENY_RULES {
                let count = expected.entry(rule.syscall).or_default();
                if !rule.conditions.is_empty() {
                    *count += 1;
                }
            }
            let counts: BTreeMap<i64, usize> = translated
                .iter()
                .map(|(syscall, chain)| (*syscall, chain.len()))
                .collect();
            assert_eq!(counts, expected);
            assert!(build_filter().is_ok());
        }

        /// What a sweep of syscall inputs found in a child process.
        #[derive(Debug)]
        struct Sweep {
            checked: u64,
            mismatches: u64,
            first_mismatch: [u64; 3],
            /// The descriptors, besides its report pipe, the child held while it probed.
            inherited: u64,
        }

        const SWEEP_WORDS: usize = 6;

        /// Flag combinations the kernel may see in the type argument of `socket()`.
        const TYPE_FLAGS: [u64; 7] = [
            0,
            libc::SOCK_NONBLOCK as u64,
            libc::SOCK_CLOEXEC as u64,
            (libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC) as u64,
            0x100,
            0x4000_0000,
            0x8000_0000,
        ];

        /// Domains beyond the small numbers: the largest 32-bit values and values that differ only above bit 31.
        const EXTRA_DOMAINS: [u64; 7] = [
            u32::MAX as u64,
            0x8000_0001,
            0x1_0000_0001,
            1 << 32,
            (0xffff_ffff << 32) | 1,
            (0xffff_ffff << 32) | 2,
            u64::MAX,
        ];

        const X32_BIT: i64 = 0x4000_0000;

        /// Run every probe input against the kernel and the policy evaluator in a forked child, with the program
        /// loaded first when one is given, and count the inputs on which they disagree. Whatever a probe creates is
        /// closed, and the child ends with `_exit`.
        fn sweep(program: Option<&BpfProgram>) -> Sweep {
            let mut ends = [0 as libc::c_int; 2];
            // SAFETY: `ends` has room for the two descriptors `pipe` writes.
            assert_eq!(unsafe { libc::pipe(ends.as_mut_ptr()) }, 0);
            // SAFETY: the child calls only raw system calls and allocation-free code, then ends with `_exit`.
            let child = unsafe { libc::fork() };
            assert!(child >= 0, "fork");
            if child == 0 {
                sweep_child(program, ends[1]);
            }
            // SAFETY: closing the write end this process no longer needs.
            unsafe { libc::close(ends[1]) };
            let mut words = [0u64; SWEEP_WORDS];
            let wanted = std::mem::size_of_val(&words);
            // SAFETY: `words` is a writable buffer of `wanted` bytes.
            let read = unsafe { libc::read(ends[0], words.as_mut_ptr().cast(), wanted) };
            // SAFETY: closing the read end and reaping the child this test started.
            unsafe {
                libc::close(ends[0]);
                libc::waitpid(child, std::ptr::null_mut(), 0);
            }
            assert_eq!(read as usize, wanted, "the child reported nothing");
            Sweep {
                checked: words[0],
                mismatches: words[1],
                first_mismatch: [words[2], words[3], words[4]],
                inherited: words[5],
            }
        }

        /// Probe every swept input in this forked child, write the findings to `report` and end the child. Every other
        /// descriptor is closed first: a probe made without a filter cannot change a file through one, and the child,
        /// which lives for seconds, holds no pipe end of another test.
        fn sweep_child(program: Option<&BpfProgram>, report: libc::c_int) -> ! {
            crate::system::close_all_except(report, report);
            if let Some(program) = program {
                // SAFETY: PR_SET_NO_NEW_PRIVS takes constant arguments.
                let set = unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) };
                if set != 0 || seccompiler::apply_filter(program).is_err() {
                    // SAFETY: ends the child without running the parent's destructors.
                    unsafe { libc::_exit(2) };
                }
            }
            let mut words = [0u64; SWEEP_WORDS];
            words[5] = descriptors_other_than(report);
            sweep_inputs(&mut |syscall, arguments| {
                let allowed = kernel_allows(syscall, arguments);
                words[0] += 1;
                if allowed != allows_syscall(syscall, arguments) {
                    if words[1] == 0 {
                        words[2] = syscall as u64;
                        words[3] = arguments[0];
                        words[4] = arguments[1];
                    }
                    words[1] += 1;
                }
            });
            // SAFETY: `words` is a valid buffer; the child ends right after the write.
            unsafe {
                libc::write(report, words.as_ptr().cast(), std::mem::size_of_val(&words));
                libc::_exit(0)
            }
        }

        /// How many descriptors other than `kept` this process holds open, counted without allocating.
        fn descriptors_other_than(kept: libc::c_int) -> u64 {
            (0..crate::system::FALLBACK_CLOSE_LIMIT)
                .filter(|descriptor| *descriptor != kept)
                // SAFETY: F_GETFD only reads the flags, and fails for a descriptor that is not open.
                .filter(|descriptor| unsafe { libc::fcntl(*descriptor, libc::F_GETFD) } >= 0)
                .count() as u64
        }

        /// Make one call and report whether the kernel let it through, that is, did not fail it with `EPERM`.
        /// A socket or ring the call creates is closed at once.
        fn kernel_allows(syscall: i64, mut arguments: [u64; 6]) -> bool {
            let mut pair = [-1 as libc::c_int; 2];
            let base = syscall & !X32_BIT;
            if base == libc::SYS_socketpair {
                arguments[3] = pair.as_mut_ptr() as u64;
            }
            // SAFETY: every argument is an integer or the valid `pair` pointer; the descriptors the probes pass
            // are -1 or small numbers that name nothing the call can write to.
            let result = unsafe {
                libc::syscall(
                    syscall,
                    arguments[0],
                    arguments[1],
                    arguments[2],
                    arguments[3],
                    arguments[4],
                    arguments[5],
                )
            };
            let denied =
                result == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
            let creates_descriptor = base == libc::SYS_socket || base == libc::SYS_io_uring_setup;
            if creates_descriptor && result >= 0 {
                // SAFETY: closes the descriptor the call just created.
                unsafe { libc::close(result as libc::c_int) };
            }
            for descriptor in pair {
                if descriptor >= 0 {
                    // SAFETY: closes a descriptor the call just created.
                    unsafe { libc::close(descriptor) };
                }
            }
            !denied
        }

        /// The syscalls that take a domain and a type, with the x32 numbers on x86-64.
        const SOCKET_SYSCALLS: &[i64] = &[
            libc::SYS_socket,
            libc::SYS_socketpair,
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_socket),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_socketpair),
        ];

        /// The number a syscall has under the x32 ABI.
        #[cfg(target_arch = "x86_64")]
        const fn x32(syscall: i64) -> i64 {
            syscall | X32_BIT
        }

        /// The syscalls whose arguments the policy does not look at, with the x32 numbers on x86-64.
        const OTHER_SYSCALLS: &[i64] = &[
            libc::SYS_connect,
            libc::SYS_io_uring_setup,
            libc::SYS_accept4,
            libc::SYS_sendto,
            libc::SYS_sendmsg,
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_connect),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_io_uring_setup),
            #[cfg(target_arch = "x86_64")]
            libc::SYS_chmod,
            libc::SYS_fchmod,
            libc::SYS_fchmodat,
            libc::SYS_fchmodat2,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_chown,
            libc::SYS_fchown,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_lchown,
            libc::SYS_fchownat,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_utime,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_utimes,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_futimesat,
            libc::SYS_utimensat,
            libc::SYS_setxattr,
            libc::SYS_lsetxattr,
            libc::SYS_fsetxattr,
            SYS_SETXATTRAT,
            libc::SYS_removexattr,
            libc::SYS_lremovexattr,
            libc::SYS_fremovexattr,
            SYS_REMOVEXATTRAT,
            SYS_FILE_SETATTR,
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_chmod),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_fchmod),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_fchmodat),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_fchmodat2),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_chown),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_fchown),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_lchown),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_fchownat),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_utime),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_utimes),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_futimesat),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_utimensat),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_setxattr),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_lsetxattr),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_fsetxattr),
            #[cfg(target_arch = "x86_64")]
            x32(SYS_SETXATTRAT),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_removexattr),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_lremovexattr),
            #[cfg(target_arch = "x86_64")]
            x32(libc::SYS_fremovexattr),
            #[cfg(target_arch = "x86_64")]
            x32(SYS_REMOVEXATTRAT),
            #[cfg(target_arch = "x86_64")]
            x32(SYS_FILE_SETATTR),
        ];

        /// Argument patterns for the syscalls the policy does not look into: zeros, all ones, one and an invalid
        /// descriptor.
        const OTHER_PATTERNS: [[u64; 6]; 4] = [
            [0; 6],
            [u64::MAX; 6],
            [1, 0, 0, 0, 0, 0],
            [u64::MAX, 0, 0, 0, 0, 0],
        ];

        /// Every input the sweep covers, without allocating, since the caller may be a forked child.
        fn sweep_inputs(visit: &mut dyn FnMut(i64, [u64; 6])) {
            for syscall in SOCKET_SYSCALLS {
                sweep_socket_arguments(*syscall, visit);
            }
            for syscall in OTHER_SYSCALLS {
                for pattern in OTHER_PATTERNS {
                    visit(*syscall, pattern);
                }
            }
        }

        /// The domains and types of a socket call: the small numbers, the flags, and values that differ only above
        /// bit 31.
        fn sweep_socket_arguments(syscall: i64, visit: &mut dyn FnMut(i64, [u64; 6])) {
            for domain in (0..=64u64).chain(EXTRA_DOMAINS) {
                for base in 0..=16u64 {
                    for flags in TYPE_FLAGS {
                        visit(syscall, [domain, base | flags, 0, 0, 0, 0]);
                    }
                    visit(syscall, [domain, base | (1 << 32), 0, 0, 0, 0]);
                    visit(syscall, [domain, base | (0xffff_ffff << 32), 0, 0, 0, 0]);
                }
            }
        }

        #[test]
        fn the_loaded_program_and_the_policy_agree_on_every_swept_input() {
            let program = build_filter().unwrap();

            let found = sweep(Some(&program));

            assert!(found.checked > 30_000, "checked {}", found.checked);
            assert_eq!(
                found.mismatches, 0,
                "first mismatch {:?}",
                found.first_mismatch
            );
        }

        #[test]
        fn the_sweep_probes_every_syscall_the_policy_has_a_rule_for() {
            let mut probed = std::collections::BTreeSet::new();
            sweep_inputs(&mut |syscall, _| {
                probed.insert(syscall);
            });

            let missed: Vec<i64> = DENY_RULES
                .iter()
                .map(|rule| rule.syscall)
                .filter(|syscall| !probed.contains(syscall))
                .collect();

            assert_eq!(missed, Vec::<i64>::new());
        }

        #[test]
        fn the_sweep_child_holds_no_descriptor_of_its_parent() {
            let held = std::fs::File::open("/dev/null").unwrap();

            let found = sweep(None);

            drop(held);
            assert_eq!(found.inherited, 0, "{found:?}");
        }

        #[test]
        fn the_sweep_sees_a_disagreement_when_no_filter_is_loaded() {
            let found = sweep(None);

            assert!(found.mismatches > 0, "{found:?}");
        }

        #[test]
        fn the_sweep_sees_a_disagreement_when_a_rule_operator_is_flipped() {
            const UNIX_DOMAIN_ONLY: &[Condition] = &[Condition {
                argument: 0,
                comparison: Comparison::Equals,
                value: libc::AF_UNIX as u32,
            }];
            let mut rules = DENY_RULES.to_vec();
            let flipped = rules
                .iter_mut()
                .find(|rule| rule.syscall == libc::SYS_socket && rule.conditions.len() == 1)
                .unwrap();
            flipped.conditions = UNIX_DOMAIN_ONLY;
            let program = build_filter_from(&rules).unwrap();

            let found = sweep(Some(&program));

            assert!(found.mismatches > 0, "{found:?}");
        }

        #[test]
        fn the_sweep_sees_a_disagreement_when_the_socket_pair_rules_are_missing() {
            let rules: Vec<DenyRule> = DENY_RULES
                .iter()
                .copied()
                .filter(|rule| rule.syscall & !X32_BIT != libc::SYS_socketpair)
                .collect();
            let program = build_filter_from(&rules).unwrap();

            let found = sweep(Some(&program));

            assert!(found.mismatches > 0, "{found:?}");
        }

        #[test]
        fn descriptors_are_marked_close_on_exec_one_by_one_when_close_range_is_unavailable() {
            let file = std::fs::File::open("/dev/null").unwrap();
            // SAFETY: F_DUPFD on a descriptor this test owns; the copy has no close-on-exec flag.
            let copy = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD, 3) };
            assert!(copy >= 3);

            mark_each_descriptor().unwrap();

            // SAFETY: F_GETFD on a descriptor this test owns.
            let flags = unsafe { libc::fcntl(copy, libc::F_GETFD) };
            // SAFETY: closing the copy this test made.
            unsafe { libc::close(copy) };
            assert_ne!(flags & libc::FD_CLOEXEC, 0);
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod kernel {
    use std::os::fd::RawFd;
    use std::path::{Path, PathBuf};

    use crate::lifecycle::LandlockStatus;

    const UNSUPPORTED: &str = "confinement is available on Linux only";

    pub fn set_no_new_privs() -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn enforce_landlock(_reads: &[PathBuf], _run_dir: &Path) -> Result<LandlockStatus, String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn load_seccomp() -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn close_inherited_descriptors(_kept: Option<RawFd>) -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

    fn scratch_dir() -> PathBuf {
        let id = NEXT_DIR.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!("launcher-unit-{}-{id}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        fs::canonicalize(path).unwrap()
    }

    fn environment(home: &Path) -> Environment {
        Environment {
            home: Some(home.as_os_str().to_owned()),
            path: std::env::var_os("PATH"),
            tmpdir: Some(std::env::temp_dir().into_os_string()),
        }
    }

    fn request(reads: Vec<PathBuf>) -> Request {
        Request {
            reads,
            command: OsString::from("sh"),
            args: Vec::new(),
        }
    }

    #[test]
    fn read_policy_resolves_a_symlinked_read_path_before_checking_it() {
        let scratch = scratch_dir();
        let link = scratch.join("to-root");
        std::os::unix::fs::symlink("/", &link).unwrap();

        let result = prepare(&request(vec![link]), &environment(&scratch));

        fs::remove_dir_all(&scratch).unwrap();
        assert_eq!(result.unwrap_err(), "the read list must not contain /");
    }

    #[test]
    fn read_policy_accepts_a_symlinked_read_path_and_lists_its_target() {
        let scratch = scratch_dir();
        let target = scratch.join("plugin");
        fs::create_dir_all(&target).unwrap();
        let link = scratch.join("plugin-link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let home = scratch.join("home");
        fs::create_dir_all(&home).unwrap();

        let launch = prepare(&request(vec![link.clone()]), &environment(&home)).unwrap();

        fs::remove_dir_all(&scratch).unwrap();
        assert!(launch.reads().contains(&target));
        assert!(!launch.reads().contains(&link));
    }

    #[test]
    fn read_policy_refuses_a_read_path_that_does_not_exist() {
        let scratch = scratch_dir();

        let result = prepare(
            &request(vec![scratch.join("missing")]),
            &environment(&scratch),
        );

        fs::remove_dir_all(&scratch).unwrap();
        assert!(result.unwrap_err().contains("missing"));
    }

    #[test]
    fn read_policy_refuses_when_home_is_not_set() {
        let result = prepare(
            &request(Vec::new()),
            &Environment {
                home: None,
                ..Environment::capture()
            },
        );

        assert_eq!(result.unwrap_err(), "HOME is not set");
    }

    unsafe fn failing_fork() -> libc::pid_t {
        -1
    }

    fn run_dirs_in(directory: &Path) -> Vec<String> {
        fs::read_dir(directory)
            .unwrap()
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .filter(|name| name.starts_with(RUN_DIR_PREFIX))
            .collect()
    }

    #[test]
    fn remover_failing_to_start_the_helper_fails_the_run_directory_step_and_leaves_none() {
        let scratch = scratch_dir();
        let mut environment = environment(&scratch);
        environment.tmpdir = Some(scratch.as_os_str().to_owned());
        let mut launch = prepare(&request(Vec::new()), &environment).unwrap();
        launch.helper_fork = failing_fork;

        let result = launch.create_run_dir();

        let left = run_dirs_in(&scratch);
        fs::remove_dir_all(&scratch).unwrap();
        let error = result.expect_err("the run directory step must fail");
        assert!(error.contains("helper"), "error: {error}");
        assert!(!error.contains('\n'), "error: {error}");
        assert_eq!(left, Vec::<String>::new());
    }

    #[test]
    fn remover_helper_holds_no_descriptor_but_its_two_pipe_ends() {
        let scratch = scratch_dir();
        let held = fs::File::create(scratch.join("held")).unwrap();
        let run_dir = scratch.join("run");
        fs::create_dir(&run_dir).unwrap();

        let remover = Remover::start(&run_dir, real_fork).unwrap();
        let descriptors: Vec<(i32, PathBuf)> = fs::read_dir(format!("/proc/{}/fd", remover.helper))
            .unwrap()
            .filter_map(|entry| {
                let entry = entry.ok()?;
                let number = entry.file_name().to_str()?.parse().ok()?;
                Some((number, fs::read_link(entry.path()).ok()?))
            })
            .collect();
        remover.remove();

        let above_standard: Vec<&(i32, PathBuf)> = descriptors
            .iter()
            .filter(|(number, _)| *number > 2)
            .collect();
        let holds_the_file = descriptors
            .iter()
            .any(|(_, target)| target.ends_with("held"));
        drop(held);
        fs::remove_dir_all(&scratch).unwrap();
        assert!(!holds_the_file, "descriptors: {descriptors:?}");
        assert!(above_standard.len() <= 2, "descriptors: {descriptors:?}");
    }

    #[test]
    fn remover_removes_the_directory_when_told() {
        let scratch = scratch_dir();
        let run_dir = scratch.join("run");
        fs::create_dir(&run_dir).unwrap();
        let remover = Remover::start(&run_dir, real_fork).unwrap();

        remover.remove();

        let exists = run_dir.exists();
        fs::remove_dir_all(&scratch).unwrap();
        assert!(!exists);
    }

    #[test]
    fn remover_removes_the_directory_once_the_last_holder_of_the_command_pipe_is_gone() {
        let scratch = scratch_dir();
        let run_dir = scratch.join("run");
        fs::create_dir(&run_dir).unwrap();
        fs::create_dir(run_dir.join("sub")).unwrap();
        fs::write(run_dir.join("sub").join("file"), "data").unwrap();
        let remover = Remover::start(&run_dir, real_fork).unwrap();
        // SAFETY: F_DUPFD_CLOEXEC on a descriptor this test owns; the copy is another holder of the write end.
        let holder =
            unsafe { libc::fcntl(remover.inherited_descriptor(), libc::F_DUPFD_CLOEXEC, 3) };
        assert!(holder >= 3);

        drop(remover);
        std::thread::sleep(std::time::Duration::from_millis(200));
        let kept_while_held = run_dir.exists();
        // SAFETY: closing the copy this test made.
        unsafe { libc::close(holder) };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while run_dir.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        let exists = run_dir.exists();
        fs::remove_dir_all(&scratch).unwrap();
        assert!(kept_while_held);
        assert!(!exists);
    }

    #[test]
    fn the_own_cgroup_directory_comes_from_the_version_2_line() {
        let contents = "12:cpu:/legacy\n0::/user.slice/user-1000.slice/session-3.scope\n";

        assert_eq!(
            own_cgroup_directory(contents),
            Some(PathBuf::from(
                "/sys/fs/cgroup/user.slice/user-1000.slice/session-3.scope"
            ))
        );
    }

    #[test]
    fn the_root_cgroup_and_unusable_lines_yield_no_directory() {
        assert_eq!(own_cgroup_directory("0::/\n"), None);
        assert_eq!(own_cgroup_directory("1:name=systemd:/a\n"), None);
        assert_eq!(own_cgroup_directory("0::/a/../../etc\n"), None);
        assert_eq!(own_cgroup_directory(""), None);
    }

    #[test]
    fn the_install_prefix_is_the_parent_of_the_bin_directory() {
        assert_eq!(
            install_prefix(Path::new("/opt/node/bin/node")),
            Path::new("/opt/node")
        );
        assert_eq!(
            install_prefix(Path::new("/opt/tools/node")),
            Path::new("/opt/tools")
        );
    }

    #[test]
    fn a_command_that_is_not_on_the_search_path_is_not_found() {
        let error = find_executable(
            OsStr::new("codemode-no-such-command"),
            Some(OsStr::new("/usr/bin:/bin")),
        )
        .unwrap_err();

        assert!(error.contains("was not found on PATH"), "error: {error}");
    }

    #[test]
    fn an_unusable_temporary_directory_falls_back_to_tmp() {
        assert_eq!(usable_tmpdir(None), Path::new("/tmp"));
        assert_eq!(
            usable_tmpdir(Some(OsStr::new("relative"))),
            Path::new("/tmp")
        );
        assert_eq!(
            usable_tmpdir(Some(OsStr::new("/var/tmp"))),
            Path::new("/var/tmp")
        );
    }
}
