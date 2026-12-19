//! Persistent SFTP channel for platforms without OpenSSH connection multiplexing (Windows).
//! One private `ssh -s sftp` process serves the file pane and background transfers of one
//! SSH tab. It is started on first use, authenticated through the askpass bridge, serialised
//! by a mutex, and dropped (process killed) when the tab's connection is released.
use super::{Client, TransferControl};
use crate::{command::Spec, model::AppResult};
use std::{
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{Arc, Mutex},
};

struct Live {
    child: Arc<Mutex<Child>>,
    client: Client<ChildStdout, ChildStdin>,
}
impl Drop for Live {
    fn drop(&mut self) {
        let mut child = self.child.lock().unwrap();
        let _ = child.kill();
        let _ = child.wait();
    }
}

pub struct Remote {
    executable: PathBuf,
    args: Vec<String>,
    gateway: Option<tempfile::TempDir>,
    authentication: Option<Arc<crate::auth::Askpass>>,
    live: Mutex<Option<Live>>,
}

impl Remote {
    pub fn new(spec: Spec) -> Self {
        Self {
            executable: spec.executable,
            args: spec.args,
            gateway: spec.gateway,
            authentication: spec.authentication,
            live: Mutex::new(None),
        }
    }

    fn spawn(&self) -> AppResult<Live> {
        let mut command = Command::new(&self.executable);
        command
            .args(&self.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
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
        let output = child.stdout.take().ok_or("Không mở được SFTP stdout.")?;
        let child = Arc::new(Mutex::new(child));
        // Dropping `live` on error kills ssh if authentication or the subsystem failed.
        let mut live = Live {
            child,
            client: Client::unconnected(output, input),
        };
        live.client.handshake()?;
        Ok(live)
    }

    pub(super) fn run<T>(
        &self,
        control: Option<&TransferControl>,
        operation: impl FnOnce(&mut Client<ChildStdout, ChildStdin>) -> AppResult<T>,
    ) -> AppResult<T> {
        let mut guard = self.live.lock().unwrap();
        if let Some(control) = control {
            control.check()?;
        }
        if guard.is_none() {
            *guard = Some(self.spawn()?);
        }
        let live = guard.as_mut().unwrap();
        if let Some(control) = control {
            if let Err(error) = control.attach(live.child.clone()) {
                *guard = None;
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
        *guard = None;
        result
    }
}
