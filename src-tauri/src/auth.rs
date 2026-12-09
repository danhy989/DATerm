//! OpenSSH askpass bridge. Secrets travel through an authenticated loopback pipe,
//! never command arguments, environment variables, terminal output or hosts.json.
use crate::{
    model::{AppResult, Host},
    terminal::EventSink,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};
use zeroize::{Zeroize, Zeroizing};

const SERVICE: &str = "org.daterm.desktop.ssh-password";
static VAULT: Mutex<()> = Mutex::new(());
fn account(host: &Host) -> String {
    format!(
        "{}:{}@{}:{}",
        host.id, host.username, host.hostname, host.port
    )
}
fn entry(host: &Host) -> AppResult<keyring::Entry> {
    // Select only the native store we use on each OS. Initialization failures
    // remain retryable, e.g. when a Linux Secret Service is unlocked later.
    if keyring::get_default_store().is_none() {
        #[cfg(target_os = "macos")]
        let store = apple_native_keyring_store::keychain::Store::new();
        #[cfg(windows)]
        let store = windows_native_keyring_store::Store::new();
        #[cfg(target_os = "linux")]
        let store = dbus_secret_service_keyring_store::Store::new();
        let store =
            store.map_err(|_| "Không mở được kho mật khẩu của hệ điều hành.".to_string())?;
        keyring::set_default_store(store);
    }
    keyring::Entry::new(SERVICE, &account(host))
        .map_err(|_| "Không mở được kho mật khẩu của hệ điều hành.".into())
}
fn load(host: &Host) -> AppResult<Option<Zeroizing<String>>> {
    let _lock = VAULT.lock().unwrap();
    match entry(host)?.get_password() {
        Ok(value) => Ok(Some(Zeroizing::new(value))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("Không đọc được kho mật khẩu. Hãy mở khoá Keychain / Credential Manager / Secret Service.".into()),
    }
}
fn save(host: &Host, value: &str) -> AppResult<()> {
    let _lock = VAULT.lock().unwrap();
    entry(host)?.set_password(value).map_err(|_| {
        "Đăng nhập vẫn tiếp tục nhưng không lưu được mật khẩu vào kho bảo mật của hệ điều hành."
            .into()
    })
}
pub fn forget(host: &Host) -> AppResult<()> {
    let _lock = VAULT.lock().unwrap();
    match entry(host)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("Không xoá được mật khẩu trong kho bảo mật của hệ điều hành.".into()),
    }
}
pub fn same_account(a: &Host, b: &Host) -> bool {
    account(a) == account(b) && a.auth_method == b.auth_method
}

#[derive(Deserialize)]
pub struct Answer {
    pub value: Option<String>,
    #[serde(default)]
    pub remember: bool,
}
impl Drop for Answer {
    fn drop(&mut self) {
        if let Some(value) = &mut self.value {
            value.zeroize();
        }
    }
}
#[derive(Default)]
pub struct Prompts(Mutex<HashMap<String, mpsc::SyncSender<Answer>>>);
impl Prompts {
    pub fn answer(&self, id: &str, answer: Answer) -> AppResult<()> {
        self.0
            .lock()
            .unwrap()
            .remove(id)
            .ok_or("Yêu cầu đăng nhập đã kết thúc.")?
            .send(answer)
            .map_err(|_| "Yêu cầu đăng nhập đã kết thúc.".into())
    }
}
#[derive(Serialize, Deserialize)]
struct Request {
    token: String,
    prompt: String,
    confirm: bool,
}
#[derive(Serialize, Deserialize)]
struct Response {
    value: Option<String>,
}
impl Drop for Response {
    fn drop(&mut self) {
        if let Some(value) = &mut self.value {
            value.zeroize();
        }
    }
}
pub struct Askpass {
    pub address: String,
    pub token: String,
    stopped: Arc<AtomicBool>,
}
impl Drop for Askpass {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::SeqCst);
    }
}
fn password_prompt(prompt: &str) -> bool {
    let prompt = prompt.trim().to_ascii_lowercase();
    (prompt == "password:" || prompt.ends_with("'s password:")) && !prompt.contains("new password")
}
fn password_host<'a>(hosts: &'a [Host], prompt: &str) -> Option<&'a Host> {
    if !password_prompt(prompt) {
        return None;
    }
    let eligible = |host: &&Host| host.auth_method == crate::model::AuthMethod::Password;
    if hosts.len() == 1 {
        return hosts.iter().find(eligible);
    }
    // Generic keyboard-interactive prompts carry no trustworthy hop identity.
    // Two profiles can also use the same username/hostname on different ports.
    // Never guess: an ambiguous prompt stays manual and cannot touch the vault.
    let mut matches = hosts.iter().filter(eligible).filter(|host| {
        prompt.trim() == format!("{}@{}'s password:", host.username, host.hostname)
            || prompt.trim()
                == format!(
                    "{}@{}'s password:",
                    host.username,
                    crate::command::jump_alias(host)
                )
    });
    let host = matches.next()?;
    if matches.next().is_some() {
        None
    } else {
        Some(host)
    }
}
impl Askpass {
    #[cfg(test)]
    pub fn new(
        host: Host,
        id: String,
        prompts: Arc<Prompts>,
        sink: EventSink,
    ) -> AppResult<Arc<Self>> {
        Self::for_route(vec![host], id, prompts, sink)
    }
    #[cfg(test)]
    pub fn for_route(
        hosts: Vec<Host>,
        id: String,
        prompts: Arc<Prompts>,
        sink: EventSink,
    ) -> AppResult<Arc<Self>> {
        let persistent = hosts.iter().map(|host| host.id.clone()).collect();
        Self::for_route_with_policy(hosts, id, prompts, sink, persistent)
    }
    pub fn for_route_with_policy(
        hosts: Vec<Host>,
        id: String,
        prompts: Arc<Prompts>,
        sink: EventSink,
        persistent: HashSet<String>,
    ) -> AppResult<Arc<Self>> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|_| "Không mở được cầu nối đăng nhập.".to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let address = listener
            .local_addr()
            .map_err(|e| e.to_string())?
            .to_string();
        let token = uuid::Uuid::new_v4().to_string();
        let stopped = Arc::new(AtomicBool::new(false));
        let result = Arc::new(Self {
            address,
            token: token.clone(),
            stopped: stopped.clone(),
        });
        thread::spawn(move || {
            let mut tried_saved = HashSet::new();
            while !stopped.load(Ordering::SeqCst) {
                let (mut stream, _) = match listener.accept() {
                    Ok(value) => value,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(25));
                        continue;
                    }
                    Err(_) => break,
                };
                // Accepted sockets can inherit the listener's nonblocking mode
                // on macOS. A helper may connect before its JSON reaches us.
                if stream.set_nonblocking(false).is_err() {
                    continue;
                }
                let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
                let request: Request = match read_message(&mut stream) {
                    Ok(value) => value,
                    Err(_) => continue,
                };
                if request.token != token || request.prompt.len() > 8192 {
                    continue;
                }
                let confirm = request.confirm
                    || request
                        .prompt
                        .contains("Are you sure you want to continue connecting");
                let password_account = if confirm {
                    None
                } else {
                    password_host(&hosts, &request.prompt)
                };
                let password = password_account.is_some();
                let rememberable = password_account.filter(|host| persistent.contains(&host.id));
                if let Some(host) = rememberable.filter(|host| tried_saved.insert(host.id.clone()))
                {
                    match load(host) {
                        Ok(Some(value)) => {
                            let _ = write_message(
                                &mut stream,
                                &Response {
                                    value: Some(value.to_string()),
                                },
                            );
                            continue;
                        }
                        Ok(None) => {}
                        Err(error) => sink(json!({"type":"error","message":error})),
                    }
                }
                let request_id = uuid::Uuid::new_v4().to_string();
                let (tx, rx) = mpsc::sync_channel(1);
                prompts.0.lock().unwrap().insert(request_id.clone(), tx);
                sink(
                    json!({"type":"authentication", "id":id, "requestID":request_id, "prompt":request.prompt, "confirm":confirm, "password":password,"canRemember":rememberable.is_some(),
                        "endpoint":password_account.map(|host| format!("{}@{}:{}",host.username,host.hostname,host.port)),
                        "route":hosts.iter().map(|host| format!("{}@{}:{}",host.username,host.hostname,host.port)).collect::<Vec<_>>().join(" → "),
                        "ambiguous":hosts.len() > 1 && !confirm && password_account.is_none()}),
                );
                let deadline = std::time::Instant::now() + Duration::from_secs(180);
                let answer = loop {
                    if stopped.load(Ordering::SeqCst) || std::time::Instant::now() >= deadline {
                        break None;
                    }
                    match rx.recv_timeout(Duration::from_millis(100)) {
                        Ok(answer) => break Some(answer),
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(_) => break None,
                    }
                };
                prompts.0.lock().unwrap().remove(&request_id);
                let value = answer
                    .as_ref()
                    .and_then(|answer| answer.value.as_ref())
                    .filter(|value| valid_value(value));
                if let (Some(answer), Some(value)) = (&answer, value) {
                    if let Some(host) = rememberable {
                        if answer.remember {
                            if let Err(error) = save(host, value) {
                                sink(json!({"type":"error","message":error}));
                            }
                        } else {
                            // Unchecking Remember also removes an earlier, possibly stale password.
                            if let Err(error) = forget(host) {
                                sink(json!({"type":"error","message":error}));
                            }
                        }
                    }
                }
                let _ = write_message(
                    &mut stream,
                    &Response {
                        value: value.cloned(),
                    },
                );
            }
        });
        Ok(result)
    }
}
fn valid_value(value: &str) -> bool {
    value.len() <= 16 * 1024 && !value.contains(['\r', '\n', '\0'])
}
fn read_message<T: serde::de::DeserializeOwned>(stream: &mut TcpStream) -> Result<T, ()> {
    let mut line = Zeroizing::new(String::new());
    BufReader::new(stream.take(65537))
        .read_line(&mut line)
        .map_err(|_| ())?;
    if line.len() > 65536 || !line.ends_with('\n') {
        return Err(());
    }
    serde_json::from_str(&line).map_err(|_| ())
}
fn write_message(stream: &mut TcpStream, value: &impl Serialize) -> Result<(), ()> {
    let mut bytes = Zeroizing::new(serde_json::to_vec(value).map_err(|_| ())?);
    bytes.push(b'\n');
    stream.write_all(&bytes).map_err(|_| ())
}
/// Called before Tauri initialization when OpenSSH runs this binary as askpass.
pub fn helper() -> Option<i32> {
    if std::env::var("DATERM_ASKPASS_MODE").as_deref() != Ok("1") {
        return None;
    }
    let run = || -> Result<(), ()> {
        let address: std::net::SocketAddr = std::env::var("DATERM_ASKPASS_ADDRESS")
            .map_err(|_| ())?
            .parse()
            .map_err(|_| ())?;
        if !address.ip().is_loopback() {
            return Err(());
        }
        let token = std::env::var("DATERM_ASKPASS_TOKEN").map_err(|_| ())?;
        let mut stream =
            TcpStream::connect_timeout(&address, Duration::from_secs(3)).map_err(|_| ())?;
        stream
            .set_read_timeout(Some(Duration::from_secs(190)))
            .map_err(|_| ())?;
        stream
            .set_write_timeout(Some(Duration::from_secs(3)))
            .map_err(|_| ())?;
        write_message(
            &mut stream,
            &Request {
                token,
                prompt: std::env::args().nth(1).ok_or(())?,
                confirm: std::env::var("SSH_ASKPASS_PROMPT").as_deref() == Ok("confirm"),
            },
        )?;
        let response: Response = read_message(&mut stream)?;
        let value = response.value.as_ref().ok_or(())?;
        if !valid_value(value) {
            return Err(());
        }
        // This stdout is OpenSSH's private helper pipe, never the terminal PTY.
        std::io::stdout()
            .write_all(value.as_bytes())
            .map_err(|_| ())?;
        std::io::stdout().flush().map_err(|_| ())?;
        Ok(())
    };
    Some(if run().is_ok() { 0 } else { 1 })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn temporary_password_sessions_cannot_remember_even_when_the_answer_requests_it() {
        let mut host = crate::model::tests::host();
        host.auth_method = crate::model::AuthMethod::Password;
        let prompts = Arc::new(Prompts::default());
        let (tx, rx) = mpsc::channel();
        let broker = Askpass::for_route_with_policy(
            vec![host],
            "temporary".into(),
            prompts.clone(),
            Arc::new(move |v| {
                tx.send(v).unwrap();
            }),
            HashSet::new(),
        )
        .unwrap();
        let mut stream = TcpStream::connect(&broker.address).unwrap();
        write_message(
            &mut stream,
            &Request {
                token: broker.token.clone(),
                prompt: "Password:".into(),
                confirm: false,
            },
        )
        .unwrap();
        let event = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(event["type"], "authentication");
        assert_eq!(event["password"], true);
        assert_eq!(event["canRemember"], false);
        prompts
            .answer(
                event["requestID"].as_str().unwrap(),
                Answer {
                    value: Some("temporary-fixture-only".into()),
                    remember: true,
                },
            )
            .unwrap();
        assert_eq!(
            read_message::<Response>(&mut stream)
                .unwrap()
                .value
                .as_deref(),
            Some("temporary-fixture-only")
        );
        assert!(rx.try_recv().is_err());
    }
    #[test]
    #[ignore = "requires an unlocked native OS credential vault"]
    fn native_vault_survives_reopening_and_forget() {
        let mut host = crate::model::tests::host();
        host.id = uuid::Uuid::new_v4().to_string();
        let secret = Zeroizing::new(uuid::Uuid::new_v4().to_string());
        save(&host, &secret).unwrap();
        assert!(load(&host).unwrap().is_some_and(|value| *value == *secret));
        let mut changed = host.clone();
        changed.port += 1;
        assert!(load(&changed).unwrap().is_none());
        forget(&host).unwrap();
        assert!(load(&host).unwrap().is_none());
    }
    #[test]
    fn only_reuse_password_for_password_prompts_and_exact_account() {
        assert!(password_prompt("alice@server's password: "));
        assert!(password_prompt("Password: "));
        for value in [
            "Verification code:",
            "Enter passphrase for key:",
            "New password:",
            "Retype new password:",
            "Are you sure?",
        ] {
            assert!(!password_prompt(value));
        }
        let host = crate::model::tests::host();
        let mut changed = host.clone();
        changed.port += 1;
        assert!(!same_account(&host, &changed));
        changed = host.clone();
        changed.username = "other".into();
        assert!(!same_account(&host, &changed));
        assert!(!valid_value("secret\ncommand"));
    }
    #[test]
    fn broker_rejects_invalid_token_and_cancels_pending_prompts() {
        let host = crate::model::tests::host();
        let prompts = Arc::new(Prompts::default());
        let (tx, rx) = mpsc::channel();
        let broker = Askpass::new(
            host,
            "session".into(),
            prompts.clone(),
            Arc::new(move |v| {
                tx.send(v).unwrap();
            }),
        )
        .unwrap();
        let mut stream = TcpStream::connect(&broker.address).unwrap();
        write_message(
            &mut stream,
            &Request {
                token: "wrong".into(),
                prompt: "Password:".into(),
                confirm: false,
            },
        )
        .unwrap();
        assert!(read_message::<Response>(&mut stream).is_err());
        let mut stream = TcpStream::connect(&broker.address).unwrap();
        write_message(
            &mut stream,
            &Request {
                token: broker.token.clone(),
                prompt: "Fingerprint verification".into(),
                confirm: true,
            },
        )
        .unwrap();
        let event = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(event["password"], false);
        prompts
            .answer(
                event["requestID"].as_str().unwrap(),
                Answer {
                    value: Some("yes".into()),
                    remember: false,
                },
            )
            .unwrap();
        assert_eq!(
            read_message::<Response>(&mut stream)
                .unwrap()
                .value
                .as_deref(),
            Some("yes")
        );
        // Each helper opens a fresh connection; closing a session cancels an outstanding helper.
        let mut stream = TcpStream::connect(&broker.address).unwrap();
        write_message(
            &mut stream,
            &Request {
                token: broker.token.clone(),
                prompt: "OTP:".into(),
                confirm: false,
            },
        )
        .unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        drop(broker);
        assert!(read_message::<Response>(&mut stream)
            .unwrap()
            .value
            .is_none());
    }
    #[test]
    fn gateway_passwords_require_an_unambiguous_account_and_generic_or_otp_prompts_stay_manual() {
        let mut gateway = crate::model::tests::host();
        gateway.auth_method = crate::model::AuthMethod::Password;
        gateway.hostname = "gateway.example".into();
        let mut target = gateway.clone();
        target.id = uuid::Uuid::new_v4().to_string();
        target.hostname = "target.example".into();
        let hosts = [gateway.clone(), target.clone()];
        assert_eq!(
            password_host(&hosts, "demo@gateway.example's password: ")
                .unwrap()
                .id,
            gateway.id
        );
        assert_eq!(
            password_host(&hosts, "demo@target.example's password: ")
                .unwrap()
                .id,
            target.id
        );
        for prompt in [
            "Password:",
            "Verification code:",
            "demo@other.example's password:",
            "New password:",
            "Enter passphrase for key:",
        ] {
            assert!(password_host(&hosts, prompt).is_none());
        }
        target.hostname = gateway.hostname.clone();
        target.port += 1;
        assert!(password_host(
            &[gateway.clone(), target.clone()],
            "demo@gateway.example's password:"
        )
        .is_none());
        assert_eq!(
            password_host(
                &[gateway.clone(), target.clone()],
                &format!("demo@{}'s password:", crate::command::jump_alias(&target))
            )
            .unwrap()
            .id,
            target.id
        );
        assert_eq!(
            password_host(&[gateway.clone()], "Password:").unwrap().id,
            gateway.id
        );
        gateway.auth_method = crate::model::AuthMethod::Key;
        assert!(password_host(&[gateway], "Password:").is_none());
    }
    #[test]
    fn ambiguous_gateway_prompts_cannot_read_or_write_a_vault_account() {
        let mut gateway = crate::model::tests::host();
        gateway.auth_method = crate::model::AuthMethod::Password;
        let mut target = gateway.clone();
        target.id = uuid::Uuid::new_v4().to_string();
        target.port += 1;
        let prompts = Arc::new(Prompts::default());
        let (tx, rx) = mpsc::channel();
        let broker = Askpass::for_route(
            vec![gateway, target],
            "route".into(),
            prompts.clone(),
            Arc::new(move |event| {
                let _ = tx.send(event);
            }),
        )
        .unwrap();
        let mut stream = TcpStream::connect(&broker.address).unwrap();
        let mut bytes = serde_json::to_vec(&Request {
            token: broker.token.clone(),
            prompt: "Password:".into(),
            confirm: false,
        })
        .unwrap();
        bytes.push(b'\n');
        // Deliver one request over two packets, after accept has had time to run.
        // A nonblocking accepted socket would discard this incomplete message.
        let middle = bytes.len() / 2;
        stream.write_all(&bytes[..middle]).unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(80)).is_err());
        stream.write_all(&bytes[middle..]).unwrap();
        let event = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(event["type"], "authentication");
        assert_eq!(event["password"], false);
        assert_eq!(event["ambiguous"], true);
        assert!(event["endpoint"].is_null());
        // Even a forged Remember answer must stay outside the vault for this prompt.
        prompts
            .answer(
                event["requestID"].as_str().unwrap(),
                Answer {
                    value: Some("test-only-manual".into()),
                    remember: true,
                },
            )
            .unwrap();
        assert_eq!(
            read_message::<Response>(&mut stream)
                .unwrap()
                .value
                .as_deref(),
            Some("test-only-manual")
        );
        assert!(rx.recv_timeout(Duration::from_millis(80)).is_err());
    }
}
