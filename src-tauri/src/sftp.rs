//! SFTP v3 directory management over an authenticated OpenSSH master.
use crate::{
    command::{self, Connection, Spec},
    model::AppResult,
};
use serde::Serialize;
use std::{
    io::{Read, Write},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};

const MAX_PACKET: usize = 1024 * 1024;
const MAX_ENTRIES: usize = 10_000;
mod text;
pub use text::{read_text, save_text, TextFile};
mod copy;
pub use copy::{CopyRequest, TransferControl};
mod properties;
pub use properties::{chmod, properties, Properties};
mod remote;
pub use remote::Remote;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    kind: &'static str,
    size: Option<u64>,
    modified: Option<u32>,
}
#[derive(Serialize, Debug)]
pub struct Listing {
    path: String,
    entries: Vec<Entry>,
}

pub fn list(connection: Arc<Connection>, path: &str) -> AppResult<Listing> {
    with_client(connection, |client| client.list(path))
}

/// Batch downloads accept regular files only; never intentionally follow a root link.
pub fn check_download_file(connection: Arc<Connection>, path: &str) -> AppResult<()> {
    with_client(connection, |client| client.check_download_file(path))
}

pub fn download_tree(connection: Arc<Connection>, path: &str) -> AppResult<crate::transfer::Tree> {
    with_client(connection, |client| {
        let mut tree = crate::transfer::Tree::default();
        client.walk_tree(path, "", 0, &mut tree)?;
        Ok(tree)
    })
}
pub fn validate_upload_tree(
    connection: Arc<Connection>,
    path: &str,
    tree: &crate::transfer::Tree,
) -> AppResult<()> {
    with_client(connection, |client| {
        for node in &tree.nodes {
            let target = if node.relative.is_empty() {
                path.to_string()
            } else {
                crate::transfer::joined(path, &node.relative)
            };
            if let Some(kind) = client.lstat_kind(&target)? {
                if kind != if node.directory { "directory" } else { "file" } {
                    return Err(
                        "Đích truyền có liên kết hoặc loại file không khớp. Hãy chọn thư mục khác."
                            .into(),
                    );
                }
            }
        }
        Ok(())
    })
}

pub fn create(
    connection: Arc<Connection>,
    parent: &str,
    name: &str,
    directory: bool,
) -> AppResult<()> {
    let path = entry_path(parent, name)?;
    with_client(connection, |client| client.create(&path, directory))
}

pub fn rename(
    connection: Arc<Connection>,
    parent: &str,
    name: &str,
    new_name: &str,
) -> AppResult<()> {
    let old = entry_path(parent, name)?;
    let new = entry_path(parent, new_name)?;
    with_client(connection, |client| client.rename(&old, &new))
}

pub fn remove(
    connection: Arc<Connection>,
    parent: &str,
    name: &str,
    directory: bool,
) -> AppResult<()> {
    entry_path(parent, name)?;
    with_client(connection, |client| {
        let parent = client.realpath(parent)?;
        let path = entry_path(&parent, name)?;
        let mut plan = Vec::new();
        client.plan_removal(&path, directory, 0, &mut plan)?;
        for (path, directory) in plan {
            let response = client.request(if directory { 15 } else { 13 }, path.as_bytes())?;
            success(&response)?;
        }
        Ok(())
    })
}

fn entry_path(parent: &str, name: &str) -> AppResult<String> {
    if parent.is_empty()
        || parent.contains('\0')
        || name.trim().is_empty()
        || matches!(name, "." | "..")
        || name.contains('/')
        || name.chars().any(char::is_control)
    {
        return Err(
            "Tên phải là một file hoặc thư mục, không chứa / hoặc ký tự điều khiển.".into(),
        );
    }
    let path = format!("{}/{name}", parent.trim_end_matches('/'));
    if path.len() > 32768 {
        return Err("Đường dẫn SFTP quá dài.".into());
    }
    Ok(path)
}

fn with_client<T>(
    connection: Arc<Connection>,
    operation: impl FnOnce(
        &mut Client<std::process::ChildStdout, std::process::ChildStdin>,
    ) -> AppResult<T>,
) -> AppResult<T> {
    with_controlled_client(connection, None, operation)
}

fn with_controlled_client<T>(
    connection: Arc<Connection>,
    control: Option<&TransferControl>,
    operation: impl FnOnce(&mut Client<std::process::ChildStdout, std::process::ChildStdin>) -> AppResult<T>,
) -> AppResult<T> {
    if let Some(control) = control { control.check()?; }
    // Windows has no OpenSSH multiplexing: use the tab's persistent private channel.
    if let Some(remote) = &connection.remote {
        return remote.run(control, operation);
    }
    let host = &connection.host;
    let mut spec = Spec {
        executable: command::executable("ssh")?,
        args: command::options(host)?,
        batch: None,
        connection: None,
        authentication: None,
        gateway: None,
    };
    spec.args.extend([
        "-p".into(),
        host.port.to_string(),
        "-T".into(),
        "-s".into(),
        "--".into(),
        host.endpoint(),
        "sftp".into(),
    ]);
    command::reuse(&mut spec, connection);
    let mut child = Command::new(&spec.executable)
        .args(&spec.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let input = child.stdin.take().ok_or("Không mở được SFTP stdin.")?;
    let output = child.stdout.take().ok_or("Không mở được SFTP stdout.")?;
    let process = Process::new(child);
    if let Some(control) = control { control.attach(process.child.clone())?; }
    let result = Client::new(output, input).and_then(|mut client| {
        client.activity = process.done.clone();
        operation(&mut client)
    });
    drop(process);
    result
}

struct Process {
    child: Arc<Mutex<Child>>,
    done: Option<mpsc::Sender<Activity>>,
}
enum Activity {
    Request,
    Done,
}
impl Process {
    fn new(child: Child) -> Self {
        let child = Arc::new(Mutex::new(child));
        let watchdog = child.clone();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || loop {
            match rx.recv_timeout(Duration::from_secs(20)) {
                Ok(Activity::Request) => {}
                Ok(Activity::Done) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let _ = watchdog.lock().unwrap().kill();
                    break;
                }
            }
        });
        Self {
            child,
            done: Some(tx),
        }
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        if let Some(done) = self.done.take() {
            let _ = done.send(Activity::Done);
        }
        let mut child = self.child.lock().unwrap();
        let _ = child.kill();
        let _ = child.wait();
    }
}

struct Client<R, W> {
    reader: R,
    writer: W,
    id: u32,
    activity: Option<mpsc::Sender<Activity>>,
    posix_rename: bool,
    lsetstat: bool,
}
impl<R: Read, W: Write> Client<R, W> {
    fn new(reader: R, writer: W) -> AppResult<Self> {
        let mut client = Self::unconnected(reader, writer);
        client.handshake()?;
        Ok(client)
    }
    fn unconnected(reader: R, writer: W) -> Self {
        Self {
            reader,
            writer,
            id: 0,
            activity: None,
            posix_rename: false,
            lsetstat: false,
        }
    }
    fn handshake(&mut self) -> AppResult<()> {
        self.write(&[1, 0, 0, 0, 3])?; // SSH_FXP_INIT, version 3.
        let packet = self.read()?;
        let mut cursor = Cursor(&packet);
        if cursor.byte()? != 2 || cursor.u32()? != 3 {
            return Err("Server không hỗ trợ SFTP phiên bản 3.".into());
        }
        while !cursor.0.is_empty() {
            let name = cursor.string()?;
            let version = cursor.string()?;
            self.posix_rename |= name == b"posix-rename@openssh.com" && version == b"1";
            self.lsetstat |= name == b"lsetstat@openssh.com" && version == b"1";
        }
        Ok(())
    }
    fn write(&mut self, packet: &[u8]) -> AppResult<()> {
        self.writer
            .write_all(&(packet.len() as u32).to_be_bytes())
            .and_then(|_| self.writer.write_all(packet))
            .and_then(|_| self.writer.flush())
            .map_err(|e| e.to_string())
    }
    fn read(&mut self) -> AppResult<Vec<u8>> {
        let mut length = [0; 4];
        self.reader.read_exact(&mut length).map_err(|_| {
            "Không đọc được SFTP. Kiểm tra phiên SSH và subsystem SFTP trên server.".to_string()
        })?;
        let length = u32::from_be_bytes(length) as usize;
        if !(1..=MAX_PACKET).contains(&length) {
            return Err("Gói SFTP quá lớn hoặc không hợp lệ.".into());
        }
        let mut packet = vec![0; length];
        self.reader
            .read_exact(&mut packet)
            .map_err(|e| e.to_string())?;
        Ok(packet)
    }
    fn request(&mut self, kind: u8, value: &[u8]) -> AppResult<Vec<u8>> {
        self.request_with(kind, value, &[])
    }
    fn request_with(&mut self, kind: u8, value: &[u8], trailing: &[u8]) -> AppResult<Vec<u8>> {
        if let Some(activity) = &self.activity {
            let _ = activity.send(Activity::Request);
        }
        self.id = self.id.wrapping_add(1);
        let mut packet = vec![kind];
        packet.extend(self.id.to_be_bytes());
        packet.extend((value.len() as u32).to_be_bytes());
        packet.extend(value);
        packet.extend(trailing);
        self.write(&packet)?;
        let response = self.read()?;
        let mut cursor = Cursor(&response);
        cursor.byte()?;
        if cursor.u32()? != self.id {
            return Err("Mã phản hồi SFTP không hợp lệ.".into());
        }
        Ok(response)
    }
    fn create(&mut self, path: &str, directory: bool) -> AppResult<()> {
        if directory {
            // MKDIR, empty ATTRS. The server rejects an existing entry.
            let response = self.request_with(14, path.as_bytes(), &0u32.to_be_bytes())?;
            return success(&response);
        }
        // OPEN: WRITE | CREAT | EXCL, empty ATTRS. Never truncate an existing file.
        let response = self.request_with(3, path.as_bytes(), &[0, 0, 0, 42, 0, 0, 0, 0])?;
        let handle = response_as(&response, 102)?.string()?.to_vec();
        let response = self.request(4, &handle)?;
        success(&response)
    }
    fn rename(&mut self, old: &str, new: &str) -> AppResult<()> {
        let mut target = (new.len() as u32).to_be_bytes().to_vec();
        target.extend(new.as_bytes());
        // SFTP v3 RENAME rejects an existing destination.
        let response = self.request_with(18, old.as_bytes(), &target)?;
        success(&response)
    }
    fn lstat_kind(&mut self, path: &str) -> AppResult<Option<&'static str>> {
        let packet = self.request(7, path.as_bytes())?;
        if packet[0] == 101 {
            let mut cursor = Cursor(&packet);
            cursor.take(5)?;
            if cursor.u32()? == 2 {
                return Ok(None);
            }
            status(&packet)?;
        }
        let mut cursor = response_as(&packet, 105)?;
        let flags = cursor.u32()?;
        if flags & !0x8000_000f != 0 {
            return Err("Thuộc tính SFTP không hợp lệ.".into());
        }
        if flags & 1 != 0 {
            cursor.take(8)?;
        }
        if flags & 2 != 0 {
            cursor.take(8)?;
        }
        let mode = if flags & 4 != 0 { cursor.u32()? } else { 0 };
        Ok(Some(match mode & 0o170000 {
            0o040000 => "directory",
            0o120000 => "symlink",
            0o100000 => "file",
            _ => "other",
        }))
    }
    fn check_download_file(&mut self, path: &str) -> AppResult<()> {
        if self.lstat_kind(path)? != Some("file") {
            return Err("Mục tải về đã thay đổi loại hoặc không phải file thường.".into());
        }
        Ok(())
    }
    fn walk_tree(
        &mut self,
        root: &str,
        relative: &str,
        depth: usize,
        tree: &mut crate::transfer::Tree,
    ) -> AppResult<()> {
        tree.check(depth)?;
        let path = if relative.is_empty() {
            root.to_string()
        } else {
            crate::transfer::joined(root, relative)
        };
        let kind = self.lstat_kind(&path)?.ok_or("Không tìm thấy mục SFTP.")?;
        if kind == "symlink" && !relative.is_empty() {
            tree.skipped += 1;
            return Ok(());
        }
        if relative.is_empty() && kind != "directory" {
            return Err("Hãy chọn thư mục thật, không chọn liên kết tượng trưng.".into());
        }
        if !["file", "directory"].contains(&kind) {
            return Err("Cây thư mục chứa file đặc biệt không được hỗ trợ.".into());
        }
        tree.push(relative.into(), kind == "directory", depth)?;
        if kind == "directory" {
            let listing = self.list(&path)?;
            if listing.path != path {
                return Err("Đường dẫn thư mục đã thay đổi. Hãy làm mới trước khi truyền.".into());
            }
            for entry in listing.entries {
                crate::transfer::component(&entry.name)?;
                self.walk_tree(
                    root,
                    &crate::transfer::joined(relative, &entry.name),
                    depth + 1,
                    tree,
                )?;
            }
        }
        Ok(())
    }
    fn plan_removal(
        &mut self,
        path: &str,
        directory: bool,
        depth: usize,
        plan: &mut Vec<(String, bool)>,
    ) -> AppResult<()> {
        if depth > 32 || plan.len() >= MAX_ENTRIES {
            return Err("Thư mục quá lớn để xoá trong ứng dụng (tối đa 10000 mục, 32 cấp).".into());
        }
        if directory {
            let listing = self.list(path)?;
            // Reject a directory replaced by a symlink; never traverse a symlink target.
            if listing.path != path {
                return Err("Đường dẫn thư mục đã thay đổi. Hãy làm mới trước khi xoá.".into());
            }
            for entry in listing.entries {
                let child = entry_path(path, &entry.name)?;
                self.plan_removal(&child, entry.kind == "directory", depth + 1, plan)?;
            }
        }
        if plan.len() >= MAX_ENTRIES {
            return Err("Thư mục quá lớn để xoá trong ứng dụng (tối đa 10000 mục, 32 cấp).".into());
        }
        plan.push((path.into(), directory));
        Ok(())
    }
    fn realpath(&mut self, path: &str) -> AppResult<String> {
        if path.is_empty() || path.len() > 32768 || path.contains('\0') {
            return Err("Đường dẫn SFTP không hợp lệ.".into());
        }
        let response = self.request(16, path.as_bytes())?; // REALPATH
        let mut cursor = response_as(&response, 104)?;
        if cursor.u32()? != 1 {
            return Err("Đường dẫn SFTP không xác định.".into());
        }
        cursor.text()
    }
    fn list(&mut self, path: &str) -> AppResult<Listing> {
        let path = self.realpath(path)?;
        let response = self.request(11, path.as_bytes())?; // OPENDIR
        let mut cursor = response_as(&response, 102)?;
        let handle = cursor.string()?.to_vec();
        let result = self.entries(&handle);
        let close = self
            .request(4, &handle)
            .and_then(|packet| status(&packet).map(|_| ()));
        let mut entries = result?;
        close?;
        entries.sort_by(|a, b| {
            (a.kind != "directory", a.name.to_lowercase())
                .cmp(&(b.kind != "directory", b.name.to_lowercase()))
        });
        Ok(Listing { path, entries })
    }
    fn entries(&mut self, handle: &[u8]) -> AppResult<Vec<Entry>> {
        let mut entries = Vec::new();
        for _ in 0..=MAX_ENTRIES {
            let packet = self.request(12, handle)?; // READDIR
            if packet[0] == 101 {
                if status(&packet)? == 1 {
                    return Ok(entries);
                } // EOF
                return Err("SFTP trả về danh sách không hợp lệ.".into());
            }
            let mut cursor = response_as(&packet, 104)?;
            let count = cursor.u32()? as usize;
            if count == 0 || count > MAX_ENTRIES || entries.len() + count > MAX_ENTRIES {
                return Err("Thư mục có quá nhiều mục (tối đa 10.000).".into());
            }
            for _ in 0..count {
                let name = cursor.text()?;
                cursor.string()?; // Ignore presentation-only longname.
                let flags = cursor.u32()?;
                if flags & !(0x8000_000f) != 0 {
                    return Err("Thuộc tính SFTP không hợp lệ.".into());
                }
                let size = if flags & 1 != 0 {
                    Some(cursor.u64()?)
                } else {
                    None
                };
                if flags & 2 != 0 {
                    cursor.take(8)?;
                }
                let mode = if flags & 4 != 0 { cursor.u32()? } else { 0 };
                let modified = if flags & 8 != 0 {
                    cursor.u32()?;
                    Some(cursor.u32()?)
                } else {
                    None
                };
                if flags & 0x8000_0000 != 0 {
                    let count = cursor.u32()?;
                    if count > 1024 {
                        return Err("Quá nhiều thuộc tính SFTP.".into());
                    }
                    for _ in 0..count {
                        cursor.string()?;
                        cursor.string()?;
                    }
                }
                if name == "." || name == ".." {
                    continue;
                }
                if name.is_empty() || name.contains(['/', '\0']) {
                    return Err("Tên file SFTP không hợp lệ.".into());
                }
                let kind = match mode & 0o170000 {
                    0o040000 => "directory",
                    0o120000 => "symlink",
                    0o100000 => "file",
                    _ => "other",
                };
                entries.push(Entry {
                    name,
                    kind,
                    size,
                    modified,
                });
            }
            if !cursor.0.is_empty() {
                return Err("Dữ liệu SFTP dư thừa.".into());
            }
        }
        Err("Quá nhiều phản hồi SFTP.".into())
    }
}

fn response_as(packet: &[u8], kind: u8) -> AppResult<Cursor<'_>> {
    let mut cursor = Cursor(packet);
    let actual = cursor.byte()?;
    cursor.u32()?;
    if actual == 101 {
        status(packet)?;
    }
    if actual != kind {
        return Err("Loại phản hồi SFTP không hợp lệ.".into());
    }
    Ok(cursor)
}
fn status(packet: &[u8]) -> AppResult<u32> {
    let mut cursor = Cursor(packet);
    if cursor.byte()? != 101 {
        return Err("Thiếu trạng thái SFTP.".into());
    }
    cursor.u32()?;
    let code = cursor.u32()?;
    if code <= 1 {
        return Ok(code);
    }
    let message = cursor
        .text()?
        .chars()
        .filter(|c| !c.is_control())
        .take(300)
        .collect::<String>();
    let reason = match code {
        2 => "Không tìm thấy đường dẫn",
        3 => "Không có quyền truy cập",
        _ => "Lỗi SFTP",
    };
    Err(format!("{reason}: {message}"))
}
fn success(packet: &[u8]) -> AppResult<()> {
    if status(packet)? != 0 {
        return Err("SFTP không hoàn tất thao tác.".into());
    }
    Ok(())
}
struct Cursor<'a>(&'a [u8]);
impl<'a> Cursor<'a> {
    fn take(&mut self, count: usize) -> AppResult<&'a [u8]> {
        if count > self.0.len() {
            return Err("Gói SFTP bị thiếu dữ liệu.".into());
        }
        let (value, rest) = self.0.split_at(count);
        self.0 = rest;
        Ok(value)
    }
    fn byte(&mut self) -> AppResult<u8> {
        Ok(self.take(1)?[0])
    }
    fn u32(&mut self) -> AppResult<u32> {
        Ok(u32::from_be_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> AppResult<u64> {
        Ok(u64::from_be_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn string(&mut self) -> AppResult<&'a [u8]> {
        let size = self.u32()? as usize;
        self.take(size)
    }
    fn text(&mut self) -> AppResult<String> {
        String::from_utf8(self.string()?.to_vec())
            .map_err(|_| "Tên file SFTP không phải UTF-8.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn new_entries_stay_in_the_selected_directory() {
        for name in ["", " ", ".", "..", "../other", "a/b", "a\nb", "a\0b"] {
            assert!(entry_path("/home/demo", name).is_err(), "{name:?}");
        }
        assert!(entry_path("", "file").is_err());
        assert!(entry_path("/bad\0parent", "file").is_err());
        assert_eq!(
            entry_path("/", "Tiếng Việt [1] \"x\".txt").unwrap(),
            "/Tiếng Việt [1] \"x\".txt"
        );
    }
    #[test]
    fn rejects_malformed_packets_before_allocating_or_indexing() {
        let mut client = Client {
            reader: std::io::Cursor::new([0xff; 4]),
            writer: Vec::new(),
            id: 0,
            activity: None,
            posix_rename: false,
            lsetstat: false,
        };
        assert!(client.read().is_err());
        assert!(Cursor(&[0, 0, 0, 10, 1]).string().is_err());
        assert!(response_as(&[104, 0, 0], 104).is_err());
        assert!(status(&[101, 0, 0, 0, 1, 0, 0, 0, 3]).is_err());
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn browses_real_sftp_directories_with_unicode_links_and_special_names() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir(temp.path().join("folder space")).unwrap();
        std::fs::write(temp.path().join(".hidden"), b"hidden").unwrap();
        let filename = "Tiếng Việt [1] \"quoted\" $;\nfile.txt";
        std::fs::write(temp.path().join(filename), b"DATerm").unwrap();
        std::os::unix::fs::symlink(temp.path().join("folder space"), temp.path().join("link"))
            .unwrap();
        let mut child = Command::new("/usr/libexec/sftp-server")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let process = Process::new(child);
        let mut client = Client::new(output, input).unwrap();
        let new_folder = entry_path(temp.path().to_str().unwrap(), "Thư mục mới").unwrap();
        let new_file = entry_path(&new_folder, "Tiếng Việt [1] \"new\".txt").unwrap();
        client.create(&new_folder, true).unwrap();
        client.create(&new_file, false).unwrap();
        client.check_download_file(&new_file).unwrap();
        assert!(client.check_download_file(&new_folder).is_err());
        assert!(client
            .check_download_file(temp.path().join("link").to_str().unwrap())
            .is_err());
        assert!(client
            .check_download_file(temp.path().join("missing").to_str().unwrap())
            .is_err());
        assert_eq!(std::fs::metadata(&new_file).unwrap().len(), 0);
        std::fs::write(&new_file, b"keep existing contents").unwrap();
        assert!(client.create(&new_file, false).is_err());
        assert_eq!(std::fs::read(&new_file).unwrap(), b"keep existing contents");
        assert!(client.create(&new_folder, true).is_err());
        assert!(client.create(&format!("{new_file}/child"), false).is_err());
        std::fs::remove_dir_all(&new_folder).unwrap();
        let listing = client.list(temp.path().to_str().unwrap()).unwrap();
        assert_eq!(listing.entries.len(), 4);
        assert_eq!(listing.entries[0].name, "folder space");
        assert_eq!(listing.entries[0].kind, "directory");
        assert_eq!(
            listing
                .entries
                .iter()
                .find(|e| e.name == filename)
                .unwrap()
                .size,
            Some(6)
        );
        assert_eq!(
            listing
                .entries
                .iter()
                .find(|e| e.name == "link")
                .unwrap()
                .kind,
            "symlink"
        );
        let empty = client
            .list(temp.path().join("link").to_str().unwrap())
            .unwrap();
        assert!(empty.entries.is_empty());
        assert!(client
            .list(temp.path().join("missing").to_str().unwrap())
            .is_err());
        assert!(client
            .list(temp.path().join(filename).to_str().unwrap())
            .is_err());
        assert_eq!(
            client
                .list(temp.path().to_str().unwrap())
                .unwrap()
                .entries
                .len(),
            4
        );
        drop(client);
        drop(process);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn shares_real_ssh_login_for_browsing_upload_download_and_disconnect() {
        use crate::{
            model::AuthMethod,
            terminal::{EventSink, Terminals},
        };
        let temp = tempfile::tempdir().unwrap();
        for name in ["host_key", "client_key"] {
            assert!(Command::new("/usr/bin/ssh-keygen")
                .args(["-q", "-t", "ed25519", "-N", "", "-f"])
                .arg(temp.path().join(name))
                .status()
                .unwrap()
                .success());
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let username = String::from_utf8(
            Command::new("/usr/bin/id")
                .arg("-un")
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();
        let config = format!("ListenAddress 127.0.0.1\nPort {port}\nHostKey {0}/host_key\nPidFile {0}/sshd.pid\nAuthorizedKeysFile {0}/client_key.pub\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nAllowUsers {username}\nSubsystem sftp /usr/libexec/sftp-server\n", temp.path().display());
        let config_path = temp.path().join("sshd_config");
        std::fs::write(&config_path, config).unwrap();
        let server = Command::new("/usr/sbin/sshd")
            .args(["-D", "-e", "-f"])
            .arg(config_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let _server = Process::new(server);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
            assert!(
                std::time::Instant::now() < deadline,
                "Local sshd did not start"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        let known_hosts = temp.path().join("known_hosts");
        std::fs::write(
            &known_hosts,
            format!(
                "[127.0.0.1]:{port} {}",
                std::fs::read_to_string(temp.path().join("host_key.pub")).unwrap()
            ),
        )
        .unwrap();
        let mut host = crate::model::tests::host();
        host.hostname = "127.0.0.1".into();
        host.port = port;
        host.username = username;
        host.key_path = temp.path().join("client_key").to_string_lossy().into();
        let mut spec = command::remote(&host, false).unwrap();
        spec.args.splice(
            0..0,
            [
                "-F".into(),
                "/dev/null".into(),
                "-o".into(),
                format!("UserKnownHostsFile={}", known_hosts.display()),
            ],
        );
        command::share(&mut spec, &host).unwrap();
        let manager = Terminals::default();
        let id = uuid::Uuid::new_v4().to_string();
        manager
            .start(id.clone(), spec, 80, 24, Arc::new(|_| {}))
            .unwrap();
        let connection = manager.connection(&id).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !connection.socket().exists() {
            assert!(
                std::time::Instant::now() < deadline,
                "SSH master did not authenticate"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        // Browser and transfers use only the master: no private key or second login.
        let connection = Arc::new(Connection {
            host: crate::model::Host {
                auth_method: AuthMethod::Password,
                key_path: String::new(),
                ..host.clone()
            },
            directory: tempfile::tempdir().unwrap(),
            remote: None,
        });
        let original = manager.connection(&id).unwrap();
        std::os::unix::fs::symlink(original.socket(), connection.socket()).unwrap();
        let folder = temp.path().join("remote folder");
        std::fs::create_dir(&folder).unwrap();
        assert!(list(connection.clone(), folder.to_str().unwrap())
            .unwrap()
            .entries
            .is_empty());
        create(
            connection.clone(),
            folder.to_str().unwrap(),
            "new folder",
            true,
        )
        .unwrap();
        create(
            connection.clone(),
            folder.to_str().unwrap(),
            "empty.txt",
            false,
        )
        .unwrap();
        assert!(folder.join("new folder").is_dir());
        assert_eq!(
            std::fs::metadata(folder.join("empty.txt")).unwrap().len(),
            0
        );
        rename(
            connection.clone(),
            folder.to_str().unwrap(),
            "new folder",
            "Đổi tên",
        )
        .unwrap();
        assert!(folder.join("Đổi tên").is_dir());
        std::fs::create_dir(folder.join("existing folder")).unwrap();
        assert!(rename(
            connection.clone(),
            folder.to_str().unwrap(),
            "Đổi tên",
            "existing folder"
        )
        .is_err());
        std::fs::remove_dir(folder.join("existing folder")).unwrap();
        std::fs::write(folder.join("keep.txt"), b"do not overwrite").unwrap();
        assert!(rename(
            connection.clone(),
            folder.to_str().unwrap(),
            "empty.txt",
            "keep.txt"
        )
        .is_err());
        assert_eq!(
            std::fs::read(folder.join("keep.txt")).unwrap(),
            b"do not overwrite"
        );
        std::fs::write(folder.join("Đổi tên/child.txt"), b"child").unwrap();
        // Removing a tree unlinks symlinks without touching files outside that tree.
        std::os::unix::fs::symlink(folder.join("keep.txt"), folder.join("Đổi tên/link")).unwrap();
        remove(
            connection.clone(),
            folder.to_str().unwrap(),
            "Đổi tên",
            true,
        )
        .unwrap();
        assert!(!folder.join("Đổi tên").exists());
        assert!(folder.join("keep.txt").exists());
        std::os::unix::fs::symlink(&folder, folder.join("directory link")).unwrap();
        assert!(remove(
            connection.clone(),
            folder.to_str().unwrap(),
            "directory link",
            true
        )
        .is_err());
        assert!(folder.join("keep.txt").exists());
        std::fs::remove_file(folder.join("directory link")).unwrap();
        remove(
            connection.clone(),
            folder.to_str().unwrap(),
            "empty.txt",
            false,
        )
        .unwrap();
        remove(
            connection.clone(),
            folder.to_str().unwrap(),
            "keep.txt",
            false,
        )
        .unwrap();
        let upload = temp.path().join("local.txt");
        std::fs::write(&upload, "SFTP Tiếng Việt").unwrap();
        let remote = folder.join("[1] \"file\".txt");
        let download = temp.path().join("download.txt");
        for (local, upload) in [(&upload, true), (&download, false)] {
            let mut spec = command::transfer(
                &connection.host,
                local,
                remote.to_str().unwrap(),
                upload,
                temp.path(),
            )
            .unwrap();
            command::reuse(&mut spec, connection.clone());
            let (tx, rx) = mpsc::channel();
            let sink: EventSink = Arc::new(move |event| {
                let _ = tx.send(event);
            });
            manager
                .start(uuid::Uuid::new_v4().to_string(), spec, 80, 24, sink)
                .unwrap();
            loop {
                let event = rx.recv_timeout(Duration::from_secs(5)).unwrap();
                if event["type"] == "exit" {
                    assert_eq!(event["code"], 0);
                    break;
                }
            }
        }
        assert_eq!(
            std::fs::read(download).unwrap(),
            std::fs::read(&upload).unwrap()
        );
        assert_eq!(
            list(connection.clone(), folder.to_str().unwrap())
                .unwrap()
                .entries[0]
                .name,
            "[1] \"file\".txt"
        );
        // Packet-counted background copies also reuse the authenticated master,
        // even though this connection snapshot has no usable password/key.
        let streaming_remote = folder.join("streamed.bin");
        let streaming_download = temp.path().join("streamed-download.bin");
        for upload_direction in [true,false] {
            let (tx,rx) = std::sync::mpsc::channel();
            let sink: EventSink = Arc::new(move |event| { let _ = tx.send(event); });
            manager.start_transfer(uuid::Uuid::new_v4().to_string(), CopyRequest {
                connection:connection.clone(), local:if upload_direction {upload.clone()} else {streaming_download.clone()},
                remote:streaming_remote.to_str().unwrap().into(), upload:upload_direction, tree:None,
            },sink).unwrap();
            let mut complete = false;
            loop {
                let event = rx.recv_timeout(Duration::from_secs(10)).unwrap();
                if event["type"] == "transfer-progress" && event["phase"] == "complete" {
                    assert_eq!(event["completed"],std::fs::metadata(&upload).unwrap().len().to_string()); complete = true;
                }
                if event["type"] == "exit" { assert_eq!(event["code"],0,"{event}"); break; }
                assert_ne!(event["type"],"authentication");
            }
            assert!(complete); assert_eq!(manager.count(),1);
        }
        assert_eq!(std::fs::read(streaming_remote).unwrap(),std::fs::read(&upload).unwrap());
        assert_eq!(std::fs::read(streaming_download).unwrap(),std::fs::read(&upload).unwrap());
        manager.close(&id);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::os::unix::net::UnixStream::connect(original.socket()).is_ok() {
            assert!(
                std::time::Instant::now() < deadline,
                "SSH master remained reachable"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(list(connection, folder.to_str().unwrap()).is_err());
    }
}
