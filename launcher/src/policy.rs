//! The decisions the launcher enforces, free of operating-system calls: which syscalls the seccomp filter refuses
//! and which paths the command may read.

use std::ffi::OsStr;
use std::fmt;
use std::path::{Component, Path, PathBuf};

/// How a condition compares the low 32 bits of a syscall argument with its value.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Comparison {
    /// The argument equals the value.
    Equals,
    /// The argument differs from the value.
    NotEquals,
}

/// A test on one syscall argument. The kernel reads the arguments of these syscalls as 32-bit integers, so only the
/// low 32 bits of the argument take part.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Condition {
    /// The index of the argument, from 0.
    pub argument: u8,
    /// How the argument is compared.
    pub comparison: Comparison,
    /// The value the argument is compared with.
    pub value: u32,
}

/// A rule that fails a syscall with [`DENIED_ERRNO`] when all its conditions hold.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DenyRule {
    /// The syscall number the rule applies to.
    pub syscall: i64,
    /// Every condition must hold for the rule to match; none means the rule always matches.
    pub conditions: &'static [Condition],
}

/// The error a refused syscall returns.
#[cfg(target_os = "linux")]
pub const DENIED_ERRNO: i32 = libc::EPERM;

/// The bit that marks a syscall number of the x32 ABI on x86-64, whose numbers would otherwise skip the rules.
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const X32_SYSCALL_BIT: i64 = 0x4000_0000;

// libc does not number these three calls. The kernel's syscall tables give each the same number on every target built
// here: `asm/unistd_64.h` and `asm/unistd_x32.h` (with the x32 bit) on x86-64, `asm-generic/unistd.h` on aarch64.
#[cfg(target_os = "linux")]
pub(crate) const SYS_SETXATTRAT: i64 = 463;
#[cfg(target_os = "linux")]
pub(crate) const SYS_REMOVEXATTRAT: i64 = 466;
#[cfg(target_os = "linux")]
pub(crate) const SYS_FILE_SETATTR: i64 = 469;

#[cfg(target_os = "linux")]
const AF_UNIX: u32 = libc::AF_UNIX as u32;

/// The values of the `socket()` type argument that mean a stream socket: the type alone, or with either or both of
/// the `SOCK_NONBLOCK` and `SOCK_CLOEXEC` flags the kernel accepts in that argument.
#[cfg(target_os = "linux")]
const STREAM_TYPES: [u32; 4] = {
    let stream = libc::SOCK_STREAM as u32;
    let nonblock = libc::SOCK_NONBLOCK as u32;
    let cloexec = libc::SOCK_CLOEXEC as u32;
    [
        stream,
        stream | nonblock,
        stream | cloexec,
        stream | nonblock | cloexec,
    ]
};

#[cfg(target_os = "linux")]
const fn differs(argument: u8, value: u32) -> Condition {
    Condition {
        argument,
        comparison: Comparison::NotEquals,
        value,
    }
}

/// `socket()` or `socketpair()` with a domain other than `AF_UNIX`.
#[cfg(target_os = "linux")]
const NOT_UNIX_DOMAIN: &[Condition] = &[differs(0, AF_UNIX)];

/// `socket()` or `socketpair()` with a type that is not a stream type.
#[cfg(target_os = "linux")]
const NOT_STREAM_TYPE: &[Condition] = &[
    differs(1, STREAM_TYPES[0]),
    differs(1, STREAM_TYPES[1]),
    differs(1, STREAM_TYPES[2]),
    differs(1, STREAM_TYPES[3]),
];

/// A rule that refuses a syscall whatever its arguments are.
#[cfg(target_os = "linux")]
const fn refused(syscall: i64) -> DenyRule {
    DenyRule {
        syscall,
        conditions: &[],
    }
}

/// Every rule of the seccomp filter. A syscall that no rule matches is allowed.
///
/// The command may create only `AF_UNIX` stream sockets, alone or as a pair, and never `connect()`: it binds, listens
/// and accepts on a socket in its run directory, and the caller connects to it. A datagram pair is refused because
/// `sendto()` on it reaches a path without `connect()`. `io_uring_setup` is refused because io_uring can open sockets
/// without `socket()`.
///
/// The chmod, chown, utimes, setxattr and removexattr families and `file_setattr` are refused for every path, the run
/// directory included: Landlock does not cover the mode, the owner, the times, the extended attributes or the inode
/// flags of a file, and seccomp cannot read a path or an attribute name. Setting an access ACL, itself an extended
/// attribute, changes a file's mode. Some targets number only part of each family.
#[cfg(target_os = "linux")]
pub const DENY_RULES: &[DenyRule] = &[
    DenyRule {
        syscall: libc::SYS_socket,
        conditions: NOT_UNIX_DOMAIN,
    },
    DenyRule {
        syscall: libc::SYS_socket,
        conditions: NOT_STREAM_TYPE,
    },
    DenyRule {
        syscall: libc::SYS_socketpair,
        conditions: NOT_UNIX_DOMAIN,
    },
    DenyRule {
        syscall: libc::SYS_socketpair,
        conditions: NOT_STREAM_TYPE,
    },
    DenyRule {
        syscall: libc::SYS_connect,
        conditions: &[],
    },
    DenyRule {
        syscall: libc::SYS_io_uring_setup,
        conditions: &[],
    },
    #[cfg(target_arch = "x86_64")]
    DenyRule {
        syscall: libc::SYS_socket | X32_SYSCALL_BIT,
        conditions: NOT_UNIX_DOMAIN,
    },
    #[cfg(target_arch = "x86_64")]
    DenyRule {
        syscall: libc::SYS_socket | X32_SYSCALL_BIT,
        conditions: NOT_STREAM_TYPE,
    },
    #[cfg(target_arch = "x86_64")]
    DenyRule {
        syscall: libc::SYS_socketpair | X32_SYSCALL_BIT,
        conditions: NOT_UNIX_DOMAIN,
    },
    #[cfg(target_arch = "x86_64")]
    DenyRule {
        syscall: libc::SYS_socketpair | X32_SYSCALL_BIT,
        conditions: NOT_STREAM_TYPE,
    },
    #[cfg(target_arch = "x86_64")]
    DenyRule {
        syscall: libc::SYS_connect | X32_SYSCALL_BIT,
        conditions: &[],
    },
    #[cfg(target_arch = "x86_64")]
    DenyRule {
        syscall: libc::SYS_io_uring_setup | X32_SYSCALL_BIT,
        conditions: &[],
    },
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_chmod),
    refused(libc::SYS_fchmod),
    refused(libc::SYS_fchmodat),
    refused(libc::SYS_fchmodat2),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_chown),
    refused(libc::SYS_fchown),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_lchown),
    refused(libc::SYS_fchownat),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_utime),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_utimes),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_futimesat),
    refused(libc::SYS_utimensat),
    refused(libc::SYS_setxattr),
    refused(libc::SYS_lsetxattr),
    refused(libc::SYS_fsetxattr),
    refused(SYS_SETXATTRAT),
    refused(libc::SYS_removexattr),
    refused(libc::SYS_lremovexattr),
    refused(libc::SYS_fremovexattr),
    refused(SYS_REMOVEXATTRAT),
    refused(SYS_FILE_SETATTR),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_chmod | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_fchmod | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_fchmodat | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_fchmodat2 | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_chown | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_fchown | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_lchown | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_fchownat | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_utime | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_utimes | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_futimesat | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_utimensat | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_setxattr | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_lsetxattr | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_fsetxattr | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(SYS_SETXATTRAT | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_removexattr | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_lremovexattr | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(libc::SYS_fremovexattr | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(SYS_REMOVEXATTRAT | X32_SYSCALL_BIT),
    #[cfg(target_arch = "x86_64")]
    refused(SYS_FILE_SETATTR | X32_SYSCALL_BIT),
];

/// Whether the seccomp filter lets a syscall through.
///
/// # Arguments
/// * `syscall` - The syscall number.
/// * `arguments` - The six syscall arguments.
///
/// # Returns
/// `false` when a rule of [`DENY_RULES`] matches the call.
#[cfg(target_os = "linux")]
pub fn allows_syscall(syscall: i64, arguments: [u64; 6]) -> bool {
    !DENY_RULES.iter().any(|rule| {
        rule.syscall == syscall
            && rule
                .conditions
                .iter()
                .all(|condition| holds(condition, arguments))
    })
}

#[cfg(target_os = "linux")]
fn holds(condition: &Condition, arguments: [u64; 6]) -> bool {
    let argument = arguments
        .get(usize::from(condition.argument))
        .map_or(0, |value| *value as u32);
    match condition.comparison {
        Comparison::Equals => argument == condition.value,
        Comparison::NotEquals => argument != condition.value,
    }
}

/// Why a read list was rejected.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ReadListError {
    /// The home directory is not an absolute, normalized path.
    HomeNotUsable(PathBuf),
    /// An entry is not an absolute path without `.` or `..` components.
    NotNormalized(PathBuf),
    /// An entry is the filesystem root.
    Root,
    /// An entry is the home directory or one of its ancestors.
    CoversHome(PathBuf),
    /// A system entry lies under the home directory.
    SystemPathUnderHome(PathBuf),
}

impl fmt::Display for ReadListError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ReadListError::HomeNotUsable(path) => {
                write!(
                    formatter,
                    "the home directory {} is not an absolute path",
                    path.display()
                )
            }
            ReadListError::NotNormalized(path) => {
                write!(
                    formatter,
                    "the read path {} is not an absolute path",
                    path.display()
                )
            }
            ReadListError::Root => write!(formatter, "the read list must not contain /"),
            ReadListError::CoversHome(path) => {
                write!(
                    formatter,
                    "the read path {} is the home directory or contains it",
                    path.display()
                )
            }
            ReadListError::SystemPathUnderHome(path) => {
                write!(
                    formatter,
                    "the system path {} lies under the home directory",
                    path.display()
                )
            }
        }
    }
}

/// The paths a read list is built from. Every path is canonical: symlinks already resolved.
pub struct ReadSources<'a> {
    /// The home directory of the owner.
    pub home: &'a Path,
    /// The install prefix of the command.
    pub prefix: &'a Path,
    /// The paths the caller asked for.
    pub requested: &'a [PathBuf],
    /// The system paths the command needs to start.
    pub system: &'a [PathBuf],
}

/// Build the list of paths the command may read.
///
/// # Arguments
/// * `sources` - The home directory and the paths to combine.
///
/// # Returns
/// The prefix, the requested paths and the system paths, without duplicates.
///
/// # Errors
/// [`ReadListError`] when an entry is `/`, the home directory or an ancestor of it, is not normalized, or when a
/// system path lies under the home directory.
pub fn build_read_list(sources: &ReadSources<'_>) -> Result<Vec<PathBuf>, ReadListError> {
    if !is_normalized(sources.home) {
        return Err(ReadListError::HomeNotUsable(sources.home.to_path_buf()));
    }
    let home = normal_components(sources.home);
    let mut list: Vec<PathBuf> = Vec::new();
    let given =
        std::iter::once(sources.prefix).chain(sources.requested.iter().map(PathBuf::as_path));
    for path in given {
        check_entry(&home, path)?;
        push_once(&mut list, path);
    }
    for path in sources.system {
        check_entry(&home, path)?;
        if lies_under(&home, &normal_components(path)) {
            return Err(ReadListError::SystemPathUnderHome(path.clone()));
        }
        push_once(&mut list, path);
    }
    Ok(list)
}

fn check_entry(home: &[&OsStr], path: &Path) -> Result<(), ReadListError> {
    if !is_normalized(path) {
        return Err(ReadListError::NotNormalized(path.to_path_buf()));
    }
    match entry_fault(home, &normal_components(path)) {
        Some(EntryFault::Root) => Err(ReadListError::Root),
        Some(EntryFault::CoversHome) => Err(ReadListError::CoversHome(path.to_path_buf())),
        None => Ok(()),
    }
}

/// The names in a normalized path, without the root.
fn normal_components(path: &Path) -> Vec<&OsStr> {
    path.components()
        .filter_map(|part| match part {
            Component::Normal(name) => Some(name),
            _ => None,
        })
        .collect()
}

/// What is wrong with a read entry, judged on the components below the root.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EntryFault {
    /// The entry has no components: it is the root.
    Root,
    /// The entry is the home directory or an ancestor of it.
    CoversHome,
}

/// Judge a read entry by its components alone.
///
/// # Arguments
/// * `home` - The components of the home directory below the root.
/// * `entry` - The components of the entry below the root.
///
/// # Returns
/// The fault of the entry, or `None` when it is neither the root nor the home directory nor an ancestor of it.
pub(crate) fn entry_fault<T: PartialEq>(home: &[T], entry: &[T]) -> Option<EntryFault> {
    if entry.is_empty() {
        Some(EntryFault::Root)
    } else if home.starts_with(entry) {
        Some(EntryFault::CoversHome)
    } else {
        None
    }
}

/// Whether a path is the home directory or lies below it, by components.
///
/// # Arguments
/// * `home` - The components of the home directory below the root.
/// * `path` - The components of the path below the root.
///
/// # Returns
/// `true` when `home` is `path` or an ancestor of it.
pub(crate) fn lies_under<T: PartialEq>(home: &[T], path: &[T]) -> bool {
    path.starts_with(home)
}

fn is_normalized(path: &Path) -> bool {
    path.is_absolute()
        && path
            .components()
            .all(|part| matches!(part, Component::RootDir | Component::Normal(_)))
}

fn push_once(list: &mut Vec<PathBuf>, path: &Path) {
    if !list.iter().any(|known| known == path) {
        list.push(path.to_path_buf());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(items: &[&str]) -> Vec<PathBuf> {
        items.iter().map(PathBuf::from).collect()
    }

    fn system() -> Vec<PathBuf> {
        paths(&[
            "/usr",
            "/lib",
            "/etc",
            "/dev/null",
            "/dev/urandom",
            "/proc/1234",
        ])
    }

    fn build(home: &str, prefix: &str, requested: &[&str]) -> Result<Vec<PathBuf>, ReadListError> {
        build_read_list(&ReadSources {
            home: Path::new(home),
            prefix: Path::new(prefix),
            requested: &paths(requested),
            system: &system(),
        })
    }

    #[cfg(target_os = "linux")]
    mod seccomp {
        use super::super::*;

        const AF_UNIX: u64 = libc::AF_UNIX as u64;
        const STREAM: u64 = libc::SOCK_STREAM as u64;
        const NONBLOCK: u64 = libc::SOCK_NONBLOCK as u64;
        const CLOEXEC: u64 = libc::SOCK_CLOEXEC as u64;

        fn socket(domain: u64, kind: u64) -> bool {
            allows_syscall(libc::SYS_socket, [domain, kind, 0, 0, 0, 0])
        }

        #[test]
        fn a_unix_stream_socket_is_allowed_with_or_without_the_nonblock_and_cloexec_flags() {
            assert!(socket(AF_UNIX, STREAM));
            assert!(socket(AF_UNIX, STREAM | NONBLOCK));
            assert!(socket(AF_UNIX, STREAM | CLOEXEC));
            assert!(socket(AF_UNIX, STREAM | CLOEXEC | NONBLOCK));
        }

        #[test]
        fn the_domain_is_read_as_a_32_bit_integer() {
            assert!(socket((1 << 32) | AF_UNIX, STREAM));
            assert!(socket(AF_UNIX, (1 << 32) | STREAM));
            assert!(!socket((1 << 32) | 2, STREAM));
        }

        #[test]
        fn a_unix_socket_of_any_other_type_is_refused() {
            let datagram = libc::SOCK_DGRAM as u64;
            let sequenced = libc::SOCK_SEQPACKET as u64;
            let raw = libc::SOCK_RAW as u64;
            for kind in [datagram, sequenced, raw, 0, 4, 10] {
                assert!(!socket(AF_UNIX, kind), "type {kind}");
                assert!(
                    !socket(AF_UNIX, kind | NONBLOCK | CLOEXEC),
                    "type {kind} with flags"
                );
            }
        }

        #[test]
        fn a_socket_of_any_other_domain_is_refused() {
            let inet = libc::AF_INET as u64;
            let inet6 = libc::AF_INET6 as u64;
            let netlink = libc::AF_NETLINK as u64;
            let packet = libc::AF_PACKET as u64;
            for domain in [inet, inet6, netlink, packet, 0, u64::from(u32::MAX)] {
                assert!(!socket(domain, STREAM), "domain {domain}");
                assert!(
                    !socket(domain, libc::SOCK_DGRAM as u64),
                    "domain {domain} datagram"
                );
            }
        }

        #[test]
        fn only_a_unix_stream_socket_is_allowed_among_all_small_domains_and_types() {
            let mut allowed = Vec::new();
            for domain in 0..=64u64 {
                for kind in 0..=16u64 {
                    if socket(domain, kind) {
                        allowed.push((domain, kind));
                    }
                }
            }

            assert_eq!(allowed, [(AF_UNIX, STREAM)]);
        }

        #[test]
        fn connect_and_io_uring_setup_are_refused_whatever_their_arguments() {
            for arguments in [[0; 6], [3, 0xdead_beef, 16, 0, 0, 0], [u64::MAX; 6]] {
                assert!(!allows_syscall(libc::SYS_connect, arguments));
                assert!(!allows_syscall(libc::SYS_io_uring_setup, arguments));
            }
        }

        #[cfg(target_arch = "x86_64")]
        #[test]
        fn the_x32_numbers_of_the_refused_syscalls_are_refused() {
            let x32 = 0x4000_0000;
            assert!(!allows_syscall(
                libc::SYS_socket | x32,
                [2, STREAM, 0, 0, 0, 0]
            ));
            assert!(!allows_syscall(
                libc::SYS_socket | x32,
                [AF_UNIX, libc::SOCK_DGRAM as u64, 0, 0, 0, 0]
            ));
            assert!(!allows_syscall(libc::SYS_connect | x32, [0; 6]));
            assert!(!allows_syscall(libc::SYS_io_uring_setup | x32, [0; 6]));
        }

        #[test]
        fn the_syscalls_a_server_and_a_script_runtime_need_are_allowed() {
            for syscall in [
                libc::SYS_read,
                libc::SYS_write,
                libc::SYS_bind,
                libc::SYS_listen,
                libc::SYS_accept4,
                libc::SYS_socketpair,
                libc::SYS_getsockname,
                libc::SYS_sendmsg,
                libc::SYS_recvmsg,
                libc::SYS_openat,
            ] {
                assert!(
                    allows_syscall(syscall, [AF_UNIX, STREAM, 0, 0, 0, 0]),
                    "syscall {syscall}"
                );
            }
        }

        fn socketpair(domain: u64, kind: u64) -> bool {
            allows_syscall(libc::SYS_socketpair, [domain, kind, 0, 0, 0, 0])
        }

        #[test]
        fn a_unix_stream_socket_pair_is_allowed_with_or_without_the_nonblock_and_cloexec_flags() {
            assert!(socketpair(AF_UNIX, STREAM));
            assert!(socketpair(AF_UNIX, STREAM | NONBLOCK));
            assert!(socketpair(AF_UNIX, STREAM | CLOEXEC));
            assert!(socketpair((1 << 32) | AF_UNIX, STREAM));
        }

        #[test]
        fn a_socket_pair_of_any_other_type_or_domain_is_refused() {
            let datagram = libc::SOCK_DGRAM as u64;
            let sequenced = libc::SOCK_SEQPACKET as u64;
            assert!(!socketpair(AF_UNIX, datagram));
            assert!(!socketpair(AF_UNIX, sequenced));
            assert!(!socketpair(AF_UNIX, datagram | NONBLOCK | CLOEXEC));
            assert!(!socketpair(libc::AF_INET as u64, STREAM));
            assert!(!socketpair((1 << 32) | 2, STREAM));
        }

        #[test]
        fn a_socket_pair_follows_the_same_rule_as_a_socket_for_every_small_domain_and_type() {
            for domain in 0..=64u64 {
                for kind in 0..=16u64 {
                    assert_eq!(
                        socketpair(domain, kind),
                        socket(domain, kind),
                        "domain {domain} type {kind}"
                    );
                }
            }
        }

        #[cfg(target_arch = "x86_64")]
        #[test]
        fn the_x32_number_of_socketpair_is_refused_for_a_datagram_type() {
            let x32 = 0x4000_0000;
            let datagram = libc::SOCK_DGRAM as u64;
            assert!(!allows_syscall(
                libc::SYS_socketpair | x32,
                [AF_UNIX, datagram, 0, 0, 0, 0]
            ));
            assert!(allows_syscall(
                libc::SYS_socketpair | x32,
                [AF_UNIX, STREAM, 0, 0, 0, 0]
            ));
        }

        #[test]
        fn every_rule_names_an_argument_a_syscall_has_and_uses_the_denied_errno() {
            assert_eq!(DENIED_ERRNO, libc::EPERM);
            for rule in DENY_RULES {
                for condition in rule.conditions {
                    assert!(condition.argument < 6, "argument {}", condition.argument);
                }
            }
        }
    }

    #[test]
    fn a_read_list_with_the_prefix_the_plugin_and_the_system_paths_is_accepted() {
        let list = build(
            "/home/owner",
            "/home/owner/.nvm/versions/node/v26",
            &["/home/owner/plugins/codemode"],
        )
        .unwrap();

        assert_eq!(list[0], Path::new("/home/owner/.nvm/versions/node/v26"));
        assert_eq!(list[1], Path::new("/home/owner/plugins/codemode"));
        for path in system() {
            assert!(list.contains(&path), "missing {}", path.display());
        }
    }

    #[test]
    fn a_path_under_home_is_accepted_when_it_was_given_as_the_prefix_or_requested() {
        assert!(build("/home/owner", "/home/owner/node", &[]).is_ok());
        assert!(build("/home/owner", "/usr", &["/home/owner/plugin"]).is_ok());
    }

    #[test]
    fn a_system_path_under_home_is_refused() {
        let result = build_read_list(&ReadSources {
            home: Path::new("/srv/home"),
            prefix: Path::new("/usr"),
            requested: &[],
            system: &paths(&["/srv/home/etc"]),
        });

        assert_eq!(
            result,
            Err(ReadListError::SystemPathUnderHome(PathBuf::from(
                "/srv/home/etc"
            )))
        );
    }

    #[test]
    fn the_filesystem_root_is_refused_wherever_it_comes_from() {
        assert_eq!(build("/home/owner", "/", &[]), Err(ReadListError::Root));
        assert_eq!(
            build("/home/owner", "/usr", &["/"]),
            Err(ReadListError::Root)
        );
    }

    #[test]
    fn the_root_or_an_ancestor_of_the_home_in_the_system_paths_is_refused() {
        let with_system = |system: &str| {
            build_read_list(&ReadSources {
                home: Path::new("/home/owner"),
                prefix: Path::new("/usr"),
                requested: &[],
                system: &paths(&[system]),
            })
        };

        assert_eq!(with_system("/"), Err(ReadListError::Root));
        assert_eq!(
            with_system("/home"),
            Err(ReadListError::CoversHome(PathBuf::from("/home")))
        );
    }

    #[test]
    fn the_home_directory_itself_is_refused() {
        assert_eq!(
            build("/home/owner", "/usr", &["/home/owner"]),
            Err(ReadListError::CoversHome(PathBuf::from("/home/owner")))
        );
        assert_eq!(
            build("/home/owner", "/home/owner", &[]),
            Err(ReadListError::CoversHome(PathBuf::from("/home/owner")))
        );
    }

    #[test]
    fn an_ancestor_of_the_home_directory_is_refused() {
        assert_eq!(
            build("/home/owner", "/usr", &["/home"]),
            Err(ReadListError::CoversHome(PathBuf::from("/home")))
        );
    }

    #[test]
    fn a_sibling_whose_name_starts_like_the_home_directory_is_accepted() {
        assert!(build("/home/owner", "/usr", &["/home/owner2/plugin"]).is_ok());
    }

    #[test]
    fn a_relative_path_is_refused() {
        assert_eq!(
            build("/home/owner", "/usr", &["plugins/codemode"]),
            Err(ReadListError::NotNormalized(PathBuf::from(
                "plugins/codemode"
            )))
        );
    }

    #[test]
    fn a_path_with_parent_components_is_refused() {
        assert_eq!(
            build("/home/owner", "/usr", &["/opt/plugin/../.."]),
            Err(ReadListError::NotNormalized(PathBuf::from(
                "/opt/plugin/../.."
            )))
        );
    }

    #[test]
    fn a_home_directory_that_is_not_absolute_is_refused() {
        assert_eq!(
            build("owner", "/usr", &[]),
            Err(ReadListError::HomeNotUsable(PathBuf::from("owner")))
        );
    }

    #[test]
    fn a_path_given_twice_appears_once() {
        let list = build(
            "/home/owner",
            "/usr",
            &["/opt/plugin", "/opt/plugin", "/usr"],
        )
        .unwrap();

        let plugins = list
            .iter()
            .filter(|path| path.as_path() == Path::new("/opt/plugin"))
            .count();
        let usr = list
            .iter()
            .filter(|path| path.as_path() == Path::new("/usr"))
            .count();
        assert_eq!((plugins, usr), (1, 1));
    }

    #[test]
    fn no_accepted_list_covers_the_home_directory() {
        let candidates = [
            "/usr",
            "/home",
            "/",
            "/home/owner",
            "/home/owner/a",
            "/opt",
            "/homes",
            "/home/owner2",
        ];
        for requested in candidates {
            if let Ok(list) = build("/home/owner", "/usr", &[requested]) {
                for path in list {
                    assert!(
                        !Path::new("/home/owner").starts_with(&path),
                        "{} covers home",
                        path.display()
                    );
                }
            }
        }
    }

    #[test]
    fn an_entry_with_no_components_is_the_root() {
        assert_eq!(entry_fault(&["home", "owner"], &[]), Some(EntryFault::Root));
        assert_eq!(entry_fault::<&str>(&[], &[]), Some(EntryFault::Root));
    }

    #[test]
    fn an_entry_that_is_the_home_or_an_ancestor_of_it_covers_the_home() {
        let home = ["home", "owner", "work"];

        assert_eq!(entry_fault(&home, &home), Some(EntryFault::CoversHome));
        assert_eq!(
            entry_fault(&home, &["home", "owner"]),
            Some(EntryFault::CoversHome)
        );
        assert_eq!(entry_fault(&home, &["home"]), Some(EntryFault::CoversHome));
    }

    #[test]
    fn an_entry_below_the_home_or_beside_it_is_not_at_fault() {
        let home = ["home", "owner"];

        assert_eq!(entry_fault(&home, &["home", "owner", "work"]), None);
        assert_eq!(entry_fault(&home, &["home", "other"]), None);
        assert_eq!(entry_fault(&home, &["usr"]), None);
        assert_eq!(entry_fault(&[], &["usr"]), None);
    }

    #[test]
    fn a_path_lies_under_the_home_when_the_home_is_its_ancestor_or_itself() {
        let home = ["home", "owner"];

        assert!(lies_under(&home, &["home", "owner"]));
        assert!(lies_under(&home, &["home", "owner", "work"]));
        assert!(!lies_under(&home, &["home"]));
        assert!(!lies_under(&home, &["home", "other", "work"]));
    }
}
