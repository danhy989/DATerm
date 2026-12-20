use crate::{
    command,
    model::{expand_home, AppResult, Host, Store},
    terminal::Terminals,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

pub struct Backend {
    pub store: Mutex<Store>,
    pub terminals: Terminals,
    pub allow_exit: AtomicBool,
    pub editor_open: AtomicBool,
    pub prompts: Arc<crate::auth::Prompts>,
}
impl Backend {
    pub fn new() -> Self {
        let override_directory = std::env::var_os("DATERM_DATA_DIR").map(PathBuf::from);
        let directory = override_directory.unwrap_or_else(|| {
            dirs::data_dir()
                .unwrap_or_else(std::env::temp_dir)
                .join("DATerm")
        });
        let store = Store::new(directory);
        Self {
            store: Mutex::new(store),
            terminals: Terminals::default(),
            allow_exit: AtomicBool::new(false),
            editor_open: AtomicBool::new(false),
            prompts: Arc::new(crate::auth::Prompts::default()),
        }
    }
    fn session_host(&self, payload: &Value) -> AppResult<Host> {
        if let Some(value) = payload.get("temporaryHost") {
            let host: Host = serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            host.validate()?;
            if host.id != text(payload, "hostID")
                || self
                    .store
                    .lock()
                    .unwrap()
                    .hosts
                    .iter()
                    .any(|saved| saved.id == host.id)
            {
                return Err("ID phiên kết nối tạm không hợp lệ.".into());
            }
            return Ok(host);
        }
        self.host(payload)
    }
    fn host(&self, payload: &Value) -> AppResult<Host> {
        self.store
            .lock()
            .unwrap()
            .hosts
            .iter()
            .find(|h| h.id == text(payload, "hostID"))
            .cloned()
            .ok_or_else(|| "Không tìm thấy server. Hãy lưu server trước.".into())
    }
    fn route(&self, host: &Host) -> AppResult<Vec<Host>> {
        let mut hosts = self.store.lock().unwrap().hosts.clone();
        if let Some(target) = hosts.iter_mut().find(|target| target.id == host.id) {
            *target = host.clone();
        } else {
            hosts.push(host.clone());
        }
        crate::model::route(&hosts, &host.id)
    }
}
fn text<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload[key].as_str().unwrap_or("")
}
fn dimension(payload: &Value, key: &str, fallback: u16) -> u16 {
    payload[key]
        .as_u64()
        .unwrap_or(fallback as u64)
        .clamp(2, 1000) as u16
}
fn file_path(file: tauri_plugin_dialog::FilePath) -> AppResult<PathBuf> {
    file.into_path().map_err(|e| e.to_string())
}
fn key_dialog(app: &AppHandle, public: bool) -> AppResult<Option<PathBuf>> {
    let directory = dirs::home_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(".ssh");
    let mut dialog = app
        .dialog()
        .file()
        .set_title(if public {
            crate::locale::text("Chọn public key (.pub)")
        } else {
            crate::locale::text("Chọn private key trên máy này")
        })
        .set_directory(directory);
    if public {
        dialog = dialog.add_filter("SSH public key", &["pub"]);
    }
    dialog.blocking_pick_file().map(file_path).transpose()
}

#[tauri::command]
pub async fn dispatch(
    app: AppHandle,
    state: State<'_, Arc<Backend>>,
    action: String,
    payload: Value,
) -> AppResult<Value> {
    let backend = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || handle(&app, &backend, &action, &payload))
        .await
        .map_err(|e| e.to_string())?
}
fn handle(app: &AppHandle, backend: &Backend, action: &str, payload: &Value) -> AppResult<Value> {
    match action {
        "ready" => {
            crate::locale::set(payload["language"].as_str().unwrap_or("vi"))?;
            crate::create_menu(app).map_err(|e| e.to_string())?;
            let store = backend.store.lock().unwrap();
            if let Some(error) = &store.load_error {
                return Err(error.clone());
            }
            Ok(
                json!({"hosts":store.hosts,"home":dirs::home_dir(),"version":app.package_info().version.to_string(),"platform":std::env::consts::OS,"sftpBrowser":true}),
            )
        }
        "setLanguage" => {
            crate::locale::set(text(payload, "language"))?;
            crate::create_menu(app).map_err(|e| e.to_string())?;
            Ok(json!(true))
        }
        "saveHost" => {
            let host: Host =
                serde_json::from_value(payload["host"].clone()).map_err(|e| e.to_string())?;
            host.validate()?;
            let mut store = backend.store.lock().unwrap();
            let mut hosts = store.hosts.clone();
            hosts.retain(|h| h.id != host.id);
            hosts.push(host.clone());
            Store::validate_hosts(&hosts)?;
            if let Some(old) = store.hosts.iter().find(|old| old.id == host.id) {
                if !crate::auth::same_account(old, &host)
                    && old.auth_method == crate::model::AuthMethod::Password
                {
                    crate::auth::forget(old)?;
                }
            }
            store.save(hosts)?;
            Ok(json!(store.hosts))
        }
        "moveGroup" => {
            let expected: Vec<crate::model::GroupMember> =
                serde_json::from_value(payload["expected"].clone()).map_err(|e| e.to_string())?;
            let source = payload["source"]
                .as_str()
                .ok_or("Đường dẫn nhóm không hợp lệ.")?;
            let destination = payload["destination"]
                .as_str()
                .ok_or("Đường dẫn nhóm không hợp lệ.")?;
            let mut store = backend.store.lock().unwrap();
            let count = store.move_group(source, destination, &expected)?;
            Ok(json!({"hosts":store.hosts,"count":count}))
        }
        "readConnections" => {
            let selected = app
                .dialog()
                .file()
                .set_title(crate::locale::text("Nhập kết nối JSON / OpenSSH"))
                .add_filter("DATerm JSON / OpenSSH", &["json", "conf", "config"])
                .add_filter("All files", &["*"])
                .blocking_pick_file();
            match selected {
                None => Ok(Value::Null),
                Some(file) => {
                    let path = file_path(file)?;
                    let preview = crate::openssh::read(&path)?;
                    Ok(
                        json!({"fileName":path.file_name().map(|name| name.to_string_lossy()),"hosts":preview.hosts,"warnings":preview.warnings,"source":preview.source}),
                    )
                }
            }
        }
        "importConnections" => {
            let hosts: Vec<Host> =
                serde_json::from_value(payload["hosts"].clone()).map_err(|_| {
                    "File kết nối JSON không hợp lệ. Không có cấu hình nào bị thay đổi.".to_string()
                })?;
            let mut store = backend.store.lock().unwrap();
            let count = crate::connections::append(&mut store, hosts)?;
            Ok(json!({"hosts":store.hosts,"count":count}))
        }
        "exportConnections" => {
            let (hosts, protected) = {
                let store = backend.store.lock().unwrap();
                if let Some(error) = &store.load_error {
                    return Err(error.clone());
                }
                (store.hosts.clone(), store.directory.join("hosts.json"))
            };
            let selected = app
                .dialog()
                .file()
                .set_title(crate::locale::text("Xuất kết nối JSON"))
                .set_file_name("DATerm-connections.json")
                .add_filter("DATerm JSON", &["json"])
                .blocking_save_file();
            match selected {
                None => Ok(Value::Null),
                Some(file) => {
                    crate::connections::export(&file_path(file)?, &hosts, &protected)?;
                    Ok(json!({"count":hosts.len()}))
                }
            }
        }
        "deleteHost" => {
            let mut store = backend.store.lock().unwrap();
            if store
                .hosts
                .iter()
                .any(|host| host.jump_host_id.as_deref() == Some(text(payload, "id")))
            {
                return Err("Server này đang được dùng làm SSH gateway. Hãy đổi gateway của các server phụ thuộc trước.".into());
            }
            if let Some(host) = store
                .hosts
                .iter()
                .find(|host| host.id == text(payload, "id"))
            {
                if host.auth_method == crate::model::AuthMethod::Password {
                    crate::auth::forget(host)?;
                }
            }
            let hosts = store
                .hosts
                .iter()
                .filter(|h| h.id != text(payload, "id"))
                .cloned()
                .collect();
            store.save(hosts)?;
            Ok(json!(store.hosts))
        }
        "forgetPassword" => {
            crate::auth::forget(&backend.host(payload)?)?;
            Ok(json!(true))
        }
        "answerAuthentication" => {
            let answer: crate::auth::Answer = serde_json::from_value(payload["answer"].clone())
                .map_err(|_| "Câu trả lời đăng nhập không hợp lệ.".to_string())?;
            backend.prompts.answer(text(payload, "requestID"), answer)?;
            Ok(json!(true))
        }
        "chooseKey" => {
            if let Some(path) = key_dialog(app, false)? {
                if path.extension().is_some_and(|e| e == "pub") {
                    return Err(
                        "Đây là public key. Hãy chọn file không có đuôi .pub để đăng nhập.".into(),
                    );
                }
                Ok(json!(path))
            } else {
                Ok(Value::Null)
            }
        }
        "publicKey" => {
            let mut path = text(payload, "keyPath").to_string();
            if path.is_empty() {
                path = "~/.ssh/id_ed25519".into();
            }
            if !path.ends_with(".pub") {
                path.push_str(".pub");
            }
            if !expand_home(&path)?.exists() {
                match key_dialog(app, true)? {
                    Some(p) => path = p.to_string_lossy().into_owned(),
                    None => return Ok(Value::Null),
                }
            }
            let (path, key) = command::public_key(&path)?;
            Ok(json!({"path":path,"key":key}))
        }
        "clipboard" => {
            let value = text(payload, "text");
            if value.len() > 8 * 1024 * 1024 {
                return Err("Nội dung clipboard quá lớn.".into());
            }
            app.clipboard()
                .write_text(value)
                .map_err(|e| e.to_string())?;
            Ok(json!(true))
        }
        "paste" => Ok(json!(app.clipboard().read_text().unwrap_or_default())),
        "exportTerminal" => {
            let content = text(payload, "content");
            if content.len() > 8 * 1024 * 1024 {
                return Err("Nội dung terminal quá lớn để xuất (tối đa 8 MB).".into());
            }
            let destination = app
                .dialog()
                .file()
                .set_title(crate::locale::text("Xuất nội dung terminal"))
                .set_file_name("DATerm-terminal.txt")
                .blocking_save_file();
            match destination {
                Some(file) => {
                    let path = file_path(file)?;
                    std::fs::write(path, content).map_err(|e| e.to_string())?;
                    Ok(json!(true))
                }
                None => Ok(json!(false)),
            }
        }
        "chooseUpload" => {
            match app
                .dialog()
                .file()
                .set_title(crate::locale::text("Chọn file để upload qua SFTP"))
                .blocking_pick_file()
            {
                Some(file) => {
                    let path = file_path(file)?;
                    Ok(json!({"name":path.file_name().map(|s|s.to_string_lossy()),"path":path}))
                }
                None => Ok(Value::Null),
            }
        }
        "chooseUploads" => {
            let files = app
                .dialog()
                .file()
                .set_title(crate::locale::text("Chọn file để upload qua SFTP"))
                .blocking_pick_files();
            let files = files
                .unwrap_or_default()
                .into_iter()
                .map(|file| {
                    let path = file_path(file)?;
                    Ok(json!({"name":path.file_name().map(|s|s.to_string_lossy()),"path":path}))
                })
                .collect::<AppResult<Vec<_>>>()?;
            Ok(json!(files))
        }
        "chooseDownloadFile" => {
            crate::transfer::component(text(payload,"name"))?;
            match app.dialog().file().set_title(crate::locale::text("Lưu file tải về từ server")).set_file_name(text(payload,"name")).blocking_save_file() {
                Some(file) => Ok(json!({"path":crate::transfer::download_file_target(&file_path(file)?)?})),
                None => Ok(Value::Null),
            }
        }
        "chooseDownloadDirectory" => {
            match app
                .dialog()
                .file()
                .set_title(crate::locale::text("Chọn thư mục lưu các mục tải về"))
                .blocking_pick_folder()
            {
                Some(file) => Ok(
                    json!({"path":std::fs::canonicalize(file_path(file)?).map_err(|e|e.to_string())?}),
                ),
                None => Ok(Value::Null),
            }
        }
        "chooseUploadFolder" => {
            match app
                .dialog()
                .file()
                .set_title(crate::locale::text("Chọn thư mục để upload qua SFTP"))
                .blocking_pick_folder()
            {
                Some(file) => {
                    let path = file_path(file)?;
                    Ok(json!({"path":path}))
                }
                None => Ok(Value::Null),
            }
        }
        "input" => {
            let written = backend
                .terminals
                .input(text(payload, "id"), text(payload, "data").as_bytes())?;
            Ok(json!(written))
        }
        "sftpList" => {
            let connection = backend.terminals.connection(text(payload, "id"))?;
            if !connection.ready() {
                return Ok(json!({"waiting":true}));
            }
            let listing = crate::sftp::list(connection, text(payload, "path"))?;
            let mut value = serde_json::to_value(listing).map_err(|e| e.to_string())?;
            value["waiting"] = false.into();
            Ok(value)
        }
        "sftpSudo" => {
            let connection = backend.terminals.connection(text(payload, "id"))?;
            let remote = connection
                .remote
                .as_ref()
                .ok_or("Chế độ sudo hiện chỉ hỗ trợ trên Windows.")?;
            if payload["enable"].as_bool() == Some(true) {
                let password = payload["password"]
                    .as_str()
                    .filter(|value| !value.is_empty() && !value.contains(['\r', '\n', '\0']))
                    .ok_or("Mật khẩu sudo không hợp lệ.")?;
                remote.enable_sudo(password)?;
            } else {
                remote.disable_sudo();
            }
            Ok(json!(true))
        }
        "sftpCreate" => {
            let connection = backend.terminals.connection(text(payload, "id"))?;
            let directory = match text(payload, "kind") {
                "file" => false,
                "directory" => true,
                _ => return Err("Loại file SFTP không hợp lệ.".into()),
            };
            crate::sftp::create(
                connection,
                text(payload, "path"),
                text(payload, "name"),
                directory,
            )?;
            Ok(json!(true))
        }
        "sftpReadText" => {
            let connection = backend.terminals.connection(text(payload, "id"))?;
            let file =
                crate::sftp::read_text(connection, text(payload, "path"), text(payload, "name"))?;
            backend.editor_open.store(true, Ordering::SeqCst);
            serde_json::to_value(file).map_err(|e| e.to_string())
        }
        "sftpProperties" => {
            let connection = backend.terminals.connection(text(payload, "id"))?;
            serde_json::to_value(crate::sftp::properties(
                connection,
                text(payload, "path"),
                text(payload, "name"),
            )?)
            .map_err(|e| e.to_string())
        }
        "sftpChmod" => {
            let connection = backend.terminals.connection(text(payload, "id"))?;
            let expected: crate::sftp::Properties =
                serde_json::from_value(payload["expected"].clone()).map_err(|e| e.to_string())?;
            serde_json::to_value(crate::sftp::chmod(
                connection,
                &expected,
                text(payload, "mode"),
            )?)
            .map_err(|e| e.to_string())
        }
        "sftpCloseText" => {
            backend.editor_open.store(false, Ordering::SeqCst);
            Ok(json!(true))
        }
        "sftpSaveText" => {
            let connection = backend.terminals.connection(text(payload, "id"))?;
            let expected: crate::sftp::TextFile =
                serde_json::from_value(payload["expected"].clone()).map_err(|e| e.to_string())?;
            let content = payload["content"]
                .as_str()
                .ok_or("File không phải văn bản UTF-8 được hỗ trợ. Hãy dùng Download.")?;
            serde_json::to_value(crate::sftp::save_text(connection, &expected, content)?)
                .map_err(|e| e.to_string())
        }
        "sftpRename" => {
            let connection = backend.terminals.connection(text(payload, "id"))?;
            crate::sftp::rename(
                connection,
                text(payload, "path"),
                text(payload, "name"),
                text(payload, "newName"),
            )?;
            Ok(json!(true))
        }
        "sftpRemove" => {
            let connection = backend.terminals.connection(text(payload, "id"))?;
            crate::sftp::remove(
                connection,
                text(payload, "path"),
                text(payload, "name"),
                text(payload, "kind") == "directory",
            )?;
            Ok(json!(true))
        }
        "resize" => {
            backend.terminals.resize(
                text(payload, "id"),
                dimension(payload, "cols", 100),
                dimension(payload, "rows", 30),
            )?;
            Ok(json!(true))
        }
        "close" => {
            backend.terminals.close(text(payload, "id"));
            Ok(json!(true))
        }
        "quit" => {
            backend.allow_exit.store(true, Ordering::SeqCst);
            backend.terminals.stop_all();
            app.exit(0);
            Ok(json!(true))
        }
        _ => Err("Thao tác không được hỗ trợ.".into()),
    }
}

#[tauri::command]
pub async fn start_session(
    app: AppHandle,
    state: State<'_, Arc<Backend>>,
    kind: String,
    payload: Value,
    on_event: Channel<Value>,
) -> AppResult<Value> {
    let backend = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let operations = app.state::<crate::updater::Operations>();
        let _session_start = operations.session_start()?;
        let sink: crate::terminal::EventSink = Arc::new(move |event| {
            let _ = on_event.send(event);
        });
        let authenticate = |spec: &mut command::Spec, host: &Host, force: bool| -> AppResult<()> {
            let route = backend.route(host)?;
            for hop in &route { hop.check_authentication()?; }
            command::via(spec, &route)?;
            if force || route.len() > 1 || host.auth_method == crate::model::AuthMethod::Password || kind == "upload" || kind == "download" || kind == "tunnel" {
                let mut persistent: std::collections::HashSet<_> = backend.store.lock().unwrap().hosts.iter().map(|host| host.id.clone()).collect();
                if payload.get("temporaryHost").is_some() { persistent.remove(&host.id); }
                spec.authentication = Some(crate::auth::Askpass::for_route_with_policy(
                    route,
                    text(&payload, "id").into(),
                    backend.prompts.clone(),
                    sink.clone(),
                    persistent,
                )?);
            }
            Ok(())
        };
        let spec = match kind.as_str() {
            "local" => command::local()?,
            "connect" | "sftp" | "tunnel" => {
                let host = backend.session_host(&payload)?;
                host.check_authentication()?;
                let mut spec = if kind == "tunnel" { command::tunnel(&host)? } else { command::remote(&host, kind == "sftp")? };
                if kind == "connect" {
                    #[cfg(windows)]
                    {
                        // No ControlMaster on Windows: the file pane gets its own channel,
                        // authenticated through the askpass dialog of this tab.
                        let mut channel = command::sftp_channel(&host)?;
                        authenticate(&mut channel, &host, true)?;
                        command::share_channel(&mut spec, &host, channel)?;
                    }
                    #[cfg(not(windows))]
                    command::share(&mut spec, &host)?;
                }
                authenticate(&mut spec, &host, false)?;
                spec
            }
            "upload" | "download" => {
                let source = text(&payload, "sourceSession");
                let connection = if source.is_empty() {
                    None
                } else {
                    Some(backend.terminals.connection(source)?)
                };
                let host = match &connection {
                    Some(connection) => connection.host.clone(),
                    None => {
                        let host = backend.session_host(&payload)?;
                        host.check_authentication()?;
                        host
                    }
                };
                let remote = text(&payload, "remotePath");
                command::quote_sftp(remote)?;
                let mut recursive = payload.get("recursive").and_then(Value::as_bool).unwrap_or(false);
                let mut tree = None;
                if kind == "download" && payload.get("downloadPath").is_some() && (recursive || payload.get("downloadDirectory").is_some()) {
                    return Err("Đường dẫn SFTP không hợp lệ.".into());
                }
                if kind == "download" && payload.get("background").and_then(Value::as_bool)==Some(true) && payload.get("downloadPath").is_none() && payload.get("downloadDirectory").is_none() {
                    return Err("Hãy chọn thư mục lưu tải về hợp lệ.".into());
                }
                let local = if kind == "upload" {
                    let p = PathBuf::from(text(&payload, "localPath"));
                    if !p.is_absolute() || (!p.is_file() && !p.is_dir()) {
                        return Err("Đường dẫn upload không tồn tại hoặc không phải file/thư mục.".into());
                    }
                    recursive = p.is_dir();
                    if recursive {
                        let connection = connection.clone().ok_or("Hãy mở phiên SSH có khung SFTP để truyền thư mục.")?;
                        let plan = crate::transfer::local_tree(&p)?;
                        let name = p.file_name().and_then(|v| v.to_str()).ok_or("Tên trong cây thư mục không được hỗ trợ.")?;
                        if remote.rsplit('/').next() != Some(name) { return Err("Đích thư mục phải giữ nguyên tên thư mục nguồn.".into()); }
                        crate::sftp::validate_upload_tree(connection, remote, &plan)?;
                        tree = Some(plan);
                    }
                    p
                } else if payload.get("downloadPath").is_some() {
                    let target = crate::transfer::download_file_target(Path::new(text(&payload,"downloadPath")))?;
                    if let Some(connection) = &connection { crate::sftp::check_download_file(connection.clone(),remote)?; }
                    target
                } else if payload.get("downloadDirectory").is_some() {
                    let connection = connection.clone().ok_or("Hãy mở phiên SSH có khung SFTP để truyền thư mục.")?;
                    let name = remote.rsplit('/').next().ok_or("Tên trong cây thư mục không được hỗ trợ.")?;
                    let target = crate::transfer::download_target(Path::new(text(&payload,"downloadDirectory")),name)?;
                    let plan = if recursive {
                        crate::sftp::download_tree(connection,remote)?
                    } else {
                        crate::sftp::check_download_file(connection,remote)?;
                        let mut plan = crate::transfer::Tree::default(); plan.push(String::new(),false,0)?; plan
                    };
                    crate::transfer::validate_local_target(&target,&plan)?;
                    if recursive { tree = Some(plan); target.parent().ok_or("Hãy chọn thư mục lưu tải về hợp lệ.")?.to_path_buf() }
                    else { target }
                } else if recursive {
                    let connection = connection.clone().ok_or("Hãy mở phiên SSH có khung SFTP để truyền thư mục.")?;
                    let name = remote.rsplit('/').next().ok_or("Tên trong cây thư mục không được hỗ trợ.")?;
                    crate::transfer::component(name)?;
                    let parent = match app.dialog().file().set_title(crate::locale::text("Chọn thư mục lưu cây thư mục tải về")).blocking_pick_folder() {
                        Some(file) => file_path(file)?, None => return Ok(Value::Null),
                    };
                    let plan = crate::sftp::download_tree(connection, remote)?;
                    crate::transfer::validate_local_target(&parent.join(name), &plan)?;
                    tree = Some(plan);
                    parent
                } else {
                    let name = Path::new(remote)
                        .file_name()
                        .map(|s| s.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "download".into());
                    match app
                        .dialog()
                        .file()
                        .set_title(crate::locale::text("Lưu file tải về từ server"))
                        .set_file_name(name)
                        .blocking_save_file()
                    {
                        Some(file) => file_path(file)?,
                        None => return Ok(Value::Null),
                    }
                };
                // Background pane transfers use packet acknowledgements for exact byte progress.
                // Console transfers retain their interactive OpenSSH transport.
                if payload.get("background").and_then(Value::as_bool) == Some(true) {
                    if let Some(connection) = connection.clone() {
                        let local_root = if kind == "download" && recursive {
                            local.join(remote.rsplit('/').next().ok_or("Đường dẫn SFTP không hợp lệ.")?)
                        } else { local.clone() };
                        backend.terminals.start_transfer(text(&payload,"id").into(), crate::sftp::CopyRequest {
                            connection, local:local_root, remote:remote.into(), upload:kind == "upload", tree,
                        }, sink)?;
                        return Ok(json!(true));
                    }
                }
                let directory = backend.store.lock().unwrap().directory.join("Transfers");
                let mut spec = if recursive {
                    let destination = if kind == "upload" { remote.rsplit_once('/').map(|(p,_)| if p.is_empty() { "/" } else { p }).ok_or("Đường dẫn SFTP không hợp lệ.")? } else { remote };
                    command::transfer_tree(&host, &local, destination, kind == "upload", &directory)?
                } else { command::transfer(&host, &local, remote, kind == "upload", &directory)? };
                if let Some(tree) = tree {
                    sink(json!({"type":"transfer-info", "id":text(&payload,"id"), "entries":tree.nodes.len(), "skipped":tree.skipped}));
                }
                if let Some(connection) = connection {
                    command::reuse(&mut spec, connection);
                } else {
                    authenticate(&mut spec, &host, false)?;
                }
                spec
            }
            _ => return Err("Loại phiên không hợp lệ.".into()),
        };
        backend.terminals.start(
            text(&payload, "id").into(),
            spec,
            dimension(&payload, "cols", 100),
            dimension(&payload, "rows", 30),
            sink,
        )?;
        Ok(json!(true))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn temporary_routes_do_not_save_profiles_or_impersonate_persistent_ids() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = Store::new(directory.path().into());
        let gateway = crate::model::tests::host();
        store.save(vec![gateway.clone()]).unwrap();
        let before = std::fs::read(directory.path().join("hosts.json")).unwrap();
        let backend = Backend {
            store: Mutex::new(store),
            terminals: Terminals::default(),
            allow_exit: AtomicBool::new(false),
            editor_open: AtomicBool::new(false),
            prompts: Arc::new(crate::auth::Prompts::default()),
        };
        let mut host = crate::model::tests::host();
        host.jump_host_id = Some(gateway.id.clone());
        let payload = json!({"hostID":host.id,"temporaryHost":host});
        let temporary = backend.session_host(&payload).unwrap();
        assert_eq!(
            backend.route(&temporary).unwrap(),
            vec![gateway.clone(), host]
        );
        assert!(backend.host(&payload).is_err());
        assert!(backend
            .session_host(&json!({"hostID":gateway.id,"temporaryHost":gateway}))
            .is_err());
        assert!(backend
            .session_host(&json!({"hostID":"mismatch","temporaryHost":temporary}))
            .is_err());
        assert_eq!(
            std::fs::read(directory.path().join("hosts.json")).unwrap(),
            before
        );
        assert_eq!(backend.store.lock().unwrap().hosts.len(), 1);
    }
}
