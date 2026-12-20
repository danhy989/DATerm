//! Persistent SFTP channel for platforms without OpenSSH connection multiplexing (Windows).
//! One private `ssh -s sftp` process serves the file pane and background transfers of one
//! SSH tab. It is started on first use, authenticated through the askpass bridge, serialised
//! by a mutex, and dropped (process killed) when the tab's connection is released.
//!
//! The channel can be switched to root: the server then runs `sudo -S ... sftp-server`. The
//! sudo password travels only over the encrypted SSH stdin, is never written to disk, and is
//! kept (zeroized on drop) only so a dropped connection can be reopened without asking again.
use super::{Client, TransferControl};
use crate::{command::Spec, model::AppResult};
use std::{
    io::{Read, Write},
    path::PathBuf,
    process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use zeroize::Zeroizing;

const READY: &str = "DATERM-SUDO-READY";
/// Printed before sudo starts, so the password is sent only once SSH login has finished and
/// a wrong password cannot be mistaken for a slow login. sudo reads exactly one line from
/// stdin (`-S`), ignores cached credentials (`-k`), and then execs the first sftp-server found.
const SUDO_COMMAND: &str = "echo DATERM-SUDO-READY; exec sudo -S -k -p '' sh -c 'for p in /usr/lib/openssh/sftp-server /usr/libexec/openssh/sftp-server /usr/lib/ssh/sftp-server /usr/libexec/sftp-server /usr/lib/sftp-server; do if [ -x $p ]; then exec $p; fi; done; echo sftp-server not found >&2; exit 127'";
const SUDO_HANDSHAKE: Duration = Duration::from_secs(10);

struct Killer(Arc<Mutex<Child>>);
impl Drop for Killer {
    fn drop(&mut self) {
        let mut child = self.0.lock().unwrap();
        let _ = child.kill();
        let _ = child.wait();
    }
}
struct Live {
    child: Arc<Mutex<Child>>,
    client: Client<ChildStdout, ChildStdin>,
    _killer: Killer,
}

#[derive(Default)]
struct State {
    live: Option<Live>,
    sudo: Option<Zeroizing<String>>,
}

pub struct Remote {
    executable: PathBuf,
    /// Options, `--` and the endpoint; the subsystem flag and remote command are added per mode.
    args: Vec<String>,
    gateway: Option<tempfile::TempDir>,
    authentication: Option<Arc<crate::auth::Askpass>>,
    state: Mutex<State>,
}

impl Remote {
    pub fn new(spec: Spec) -> Self {
        Self {
            executable: spec.executable,
            args: spec.args,
            gateway: spec.gateway,
            authentication: spec.authentication,
            state: Mutex::new(State::default()),
        }
    }

    fn command_args(&self, sudo: bool) -> Vec<String> {
        let mut args = self.args.clone();
        if !sudo {
            let split = args.iter().rposition(|a| a == "--").unwrap_or(args.len());
            args.insert(split, "-s".into());
        }
        args.push(if sudo { SUDO_COMMAND.into() } else { "sftp".into() });
        args
    }

    fn spawn(&self, sudo: Option<&str>) -> AppResult<Live> {
        let mut command = Command::new(&self.executable);
        command
            .args(self.command_args(sudo.is_some()))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(if sudo.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            });
        if let Some(authentication) = &self.authentication {
            command
                .env(
                    "SSH_ASKPASS",
                    std::env::current_exe().map_err(|e| e.to_string())?,
                )
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env("DISPLAY", "daterm:0")
                .env("DATERM_ASKPASS_MODE", "1")
                .env("DATERM_ASKPASS_ADDRESS", &authentication.address)
                .env("DATERM_ASKPASS_TOKEN", &authentication.token);
        }
        if let Some(gateway) = &self.gateway {
            command.current_dir(gateway.path());
        } else if let Some(home) = dirs::home_dir() {
            command.current_dir(home);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = command.spawn().map_err(|e| e.to_string())?;
        let input = child.stdin.take().ok_or("Không mở được SFTP stdin.")?;
        let mut output = child.stdout.take().ok_or("Không mở được SFTP stdout.")?;
        let stderr = child.stderr.take();
        let child = Arc::new(Mutex::new(child));
        // Dropping the killer on any error below ends ssh if login or the subsystem failed.
        let killer = Killer(child.clone());
        let Some(password) = sudo else {
            let mut client = Client::unconnected(output, input);
            client.handshake()?;
            return Ok(Live {
                child,
                client,
                _killer: killer,
            });
        };
        if wait_ready(&mut output).is_err() {
            drop(killer);
            return Err(format!(
                "Không kết nối được SSH để dùng sudo.{}",
                detail(stderr, true)
            ));
        }
        let mut client = Client::unconnected(output, input);
        let mut line = Zeroizing::new(String::with_capacity(password.len() + 1));
        line.push_str(password);
        line.push('\n');
        client
            .writer
            .write_all(line.as_bytes())
            .and_then(|_| client.writer.flush())
            .map_err(|e| e.to_string())?;
        // A wrong password makes sudo read the SFTP INIT bytes as another attempt and wait
        // for a newline forever; the watchdog turns that into a prompt, explicit failure.
        let (done, wait) = mpsc::channel::<()>();
        let watched = child.clone();
        std::thread::spawn(move || {
            if wait.recv_timeout(SUDO_HANDSHAKE) == Err(mpsc::RecvTimeoutError::Timeout) {
                let _ = watched.lock().unwrap().kill();
            }
        });
        let result = client.handshake();
        let _ = done.send(());
        if result.is_err() {
            drop(killer);
            return Err(sudo_error(&detail(stderr, false)));
        }
        if let Some(mut stderr) = stderr {
            std::thread::spawn(move || {
                let _ = std::io::copy(&mut stderr, &mut std::io::sink());
            });
        }
        Ok(Live {
            child,
            client,
            _killer: killer,
        })
    }

    pub(super) fn run<T>(
        &self,
        control: Option<&TransferControl>,
        operation: impl FnOnce(&mut Client<ChildStdout, ChildStdin>) -> AppResult<T>,
    ) -> AppResult<T> {
        let mut state = self.state.lock().unwrap();
        if let Some(control) = control {
            control.check()?;
        }
        if state.live.is_none() {
            let live = self.spawn(state.sudo.as_ref().map(|password| password.as_str()))?;
            state.live = Some(live);
        }
        let live = state.live.as_mut().unwrap();
        if let Some(control) = control {
            if let Err(error) = control.attach(live.child.clone()) {
                state.live = None;
                return Err(error);
            }
        }
        let result = operation(&mut live.client);
        if let Some(control) = control {
            control.detach();
        }
        // Keep the login only if the stream is still in sync. A cancelled or broken
        // transfer leaves stale packets, so the next request would fail its id check.
        if result.is_ok() || live.client.realpath("/").is_ok() {
            return result;
        }
        state.live = None;
        result
    }

    /// Reopen the channel as root. The password is checked immediately and kept only on success.
    pub fn enable_sudo(&self, password: &str) -> AppResult<()> {
        let mut state = self.state.lock().unwrap();
        state.live = None;
        state.sudo = None;
        let live = self.spawn(Some(password))?;
        state.live = Some(live);
        state.sudo = Some(Zeroizing::new(password.to_string()));
        Ok(())
    }

    /// Return to the login user's own permissions.
    pub fn disable_sudo(&self) {
        let mut state = self.state.lock().unwrap();
        state.live = None;
        state.sudo = None;
    }
}

fn wait_ready(output: &mut ChildStdout) -> AppResult<()> {
    let (mut line, mut total, mut byte) = (Vec::new(), 0usize, [0u8; 1]);
    loop {
        if output.read(&mut byte).map_err(|e| e.to_string())? == 0 || total > 16 * 1024 {
            return Err("SSH đã đóng trước khi sẵn sàng.".into());
        }
        total += 1;
        if byte[0] == b'\n' {
            if String::from_utf8_lossy(&line).trim_end() == READY {
                return Ok(());
            }
            line.clear();
        } else {
            line.push(byte[0]);
        }
    }
}

/// First bytes of stderr, printable only. Never contains the password: it only goes to stdin.
fn detail(stderr: Option<ChildStderr>, prefixed: bool) -> String {
    let mut bytes = Vec::new();
    if let Some(stderr) = stderr {
        let _ = stderr.take(2048).read_to_end(&mut bytes);
    }
    let text: String = String::from_utf8_lossy(&bytes)
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(300)
        .collect();
    let text = text.trim();
    if text.is_empty() {
        String::new()
    } else if prefixed {
        format!(" {text}")
    } else {
        text.to_string()
    }
}

fn sudo_error(stderr: &str) -> String {
    let lower = stderr.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    if has(&["not found"]) && lower.contains("sftp-server") {
        "Không tìm thấy sftp-server trên server nên không thể dùng sudo.".into()
    } else if has(&["not in the sudoers", "may not run sudo", "not allowed to execute"]) {
        "Tài khoản này không có quyền chạy sudo trên server.".into()
    } else if has(&["tty"]) {
        "Server yêu cầu terminal để chạy sudo (requiretty) nên không thể dùng chế độ sudo.".into()
    } else if has(&[
        "incorrect password",
        "try again",
        "no password was provided",
        "a password is required",
    ]) || stderr.is_empty()
    {
        "Mật khẩu sudo không đúng, hoặc sudo không hỏi mật khẩu trên tài khoản này.".into()
    } else {
        format!("Không mở được SFTP bằng sudo: {stderr}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sudo_failures_are_explained_without_echoing_secrets() {
        assert!(sudo_error("Sorry, try again.\nsudo: 3 incorrect password attempts")
            .contains("Mật khẩu sudo không đúng"));
        assert!(sudo_error("anh is not in the sudoers file.").contains("không có quyền"));
        assert!(sudo_error("sudo: a terminal is required to read the password; tty").contains("requiretty"));
        assert!(sudo_error("sftp-server not found").contains("sftp-server"));
        assert!(sudo_error("").contains("Mật khẩu sudo không đúng"));
        assert!(sudo_error("weird failure").contains("weird failure"));
    }
    #[test]
    fn channel_arguments_select_the_subsystem_or_the_sudo_command() {
        let remote = Remote::new(Spec {
            executable: "ssh".into(),
            args: ["-o", "BatchMode=no", "-p", "22", "-T", "--", "root@example"]
                .map(String::from)
                .to_vec(),
            batch: None,
            connection: None,
            authentication: None,
            gateway: None,
        });
        let normal = remote.command_args(false);
        assert_eq!(&normal[normal.len() - 4..], ["-s", "--", "root@example", "sftp"]);
        let sudo = remote.command_args(true);
        assert!(!sudo.contains(&"-s".to_string()));
        assert_eq!(sudo[sudo.len() - 2], "root@example");
        assert!(sudo.last().unwrap().starts_with("echo DATERM-SUDO-READY; exec sudo -S -k"));
        assert!(!SUDO_COMMAND.contains('"'));
    }
    #[test]
    fn ready_marker_is_found_after_login_noise_and_missing_marker_fails() {
        // wait_ready needs a real pipe; exercise the parsing through a child that prints noise first.
        let shell = if cfg!(windows) { "cmd" } else { "sh" };
        let script = if cfg!(windows) { ["/C", "echo banner & echo DATERM-SUDO-READY"] } else { ["-c", "echo banner; echo DATERM-SUDO-READY"] };
        let mut child = Command::new(shell).args(script).stdout(Stdio::piped()).spawn().unwrap();
        let mut output = child.stdout.take().unwrap();
        assert!(wait_ready(&mut output).is_ok());
        let _ = child.wait();
        let none = if cfg!(windows) { ["/C", "echo banner"] } else { ["-c", "echo banner"] };
        let mut child = Command::new(shell).args(none).stdout(Stdio::piped()).spawn().unwrap();
        let mut output = child.stdout.take().unwrap();
        assert!(wait_ready(&mut output).is_err());
        let _ = child.wait();
    }
}
