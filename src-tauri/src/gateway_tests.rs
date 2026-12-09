//! End-to-end OpenSSH gateway tests against isolated, ephemeral local sshd processes.
#![cfg(all(test, target_os = "macos"))]
use crate::{
    command,
    model::{self, Host},
    sftp,
    terminal::{EventSink, Terminals},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc},
    time::{Duration, Instant},
};

struct Server {
    child: Child,
    host: Host,
    directory: tempfile::TempDir,
}
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Server {
    fn new(label: &str, special_key: bool) -> Self {
        let directory = tempfile::Builder::new()
            .prefix("dt gateway $ fixture ")
            .tempdir()
            .unwrap();
        let client = if special_key {
            "client key 'quote' %.key"
        } else {
            "client_key"
        };
        for name in ["host_key", client] {
            assert!(Command::new("/usr/bin/ssh-keygen")
                .args(["-q", "-t", "ed25519", "-N", "", "-f"])
                .arg(directory.path().join(name))
                .status()
                .unwrap()
                .success());
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let mut host = model::tests::host();
        host.hostname = "127.0.0.1".into();
        host.port = port;
        host.username = String::from_utf8(
            Command::new("/usr/bin/id")
                .arg("-un")
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .into();
        host.name = label.into();
        host.key_path = directory.path().join(client).to_str().unwrap().into();
        let authorized_keys = directory
            .path()
            .join(format!("{client}.pub"))
            .to_string_lossy()
            .replace('%', "%%");
        let config = format!("ListenAddress 127.0.0.1\nPort {port}\nHostKey \"{0}/host_key\"\nPidFile \"{0}/sshd.pid\"\nAuthorizedKeysFile \"{authorized_keys}\"\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nAllowUsers {1}\nAllowTcpForwarding yes\nAcceptEnv DATERM_*\nSubsystem sftp /usr/libexec/sftp-server\n", directory.path().display(), host.username);
        let config_file = directory.path().join("sshd_config");
        fs::write(&config_file, config).unwrap();
        let mut child = Command::new("/usr/sbin/sshd")
            .args(["-D", "-e", "-f"])
            .arg(config_file)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
            assert!(child.try_wait().unwrap().is_none(), "Fixture sshd exited");
            assert!(Instant::now() < deadline, "Fixture sshd timed out");
            std::thread::sleep(Duration::from_millis(10));
        }
        Self {
            child,
            host,
            directory,
        }
    }
    fn known_host(&self) -> String {
        format!(
            "[127.0.0.1]:{} {}",
            self.host.port,
            fs::read_to_string(self.directory.path().join("host_key.pub")).unwrap()
        )
    }
}
fn trust(spec: &mut command::Spec, known_hosts: &Path) -> PathBuf {
    let original = spec.gateway.take().unwrap();
    let generated = fs::read_to_string(original.path().join("route.conf")).unwrap();
    // Isolate from the user's config, and deliberately exercise unsafe-looking CWDs.
    let directory = tempfile::Builder::new()
        .prefix("dt route $ spaces ' ")
        .tempdir()
        .unwrap();
    let config = format!(
        "Host *\n  UserKnownHostsFile \"{}\"\n  GlobalKnownHostsFile /dev/null\n{}\n",
        known_hosts.display(),
        generated
            .lines()
            .filter(|line| !line.trim_start().starts_with("Include "))
            .collect::<Vec<_>>()
            .join("\n")
    );
    let mut file = tempfile::NamedTempFile::new_in(directory.path()).unwrap();
    use std::io::Write;
    file.write_all(config.as_bytes()).unwrap();
    file.persist(directory.path().join("route.conf")).unwrap();
    let path = directory.path().to_path_buf();
    spec.gateway = Some(directory);
    path
}
fn capture() -> (EventSink, mpsc::Receiver<Value>) {
    let (tx, rx) = mpsc::channel();
    (
        Arc::new(move |value| {
            let _ = tx.send(value);
        }),
        rx,
    )
}
fn exit(rx: &mpsc::Receiver<Value>) -> (u64, String) {
    let mut bytes = vec![];
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let event = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .expect("Gateway terminal timed out");
        if event["type"] == "exit" {
            return (
                event["code"].as_u64().unwrap(),
                String::from_utf8_lossy(&bytes).into_owned(),
            );
        }
        if event["type"] == "data" {
            bytes.extend(STANDARD.decode(event["data"].as_str().unwrap()).unwrap());
        }
    }
}

#[test]
fn two_gateways_use_distinct_keys_share_sftp_transfer_and_clean_up_on_close() {
    let first = Server::new("first", true);
    let second = Server::new("second", true);
    let target = Server::new("target", false);
    let work = tempfile::tempdir().unwrap();
    let known_hosts = work.path().join("known_hosts");
    fs::write(
        &known_hosts,
        first.known_host() + &second.known_host() + &target.known_host(),
    )
    .unwrap();
    let route = vec![first.host.clone(), second.host.clone(), target.host.clone()];
    let mut spec = command::remote(&target.host, false).unwrap();
    command::via(&mut spec, &route).unwrap();
    let private_config = trust(&mut spec, &known_hosts);
    command::share(&mut spec, &target.host).unwrap();
    let manager = Terminals::default();
    let id = uuid::Uuid::new_v4().to_string();
    let (sink, rx) = capture();
    manager.start(id.clone(), spec, 100, 30, sink).unwrap();
    let connection = manager.connection(&id).unwrap();
    let folder = work.path().join("日本語 · Việt");
    fs::create_dir(&folder).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match sftp::list(connection.clone(), folder.to_str().unwrap()) {
            Ok(listing) => {
                assert!(serde_json::to_value(listing).unwrap()["entries"]
                    .as_array()
                    .unwrap()
                    .is_empty());
                break;
            }
            Err(error) => {
                assert!(
                    Instant::now() < deadline,
                    "Gateway SFTP did not become ready: {error}"
                );
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }
    let text_path = folder.join("config 日本語 Việt.txt");
    fs::write(&text_path, "\u{feff}original\r\n").unwrap();
    let text = sftp::read_text(
        connection.clone(),
        folder.to_str().unwrap(),
        "config 日本語 Việt.txt",
    )
    .unwrap();
    let text =
        sftp::save_text(connection.clone(), &text, "\u{feff}changed 日本語 Việt\r\n").unwrap();
    assert_eq!(
        fs::read_to_string(&text_path).unwrap(),
        "\u{feff}changed 日本語 Việt\r\n"
    );
    fs::write(&text_path, "modified elsewhere").unwrap();
    assert!(sftp::save_text(connection.clone(), &text, "must not overwrite").is_err());
    assert_eq!(
        fs::read_to_string(&text_path).unwrap(),
        "modified elsewhere"
    );
    let props = sftp::properties(
        connection.clone(),
        folder.to_str().unwrap(),
        "config 日本語 Việt.txt",
    )
    .unwrap();
    sftp::chmod(connection.clone(), &props, "0600").unwrap();
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        fs::metadata(&text_path).unwrap().permissions().mode() & 0o7777,
        0o600
    );
    assert!(sftp::chmod(connection.clone(), &props, "0777").is_err());
    let payload = [0, 255, 13, 10, 42];
    let local = work.path().join("source");
    fs::write(&local, payload).unwrap();
    let remote = folder.join("upload 日本語.txt");
    let downloaded = work.path().join("downloaded");
    for (local_path, upload) in [(&local, true), (&downloaded, false)] {
        let mut transfer = command::transfer(
            &target.host,
            local_path,
            remote.to_str().unwrap(),
            upload,
            work.path(),
        )
        .unwrap();
        command::reuse(&mut transfer, connection.clone());
        let (sink, rx) = capture();
        manager
            .start(uuid::Uuid::new_v4().to_string(), transfer, 80, 24, sink)
            .unwrap();
        let (code, output) = exit(&rx);
        assert_eq!(code, 0, "{output}");
    }
    assert_eq!(fs::read(&remote).unwrap(), payload);
    assert_eq!(fs::read(downloaded).unwrap(), payload);
    // Standalone batch SFTP must also route through both gateways, without the master.
    let remote_second = folder.join("standalone.txt");
    let mut transfer = command::transfer(
        &target.host,
        &local,
        remote_second.to_str().unwrap(),
        true,
        work.path(),
    )
    .unwrap();
    command::via(&mut transfer, &route).unwrap();
    trust(&mut transfer, &known_hosts);
    let (sink, transfer_rx) = capture();
    manager
        .start(uuid::Uuid::new_v4().to_string(), transfer, 80, 24, sink)
        .unwrap();
    let (code, output) = exit(&transfer_rx);
    assert_eq!(code, 0, "{output}");
    assert_eq!(fs::read(remote_second).unwrap(), payload);
    assert_eq!(manager.count(), 1);
    assert!(private_config.exists());
    manager.close(&id);
    exit(&rx);
    assert!(!private_config.exists());
    assert!(sftp::list(connection, folder.to_str().unwrap()).is_err());
    assert_eq!(manager.count(), 0);
}

#[test]
fn gateway_authentication_failure_and_changed_target_host_key_cannot_connect_directly() {
    let gateway = Server::new("gateway", false);
    let target = Server::new("target", false);
    let work = tempfile::tempdir().unwrap();
    let known_hosts = work.path().join("known_hosts");
    for wrong_key in [true, false] {
        let mut jump = gateway.host.clone();
        if wrong_key {
            jump.key_path = target.host.key_path.clone();
        }
        let target_key = if wrong_key {
            target.known_host()
        } else {
            gateway.known_host().replace(
                &format!("[127.0.0.1]:{} ", gateway.host.port),
                &format!("[127.0.0.1]:{} ", target.host.port),
            )
        };
        fs::write(&known_hosts, gateway.known_host() + &target_key).unwrap();
        let mut spec = command::remote(&target.host, false).unwrap();
        command::via(&mut spec, &[jump, target.host.clone()]).unwrap();
        let directory = trust(&mut spec, &known_hosts);
        let manager = Terminals::default();
        let (sink, rx) = capture();
        let id = uuid::Uuid::new_v4().to_string();
        manager.start(id, spec, 80, 24, sink).unwrap();
        let (code, output) = exit(&rx);
        assert_ne!(
            code, 0,
            "Gateway failure must not fall back to a direct connection"
        );
        if wrong_key {
            assert!(output.contains("Permission denied"), "{output}");
        } else {
            assert!(
                output.contains("REMOTE HOST IDENTIFICATION HAS CHANGED"),
                "{output}"
            );
        }
        assert!(!directory.exists());
        assert_eq!(manager.count(), 0);
    }
}

#[test]
fn advanced_sessions_use_an_isolated_agent_literal_environment_and_target_only_commands() {
    let gateway = Server::new("gateway", false);
    let target = Server::new("target", false);
    let work = tempfile::tempdir().unwrap();
    let known_hosts = work.path().join("known_hosts");
    fs::write(&known_hosts, gateway.known_host() + &target.known_host()).unwrap();
    struct Agent(Child);
    impl Drop for Agent {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let socket = work.path().join("agent");
    let mut agent = Agent(
        Command::new("/usr/bin/ssh-agent")
            .args(["-D", "-a"])
            .arg(&socket)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while !socket.exists() {
        assert!(agent.0.try_wait().unwrap().is_none());
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(Command::new("/usr/bin/ssh-add")
        .arg("-q")
        .arg(&target.host.key_path)
        .env("SSH_AUTH_SOCK", &socket)
        .status()
        .unwrap()
        .success());
    let mut jump = gateway.host.clone();
    jump.ssh_options.command = "printf SHOULD_NOT_RUN; exit 99".into();
    let mut host = target.host.clone();
    host.auth_method = model::AuthMethod::Agent;
    host.key_path.clear();
    host.ssh_options.compression = true;
    host.ssh_options.alive_interval = 5;
    host.ssh_options.alive_count_max = 2;
    let value =
        "日本語 Việt 100% 'quote' \"double\" \\ space=ok #literal $HOME $(printf NEVER_EXPAND)";
    host.ssh_options.environment = vec![model::EnvironmentVariable {
        name: "DATERM_LITERAL".into(),
        value: value.into(),
    }];
    for forward in [false, true] {
        host.ssh_options.forward_agent = forward;
        host.ssh_options.command = if forward {
            "printf 'ENV:<%s>\\n' \"$DATERM_LITERAL\"; ssh-add -l; exit 7"
        } else {
            "printf 'ENV:<%s>\\n' \"$DATERM_LITERAL\"; test -z \"$SSH_AUTH_SOCK\"; exit $?"
        }
        .into();
        let mut spec = command::remote(&host, false).unwrap();
        spec.args.splice(
            0..0,
            ["-o".into(), format!("IdentityAgent={}", socket.display())],
        );
        command::via(&mut spec, &[jump.clone(), host.clone()]).unwrap();
        trust(&mut spec, &known_hosts);
        let manager = Terminals::default();
        let (sink, rx) = capture();
        manager
            .start(uuid::Uuid::new_v4().to_string(), spec, 180, 30, sink)
            .unwrap();
        let (code, output) = exit(&rx);
        assert_eq!(code, if forward { 7 } else { 0 }, "{output}");
        assert!(output.contains(&format!("ENV:<{value}>")), "{output}");
        assert!(!output.contains("SHOULD_NOT_RUN"));
        if forward {
            assert!(output.contains("ED25519"), "{output}");
        }
    }
    let local = work.path().join("source");
    let remote = work.path().join("sftp advanced.txt");
    fs::write(&local, [0, 255, 10, 42]).unwrap();
    // Transfer must not execute the session command or forward its environment.
    host.ssh_options.command = "printf SHOULD_NOT_RUN; exit 99".into();
    let mut spec =
        command::transfer(&host, &local, remote.to_str().unwrap(), true, work.path()).unwrap();
    spec.args.splice(
        0..0,
        ["-o".into(), format!("IdentityAgent={}", socket.display())],
    );
    command::via(&mut spec, &[jump.clone(), host.clone()]).unwrap();
    trust(&mut spec, &known_hosts);
    let manager = Terminals::default();
    let (sink, rx) = capture();
    manager
        .start(uuid::Uuid::new_v4().to_string(), spec, 100, 30, sink)
        .unwrap();
    let (code, output) = exit(&rx);
    assert_eq!(code, 0, "{output}");
    assert!(!output.contains("SHOULD_NOT_RUN"));
    assert_eq!(fs::read(remote).unwrap(), [0, 255, 10, 42]);
    // Agent mode must not silently fall back to the profile's old on-disk key.
    host.key_path = target.host.key_path.clone();
    let mut spec = command::remote(&host, false).unwrap();
    spec.args
        .splice(0..0, ["-o".into(), "IdentityAgent=none".into()]);
    command::via(&mut spec, &[jump, host]).unwrap();
    trust(&mut spec, &known_hosts);
    let manager = Terminals::default();
    let (sink, rx) = capture();
    manager
        .start(uuid::Uuid::new_v4().to_string(), spec, 100, 30, sink)
        .unwrap();
    let (code, output) = exit(&rx);
    assert_ne!(code, 0);
    assert!(output.contains("Permission denied"), "{output}");
}

#[test]
fn local_remote_and_socks_tunnels_forward_bytes_via_gateway_and_close_with_session() {
    use crate::forwarding::{Forward, Kind};
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    struct Echo {
        stop: Arc<AtomicBool>,
        worker: Option<std::thread::JoinHandle<()>>,
        port: u16,
    }
    impl Drop for Echo {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            self.worker.take().unwrap().join().unwrap();
        }
    }
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let destination = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let worker_stop = stop.clone();
    let echo = Echo {
        stop,
        port: destination,
        worker: Some(std::thread::spawn(move || {
            while !worker_stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream
                            .set_read_timeout(Some(Duration::from_secs(2)))
                            .unwrap();
                        let mut bytes = [0; 5];
                        if stream.read_exact(&mut bytes).is_ok() {
                            stream.write_all(&bytes).unwrap();
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("{error}"),
                }
            }
        })),
    };
    let gateway = Server::new("gateway", true);
    let mut target = Server::new("target", false);
    let mut reserved = vec![];
    for _ in 0..3 {
        reserved.push(TcpListener::bind("127.0.0.1:0").unwrap());
    }
    let ports: Vec<_> = reserved
        .iter()
        .map(|v| v.local_addr().unwrap().port())
        .collect();
    drop(reserved);
    target.host.ssh_options.forwards = [Kind::Local, Kind::Remote, Kind::Socks]
        .into_iter()
        .zip(&ports)
        .map(|(kind, port)| Forward {
            kind,
            bind_address: "127.0.0.1".into(),
            listen_port: *port,
            destination_host: if kind == Kind::Socks {
                String::new()
            } else {
                "127.0.0.1".into()
            },
            destination_port: if kind == Kind::Socks { 0 } else { echo.port },
        })
        .collect();
    let work = tempfile::tempdir().unwrap();
    let marker = work.path().join("must-not-run");
    target.host.ssh_options.command = format!("touch '{}'", marker.display());
    let known = work.path().join("known_hosts");
    fs::write(&known, gateway.known_host() + &target.known_host()).unwrap();
    let mut spec = command::tunnel(&target.host).unwrap();
    command::via(&mut spec, &[gateway.host.clone(), target.host.clone()]).unwrap();
    trust(&mut spec, &known);
    let manager = Terminals::default();
    let id = uuid::Uuid::new_v4().to_string();
    let (sink, rx) = capture();
    manager.start(id.clone(), spec, 80, 24, sink).unwrap();
    let connect = |port| {
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            match TcpStream::connect(("127.0.0.1", port)) {
                Ok(stream) => {
                    stream
                        .set_read_timeout(Some(Duration::from_secs(3)))
                        .unwrap();
                    return stream;
                }
                Err(error) => {
                    assert!(
                        Instant::now() < deadline,
                        "Tunnel {port} did not open: {error}"
                    );
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        }
    };
    let payload = [0, 255, 13, 10, 42];
    for (index, port) in ports.iter().enumerate() {
        let mut stream = connect(*port);
        if index == 2 {
            stream.write_all(&[5, 1, 0]).unwrap();
            let mut greeting = [0; 2];
            stream.read_exact(&mut greeting).unwrap();
            assert_eq!(greeting, [5, 0]);
            let mut request = vec![5, 1, 0, 1, 127, 0, 0, 1];
            request.extend(destination.to_be_bytes());
            stream.write_all(&request).unwrap();
            let mut reply = [0; 4];
            stream.read_exact(&mut reply).unwrap();
            assert_eq!(&reply[..3], &[5, 0, 0]);
            let length = match reply[3] {
                1 => 6,
                4 => 18,
                3 => {
                    let mut size = [0];
                    stream.read_exact(&mut size).unwrap();
                    size[0] as usize + 2
                }
                other => panic!("Unexpected SOCKS address type {other}"),
            };
            stream.read_exact(&mut vec![0; length]).unwrap();
        }
        stream.write_all(&payload).unwrap();
        let mut result = [0; 5];
        stream.read_exact(&mut result).unwrap();
        assert_eq!(result, payload);
    }
    assert!(
        !marker.exists(),
        "Standalone tunnel must not run startup commands"
    );
    manager.close(&id);
    exit(&rx);
    let deadline = Instant::now() + Duration::from_secs(5);
    for port in ports {
        while TcpStream::connect(("127.0.0.1", port)).is_ok() {
            assert!(
                Instant::now() < deadline,
                "Tunnel listener {port} leaked after close"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    assert_eq!(manager.count(), 0);
}

#[test]
fn recursive_sftp_copies_merge_exact_roots_preserve_bytes_and_skip_links_via_gateway() {
    use crate::transfer;
    let gateway = Server::new("gateway", true);
    let target = Server::new("target", false);
    let work = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(work.path()).unwrap();
    let known = root.join("known_hosts");
    fs::write(&known, gateway.known_host() + &target.known_host()).unwrap();
    let mut spec = command::remote(&target.host, false).unwrap();
    command::via(&mut spec, &[gateway.host.clone(), target.host.clone()]).unwrap();
    trust(&mut spec, &known);
    command::share(&mut spec, &target.host).unwrap();
    let manager = Terminals::default();
    let id = uuid::Uuid::new_v4().to_string();
    let (sink, _) = capture();
    manager.start(id.clone(), spec, 80, 24, sink).unwrap();
    let connection = manager.connection(&id).unwrap();
    let deadline = Instant::now() + Duration::from_secs(8);
    while !connection.socket().exists() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let name = "日本語 Việt ' [tree]";
    let source = root.join(name);
    let remote_parent = root.join("remote");
    let remote = remote_parent.join(name);
    let download_parent = root.join("download");
    let downloaded = download_parent.join(name);
    for path in [&source, &remote_parent, &download_parent] {
        fs::create_dir(path).unwrap();
    }
    fs::create_dir(source.join("empty")).unwrap();
    fs::create_dir(source.join("nested")).unwrap();
    let payload = [0, 255, 13, 10, 42];
    fs::write(source.join("nested/file [1].bin"), payload).unwrap();
    fs::write(source.join(".hidden"), "hidden").unwrap();
    fs::write(root.join("outside"), "must not copy").unwrap();
    std::os::unix::fs::symlink(&source, source.join("loop")).unwrap();
    std::os::unix::fs::symlink(root.join("outside"), source.join("external")).unwrap();
    let plan = transfer::local_tree(&source).unwrap();
    assert_eq!(plan.skipped, 2);
    let copy = |local: &Path, remote: &Path, upload| {
        let mut spec =
            command::transfer_tree(&target.host, local, remote.to_str().unwrap(), upload, &root)
                .unwrap();
        command::reuse(&mut spec, connection.clone());
        let (sink, rx) = capture();
        manager
            .start(uuid::Uuid::new_v4().to_string(), spec, 80, 24, sink)
            .unwrap();
        exit(&rx)
    };
    for _ in 0..2 {
        sftp::validate_upload_tree(connection.clone(), remote.to_str().unwrap(), &plan).unwrap();
        let (code, output) = copy(&source, &remote_parent, true);
        assert_eq!(code, 0, "{output}");
        assert_eq!(
            fs::read(remote.join("nested/file [1].bin")).unwrap(),
            payload
        );
        assert!(remote.join("empty").is_dir());
        assert!(!remote.join(name).exists());
        assert!(!remote.join("loop").exists());
        assert!(!remote.join("external").exists());
        fs::write(remote.join("keep"), "keep").unwrap();
    }
    // Remote links, including an ancestor loop, must also be excluded on download.
    std::os::unix::fs::symlink(&remote, remote.join("loop")).unwrap();
    std::os::unix::fs::symlink(root.join("outside"), remote.join("external")).unwrap();
    let plan = sftp::download_tree(connection.clone(), remote.to_str().unwrap()).unwrap();
    assert_eq!(plan.skipped, 2);
    assert!(
        sftp::download_tree(connection.clone(), remote.join("loop").to_str().unwrap()).is_err()
    );
    for _ in 0..2 {
        transfer::validate_local_target(&downloaded, &plan).unwrap();
        let (code, output) = copy(&download_parent, &remote, false);
        assert_eq!(code, 0, "{output}");
        assert_eq!(
            fs::read(downloaded.join("nested/file [1].bin")).unwrap(),
            payload
        );
        assert_eq!(
            fs::read_to_string(downloaded.join(".hidden")).unwrap(),
            "hidden"
        );
        assert!(downloaded.join("empty").is_dir());
        assert!(!downloaded.join(name).exists());
        assert!(!downloaded.join("loop").exists());
        assert!(!downloaded.join("external").exists());
    }
    // Streaming byte-counted copies traverse the same gateway master, with exact
    // roots and bounded source plans, without starting another authentication.
    let streaming_remote = root.join("streaming-remote");
    let streaming_download = root.join("streaming-download");
    for upload in [true,false] {
        let plan = if upload {transfer::local_tree(&source).unwrap()} else {sftp::download_tree(connection.clone(),streaming_remote.to_str().unwrap()).unwrap()};
        let (sink,rx) = capture();
        manager.start_transfer(uuid::Uuid::new_v4().to_string(),sftp::CopyRequest {
            connection:connection.clone(),local:if upload {source.clone()} else {streaming_download.clone()},
            remote:streaming_remote.to_str().unwrap().into(),upload,tree:Some(plan),
        },sink).unwrap();
        let mut complete=false;
        loop {
            let event=rx.recv_timeout(Duration::from_secs(8)).unwrap();
            if event["type"]=="transfer-progress" && event["phase"]=="complete" {assert_eq!(event["total"],"11");assert_eq!(event["completed"],"11");complete=true;}
            if event["type"]=="exit" {assert_eq!(event["code"],0,"{event}");break;}
            assert_ne!(event["type"],"authentication");
        }
        assert!(complete);assert_eq!(manager.count(),1);
    }
    assert_eq!(fs::read(streaming_download.join("nested/file [1].bin")).unwrap(),payload);
    assert!(streaming_download.join("empty").is_dir());assert!(!streaming_download.join(name).exists());assert!(!streaming_download.join("loop").exists());
    fs::remove_file(remote.join(".hidden")).unwrap();
    std::os::unix::fs::symlink(root.join("outside"), remote.join(".hidden")).unwrap();
    assert!(sftp::validate_upload_tree(
        connection.clone(),
        remote.to_str().unwrap(),
        &transfer::local_tree(&source).unwrap()
    )
    .is_err());
    assert_eq!(
        fs::read_to_string(root.join("outside")).unwrap(),
        "must not copy"
    );
    // OpenSSH must report a partial-copy error rather than count an unreadable
    // regular file as a successful tree. Already copied files are kept.
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(source.join(".hidden"), fs::Permissions::from_mode(0o0)).unwrap();
    let partial = root.join("partial");
    fs::create_dir(&partial).unwrap();
    let (code, output) = copy(&source, &partial, true);
    fs::set_permissions(source.join(".hidden"), fs::Permissions::from_mode(0o600)).unwrap();
    assert_ne!(code, 0, "{output}");
    assert!(output.contains("Permission denied"), "{output}");
    manager.close(&id);
}

#[test]
fn occupied_tunnel_port_exits_instead_of_leaving_a_partially_working_session() {
    use crate::forwarding::{Forward, Kind};
    let occupied = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = occupied.local_addr().unwrap().port();
    let gateway = Server::new("gateway", false);
    let mut target = Server::new("target", false);
    target.host.ssh_options.forwards = vec![Forward {
        kind: Kind::Local,
        bind_address: "127.0.0.1".into(),
        listen_port: port,
        destination_host: "127.0.0.1".into(),
        destination_port: 9,
    }];
    let work = tempfile::tempdir().unwrap();
    let known = work.path().join("known_hosts");
    fs::write(&known, gateway.known_host() + &target.known_host()).unwrap();
    let mut spec = command::tunnel(&target.host).unwrap();
    command::via(&mut spec, &[gateway.host.clone(), target.host.clone()]).unwrap();
    trust(&mut spec, &known);
    let manager = Terminals::default();
    let (sink, rx) = capture();
    manager
        .start(uuid::Uuid::new_v4().to_string(), spec, 80, 24, sink)
        .unwrap();
    let (code, output) = exit(&rx);
    assert_ne!(code, 0);
    assert!(
        output.contains("forward") || output.contains("Address already in use"),
        "{output}"
    );
}
