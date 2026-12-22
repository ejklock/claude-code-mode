---
type: Architecture View
title: Codemode child lifecycle
description: The states the codemode child moves through on Linux, from spawn through confinement to Node or refusal.
owner: Evaldo Klock
kind: state
timestamp: 2026-12-21T15:42:38Z
---

# Codemode child lifecycle

## Purpose

What the codemode child goes through on Linux from the moment the bridge starts it until it ends: the launcher confines it step by step and runs Node only after every confinement step succeeded. Any failed step ends the run in `refused`, so codemode refuses the script instead of running it unconfined ([issue 0043](../issues/0043-a-script-that-escapes-the-quickjs-vm-lands-in-a-confined-process-with-no-network-and-no-access-to-the-owner-s-files.md)).

## Diagram

```mermaid
stateDiagram-v2
    [*] --> spawned
    spawned --> no_new_privs
    no_new_privs --> landlocked
    landlocked --> seccomped
    seccomped --> node_running
    node_running --> done
    spawned --> refused
    no_new_privs --> refused
    landlocked --> refused
    seccomped --> refused
    refused --> [*]
    done --> [*]
```

## States

- `spawned`: the launcher process exists and has applied no restriction yet.
- `no_new_privs`: `PR_SET_NO_NEW_PRIVS` is set, so neither the launcher nor Node can gain privileges.
- `landlocked`: the Landlock ruleset is enforced: reads under the read list only, writes under `CODEMODE_RUN_DIR` only.
- `seccomped`: the seccomp filter is loaded and every descriptor from 3 up is marked close-on-exec, except the write end of the cleanup helper's pipe, which the command keeps so that the helper removes the run directory when the command ends: only `AF_UNIX` stream sockets and stream socket pairs can be created, and every other socket or pair, every `connect()`, `io_uring_setup`, every call of the chmod, chown, utimes, setxattr and removexattr families and `file_setattr`, on any path, fail with `EPERM`; the child can still bind, listen and accept on the bridge socket.
- `node_running`: the launcher has exec'd Node with the child's entry script.
- `done`: the child exited.
- `refused`: a confinement step failed, or Landlock is not supported; Node never runs.

## How drift is caught

TLC checks the properties in `proofs/tla` against the module that `living-docs manage view architecture/codemode-child-lifecycle --export tla` generates in CI; a Rust test compares the launcher's state enum with the states above.
