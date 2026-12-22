//! Drives the built launcher as the bridge will: a real process confined around Node, probed from inside.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::linux::net::SocketAddrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{SocketAddr, UnixDatagram, UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

const REFUSED_PREFIX: &str = "codemode-launcher: refused: ";
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);

static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

/// A fresh directory that is removed when it goes out of scope.
struct Scratch {
    path: PathBuf,
}

impl Scratch {
    fn new() -> Scratch {
        let id = NEXT_DIR.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!("launcher-test-{}-{id}", std::process::id()));
        fs::create_dir_all(&path).expect("create scratch dir");
        let path = fs::canonicalize(&path).expect("canonicalize scratch dir");
        Scratch { path }
    }

    fn child(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct Outcome {
    code: Option<i32>,
    stdout: String,
    stderr: String,
}

impl Outcome {
    fn lines(&self) -> Vec<&str> {
        self.stdout.lines().collect()
    }
}

/// What the launcher is given besides its arguments, HOME and TMPDIR.
#[derive(Default)]
struct Extras {
    /// Bytes written to the launcher's stdin.
    stdin: Vec<u8>,
    /// Environment variables set for the launcher.
    env: Vec<(&'static str, String)>,
    /// A file the launcher inherits as each of the `INHERITED_DESCRIPTORS`.
    inherited_file: Option<PathBuf>,
    /// Start the launcher as the leader of its own process group.
    own_process_group: bool,
}

/// The descriptor numbers the inherited file is opened as: the low ones the launcher would otherwise hand to its own
/// files, and one far above them.
const INHERITED_DESCRIPTORS: [libc::c_int; 6] = [3, 7, 8, 9, 10, 40];

/// Those of them the caller marks close-on-exec; the rest reach the launcher without the flag.
const CLOSE_ON_EXEC_DESCRIPTORS: [libc::c_int; 2] = [7, 9];

/// The lowest number of the copy the inherited descriptors are made from, above every one of them.
const COPY_SOURCE_FLOOR: libc::c_int = 100;

/// Has the command about to start inherit the file at `path` as each of the `INHERITED_DESCRIPTORS`.
fn hand_down(command: &mut Command, path: &Path) {
    let file = fs::File::open(path).expect("open the descriptor file");
    // SAFETY: F_DUPFD on a descriptor this process owns; the copy sits above the standard descriptors.
    let high = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD, COPY_SOURCE_FLOOR) };
    assert!(high >= COPY_SOURCE_FLOOR, "duplicate the descriptor");
    // SAFETY: the closure only calls dup2 and fcntl, which are async-signal-safe.
    unsafe { command.pre_exec(move || place_inherited(high)) };
}

/// Places `source` on each inherited descriptor number and marks those the caller holds close-on-exec.
fn place_inherited(source: libc::c_int) -> std::io::Result<()> {
    for descriptor in INHERITED_DESCRIPTORS {
        // SAFETY: dup2 takes integers only.
        succeeded(unsafe { libc::dup2(source, descriptor) })?;
    }
    for descriptor in CLOSE_ON_EXEC_DESCRIPTORS {
        // SAFETY: F_SETFD takes an integer flag only.
        succeeded(unsafe { libc::fcntl(descriptor, libc::F_SETFD, libc::FD_CLOEXEC) })?;
    }
    Ok(())
}

/// The last system error when a system call returned a negative result.
fn succeeded(result: libc::c_int) -> std::io::Result<()> {
    if result < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Starts the launcher with piped output and the given extras.
fn spawn_launcher(args: &[&str], home: &Path, tmpdir: &Path, extras: &Extras) -> Child {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemode-launcher"));
    command
        .args(args)
        .env("HOME", home)
        .env("TMPDIR", tmpdir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (name, value) in &extras.env {
        command.env(name, value);
    }
    if extras.own_process_group {
        command.process_group(0);
    }
    if let Some(path) = &extras.inherited_file {
        hand_down(&mut command, path);
    }
    let mut child = command.spawn().expect("start the launcher");
    let mut stdin = child.stdin.take().expect("stdin pipe");
    let _ = stdin.write_all(&extras.stdin);
    child
}

/// Runs the launcher with the given arguments, HOME and TMPDIR, and waits for it with a time limit.
fn run_launcher(args: &[&str], home: &Path, tmpdir: &Path) -> Outcome {
    run_launcher_with(args, home, tmpdir, &Extras::default())
}

fn run_launcher_with(args: &[&str], home: &Path, tmpdir: &Path, extras: &Extras) -> Outcome {
    finish(spawn_launcher(args, home, tmpdir, extras))
}

/// Waits for a started launcher with a time limit and collects its output.
fn finish(mut child: Child) -> Outcome {
    let mut stdout = child.stdout.take().expect("stdout pipe");
    let mut stderr = child.stderr.take().expect("stderr pipe");
    let out_reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let err_reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stderr.read_to_string(&mut text);
        text
    });
    let deadline = std::time::Instant::now() + PROBE_TIMEOUT;
    let status = loop {
        if let Some(status) = child.try_wait().expect("poll the launcher") {
            break status;
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            panic!("the launcher did not finish within {PROBE_TIMEOUT:?}");
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    Outcome {
        code: status.code(),
        stdout: out_reader.join().expect("stdout reader"),
        stderr: err_reader.join().expect("stderr reader"),
    }
}

/// Runs a Node script confined by the launcher; `script_args` become `process.argv[1..]`.
fn confined_node(
    reads: &[&Path],
    script: &str,
    script_args: &[&str],
    home: &Path,
    tmpdir: &Path,
) -> Outcome {
    finish(spawn_node(
        reads,
        script,
        script_args,
        home,
        tmpdir,
        &Extras::default(),
    ))
}

/// Starts a confined Node script and returns without waiting for it.
fn spawn_node(
    reads: &[&Path],
    script: &str,
    script_args: &[&str],
    home: &Path,
    tmpdir: &Path,
    extras: &Extras,
) -> Child {
    let prelude = "const fs = require('node:fs');\n\
        const out = (value) => process.stdout.write(String(value) + '\\n');\n\
        const attempt = (run) => { try { const value = run(); return value === undefined ? 'ok' : 'ok:' + value; } catch (error) { return error.code; } };\n";
    let source = format!("{prelude}{script}");
    let mut args: Vec<&str> = Vec::new();
    let read_strings: Vec<String> = reads
        .iter()
        .map(|path| path.display().to_string())
        .collect();
    for read in &read_strings {
        args.push("--read");
        args.push(read);
    }
    args.extend(["--", "node", "-e", &source]);
    args.extend(script_args);
    spawn_launcher(&args, home, tmpdir, extras)
}

/// The home directory and temporary directory every confined test starts from.
struct Setup {
    _scratch: Scratch,
    home: PathBuf,
    tmpdir: PathBuf,
}

impl Setup {
    fn new() -> Setup {
        let scratch = Scratch::new();
        let home = scratch.child("home");
        let tmpdir = scratch.child("tmp");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&tmpdir).unwrap();
        Setup {
            _scratch: scratch,
            home,
            tmpdir,
        }
    }

    fn outside(&self, name: &str) -> PathBuf {
        self._scratch.child(name)
    }
}

/// Reads the first line the child prints, failing the test when it takes too long.
fn first_line(child: &mut Child) -> String {
    let stdout = child.stdout.take().expect("stdout pipe");
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout).read_line(&mut line);
        let _ = sender.send(line);
    });
    match receiver.recv_timeout(PROBE_TIMEOUT) {
        Ok(line) => line.trim_end().to_string(),
        Err(_) => {
            let _ = child.kill();
            panic!("the child printed nothing within {PROBE_TIMEOUT:?}");
        }
    }
}

fn path_str(path: &Path) -> &str {
    path.to_str().expect("utf-8 path")
}

#[test]
fn files_outside_the_read_list_are_denied() {
    let scratch = Scratch::new();
    let outside = scratch.child("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("note.txt"), "private").unwrap();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[],
        "out(attempt(() => fs.readFileSync(process.argv[1], 'utf8')));",
        &[path_str(&outside.join("note.txt"))],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EACCES"]);
}

#[test]
fn files_in_the_owner_ssh_directory_are_denied() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(home.join(".ssh")).unwrap();
    fs::write(home.join(".ssh/known_hosts"), "host key").unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[],
        "out(attempt(() => fs.readFileSync(process.argv[1] + '/.ssh/known_hosts', 'utf8')));",
        &[path_str(&home)],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EACCES"]);
}

#[test]
fn files_under_a_read_path_are_readable() {
    let scratch = Scratch::new();
    let plugin = scratch.child("plugin");
    fs::create_dir_all(&plugin).unwrap();
    fs::write(plugin.join("entry.txt"), "plugin content").unwrap();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[&plugin],
        "out(attempt(() => fs.readFileSync(process.argv[1] + '/entry.txt', 'utf8')));",
        &[path_str(&plugin)],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["ok:plugin content"]);
}

#[test]
fn files_under_a_read_path_cannot_be_written() {
    let scratch = Scratch::new();
    let plugin = scratch.child("plugin");
    fs::create_dir_all(&plugin).unwrap();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[&plugin],
        "out(attempt(() => fs.writeFileSync(process.argv[1] + '/planted.txt', 'x')));",
        &[path_str(&plugin)],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EACCES"]);
    assert!(!plugin.join("planted.txt").exists());
}

#[test]
fn files_in_the_run_directory_can_be_written_and_read_back() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[],
        "const file = process.env.CODEMODE_RUN_DIR + '/result.txt';\n\
         out(attempt(() => fs.writeFileSync(file, 'data')));\n\
         out(attempt(() => fs.readFileSync(file, 'utf8')));",
        &[],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["ok", "ok:data"]);
}

#[test]
fn files_in_a_sibling_of_the_run_directory_cannot_be_written() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    let sibling = tmpdir.join("sibling");
    fs::create_dir_all(&sibling).unwrap();

    let run = confined_node(
        &[],
        "out(attempt(() => fs.writeFileSync(process.argv[1] + '/planted.txt', 'x')));",
        &[path_str(&sibling)],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EACCES"]);
    assert!(!sibling.join("planted.txt").exists());
}

#[test]
fn files_reached_through_a_symlink_planted_in_the_run_directory_stay_denied() {
    let setup = Setup::new();
    let outside = setup.outside("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("note.txt"), "private").unwrap();
    let (mut child, mut reader, run_dir) = spawn_waiting_node(
        &setup,
        "out(attempt(() => fs.readFileSync(dir + '/link/note.txt', 'utf8')));",
        &Extras::default(),
    );

    std::os::unix::fs::symlink(&outside, run_dir.join("link")).unwrap();
    fs::write(run_dir.join("go"), "").unwrap();
    let mut answer = String::new();
    reader.read_line(&mut answer).expect("read the answer");
    let status = child.wait().expect("wait for the launcher");

    assert_eq!(status.code(), Some(0));
    assert_eq!(answer.trim_end(), "EACCES");
}

#[test]
fn sockets_over_tcp_ipv4_are_refused_with_eperm() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[],
        "const socket = require('node:net').connect({ host: '127.0.0.1', port: 9 });\n\
         socket.on('error', (error) => out(error.code));\n\
         socket.on('connect', () => out('connected'));",
        &[],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EPERM"]);
}

#[test]
fn sockets_over_tcp_ipv6_are_refused_with_eperm() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[],
        "const socket = require('node:net').connect({ host: '::1', port: 9 });\n\
         socket.on('error', (error) => out(error.code));\n\
         socket.on('connect', () => out('connected'));",
        &[],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EPERM"]);
}

#[test]
fn sockets_over_udp_are_refused_with_eperm() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[],
        "const socket = require('node:dgram').createSocket('udp4');\n\
         socket.on('error', (error) => { out(error.code); socket.close(); });\n\
         socket.on('listening', () => { out('bound'); socket.close(); });\n\
         socket.bind(0, '127.0.0.1');",
        &[],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EPERM"]);
}

#[test]
fn sockets_served_in_the_run_directory_can_be_reached_from_outside() {
    let setup = Setup::new();
    let mut child = spawn_node(
        &[],
        "const net = require('node:net');\n\
         const path = process.env.CODEMODE_RUN_DIR + '/answer.sock';\n\
         const server = net.createServer((peer) => { peer.end('hello'); server.close(); });\n\
         server.on('error', (error) => out('server:' + error.code));\n\
         server.listen(path, () => out(path));",
        &[],
        &setup.home,
        &setup.tmpdir,
        &Extras::default(),
    );

    let path = first_line(&mut child);
    let mut reply = String::new();
    let connected =
        UnixStream::connect(&path).and_then(|mut stream| stream.read_to_string(&mut reply));
    let status = child.wait().expect("wait for the child");

    assert!(connected.is_ok(), "connect to {path}: {connected:?}");
    assert_eq!(reply, "hello");
    assert_eq!(status.code(), Some(0));
}

#[test]
fn sockets_connecting_to_a_pathname_socket_outside_the_read_list_are_refused_with_eperm() {
    let setup = Setup::new();
    let served = setup.outside("served.sock");
    let listener = UnixListener::bind(&served).unwrap();
    listener.set_nonblocking(true).unwrap();

    let run = confined_node(
        &[],
        "const socket = require('node:net').connect(process.argv[1]);\n\
         socket.on('error', (error) => out(error.code));\n\
         socket.on('connect', () => { out('connected'); socket.destroy(); });",
        &[path_str(&served)],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EPERM"]);
    let accepted = listener.accept();
    assert_eq!(
        accepted.err().map(|error| error.kind()),
        Some(std::io::ErrorKind::WouldBlock),
        "the server saw a connection"
    );
}

#[test]
fn sockets_connecting_to_an_abstract_socket_are_refused_with_eperm() {
    let setup = Setup::new();
    let name = format!("launcher-test-{}", std::process::id());
    let address = SocketAddr::from_abstract_name(name.as_bytes()).unwrap();
    let listener = UnixListener::bind_addr(&address).unwrap();
    listener.set_nonblocking(true).unwrap();

    let run = confined_node(
        &[],
        "const socket = require('node:net').connect(String.fromCharCode(0) + process.argv[1]);\n\
         socket.on('error', (error) => out(error.code));\n\
         socket.on('connect', () => { out('connected'); socket.destroy(); });",
        &[&name],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EPERM"]);
    assert_eq!(
        listener.accept().err().map(|error| error.kind()),
        Some(std::io::ErrorKind::WouldBlock),
        "the server saw a connection"
    );
}

#[test]
fn sockets_of_a_unix_datagram_or_seqpacket_pair_are_refused_with_eperm() {
    let setup = Setup::new();
    let source = "import socket, errno\n\
        for kind in (socket.SOCK_DGRAM, socket.SOCK_SEQPACKET):\n\
        \x20   try:\n\
        \x20       socket.socketpair(socket.AF_UNIX, kind)\n\
        \x20       print('created')\n\
        \x20   except OSError as error:\n\
        \x20       print(errno.errorcode[error.errno])\n";

    let run = run_launcher(&["--", "python3", "-c", source], &setup.home, &setup.tmpdir);

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EPERM", "EPERM"]);
}

#[test]
fn sockets_cannot_send_a_datagram_to_a_server_outside_the_read_list() {
    let setup = Setup::new();
    let served = setup.outside("datagram.sock");
    let server = UnixDatagram::bind(&served).unwrap();
    server.set_nonblocking(true).unwrap();
    let source = "import socket, sys\n\
        try:\n\
        \x20   pair = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)\n\
        \x20   pair[0].sendto(b'leak', sys.argv[1])\n\
        \x20   print('sent')\n\
        except OSError as error:\n\
        \x20   print('blocked')\n";

    let run = run_launcher(
        &["--", "python3", "-c", source, path_str(&served)],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["blocked"]);
    let mut buffer = [0u8; 16];
    assert_eq!(
        server.recv(&mut buffer).err().map(|error| error.kind()),
        Some(std::io::ErrorKind::WouldBlock),
        "the server received a datagram"
    );
}

#[test]
fn sockets_of_a_unix_stream_pair_work() {
    let setup = Setup::new();
    let source = "import socket\n\
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)\n\
        left.sendall(b'ping')\n\
        print(right.recv(4).decode())\n";

    let run = run_launcher(&["--", "python3", "-c", source], &setup.home, &setup.tmpdir);

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["ping"]);
}

#[test]
fn sockets_allow_node_to_spawn_a_child_with_pipes_and_ipc_and_to_start_a_worker() {
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "const { spawn, execFileSync } = require('node:child_process');\n\
         const { Worker } = require('node:worker_threads');\n\
         out(execFileSync(process.execPath, ['-e', 'process.stdout.write(\"sync\")']).toString());\n\
         const child = spawn(process.execPath, ['-e', 'process.send(\"over ipc\"); process.stdout.write(\"piped\")'], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });\n\
         let piped = '';\n\
         child.stdout.on('data', (chunk) => { piped += chunk; });\n\
         child.on('message', (message) => out(message));\n\
         child.on('close', (code) => {\n\
           out(piped + ':' + code);\n\
           const worker = new Worker('require(\"node:worker_threads\").parentPort.postMessage(\"from worker\")', { eval: true });\n\
           worker.on('message', (message) => out(message));\n\
           worker.on('error', (error) => out('worker:' + error.code));\n\
         });",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["sync", "over ipc", "piped:0", "from worker"]);
}

#[test]
fn sockets_of_the_unix_datagram_type_are_refused_with_eperm() {
    let setup = Setup::new();
    let source = "import socket, errno\n\
        for kind in (socket.SOCK_DGRAM, socket.SOCK_SEQPACKET):\n\
        \x20   try:\n\
        \x20       socket.socket(socket.AF_UNIX, kind)\n\
        \x20       print('created')\n\
        \x20   except OSError as error:\n\
        \x20       print(errno.errorcode[error.errno])\n";

    let run = run_launcher(&["--", "python3", "-c", source], &setup.home, &setup.tmpdir);

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EPERM", "EPERM"]);
}

#[test]
fn sockets_of_the_unix_family_cannot_be_bound_outside_the_run_directory() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    let sibling = tmpdir.join("sibling");
    fs::create_dir_all(&sibling).unwrap();

    let run = confined_node(
        &[],
        "const server = require('node:net').createServer();\n\
         server.on('error', (error) => out(error.code));\n\
         server.listen(process.argv[1] + '/answer.sock', () => { out('bound'); server.close(); });",
        &[path_str(&sibling)],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EACCES"]);
    assert!(!sibling.join("answer.sock").exists());
}

#[test]
fn environment_the_root_cgroup_cannot_be_read() {
    if !Path::new("/sys/fs/cgroup/cgroup.procs").exists() {
        eprintln!("skipped: this host has no cgroup version 2 root");
        return;
    }
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "out(attempt(() => fs.readFileSync('/sys/fs/cgroup/cgroup.procs', 'utf8').length));",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EACCES"]);
}

#[test]
fn environment_the_own_cgroup_limit_is_readable_or_absent_never_denied() {
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "const own = fs.readFileSync('/proc/self/cgroup', 'utf8').split('\\n').find((line) => line.startsWith('0::'));\n\
         const directory = '/sys/fs/cgroup' + own.slice(3);\n\
         out(attempt(() => fs.readFileSync(directory + '/memory.max', 'utf8').length > 0));",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    let answer = run.lines().first().copied().unwrap_or_default().to_string();
    assert!(
        answer == "ok:true" || answer == "ENOENT",
        "answer: {answer}"
    );
}

const OWN_CGROUP_DIRECTORY: &str = "const own = fs.readFileSync('/proc/self/cgroup', 'utf8').split('\\n').find((line) => line.startsWith('0::'));\n\
    const directory = '/sys/fs/cgroup' + own.slice(3);\n";

#[test]
fn environment_the_own_cgroup_directory_can_be_neither_listed_nor_read_for_its_processes() {
    let setup = Setup::new();

    let run = confined_node(
        &[],
        &format!(
            "{OWN_CGROUP_DIRECTORY}\
             out(attempt(() => fs.readFileSync(directory + '/cgroup.procs', 'utf8').length));\n\
             out(attempt(() => fs.readdirSync(directory).length));"
        ),
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EACCES", "EACCES"]);
}

#[test]
fn environment_node_still_sizes_itself_from_its_own_cgroup() {
    let setup = Setup::new();
    let probe = "const os = require('node:os');\n\
        process.stdout.write(`${os.availableParallelism()} ${process.constrainedMemory()}\\n`);";
    let unconfined = Command::new("node")
        .args(["-e", probe])
        .output()
        .expect("run node without the launcher");
    let expected = String::from_utf8(unconfined.stdout).unwrap();

    let run = run_launcher(&["--", "node", "-e", probe], &setup.home, &setup.tmpdir);

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.stdout, expected);
}

#[test]
fn environment_variables_that_reach_the_owner_services_are_removed() {
    let setup = Setup::new();
    let extras = Extras {
        env: vec![
            ("SSH_AUTH_SOCK", "/run/user/1000/ssh-agent.sock".to_string()),
            (
                "DBUS_SESSION_BUS_ADDRESS",
                "unix:path=/run/user/1000/bus".to_string(),
            ),
            ("CODEMODE_TEST_PASSTHROUGH", "kept".to_string()),
        ],
        ..Extras::default()
    };

    let child = spawn_node(
        &[],
        "out(process.env.SSH_AUTH_SOCK);\n\
         out(process.env.DBUS_SESSION_BUS_ADDRESS);\n\
         out(process.env.CODEMODE_TEST_PASSTHROUGH);\n\
         out(typeof process.env.PATH);",
        &[],
        &setup.home,
        &setup.tmpdir,
        &extras,
    );
    let run = finish(child);

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["undefined", "undefined", "kept", "string"]);
}

/// The Landlock ABI version the running kernel offers, or 0 when it offers none.
fn landlock_abi() -> i64 {
    const SYS_LANDLOCK_CREATE_RULESET: libc::c_long = 444;
    const CREATE_RULESET_VERSION: libc::c_ulong = 1;
    // SAFETY: with the version flag the call takes a null attribute and size 0, and only returns the version.
    let version = unsafe {
        libc::syscall(
            SYS_LANDLOCK_CREATE_RULESET,
            std::ptr::null::<libc::c_void>(),
            0 as libc::size_t,
            CREATE_RULESET_VERSION,
        )
    };
    version.max(0)
}

#[test]
fn signals_to_a_process_outside_are_refused_when_the_kernel_scopes_signals() {
    let setup = Setup::new();
    let mut outside = Command::new("sleep")
        .arg("60")
        .spawn()
        .expect("start the target");
    let abi = landlock_abi();

    let run = confined_node(
        &[],
        "out(attempt(() => process.kill(Number(process.argv[1]), 'SIGTERM')));",
        &[&outside.id().to_string()],
        &setup.home,
        &setup.tmpdir,
    );
    std::thread::sleep(Duration::from_millis(100));
    let still_running = outside.try_wait().expect("poll the target").is_none();
    let _ = outside.kill();
    let _ = outside.wait();

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    if abi >= 6 {
        assert_eq!(
            run.lines(),
            ["EPERM"],
            "branch: Landlock ABI {abi} scopes signals"
        );
        assert!(still_running, "the signal reached the process outside");
    } else {
        assert_eq!(
            run.lines(),
            ["ok:true"],
            "branch: Landlock ABI {abi} has no signal scope"
        );
        assert!(!still_running, "the signal was delivered below ABI 6");
    }
}

#[test]
fn signals_to_the_confined_process_itself_work() {
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "process.on('SIGUSR2', () => out('handled'));\n\
         out(attempt(() => process.kill(process.pid, 'SIGUSR2')));\n\
         setTimeout(() => {}, 200);",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["ok:true", "handled"]);
}

#[test]
fn descriptors_inherited_from_the_caller_are_closed_in_the_child() {
    let setup = Setup::new();
    let secret = setup.outside("secret.txt");
    fs::write(&secret, "private").unwrap();
    let extras = Extras {
        inherited_file: Some(secret.clone()),
        ..Extras::default()
    };

    let child = spawn_node(
        &[],
        "out(attempt(() => fs.readSync(40, Buffer.alloc(16), 0, 16, 0)));\n\
         out(attempt(() => fs.readlinkSync('/proc/self/fd/3') === process.argv[1]));\n\
         out(attempt(() => fs.readFileSync(process.argv[1], 'utf8')));",
        &[path_str(&secret)],
        &setup.home,
        &setup.tmpdir,
        &extras,
    );
    let run = finish(child);

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EBADF", "ok:false", "EACCES"]);
}

/// What the descriptors above standard error point at, read from an `ls -ln /proc/self/fd` listing, less the one
/// `ls` opens on that directory to list it.
fn targets_above_standard_error(listing: &str) -> Vec<&str> {
    listing
        .lines()
        .filter_map(|line| line.split_once(" -> "))
        .filter(|(entry, _)| {
            let number = entry.split_whitespace().next_back();
            number
                .and_then(|number| number.parse::<u32>().ok())
                .is_some_and(|number| number > 2)
        })
        .map(|(_, target)| target)
        .filter(|target| !(target.starts_with("/proc/") && target.ends_with("/fd")))
        .collect()
}

#[test]
fn the_command_inherits_one_descriptor_above_standard_error_and_it_is_a_pipe() {
    let setup = Setup::new();
    let held = setup.outside("held.txt");
    fs::write(&held, "private").unwrap();
    let extras = Extras {
        inherited_file: Some(held),
        ..Extras::default()
    };

    let run = run_launcher_with(
        &["--", "ls", "-ln", "/proc/self/fd"],
        &setup.home,
        &setup.tmpdir,
        &extras,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    let targets = targets_above_standard_error(&run.stdout);
    assert_eq!(targets.len(), 1, "listing: {}", run.stdout);
    assert!(targets[0].starts_with("pipe:["), "listing: {}", run.stdout);
}

#[test]
fn descriptors_for_standard_input_output_and_error_still_work() {
    let setup = Setup::new();
    let extras = Extras {
        stdin: b"from the caller".to_vec(),
        ..Extras::default()
    };

    let child = spawn_node(
        &[],
        "out(fs.readFileSync(0, 'utf8'));\n\
         fs.writeSync(2, 'to stderr');",
        &[],
        &setup.home,
        &setup.tmpdir,
        &extras,
    );
    let run = finish(child);

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["from the caller"]);
    assert_eq!(run.stderr, "to stderr");
}

#[test]
fn process_is_locked_down_by_no_new_privs_and_a_seccomp_filter() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[],
        "for (const line of fs.readFileSync('/proc/self/status', 'utf8').split('\\n')) {\n\
           if (line.startsWith('NoNewPrivs:') || line.startsWith('Seccomp:')) out(line.replace(/\\s+/g, ' '));\n\
         }",
        &[],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["NoNewPrivs: 1", "Seccomp: 2"]);
}

#[test]
fn process_gets_a_private_run_directory_under_the_temp_directory() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(
        &[],
        "const dir = process.env.CODEMODE_RUN_DIR;\n\
         out(dir);\n\
         out((fs.statSync(dir).mode & 0o777).toString(8));\n\
         out(fs.statSync(dir).isDirectory());",
        &[],
        &home,
        &tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    let lines = run.lines();
    assert_eq!(lines.len(), 3, "output: {:?}", run.stdout);
    let dir = Path::new(lines[0]);
    assert_eq!(dir.parent(), Some(tmpdir.as_path()));
    let name = dir.file_name().and_then(|name| name.to_str()).unwrap();
    assert!(
        name.starts_with("codemode-run-") && name.len() == "codemode-run-".len() + 6,
        "name: {name}"
    );
    assert_eq!(lines[1], "700");
    assert_eq!(lines[2], "true");
}

#[test]
fn process_exit_code_of_the_command_is_passed_through() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = confined_node(&[], "process.exit(3);", &[], &home, &tmpdir);

    assert_eq!(run.code, Some(3), "stderr: {}", run.stderr);
}

fn assert_refused_without_running(run: &Outcome) {
    assert_eq!(
        run.code,
        Some(125),
        "stdout: {} stderr: {}",
        run.stdout,
        run.stderr
    );
    assert!(run.stdout.is_empty(), "the command ran: {}", run.stdout);
    let lines: Vec<&str> = run.stderr.lines().collect();
    assert_eq!(lines.len(), 1, "stderr: {:?}", run.stderr);
    assert!(lines[0].starts_with(REFUSED_PREFIX), "line: {}", lines[0]);
    assert!(
        lines[0].len() > REFUSED_PREFIX.len(),
        "the line gives no reason"
    );
}

#[test]
fn process_refuses_a_command_that_is_not_on_the_path() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = run_launcher(&["--", "codemode-no-such-command"], &home, &tmpdir);

    assert_refused_without_running(&run);
}

#[test]
fn process_refuses_a_command_line_without_the_separator() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = run_launcher(
        &["node", "-e", "process.stdout.write('ran')"],
        &home,
        &tmpdir,
    );

    assert_refused_without_running(&run);
}

#[test]
fn process_refuses_a_command_line_without_a_command() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = run_launcher(&["--read", path_str(&home), "--"], &home, &tmpdir);

    assert_refused_without_running(&run);
}

#[test]
fn process_refuses_a_read_option_without_a_path() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = run_launcher(&["--read"], &home, &tmpdir);

    assert_refused_without_running(&run);
}

#[test]
fn process_refuses_a_read_path_that_is_the_root_directory() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = run_launcher(
        &[
            "--read",
            "/",
            "--",
            "node",
            "-e",
            "process.stdout.write('ran')",
        ],
        &home,
        &tmpdir,
    );

    assert_refused_without_running(&run);
}

#[test]
fn process_refuses_a_read_path_that_is_the_home_directory() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = run_launcher(
        &[
            "--read",
            path_str(&home),
            "--",
            "node",
            "-e",
            "process.stdout.write('ran')",
        ],
        &home,
        &tmpdir,
    );

    assert_refused_without_running(&run);
}

#[test]
fn process_refuses_a_read_path_that_reaches_the_root_through_a_symlink() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();
    let link = scratch.child("to-root");
    std::os::unix::fs::symlink("/", &link).unwrap();

    let run = run_launcher(
        &[
            "--read",
            path_str(&link),
            "--",
            "node",
            "-e",
            "process.stdout.write('ran')",
        ],
        &home,
        &tmpdir,
    );

    assert_refused_without_running(&run);
}

#[test]
fn process_refuses_a_relative_read_path() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = run_launcher(
        &[
            "--read",
            "relative/path",
            "--",
            "node",
            "-e",
            "process.stdout.write('ran')",
        ],
        &home,
        &tmpdir,
    );

    assert_refused_without_running(&run);
}

#[test]
fn process_refuses_a_command_the_kernel_cannot_execute() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();
    fs::create_dir_all(scratch.child("tools")).unwrap();
    let broken = scratch.child("tools/broken-command");
    fs::write(&broken, "#!/nonexistent/interpreter\n").unwrap();
    fs::set_permissions(&broken, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();

    let run = run_launcher(&["--", path_str(&broken)], &home, &tmpdir);

    assert_refused_without_running(&run);
    assert!(
        run.stderr.contains("exec the command"),
        "stderr: {}",
        run.stderr
    );
    assert_eq!(run_dirs_in(&tmpdir), Vec::<String>::new());
}

#[test]
fn cleanup_removes_the_run_directory_when_the_command_ends() {
    let setup = Setup::new();

    let run = run_launcher(&["--", "true"], &setup.home, &setup.tmpdir);

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run_dirs_once_cleaned(&setup.tmpdir), Vec::<String>::new());
}

/// How long the helper that removes the run directory may take once the command is gone.
const CLEANUP_WAIT: Duration = Duration::from_secs(2);

/// The run directories left under a temporary directory once the helper is done, polled for at most
/// [`CLEANUP_WAIT`].
fn run_dirs_once_cleaned(tmpdir: &Path) -> Vec<String> {
    let deadline = std::time::Instant::now() + CLEANUP_WAIT;
    loop {
        let left = run_dirs_in(tmpdir);
        if left.is_empty() || std::time::Instant::now() > deadline {
            return left;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// A script prelude that prints the run directory, then waits until the test creates a file named `go` in it.
const WAIT_FOR_GO: &str = "const dir = process.env.CODEMODE_RUN_DIR;\n\
    out(dir);\n\
    const pause = new Int32Array(new SharedArrayBuffer(4));\n\
    for (let i = 0; i < 1000 && !fs.existsSync(dir + '/go'); i++) Atomics.wait(pause, 0, 0, 20);\n";

/// Starts a confined script that prints its run directory and waits for the `go` file, and returns the child
/// with a reader of its output and the run directory it printed.
fn spawn_waiting_node(
    setup: &Setup,
    script: &str,
    extras: &Extras,
) -> (Child, BufReader<std::process::ChildStdout>, PathBuf) {
    let mut child = spawn_node(
        &[],
        &format!("{WAIT_FOR_GO}{script}"),
        &[],
        &setup.home,
        &setup.tmpdir,
        extras,
    );
    let mut reader = BufReader::new(child.stdout.take().expect("stdout pipe"));
    let mut line = String::new();
    reader.read_line(&mut line).expect("read the run directory");
    let run_dir = PathBuf::from(line.trim_end());
    assert!(run_dir.is_dir(), "run directory {line:?}");
    (child, reader, run_dir)
}

#[test]
fn cleanup_removes_a_socket_a_file_and_a_subdirectory_the_command_made() {
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "const net = require('node:net');\n\
         const dir = process.env.CODEMODE_RUN_DIR;\n\
         fs.writeFileSync(dir + '/result.txt', 'data');\n\
         fs.mkdirSync(dir + '/sub');\n\
         fs.writeFileSync(dir + '/sub/inner.txt', 'data');\n\
         const server = net.createServer();\n\
         server.listen(dir + '/answer.sock', () => {\n\
           out(['answer.sock', 'result.txt', 'sub/inner.txt'].map((name) => fs.existsSync(dir + '/' + name)).join());\n\
           process.exit(0);\n\
         });",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["true,true,true"]);
    assert_eq!(run_dirs_once_cleaned(&setup.tmpdir), Vec::<String>::new());
}

#[test]
fn cleanup_removes_the_run_directory_of_a_command_killed_with_sigkill() {
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "fs.writeFileSync(process.env.CODEMODE_RUN_DIR + '/result.txt', 'data');\n\
         process.kill(process.pid, 'SIGKILL');\n\
         setTimeout(() => {}, 10000);",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, None, "stderr: {}", run.stderr);
    assert_eq!(run_dirs_once_cleaned(&setup.tmpdir), Vec::<String>::new());
}

#[test]
fn cleanup_survives_the_kill_of_the_whole_process_group_of_the_launcher() {
    let setup = Setup::new();
    let extras = Extras {
        own_process_group: true,
        ..Extras::default()
    };
    let (mut child, _reader, run_dir) = spawn_waiting_node(&setup, "", &extras);
    assert!(run_dir.exists());

    // SAFETY: kill takes integers only; the launcher leads its own group, whose id is its process id.
    let killed = unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
    let status = child.wait().expect("wait for the launcher");

    assert_eq!(killed, 0);
    assert_eq!(status.code(), None);
    assert_eq!(run_dirs_once_cleaned(&setup.tmpdir), Vec::<String>::new());
}

#[test]
fn cleanup_never_leaves_the_directory_of_a_command_that_closes_every_inherited_descriptor() {
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "for (let descriptor = 3; descriptor < 64; descriptor++) {\n\
           try { fs.closeSync(descriptor); } catch {}\n\
         }\n\
         process.exit(0);",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run_dirs_once_cleaned(&setup.tmpdir), Vec::<String>::new());
    drop(run);
}

#[test]
fn cleanup_leaves_a_directory_outside_the_run_directory_when_a_symlink_to_it_was_planted() {
    let setup = Setup::new();
    let outside = setup.outside("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("note.txt"), "private").unwrap();
    let (mut child, _reader, run_dir) = spawn_waiting_node(&setup, "", &Extras::default());

    std::os::unix::fs::symlink(&outside, run_dir.join("link")).unwrap();
    fs::write(run_dir.join("go"), "").unwrap();
    let status = child.wait().expect("wait for the launcher");

    assert_eq!(status.code(), Some(0));
    assert_eq!(run_dirs_once_cleaned(&setup.tmpdir), Vec::<String>::new());
    assert_eq!(
        fs::read_to_string(outside.join("note.txt")).unwrap(),
        "private"
    );
}

#[test]
fn run_directory_refuses_a_symlink_made_by_the_command() {
    require_landlock("MakeSym");
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "const dir = process.env.CODEMODE_RUN_DIR;\n\
         out(attempt(() => fs.symlinkSync('/etc/hostname', dir + '/link')));\n\
         out(fs.lstatSync(dir + '/link', { throwIfNoEntry: false }) !== undefined);",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["EACCES", "false"]);
}

#[test]
fn run_directory_refuses_a_fifo_made_by_the_command() {
    require_landlock("MakeFifo");
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "const result = require('node:child_process').spawnSync('mkfifo', [process.env.CODEMODE_RUN_DIR + '/pipe']);\n\
         out(result.status !== 0);\n\
         out(/Permission denied/.test(String(result.stderr)) ? 'Permission denied' : String(result.stderr));",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["true", "Permission denied"]);
}

#[test]
fn run_directory_refuses_a_character_device_made_by_the_command() {
    require_landlock("MakeChar");
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "const result = require('node:child_process').spawnSync('mknod', [process.env.CODEMODE_RUN_DIR + '/device', 'c', '1', '3']);\n\
         out(result.status !== 0);\n\
         out(/Permission denied/.test(String(result.stderr)) ? 'Permission denied' : String(result.stderr));",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["true", "Permission denied"]);
}

#[test]
fn run_directory_still_allows_a_socket_a_file_and_a_subdirectory() {
    let setup = Setup::new();

    let run = confined_node(
        &[],
        "const net = require('node:net');\n\
         const dir = process.env.CODEMODE_RUN_DIR;\n\
         out(attempt(() => fs.mkdirSync(dir + '/sub')));\n\
         out(attempt(() => fs.writeFileSync(dir + '/sub/file.txt', 'data')));\n\
         out(attempt(() => fs.rmSync(dir + '/sub/file.txt')));\n\
         const server = net.createServer();\n\
         server.on('error', (error) => { out('server:' + error.code); process.exit(0); });\n\
         server.listen(dir + '/answer.sock', () => { out('listening'); out(attempt(() => fs.rmSync(dir + '/answer.sock'))); process.exit(0); });",
        &[],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.lines(), ["ok", "ok", "ok", "listening", "ok"]);
}

/// Makes each raw syscall named as `name=number` after the first argument, on the file that argument names and on a
/// file it creates in the run directory, and prints how each call ended. The file outside the read list cannot be
/// opened for reading, so its descriptor is an `O_PATH` one. The set calls write an access ACL that turns mode 600
/// into 644, the remove calls name the attribute `user.kept`, and `file_setattr` sets the no-dump flag.
const METADATA_PROBE: &str = r#"
import ctypes, errno, os, struct, sys

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
AT_FDCWD = -100
MODE = 0o644
UNDEFINED_ID = 0xffffffff
ACL_NAME, KEPT_NAME = b'system.posix_acl_access', b'user.kept'
ACL = struct.pack('<I', 2) + b''.join(
    struct.pack('<HHI', tag, permissions, UNDEFINED_ID) for tag, permissions in ((0x01, 6), (0x04, 4), (0x20, 4)))
ACL_BUFFER = ctypes.create_string_buffer(ACL, len(ACL))
XATTR_ARGS = struct.pack('=QII', ctypes.addressof(ACL_BUFFER), len(ACL), 0)
FS_XFLAG_NODUMP = 0x80
FILE_ATTR = struct.pack('=QIIII', FS_XFLAG_NODUMP, 0, 0, 0, 0)

outside = sys.argv[1]
inside = os.environ['CODEMODE_RUN_DIR'] + '/inside'
with open(inside, 'w') as created:
    created.write('x')

for target, path, flags in (('outside', outside, os.O_PATH), ('inside', inside, os.O_RDONLY)):
    descriptor = os.open(path, flags)
    name, owner = path.encode(), (os.getuid(), os.getgid())
    arguments = {
        'chmod': (name, MODE),
        'fchmod': (descriptor, MODE),
        'fchmodat': (AT_FDCWD, name, MODE),
        'fchmodat2': (AT_FDCWD, name, MODE, 0),
        'chown': (name, *owner),
        'fchown': (descriptor, *owner),
        'lchown': (name, *owner),
        'fchownat': (AT_FDCWD, name, *owner, 0),
        'utime': (name, None),
        'utimes': (name, None),
        'futimesat': (AT_FDCWD, name, None),
        'utimensat': (AT_FDCWD, name, None, 0),
        'setxattr': (name, ACL_NAME, ACL, len(ACL), 0),
        'lsetxattr': (name, ACL_NAME, ACL, len(ACL), 0),
        'fsetxattr': (descriptor, ACL_NAME, ACL, len(ACL), 0),
        'setxattrat': (AT_FDCWD, name, 0, ACL_NAME, XATTR_ARGS, len(XATTR_ARGS)),
        'removexattr': (name, KEPT_NAME),
        'lremovexattr': (name, KEPT_NAME),
        'fremovexattr': (descriptor, KEPT_NAME),
        'removexattrat': (AT_FDCWD, name, 0, KEPT_NAME),
        'file_setattr': (AT_FDCWD, name, FILE_ATTR, len(FILE_ATTR), 0),
    }
    for pair in sys.argv[2:]:
        call, number = pair.split('=')
        passed = [ctypes.c_long(value) if isinstance(value, int) else value for value in arguments[call]]
        ctypes.set_errno(0)
        result = libc.syscall(ctypes.c_long(int(number)), *passed)
        print(target, call, 'ok' if result == 0 else errno.errorcode[ctypes.get_errno()])
"#;

/// The syscalls that change the mode of a file, as this target numbers them.
const MODE_SYSCALLS: &[(&str, libc::c_long)] = &[
    #[cfg(target_arch = "x86_64")]
    ("chmod", libc::SYS_chmod),
    ("fchmod", libc::SYS_fchmod),
    ("fchmodat", libc::SYS_fchmodat),
    ("fchmodat2", libc::SYS_fchmodat2),
];

/// The syscalls that change the owner of a file, as this target numbers them.
const OWNER_SYSCALLS: &[(&str, libc::c_long)] = &[
    #[cfg(target_arch = "x86_64")]
    ("chown", libc::SYS_chown),
    ("fchown", libc::SYS_fchown),
    #[cfg(target_arch = "x86_64")]
    ("lchown", libc::SYS_lchown),
    ("fchownat", libc::SYS_fchownat),
];

/// The syscalls that change the times of a file, as this target numbers them.
const TIME_SYSCALLS: &[(&str, libc::c_long)] = &[
    #[cfg(target_arch = "x86_64")]
    ("utime", libc::SYS_utime),
    #[cfg(target_arch = "x86_64")]
    ("utimes", libc::SYS_utimes),
    #[cfg(target_arch = "x86_64")]
    ("futimesat", libc::SYS_futimesat),
    ("utimensat", libc::SYS_utimensat),
];

/// The syscalls that set an extended attribute of a file, an access ACL among them. libc has no constant for
/// `setxattrat`.
const ATTRIBUTE_SET_SYSCALLS: &[(&str, libc::c_long)] = &[
    ("setxattr", libc::SYS_setxattr),
    ("lsetxattr", libc::SYS_lsetxattr),
    ("fsetxattr", libc::SYS_fsetxattr),
    ("setxattrat", 463),
];

/// The syscalls that remove an extended attribute of a file. libc has no constant for `removexattrat`.
const ATTRIBUTE_REMOVE_SYSCALLS: &[(&str, libc::c_long)] = &[
    ("removexattr", libc::SYS_removexattr),
    ("lremovexattr", libc::SYS_lremovexattr),
    ("fremovexattr", libc::SYS_fremovexattr),
    ("removexattrat", 466),
];

/// The syscall that changes the inode flags of a file named by path. libc has no constant for `file_setattr`.
const INODE_FLAG_SYSCALLS: &[(&str, libc::c_long)] = &[("file_setattr", 469)];

/// Gives a file the attribute `user.kept`, unless its file system holds no user attributes.
fn set_kept_attribute(path: &Path) {
    let file = std::ffi::CString::new(path_str(path)).expect("a path without NUL");
    // SAFETY: both names are NUL-terminated and the value is one readable byte.
    let result = unsafe {
        libc::setxattr(
            file.as_ptr(),
            c"user.kept".as_ptr(),
            b"1".as_ptr().cast(),
            1,
            0,
        )
    };
    let error = std::io::Error::last_os_error();
    assert!(
        result == 0 || error.raw_os_error() == Some(libc::EOPNOTSUPP),
        "set the attribute: {error}"
    );
}

/// The names of the extended attributes of a file, each ended by a NUL; none when its file system holds none.
fn attribute_names(path: &Path) -> Vec<u8> {
    let file = std::ffi::CString::new(path_str(path)).expect("a path without NUL");
    let mut names = vec![0u8; 4096];
    // SAFETY: the path is NUL-terminated and `names` is writable for the length given.
    let length = unsafe { libc::listxattr(file.as_ptr(), names.as_mut_ptr().cast(), names.len()) };
    let error = std::io::Error::last_os_error();
    assert!(
        length >= 0 || error.raw_os_error() == Some(libc::EOPNOTSUPP),
        "list the attributes: {error}"
    );
    names.truncate(usize::try_from(length).unwrap_or(0));
    names
}

/// The mode of a file and its access, modification and status change times, each in seconds and nanoseconds.
fn mode_and_times(path: &Path) -> (u32, [i64; 6]) {
    let metadata = fs::metadata(path).expect("read the metadata");
    (
        metadata.mode() & 0o7777,
        [
            metadata.atime(),
            metadata.atime_nsec(),
            metadata.mtime(),
            metadata.mtime_nsec(),
            metadata.ctime(),
            metadata.ctime_nsec(),
        ],
    )
}

/// Runs the calls inside the confinement and checks that each fails with `EPERM`, on a file outside the read list and
/// on one in the run directory, and that the outside file keeps its mode, times and attribute names.
fn assert_refused_on_every_file(calls: &[(&str, libc::c_long)]) {
    let setup = Setup::new();
    let outside = setup.outside("owner.txt");
    fs::write(&outside, "private").unwrap();
    fs::set_permissions(&outside, fs::Permissions::from_mode(0o600)).unwrap();
    set_kept_attribute(&outside);
    let long_ago = std::time::UNIX_EPOCH + Duration::from_secs(1_000_000);
    fs::File::options()
        .write(true)
        .open(&outside)
        .unwrap()
        .set_times(
            fs::FileTimes::new()
                .set_accessed(long_ago)
                .set_modified(long_ago),
        )
        .unwrap();
    let before = (mode_and_times(&outside), attribute_names(&outside));
    let named: Vec<String> = calls
        .iter()
        .map(|(name, number)| format!("{name}={number}"))
        .collect();
    let mut args = vec!["--", "python3", "-c", METADATA_PROBE, path_str(&outside)];
    args.extend(named.iter().map(String::as_str));

    let run = run_launcher(&args, &setup.home, &setup.tmpdir);

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    let refused: Vec<String> = ["outside", "inside"]
        .iter()
        .flat_map(|target| {
            calls
                .iter()
                .map(move |(name, _)| format!("{target} {name} EPERM"))
        })
        .collect();
    assert_eq!(run.lines(), refused);
    assert_eq!(
        (mode_and_times(&outside), attribute_names(&outside)),
        before
    );
}

#[test]
fn metadata_changes_of_the_mode_are_refused_with_eperm() {
    assert_refused_on_every_file(MODE_SYSCALLS);
}

#[test]
fn metadata_changes_of_the_owner_are_refused_with_eperm() {
    assert_refused_on_every_file(OWNER_SYSCALLS);
}

#[test]
fn metadata_changes_of_the_times_are_refused_with_eperm() {
    assert_refused_on_every_file(TIME_SYSCALLS);
}

#[test]
fn metadata_changes_that_set_an_access_acl_are_refused_with_eperm() {
    assert_refused_on_every_file(ATTRIBUTE_SET_SYSCALLS);
}

#[test]
fn metadata_changes_that_remove_an_attribute_are_refused_with_eperm() {
    assert_refused_on_every_file(ATTRIBUTE_REMOVE_SYSCALLS);
}

#[test]
fn metadata_changes_of_the_inode_flags_by_path_are_refused_with_eperm() {
    assert_refused_on_every_file(INODE_FLAG_SYSCALLS);
}

/// Reads and lists the attributes of a file it creates in the run directory, and prints how each call ended.
const ATTRIBUTE_READ_PROBE: &str = r#"
import errno, os

path = os.environ['CODEMODE_RUN_DIR'] + '/inside'
with open(path, 'w') as created:
    descriptor = created.fileno()
    for call, read in (
        ('getxattr', lambda: os.getxattr(path, 'user.absent')),
        ('lgetxattr', lambda: os.getxattr(path, 'user.absent', follow_symlinks=False)),
        ('fgetxattr', lambda: os.getxattr(descriptor, 'user.absent')),
        ('listxattr', lambda: os.listxattr(path)),
        ('llistxattr', lambda: os.listxattr(path, follow_symlinks=False)),
        ('flistxattr', lambda: os.listxattr(descriptor)),
    ):
        try:
            print(call, read())
        except OSError as error:
            print(call, errno.errorcode[error.errno])
"#;

#[test]
fn metadata_reads_of_attributes_in_the_run_directory_answer_as_without_confinement() {
    let setup = Setup::new();
    let unconfined = Command::new("python3")
        .args(["-c", ATTRIBUTE_READ_PROBE])
        .env("CODEMODE_RUN_DIR", &setup.tmpdir)
        .output()
        .expect("run python3");
    let expected = String::from_utf8(unconfined.stdout).expect("utf-8 output");
    assert_eq!(expected.lines().count(), 6, "{expected}");

    let run = run_launcher(
        &["--", "python3", "-c", ATTRIBUTE_READ_PROBE],
        &setup.home,
        &setup.tmpdir,
    );

    assert_eq!(run.code, Some(0), "stderr: {}", run.stderr);
    assert_eq!(run.stdout, expected);
}

/// Fails the test, naming the right, when the running kernel has no Landlock, so a right that cannot be enforced is
/// never skipped without a word.
fn require_landlock(right: &str) {
    assert!(
        landlock_abi() >= 1,
        "this kernel offers no Landlock, so the {right} right is not enforced"
    );
}

/// The names of the run directories under a temporary directory.
fn run_dirs_in(tmpdir: &Path) -> Vec<String> {
    fs::read_dir(tmpdir)
        .unwrap()
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| name.starts_with("codemode-run-"))
        .collect()
}

#[test]
fn process_leaves_no_run_directory_behind_when_it_refuses_before_creating_one() {
    let scratch = Scratch::new();
    let home = scratch.child("home");
    fs::create_dir_all(&home).unwrap();
    let tmpdir = scratch.child("tmp");
    fs::create_dir_all(&tmpdir).unwrap();

    let run = run_launcher(&["--read", "/", "--", "node"], &home, &tmpdir);

    assert_refused_without_running(&run);
    assert_eq!(fs::read_dir(&tmpdir).unwrap().count(), 0);
}
