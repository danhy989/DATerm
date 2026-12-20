use crate::model::{expand_home, private_directory, AppResult, AuthMethod, Host};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

pub struct Connection {
    pub host: Host,
    pub directory: tempfile::TempDir,
    /// Private SFTP channel used where OpenSSH cannot multiplex (Windows).
    pub remote: Option<crate::sftp::Remote>,
}
impl Connection {
    pub fn socket(&self) -> PathBuf {
        self.directory.path().join("m")
    }
    /// True once the file pane may talk to the server. A channel logs in lazily on first use.
    pub fn ready(&self) -> bool {
        self.remote.is_some() || self.socket().exists()
    }
}
pub struct Spec {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub batch: Option<tempfile::NamedTempFile>,
    pub connection: Option<Arc<Connection>>,
    pub authentication: Option<Arc<crate::auth::Askpass>>,
    pub gateway: Option<tempfile::TempDir>,
}

pub(crate) fn jump_alias(host: &Host) -> String {
    format!("daterm-jump-{}", host.id)
}
fn config_value(value: &str) -> AppResult<String> {
    if value.chars().any(char::is_control) || value.contains("${") {
        return Err("Đường dẫn hoặc giá trị SSH gateway có ký tự không được hỗ trợ.".into());
    }
    Ok(format!(
        "\"{}\"",
        value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('%', "%%")
    ))
}
pub fn via(spec: &mut Spec, route: &[Host]) -> AppResult<()> {
    if route.len() < 2 {
        return Ok(());
    }
    let gateways = &route[..route.len() - 1];
    let mut config = String::new();
    for gateway in gateways {
        gateway.check_authentication()?;
        config.push_str(&format!("Host {}\n  HostName {}\n  User {}\n  Port {}\n  ForwardAgent no\n  ClearAllForwardings yes\n", jump_alias(gateway), config_value(&gateway.hostname)?, config_value(&gateway.username)?, gateway.port));
        for option in options(gateway)?.as_chunks::<2>().0 {
            if option[0] == "-i" {
                let path = if cfg!(windows) {
                    option[1].replace('\\', "/")
                } else {
                    option[1].clone()
                };
                config.push_str(&format!("  IdentityFile {}\n", config_value(&path)?));
            } else {
                let (name, value) = option[1]
                    .split_once('=')
                    .ok_or("Cấu hình SSH gateway không hợp lệ.")?;
                config.push_str(&format!("  {name} {value}\n"));
            }
        }
    }
    // Destination settings still use the user's configuration. Gateway aliases use
    // only their selected profiles, so global forwarding/proxy rules cannot reroute them.
    let mut includes = vec![];
    if let Some(home) = dirs::home_dir() {
        includes.push(home.join(".ssh/config"));
    }
    #[cfg(unix)]
    includes.push(PathBuf::from("/etc/ssh/ssh_config"));
    #[cfg(windows)]
    if let Some(data) = std::env::var_os("ProgramData") {
        includes.push(PathBuf::from(data).join("ssh/ssh_config"));
    }
    for include in includes {
        let path = include.to_string_lossy();
        let path = if cfg!(windows) {
            path.replace('\\', "/")
        } else {
            path.into_owned()
        };
        config.push_str(&format!(
            "Host * !daterm-jump-*\n  Include {}\n",
            config_value(&path)?
        ));
    }
    let directory = tempfile::Builder::new()
        .prefix("dt-route-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(directory.path()).map_err(|e| e.to_string())?;
    file.write_all(config.as_bytes())
        .map_err(|e| e.to_string())?;
    file.persist(directory.path().join("route.conf"))
        .map_err(|e| e.to_string())?;
    // OpenSSH expands ProxyJump through a shell. Its inherited -F argument must
    // contain only this fixed filename, never an unquoted temp path with spaces or '$'.
    // The PTY and every jump process inherit the private working directory.
    spec.args.splice(
        0..0,
        [
            "-F".into(),
            "route.conf".into(),
            "-o".into(),
            format!(
                "ProxyJump={}",
                gateways
                    .iter()
                    .map(jump_alias)
                    .collect::<Vec<_>>()
                    .join(",")
            ),
        ],
    );
    spec.gateway = Some(directory);
    Ok(())
}

// Each SSH tab owns a private master socket. It disappears when that tab exits.
#[cfg(unix)]
pub fn share(spec: &mut Spec, host: &Host) -> AppResult<()> {
    let connection = Arc::new(Connection {
        host: host.clone(),
        directory: tempfile::Builder::new()
            .prefix("dt-")
            .tempdir()
            .map_err(|e| e.to_string())?,
        remote: None,
    });
    if connection.socket().as_os_str().len() >= 100 {
        return Err("Đường dẫn thư mục tạm quá dài để mở SFTP cùng phiên SSH.".into());
    }
    spec.args.splice(
        0..0,
        [
            "-o".into(),
            "ControlMaster=yes".into(),
            "-o".into(),
            "ControlPersist=no".into(),
            "-o".into(),
            format!("ControlPath={}", connection.socket().display()),
        ],
    );
    spec.connection = Some(connection);
    Ok(())
}
/// `ssh -s sftp` over stdio, for the persistent channel of a tab on platforms without multiplexing.
#[cfg(windows)]
pub fn sftp_channel(host: &Host) -> AppResult<Spec> {
    host.validate()?;
    let mut args = options(host)?;
    args.extend([
        "-o".into(),
        "ForwardAgent=no".into(),
        "-o".into(),
        "ClearAllForwardings=yes".into(),
        "-p".into(),
        host.port.to_string(),
        "-T".into(),
        "--".into(),
        host.endpoint(),
    ]);
    // The channel appends `-s` + `sftp` (or the sudo command) when it starts the process.
    Ok(Spec {
        executable: executable("ssh")?,
        args,
        batch: None,
        connection: None,
        authentication: None,
        gateway: None,
    })
}
/// Windows: the tab owns a second, lazily authenticated connection instead of a master socket.
#[cfg(windows)]
pub fn share_channel(spec: &mut Spec, host: &Host, channel: Spec) -> AppResult<()> {
    spec.connection = Some(Arc::new(Connection {
        host: host.clone(),
        directory: tempfile::Builder::new()
            .prefix("dt-")
            .tempdir()
            .map_err(|e| e.to_string())?,
        remote: Some(crate::sftp::Remote::new(channel)),
    }));
    Ok(())
}

pub fn reuse(spec: &mut Spec, connection: Arc<Connection>) {
    // A missing master must fail locally instead of opening another connection.
    spec.args.splice(
        0..0,
        [
            "-o".into(),
            "ControlMaster=no".into(),
            "-o".into(),
            format!("ControlPath={}", connection.socket().display()),
            "-o".into(),
            "BatchMode=yes".into(),
            "-o".into(),
            "ProxyCommand=false".into(),
            "-o".into(),
            "ForwardAgent=no".into(),
        ],
    );
    spec.connection = Some(connection);
}
pub fn executable(name: &str) -> AppResult<PathBuf> {
    let filename = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.into()
    };
    let mut paths = vec![];
    #[cfg(windows)]
    {
        if let Some(root) = std::env::var_os("SystemRoot") {
            paths.push(PathBuf::from(root).join("System32/OpenSSH").join(&filename));
        }
    }
    #[cfg(not(windows))]
    {
        paths.push(PathBuf::from("/usr/bin").join(&filename));
        paths.push(PathBuf::from("/bin").join(&filename));
    }
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&path).map(|p| p.join(&filename)));
    }
    paths
        .into_iter()
        .find(|p| p.is_absolute() && p.is_file())
        .ok_or_else(|| {
            format!("Không tìm thấy {filename}. Hãy cài OpenSSH Client trên hệ điều hành này.")
        })
}
fn setenv_expands() -> AppResult<bool> {
    // OpenSSH 10 added token expansion to SetEnv; older releases send '%' as-is.
    // Probe behavior without reading user configuration or connecting anywhere.
    static EXPANDS: std::sync::LazyLock<AppResult<bool>> = std::sync::LazyLock::new(|| {
        // Close the config before OpenSSH reads it: Windows' CRT cannot reopen
        // a NamedTempFile handle that is still open with delete sharing.
        let directory = tempfile::tempdir().map_err(|e| e.to_string())?;
        let empty = directory.path().join("config");
        std::fs::write(&empty, b"").map_err(|e| e.to_string())?;
        let output = std::process::Command::new(executable("ssh")?)
            .args(["-G", "-F"])
            .arg(&empty)
            .args(["-o", "SetEnv=DATERM_LITERAL=%%", "--", "127.0.0.1"])
            .output()
            .map_err(|e| e.to_string())?;
        if output.status.success() {
            for line in String::from_utf8_lossy(&output.stdout).lines() {
                match line {
                    "setenv DATERM_LITERAL=%" => return Ok(true),
                    "setenv DATERM_LITERAL=%%" => return Ok(false),
                    _ => {}
                }
            }
        }
        Err(format!(
            "Không xác định được hỗ trợ SetEnv của OpenSSH trên máy này. Status: {}; stderr: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    });
    EXPANDS.clone()
}
pub fn options(host: &Host) -> AppResult<Vec<String>> {
    host.ssh_options.validate()?;
    let mut args: Vec<String> = [
        "-o",
        "BatchMode=no",
        "-o",
        "StrictHostKeyChecking=ask",
        "-o",
        "ConnectTimeout=15",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    for option in [
        format!("ServerAliveInterval={}", host.ssh_options.alive_interval),
        format!("ServerAliveCountMax={}", host.ssh_options.alive_count_max),
        format!(
            "Compression={}",
            if host.ssh_options.compression {
                "yes"
            } else {
                "no"
            }
        ),
    ] {
        args.extend(["-o".into(), option]);
    }
    let authentication = match host.auth_method {
        AuthMethod::Key => [
            "PasswordAuthentication=no",
            "KbdInteractiveAuthentication=no",
            "PreferredAuthentications=publickey",
            "PubkeyAuthentication=yes",
            "IdentitiesOnly=yes",
        ],
        AuthMethod::Password => [
            "PasswordAuthentication=yes",
            "KbdInteractiveAuthentication=yes",
            "PreferredAuthentications=keyboard-interactive,password",
            "PubkeyAuthentication=no",
            "IdentitiesOnly=yes",
        ],
        AuthMethod::Agent => [
            "PasswordAuthentication=no",
            "KbdInteractiveAuthentication=no",
            "PreferredAuthentications=publickey",
            "PubkeyAuthentication=yes",
            "IdentitiesOnly=no",
        ],
    };
    for option in authentication {
        args.extend(["-o".into(), option.into()]);
    }
    if host.auth_method == AuthMethod::Key {
        args.extend(["-i".into(), host.key()?.to_string_lossy().into_owned()]);
    } else if host.auth_method == AuthMethod::Agent {
        args.extend(["-o".into(), "IdentityFile=none".into()]);
    }
    Ok(args)
}
pub fn remote(host: &Host, sftp: bool) -> AppResult<Spec> {
    remote_mode(host, sftp, false)
}
pub fn tunnel(host: &Host) -> AppResult<Spec> {
    if host.ssh_options.forwards.is_empty() {
        return Err("Hãy cấu hình ít nhất một tunnel cho server.".into());
    }
    remote_mode(host, false, true)
}
fn remote_mode(host: &Host, sftp: bool, tunnel: bool) -> AppResult<Spec> {
    host.validate()?;
    let mut args = options(host)?;
    if sftp {
        args.extend([
            "-o".into(),
            "ForwardAgent=no".into(),
            "-o".into(),
            "ClearAllForwardings=yes".into(),
        ]);
        args.extend(["-P".into(), host.port.to_string()]);
    } else {
        args.extend(["-p".into(), host.port.to_string()]);
        if tunnel {
            args.extend([
                "-N".into(),
                "-T".into(),
                "-o".into(),
                "RemoteCommand=none".into(),
            ]);
        } else {
            args.push("-tt".into());
        }
        if !host.ssh_options.forwards.is_empty() {
            args.extend([
                "-o".into(),
                "ExitOnForwardFailure=yes".into(),
                "-o".into(),
                "ClearAllForwardings=no".into(),
            ]);
            for forward in &host.ssh_options.forwards {
                let (flag, value) = forward.argument();
                args.extend([flag.into(), value]);
            }
        }
        args.extend([
            "-o".into(),
            format!(
                "ForwardAgent={}",
                if host.ssh_options.forward_agent && !tunnel {
                    "yes"
                } else {
                    "no"
                }
            ),
        ]);
        for variable in host.ssh_options.environment.iter().filter(|_| !tunnel) {
            let mut value = variable.value.clone();
            if setenv_expands()? {
                value = value.replace('%', "%%");
            }
            let value = value.replace('\\', "\\\\").replace('"', "\\\"");
            args.extend([
                "-o".into(),
                format!("SetEnv=\"{}={}\"", variable.name, value),
            ]);
        }
        if !tunnel && !host.ssh_options.command.is_empty() {
            args.extend(["-o".into(), "RemoteCommand=none".into()]);
        }
    }
    args.extend(["--".into(), host.endpoint()]);
    if !sftp && !tunnel && !host.ssh_options.command.is_empty() {
        args.push(host.ssh_options.command.clone());
    }
    Ok(Spec {
        executable: executable(if sftp { "sftp" } else { "ssh" })?,
        args,
        batch: None,
        connection: None,
        authentication: None,
        gateway: None,
    })
}
pub fn local() -> AppResult<Spec> {
    #[cfg(windows)]
    {
        let powershell = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:\\Windows"))
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        let shell = executable("pwsh").unwrap_or(powershell);
        if !shell.is_file() {
            return Err("Không tìm thấy PowerShell.".into());
        }
        Ok(Spec {
            executable: shell,
            args: vec!["-NoLogo".into()],
            batch: None,
            connection: None,
            authentication: None,
            gateway: None,
        })
    }
    #[cfg(not(windows))]
    {
        let fallback = if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/bash"
        };
        let shell = std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_file())
            .unwrap_or_else(|| PathBuf::from(fallback));
        Ok(Spec {
            executable: shell,
            args: vec!["-l".into()],
            batch: None,
            connection: None,
            authentication: None,
            gateway: None,
        })
    }
}
pub fn quote_sftp(path: &str) -> AppResult<String> {
    if path.is_empty() || path.chars().any(char::is_control) {
        return Err("Đường dẫn trống hoặc có ký tự điều khiển.".into());
    }
    // OpenSSH escapes glob metacharacters inside quoted arguments itself.
    Ok(format!(
        "\"{}\"",
        path.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}
pub fn local_sftp_path(path: &Path) -> String {
    let value = path.to_string_lossy().into_owned();
    if cfg!(windows) {
        value.replace('\\', "/")
    } else {
        value
    }
}
pub fn transfer(
    host: &Host,
    local: &Path,
    remote_path: &str,
    upload: bool,
    directory: &Path,
) -> AppResult<Spec> {
    transfer_mode(host, local, remote_path, upload, false, directory)
}
// Recursive destinations are parent directories: OpenSSH appends the source basename.
pub fn transfer_tree(
    host: &Host,
    local: &Path,
    remote: &str,
    upload: bool,
    directory: &Path,
) -> AppResult<Spec> {
    transfer_mode(host, local, remote, upload, true, directory)
}
fn transfer_mode(
    host: &Host,
    local: &Path,
    remote_path: &str,
    upload: bool,
    recursive: bool,
    directory: &Path,
) -> AppResult<Spec> {
    let mut spec = remote(host, true)?;
    private_directory(directory)?;
    let mut batch = tempfile::NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
    let local = quote_sftp(&local_sftp_path(local))?;
    let remote = quote_sftp(remote_path)?;
    let flag = if recursive { " -R" } else { "" };
    let command = if upload {
        format!("put{flag} {local} {remote}\nbye\n")
    } else {
        format!("get{flag} {remote} {local}\nbye\n")
    };
    batch
        .write_all(command.as_bytes())
        .map_err(|e| e.to_string())?;
    batch.flush().map_err(|e| e.to_string())?;
    // First value wins in OpenSSH: allow /dev/tty authentication prompts in batch mode.
    let mut args = vec![
        "-o".into(),
        "BatchMode=no".into(),
        "-b".into(),
        batch.path().to_string_lossy().into_owned(),
    ];
    args.extend(spec.args);
    spec.args = args;
    spec.batch = Some(batch);
    Ok(spec)
}
pub fn public_key(path: &str) -> AppResult<(PathBuf, String)> {
    let path = expand_home(path)?;
    let metadata = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if path.extension().is_none_or(|e| e != "pub") || metadata.len() > 16384 {
        return Err("Chỉ mở public key có đuôi .pub.".into());
    }
    let key = std::fs::read_to_string(&path)
        .map_err(|e| e.to_string())?
        .trim()
        .to_string();
    static PUBLIC: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"^(ssh-ed25519|ssh-rsa|ecdsa-sha2-\S+|sk-\S+) [A-Za-z0-9+/=]+( [^\r\n]*)?$",
        )
        .unwrap()
    });
    if !PUBLIC.is_match(&key) || key.contains(['\r', '\n']) {
        return Err("File này không chứa public key OpenSSH hợp lệ.".into());
    }
    Ok((path, key))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(unix)]
    fn file_browser_reuses_only_its_own_master_and_disables_fallback() {
        let host = crate::model::tests::host();
        let mut first = remote(&host, false).unwrap();
        let mut second = remote(&host, false).unwrap();
        share(&mut first, &host).unwrap();
        share(&mut second, &host).unwrap();
        let connection = first.connection.clone().unwrap();
        assert_ne!(
            connection.socket(),
            second.connection.as_ref().unwrap().socket()
        );
        let directory = connection.directory.path().to_path_buf();
        let mut transfer = remote(&host, true).unwrap();
        reuse(&mut transfer, connection.clone());
        assert_eq!(transfer.args[5], "BatchMode=yes");
        assert_eq!(transfer.args[7], "ProxyCommand=false");
        let output = std::process::Command::new(executable("ssh").unwrap())
            .args(["-G", "-F", "/dev/null"])
            .args(&transfer.args[..8])
            .arg(host.endpoint())
            .output()
            .unwrap();
        let output = String::from_utf8(output.stdout).unwrap();
        assert!(output.contains("controlmaster false\n"));
        assert!(output.contains("batchmode yes\n"));
        assert!(output.contains("proxycommand false\n"));
        drop(first);
        drop(transfer);
        drop(connection);
        assert!(!directory.exists());
    }
    #[test]
    fn ssh_keeps_authentication_and_host_checks() {
        let host = crate::model::tests::host();
        let spec = remote(&host, false).unwrap();
        assert!(spec.args.contains(&"PasswordAuthentication=no".into()));
        assert!(spec.args.contains(&"StrictHostKeyChecking=ask".into()));
        assert_eq!(&spec.args[spec.args.len() - 2..], ["--", "demo@192.0.2.10"]);
    }
    #[test]
    fn advanced_options_are_effective_and_session_commands_never_enter_sftp_arguments() {
        let directory = tempfile::tempdir().unwrap();
        let empty = directory.path().join("config");
        std::fs::write(&empty, b"").unwrap();
        let mut host = crate::model::tests::host();
        host.auth_method = AuthMethod::Agent;
        host.key_path.clear();
        host.ssh_options.compression = true;
        host.ssh_options.forward_agent = true;
        host.ssh_options.alive_interval = 12;
        host.ssh_options.alive_count_max = 4;
        host.ssh_options.command = "printf 'literal %s\\n' '日本語'".into();
        host.ssh_options.environment = vec![crate::model::EnvironmentVariable {
            name: "DATERM_TEST".into(),
            value: "literal".into(),
        }];
        let spec = remote(&host, false).unwrap();
        assert!(spec.args.contains(&"Compression=yes".into()));
        assert_eq!(spec.args.last(), Some(&host.ssh_options.command));
        let output = std::process::Command::new(executable("ssh").unwrap())
            .args(["-G", "-F"])
            .arg(&empty)
            .args(&spec.args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let text = String::from_utf8(output.stdout).unwrap();
        for line in [
            "compression yes",
            "forwardagent yes",
            "serveraliveinterval 12",
            "serveralivecountmax 4",
            "identitiesonly no",
            "identityfile none",
            "passwordauthentication no",
            "setenv DATERM_TEST=literal",
        ] {
            assert!(
                text.lines().any(|actual| {
                    actual == line
                        // Apple's OpenSSH reports enabled compression as UNKNOWN
                        // on macOS 15; the explicit argument is checked above.
                        || (cfg!(target_os = "macos")
                            && line == "compression yes"
                            && actual == "compression UNKNOWN")
                }),
                "Missing {line}: {text}"
            );
        }
        let sftp = remote(&host, true).unwrap();
        assert!(!sftp
            .args
            .iter()
            .any(|arg| arg.starts_with("SetEnv=") || arg == &host.ssh_options.command));
        assert!(!sftp.args.contains(&"ForwardAgent=yes".into()));
        assert!(sftp.args.contains(&"ForwardAgent=no".into()));
    }
    #[test]
    fn password_authentication_applies_to_ssh_sftp_and_transfers_without_keys() {
        let temp = tempfile::tempdir().unwrap();
        let mut host = crate::model::tests::host();
        host.auth_method = AuthMethod::Password;
        host.key_path.clear();
        let specs = [
            remote(&host, false).unwrap(),
            remote(&host, true).unwrap(),
            transfer(
                &host,
                &temp.path().join("upload"),
                "/remote",
                true,
                temp.path(),
            )
            .unwrap(),
            transfer(
                &host,
                &temp.path().join("download"),
                "/remote",
                false,
                temp.path(),
            )
            .unwrap(),
        ];
        for spec in specs {
            assert!(spec.args.contains(&"PasswordAuthentication=yes".into()));
            assert!(spec
                .args
                .contains(&"KbdInteractiveAuthentication=yes".into()));
            assert!(spec.args.contains(&"PubkeyAuthentication=no".into()));
            assert!(spec.args.contains(&"BatchMode=no".into()));
            assert!(spec.args.contains(&"StrictHostKeyChecking=ask".into()));
            assert!(!spec.args.contains(&"-i".into()));
        }
    }
    #[test]
    fn forwarding_is_target_terminal_only_and_standalone_runs_no_command_or_environment() {
        use crate::forwarding::{Forward, Kind};
        let key = tempfile::NamedTempFile::new().unwrap();
        let mut host = crate::model::tests::host();
        host.key_path = key.path().to_str().unwrap().into();
        host.ssh_options.forwards = vec![Forward {
            kind: Kind::Local,
            bind_address: "::1".into(),
            listen_port: 12345,
            destination_host: "2001:db8::1".into(),
            destination_port: 5432,
        }];
        host.ssh_options.command = "must-not-run-for-tunnel".into();
        host.ssh_options.environment = vec![crate::model::EnvironmentVariable {
            name: "DATERM_TEST".into(),
            value: "ignored".into(),
        }];
        let shell = remote(&host, false).unwrap();
        assert!(shell.args.contains(&"-L".into()));
        assert!(shell
            .args
            .contains(&"[::1]:12345:[2001:db8::1]:5432".into()));
        let only = tunnel(&host).unwrap();
        for flag in [
            "-N",
            "-T",
            "ExitOnForwardFailure=yes",
            "ClearAllForwardings=no",
        ] {
            assert!(only.args.contains(&flag.into()));
        }
        assert!(!only.args.contains(&"-tt".into()));
        assert!(!only
            .args
            .iter()
            .any(|v| v.contains("DATERM_TEST") || v.contains("must-not-run-for-tunnel")));
        let sftp = remote(&host, true).unwrap();
        assert!(!sftp.args.contains(&"-L".into()));
        assert!(sftp.args.contains(&"ClearAllForwardings=yes".into()));
        let mut gateway = host.clone();
        gateway.id = uuid::Uuid::new_v4().to_string();
        let mut routed = remote(&host, false).unwrap();
        via(&mut routed, &[gateway, host]).unwrap();
        let config =
            std::fs::read_to_string(routed.gateway.as_ref().unwrap().path().join("route.conf"))
                .unwrap();
        assert!(!config.contains("LocalForward"));
        assert!(!config.contains("12345"));
        assert!(config.contains("ClearAllForwardings yes"));
    }
    #[cfg(unix)]
    #[test]
    fn openssh_resolves_the_selected_authentication_method() {
        for method in [AuthMethod::Key, AuthMethod::Password] {
            let mut host = crate::model::tests::host();
            host.auth_method = method;
            let mut cmd = std::process::Command::new(executable("ssh").unwrap());
            cmd.args(["-G", "-F", "/dev/null"])
                .args(options(&host).unwrap())
                .arg(host.endpoint());
            let result = cmd.output().unwrap();
            assert!(result.status.success());
            let output = String::from_utf8(result.stdout).unwrap();
            let enabled = if method == AuthMethod::Password {
                "yes"
            } else {
                "no"
            };
            assert!(output
                .lines()
                .any(|line| line == format!("passwordauthentication {enabled}")));
            assert!(output
                .lines()
                .any(|line| line == format!("kbdinteractiveauthentication {enabled}")));
            assert!(output.lines().any(|line| line == "batchmode no"));
            assert!(output
                .lines()
                .any(|line| line == "stricthostkeychecking ask"));
        }
    }
    #[test]
    fn paths_are_quoted_without_shell_evaluation() {
        assert_eq!(
            quote_sftp("/tmp/a [1] \"x\" $HOME; test").unwrap(),
            "\"/tmp/a [1] \\\"x\\\" $HOME; test\""
        );
        assert!(quote_sftp("file\n!command").is_err());
        assert!(quote_sftp("file\0name").is_err());
    }
    #[test]
    fn public_reader_never_returns_private_key() {
        let temp = tempfile::tempdir().unwrap();
        let p = temp.path().join("key.pub");
        std::fs::write(&p, "-----BEGIN OPENSSH PRIVATE KEY-----").unwrap();
        assert!(public_key(p.to_str().unwrap()).is_err());
        std::fs::write(&p, "ssh-ed25519 AAAATEST demo-test\n").unwrap();
        assert!(public_key(p.to_str().unwrap()).is_ok());
    }
    #[cfg(unix)]
    #[test]
    fn jump_profiles_have_independent_effective_authentication_and_safe_config_arguments() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("key with spaces 'quote' %.key");
        std::fs::write(&path, b"fixture").unwrap();
        let mut key = crate::model::tests::host();
        key.key_path = path.to_str().unwrap().into();
        let mut password = crate::model::tests::host();
        password.auth_method = AuthMethod::Password;
        password.hostname = "gateway.example".into();
        let target = crate::model::tests::host();
        let mut spec = remote(&target, false).unwrap();
        via(&mut spec, &[key.clone(), password.clone(), target]).unwrap();
        assert_eq!(&spec.args[..2], ["-F", "route.conf"]);
        let directory = spec.gateway.as_ref().unwrap().path().to_path_buf();
        let file = directory.join("route.conf");
        let contents = std::fs::read_to_string(&file).unwrap();
        assert!(contents.contains("Host * !daterm-jump-*"));
        // The tests do not evaluate the user's configuration or any Match exec rules.
        std::fs::write(
            &file,
            contents
                .lines()
                .filter(|line| !line.trim_start().starts_with("Include "))
                .collect::<Vec<_>>()
                .join("\n")
                + "\n",
        )
        .unwrap();
        for (gateway, auth) in [(&key, "no"), (&password, "yes")] {
            let result = std::process::Command::new(executable("ssh").unwrap())
                .current_dir(&directory)
                .args(["-G", "-F", "route.conf"])
                .arg(jump_alias(gateway))
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            let output = String::from_utf8(result.stdout).unwrap();
            assert!(output.contains(&format!("passwordauthentication {auth}\n")));
            assert!(output.contains(&format!("hostname {}\n", gateway.hostname)));
            assert!(output.contains("stricthostkeychecking ask\n"));
            assert!(output.contains("forwardagent no\n"));
        }
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(config_value("bad\nHost *").is_err());
        assert!(config_value("${HOME}/key").is_err());
        drop(spec);
        assert!(!directory.exists());
    }
}
