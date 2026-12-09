use crate::{command::Spec, model::AppResult};
use base64::{engine::general_purpose::STANDARD, Engine};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
};

pub type EventSink = Arc<dyn Fn(Value) + Send + Sync>;
#[derive(Default)]
pub struct Terminals {
    sessions: Arc<Mutex<HashMap<String, Arc<Session>>>>,
    transfers: Arc<Mutex<HashMap<String, Arc<crate::sftp::TransferControl>>>>,
}
struct Session {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    ended: AtomicBool,
    pid: Option<u32>,
    connection: Option<Arc<crate::command::Connection>>,
    _authentication: Option<Arc<crate::auth::Askpass>>,
}
impl Session {
    fn stop(&self) {
        if self.ended.swap(true, Ordering::SeqCst) {
            return;
        }
        // Unix shells and SSH have a process group; terminate descendants too.
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        let _ = self.killer.lock().unwrap().kill();
        self.writer.lock().unwrap().take();
    }
}
impl Terminals {
    pub fn start(
        &self,
        id: String,
        spec: Spec,
        cols: u16,
        rows: u16,
        sink: EventSink,
    ) -> AppResult<()> {
        if uuid::Uuid::parse_str(&id).is_err() {
            return Err("ID phiên không hợp lệ.".into());
        }
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.len() + self.transfers.lock().unwrap().len() >= 32
            || sessions.contains_key(&id) || self.transfers.lock().unwrap().contains_key(&id) {
            return Err("Tối đa 32 phiên đang chạy; hãy đóng bớt tab.".into());
        }
        let pty = native_pty_system()
            .openpty(size(cols, rows))
            .map_err(|e| e.to_string())?;
        let mut cmd = CommandBuilder::new(&spec.executable);
        cmd.args(&spec.args);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        if let Some(authentication) = &spec.authentication {
            cmd.env(
                "SSH_ASKPASS",
                std::env::current_exe().map_err(|e| e.to_string())?,
            );
            cmd.env("SSH_ASKPASS_REQUIRE", "force");
            cmd.env("DISPLAY", "daterm:0");
            cmd.env("DATERM_ASKPASS_MODE", "1");
            cmd.env("DATERM_ASKPASS_ADDRESS", &authentication.address);
            cmd.env("DATERM_ASKPASS_TOKEN", &authentication.token);
        }
        if let Some(gateway) = &spec.gateway {
            cmd.cwd(gateway.path());
        } else if let Some(home) = dirs::home_dir() {
            cmd.cwd(home);
        }
        let mut reader = pty.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = pty.master.take_writer().map_err(|e| e.to_string())?;
        let mut child = pty
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Không mở được terminal: {e}"))?;
        drop(pty.slave);
        let session = Arc::new(Session {
            pid: child.process_id(),
            master: Mutex::new(pty.master),
            writer: Mutex::new(Some(writer)),
            killer: Mutex::new(child.clone_killer()),
            ended: AtomicBool::new(false),
            connection: spec.connection.clone(),
            _authentication: spec.authentication.clone(),
        });
        sessions.insert(id.clone(), session.clone());
        drop(sessions);
        let data_sink = sink.clone();
        let data_id = id.clone();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let mut bytes = [0u8; 32768];
            loop {
                match reader.read(&mut bytes) {
                    Ok(0) => break,
                    Ok(count) => data_sink(
                        json!({"type":"data", "id":data_id, "data": STANDARD.encode(&bytes[..count])}),
                    ),
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            let _ = done_tx.send(());
        });
        let sessions = self.sessions.clone();
        thread::spawn(move || {
            let code = child.wait().map(|s| s.exit_code()).unwrap_or(255);
            session.ended.store(true, Ordering::SeqCst);
            let _ = done_rx.recv_timeout(std::time::Duration::from_secs(1));
            sessions.lock().unwrap().remove(&id);
            drop(spec.batch); // Secure temporary SFTP command file lives until the child exits.
            drop(spec.gateway); // Jump children inherit this directory and read route.conf here.
            sink(json!({"type":"exit", "id":id, "code":code}));
        });
        Ok(())
    }
    pub fn start_transfer(
        &self,
        id: String,
        request: crate::sftp::CopyRequest,
        sink: EventSink,
    ) -> AppResult<()> {
        if uuid::Uuid::parse_str(&id).is_err() {
            return Err("ID phiên không hợp lệ.".into());
        }
        let sessions = self.sessions.lock().unwrap();
        let mut transfers = self.transfers.lock().unwrap();
        if sessions.len() + transfers.len() >= 32 || sessions.contains_key(&id) || transfers.contains_key(&id) {
            return Err("Tối đa 32 phiên đang chạy; hãy đóng bớt tab.".into());
        }
        let control = Arc::new(crate::sftp::TransferControl::default());
        transfers.insert(id.clone(),control.clone());
        drop(transfers); drop(sessions);
        let transfers = self.transfers.clone();
        thread::spawn(move || {
            let result = request.run(&control,&id,&sink);
            if let Err(error) = &result {
                if !control.cancelled() { sink(json!({"type":"error","id":id,"message":error})); }
            }
            transfers.lock().unwrap().remove(&id);
            sink(json!({"type":"exit","id":id,"code":if result.is_ok() {0} else {1}}));
        });
        Ok(())
    }
    pub fn input(&self, id: &str, data: &[u8]) -> AppResult<bool> {
        if data.len() > 1024 * 1024 {
            return Err("Nội dung paste quá lớn (tối đa 1 MB).".into());
        }
        let session = self.sessions.lock().unwrap().get(id).cloned();
        if let Some(session) = session {
            if !session.ended.load(Ordering::SeqCst) {
                if let Some(writer) = session.writer.lock().unwrap().as_mut() {
                    writer.write_all(data).map_err(|e| e.to_string())?;
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> AppResult<()> {
        if let Some(session) = self.sessions.lock().unwrap().get(id).cloned() {
            session
                .master
                .lock()
                .unwrap()
                .resize(size(cols, rows))
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    pub fn close(&self, id: &str) {
        if let Some(control) = self.transfers.lock().unwrap().remove(id) { control.stop(); }
        if let Some(session) = self.sessions.lock().unwrap().remove(id) {
            session.stop();
        }
    }
    pub fn count(&self) -> usize {
        self.sessions.lock().unwrap().len() + self.transfers.lock().unwrap().len()
    }
    pub fn connection(&self, id: &str) -> AppResult<Arc<crate::command::Connection>> {
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .filter(|session| !session.ended.load(Ordering::SeqCst))
            .and_then(|session| session.connection.clone())
            .ok_or_else(|| "Phiên SSH đã đóng hoặc không hỗ trợ khung SFTP.".into())
    }
    pub fn stop_all(&self) {
        let transfers: Vec<_> = self.transfers.lock().unwrap().drain().map(|(_,control)|control).collect();
        for control in transfers { control.stop(); }
        let sessions: Vec<_> = self
            .sessions
            .lock()
            .unwrap()
            .drain()
            .map(|(_, s)| s)
            .collect();
        for session in sessions {
            session.stop();
        }
    }
}
fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(2, 1000),
        rows: rows.clamp(2, 1000),
        pixel_width: 0,
        pixel_height: 0,
    }
}
impl Drop for Terminals {
    fn drop(&mut self) {
        self.stop_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};
    fn capture() -> (EventSink, std::sync::mpsc::Receiver<Value>) {
        let (tx, rx) = std::sync::mpsc::channel();
        (
            Arc::new(move |v| {
                let _ = tx.send(v);
            }),
            rx,
        )
    }
    fn read_to_exit(rx: &std::sync::mpsc::Receiver<Value>) -> (String, u64) {
        read_to_exit_with_terminal(rx, None)
    }
    fn read_to_exit_with_terminal(
        rx: &std::sync::mpsc::Receiver<Value>,
        terminal: Option<(&Terminals, &str)>,
    ) -> (String, u64) {
        let mut bytes = Vec::new();
        let mut cursor_replies = 0;
        let deadline = Instant::now() + Duration::from_secs(if cfg!(windows) { 30 } else { 10 });
        loop {
            let event = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|error| {
                    panic!(
                        "Terminal timed out: {error}; output: {:?}",
                        String::from_utf8_lossy(&bytes)
                    )
                });
            if event["type"] == "exit" {
                return (
                    String::from_utf8(bytes).unwrap(),
                    event["code"].as_u64().unwrap(),
                );
            }
            bytes.extend(STANDARD.decode(event["data"].as_str().unwrap()).unwrap());
            if let Some((manager, id)) = terminal {
                // ConPTY requests a cursor position before starting a shell. The
                // app's xterm answers this; emulate that terminal in this test.
                let requests = bytes
                    .windows(4)
                    .filter(|chunk| *chunk == b"\x1b[6n")
                    .count();
                while cursor_replies < requests {
                    manager.input(id, b"\x1b[1;1R").unwrap();
                    cursor_replies += 1;
                }
            }
        }
    }
    #[cfg(unix)]
    #[test]
    fn real_pty_input_resize_and_exit_status() {
        let manager = Terminals::default();
        let id = uuid::Uuid::new_v4().to_string();
        let (sink, rx) = capture();
        let spec = Spec { executable: "/bin/sh".into(), args: vec!["-c".into(), "test -t 0 || exit 99; printf READY; read value; stty size; printf 'GOT:%s' \"$value\"; exit 7".into()], batch: None, connection: None, authentication: None, gateway: None };
        manager.start(id.clone(), spec, 80, 24, sink).unwrap();
        manager.resize(&id, 120, 40).unwrap();
        assert!(manager.input(&id, "xin chào\n".as_bytes()).unwrap());
        let (output, code) = read_to_exit(&rx);
        assert_eq!(code, 7);
        assert!(output.contains("40 120"));
        assert!(output.contains("GOT:xin chào"));
        assert_eq!(manager.count(), 0);
        assert!(!manager.input(&id, b"late input").unwrap());
    }
    #[test]
    fn close_terminates_a_running_process() {
        let manager = Terminals::default();
        let id = uuid::Uuid::new_v4().to_string();
        let (sink, rx) = capture();
        let spec = if cfg!(windows) {
            let mut spec = crate::command::local().unwrap();
            spec.args = vec![
                "-NoProfile".into(),
                "-NoLogo".into(),
                "-NonInteractive".into(),
                "-Command".into(),
                "Start-Sleep -Seconds 30".into(),
            ];
            spec
        } else {
            Spec {
                executable: "/bin/sleep".into(),
                args: vec!["30".into()],
                batch: None,
                connection: None,
                authentication: None,
                gateway: None,
            }
        };
        manager.start(id.clone(), spec, 80, 24, sink).unwrap();
        manager.close(&id);
        let (_, code) = read_to_exit(&rx);
        assert_ne!(code, 0);
        assert_eq!(manager.count(), 0);
    }
    #[cfg(windows)]
    #[test]
    fn conpty_runs_powershell_and_preserves_exit_code() {
        let manager = Terminals::default();
        let id = uuid::Uuid::new_v4().to_string();
        let (sink, rx) = capture();
        let mut spec = crate::command::local().unwrap();
        spec.args = vec![
            "-NoProfile".into(),
            "-NoLogo".into(),
            "-NonInteractive".into(),
            "-Command".into(),
            "Write-Output 'DATerm Windows PTY'; exit 7".into(),
        ];
        manager.start(id.clone(), spec, 80, 24, sink).unwrap();
        let (output, code) = read_to_exit_with_terminal(&rx, Some((&manager, &id)));
        assert_eq!(code, 7);
        assert!(output.contains("DATerm Windows PTY"));
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn batch_sftp_can_prompt_for_key_passphrase() {
        batch_sftp_authentication_prompt(crate::model::AuthMethod::Key);
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn batch_sftp_can_prompt_for_password_without_echoing_it() {
        batch_sftp_authentication_prompt(crate::model::AuthMethod::Password);
    }
    #[cfg(target_os = "macos")]
    fn batch_sftp_authentication_prompt(method: crate::model::AuthMethod) {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let transport = temp.path().join("transport");
        std::fs::write(&transport, "#!/bin/sh\nstty -echo < /dev/tty\nprintf 'Authentication: ' > /dev/tty\nIFS= read -r value < /dev/tty\nstty echo < /dev/tty\ntest \"$value\" = 'test-only' || exit 42\nexec /usr/libexec/sftp-server\n").unwrap();
        std::fs::set_permissions(&transport, std::fs::Permissions::from_mode(0o700)).unwrap();
        let source = temp.path().join("source.txt");
        let target = temp.path().join("target.txt");
        std::fs::write(&source, b"DATerm").unwrap();
        let mut host = crate::model::tests::host();
        host.auth_method = method;
        if method == crate::model::AuthMethod::Password {
            host.key_path.clear();
            host.check_authentication().unwrap();
        }
        let mut spec =
            crate::command::transfer(&host, &target, source.to_str().unwrap(), false, temp.path())
                .unwrap();
        spec.args.splice(
            0..0,
            ["-S".into(), transport.to_string_lossy().into_owned()],
        );
        let manager = Terminals::default();
        let id = uuid::Uuid::new_v4().to_string();
        let (sink, rx) = capture();
        manager.start(id.clone(), spec, 80, 24, sink).unwrap();
        let mut prompt = Vec::new();
        loop {
            let event = rx.recv_timeout(Duration::from_secs(10)).unwrap();
            assert_ne!(
                event["type"], "exit",
                "Authentication prompt was not reached"
            );
            prompt.extend(STANDARD.decode(event["data"].as_str().unwrap()).unwrap());
            if String::from_utf8_lossy(&prompt).contains("Authentication:") {
                break;
            }
        }
        manager.input(&id, b"test-only\n").unwrap();
        let (output, code) = read_to_exit(&rx);
        assert_eq!(code, 0, "{output}");
        assert!(
            !output.contains("test-only"),
            "Credentials must not be echoed"
        );
        assert_eq!(std::fs::read(target).unwrap(), b"DATerm");
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn real_sftp_roundtrip_and_failure_status() {
        use crate::{command, model::tests::host};
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source [1] \"quoted\" tiếng Việt.txt");
        let target = temp.path().join("target [2].txt");
        let download = temp.path().join("download.txt");
        std::fs::write(&source, "DATerm SFTP 🔑").unwrap();
        for (local, remote, upload, expected) in [
            (&source, &target, true, 0),
            (&download, &target, false, 0),
            (&download, &temp.path().join("missing"), false, 1),
        ] {
            let mut spec = command::transfer(
                &host(),
                local,
                remote.to_str().unwrap(),
                upload,
                temp.path(),
            )
            .unwrap();
            spec.args = vec![
                "-D".into(),
                "/usr/libexec/sftp-server".into(),
                "-b".into(),
                spec.batch
                    .as_ref()
                    .unwrap()
                    .path()
                    .to_string_lossy()
                    .into_owned(),
            ];
            let manager = Terminals::default();
            let (sink, rx) = capture();
            manager
                .start(uuid::Uuid::new_v4().to_string(), spec, 80, 24, sink)
                .unwrap();
            let (output, code) = read_to_exit(&rx);
            assert_eq!(code, expected, "{output}");
        }
        assert_eq!(
            std::fs::read(&download).unwrap(),
            std::fs::read(&source).unwrap()
        );
    }
}
