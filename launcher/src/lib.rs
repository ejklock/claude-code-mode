//! Confines a command with Landlock and seccomp, and refuses to run it when a confinement step cannot be applied.

pub mod lifecycle;
pub mod policy;
pub mod system;

#[cfg(all(kani, target_os = "linux"))]
mod proofs;
