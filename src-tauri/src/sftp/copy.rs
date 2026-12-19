//! Streaming copies over the authenticated master. Counts acknowledged writes/local writes,
//! not encrypted wire bytes. Overwrites are deliberately partial on failure, as in SFTP put/get.
use super::*;
use crate::{terminal::EventSink, transfer::Tree};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};

const CHUNK: usize = 32 * 1024;
const WINDOW: usize = 16;
const CHANGED: &str = "Nguồn truyền file đã thay đổi. Hãy kiểm tra và thử lại.";
const COLLISION: &str = "Đích truyền có liên kết hoặc loại file không khớp. Hãy chọn thư mục khác.";

#[derive(Default)]
pub struct TransferControl {
    stopped: AtomicBool,
    process: Mutex<Option<Arc<Mutex<Child>>>>,
}
impl TransferControl {
    pub fn cancelled(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }
    pub(super) fn check(&self) -> AppResult<()> {
        if self.cancelled() {
            Err("Truyền file đã bị huỷ.".into())
        } else {
            Ok(())
        }
    }
    pub(super) fn attach(&self, child: Arc<Mutex<Child>>) -> AppResult<()> {
        *self.process.lock().unwrap() = Some(child.clone());
        if self.cancelled() {
            let _ = child.lock().unwrap().kill();
        }
        self.check()
    }
    pub(super) fn detach(&self) {
        *self.process.lock().unwrap() = None;
    }
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(child) = self.process.lock().unwrap().as_ref() {
            let _ = child.lock().unwrap().kill();
        }
    }
}

pub struct CopyRequest {
    pub connection: Arc<Connection>,
    pub local: PathBuf,
    pub remote: String,
    pub upload: bool,
    pub tree: Option<Tree>,
}
impl CopyRequest {
    pub fn run(self, control: &TransferControl, id: &str, sink: &EventSink) -> AppResult<()> {
        if !self.local.is_absolute()
            || !self.remote.starts_with('/')
            || self.remote.len() > 32768
            || self.remote.chars().any(char::is_control)
        {
            return Err("Đường dẫn SFTP không hợp lệ.".into());
        }
        let mut tree = self.tree.unwrap_or_default();
        if tree.nodes.is_empty() {
            tree.push(String::new(), false, 0)?;
        }
        sink(
            serde_json::json!({"type":"transfer-info","id":id,"entries":tree.nodes.len(),"skipped":tree.skipped}),
        );
        with_controlled_client(self.connection, Some(control), |client| {
            client.copy_tree(
                &self.local,
                &self.remote,
                self.upload,
                &tree,
                control,
                (id, sink),
            )
        })
    }
}

#[derive(Debug, PartialEq)]
struct Attributes {
    size: u64,
    mode: u32,
    uid_gid: Option<(u32, u32)>,
    modified: Option<u32>,
}
fn attributes(packet: &[u8]) -> AppResult<Attributes> {
    let mut cursor = response_as(packet, 105)?;
    let flags = cursor.u32()?;
    if flags & !0x8000_000f != 0 || flags & 5 != 5 {
        return Err("Server thiếu thuộc tính file để truyền an toàn.".into());
    }
    let size = cursor.u64()?;
    let uid_gid = if flags & 2 != 0 {
        Some((cursor.u32()?, cursor.u32()?))
    } else {
        None
    };
    let mode = cursor.u32()?;
    let modified = if flags & 8 != 0 {
        cursor.u32()?;
        Some(cursor.u32()?)
    } else {
        None
    };
    if flags & 0x8000_0000 != 0 {
        let count = cursor.u32()?;
        if count > 1024 {
            return Err("Thuộc tính SFTP không hợp lệ.".into());
        }
        for _ in 0..count {
            cursor.string()?;
            cursor.string()?;
        }
    }
    if !cursor.0.is_empty() || mode & 0o170000 != 0o100000 {
        return Err(CHANGED.into());
    }
    Ok(Attributes {
        size,
        mode,
        uid_gid,
        modified,
    })
}

struct Progress<'a> {
    id: &'a str,
    sink: &'a EventSink,
    completed: u64,
    total: u64,
    started: Instant,
    emitted: Instant,
}
impl Progress<'_> {
    fn emit(&mut self, force: bool, complete: bool) {
        if !force && self.emitted.elapsed() < Duration::from_millis(100) {
            return;
        }
        let seconds = self.started.elapsed().as_secs_f64();
        (self.sink)(serde_json::json!({"type":"transfer-progress","id":self.id,
            "completed":self.completed.to_string(),"total":self.total.to_string(),
            "bytesPerSecond":if seconds > 0.0 {self.completed as f64/seconds} else {0.0},
            "phase":if complete {"complete"} else {"transferring"}}));
        self.emitted = Instant::now();
    }
    fn add(&mut self, bytes: usize) -> AppResult<()> {
        self.completed = self.completed.checked_add(bytes as u64).ok_or(CHANGED)?;
        if self.completed > self.total {
            return Err(CHANGED.into());
        }
        self.emit(self.completed == bytes as u64, false);
        Ok(())
    }
}

fn local_source(path: &Path) -> AppResult<File> {
    let before = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !before.is_file() || before.file_type().is_symlink() {
        return Err(CHANGED.into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|e| e.to_string())?;
    let after = file.metadata().map_err(|e| e.to_string())?;
    if !same_local(&before, &after) {
        return Err(CHANGED.into());
    }
    Ok(file)
}
fn same_local(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if a.dev() != b.dev() || a.ino() != b.ino() {
            return false;
        }
    }
    a.is_file() && b.is_file() && a.len() == b.len() && a.modified().ok() == b.modified().ok()
}
fn local_target(path: &Path, mode: u32) -> AppResult<File> {
    let before = match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => Some(metadata),
        Ok(_) => return Err(COLLISION.into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.to_string()),
    };
    let mut options = OpenOptions::new();
    options.write(true);
    if before.is_some() {
        options.create(false);
    } else {
        options.create_new(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(mode & 0o777)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(not(unix))]
    let _ = mode;
    let file = options.open(path).map_err(|e| e.to_string())?;
    let after = file.metadata().map_err(|e| e.to_string())?;
    if !after.is_file()
        || before
            .as_ref()
            .is_some_and(|before| !same_local(before, &after))
    {
        return Err(COLLISION.into());
    }
    file.set_len(0).map_err(|e| e.to_string())?;
    Ok(file)
}

impl<R: Read, W: Write> Client<R, W> {
    // Bounded request window avoids one network round trip per 32 KiB. Responses
    // may arrive out of order; IDs, offsets and lengths are checked independently.
    fn begin_copy_request(&mut self, kind: u8, handle: &[u8], trailing: &[u8]) -> AppResult<u32> {
        if let Some(activity) = &self.activity {
            let _ = activity.send(Activity::Request);
        }
        self.id = self.id.wrapping_add(1);
        let mut packet = vec![kind];
        packet.extend(self.id.to_be_bytes());
        text::string(handle, &mut packet);
        packet.extend(trailing);
        self.write(&packet)?;
        Ok(self.id)
    }
    fn copy_response(&mut self) -> AppResult<(u32, Vec<u8>)> {
        let packet = self.read()?;
        let mut cursor = Cursor(&packet);
        cursor.byte()?;
        let id = cursor.u32()?;
        Ok((id, packet))
    }
    fn copy_tree(
        &mut self,
        local: &Path,
        remote: &str,
        upload: bool,
        tree: &Tree,
        control: &TransferControl,
        events: (&str, &EventSink),
    ) -> AppResult<()> {
        let (id, sink) = events;
        // Size snapshots bound each file; grow/shrink is a failure, never a false 100%.
        let mut sizes = Vec::with_capacity(tree.nodes.len());
        let mut total = 0u64;
        for node in &tree.nodes {
            control.check()?;
            let size = if node.directory {
                0
            } else if upload {
                local_source(&if node.relative.is_empty() {
                    local.to_path_buf()
                } else {
                    local.join(&node.relative)
                })?
                .metadata()
                .map_err(|e| e.to_string())?
                .len()
            } else {
                attributes(
                    &self.request(
                        7,
                        if node.relative.is_empty() {
                            remote.to_string()
                        } else {
                            crate::transfer::joined(remote, &node.relative)
                        }
                        .as_bytes(),
                    )?,
                )?
                .size
            };
            total = total
                .checked_add(size)
                .ok_or("Kích thước truyền file vượt giới hạn hỗ trợ.")?;
            sizes.push(size);
        }
        let mut progress = Progress {
            id,
            sink,
            completed: 0,
            total,
            started: Instant::now(),
            emitted: Instant::now(),
        };
        progress.emit(true, false);
        for (node, size) in tree.nodes.iter().zip(sizes) {
            control.check()?;
            let local = if node.relative.is_empty() {
                local.to_path_buf()
            } else {
                local.join(&node.relative)
            };
            let remote = if node.relative.is_empty() {
                remote.to_string()
            } else {
                crate::transfer::joined(remote, &node.relative)
            };
            if node.directory {
                if upload {
                    if !fs::symlink_metadata(&local)
                        .map_err(|e| e.to_string())?
                        .is_dir()
                        || fs::symlink_metadata(&local)
                            .map_err(|e| e.to_string())?
                            .file_type()
                            .is_symlink()
                    {
                        return Err(CHANGED.into());
                    }
                    match self.lstat_kind(&remote)? {
                        Some("directory") => {}
                        None => self.create(&remote, true)?,
                        _ => return Err(COLLISION.into()),
                    }
                } else {
                    if self.lstat_kind(&remote)? != Some("directory")
                        || self.realpath(&remote)? != remote
                    {
                        return Err(CHANGED.into());
                    }
                    match fs::symlink_metadata(&local) {
                        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
                        Ok(_) => return Err(COLLISION.into()),
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            fs::create_dir(&local).map_err(|e| e.to_string())?
                        }
                        Err(error) => return Err(error.to_string()),
                    }
                }
            } else if upload {
                self.copy_upload(&local, &remote, size, control, &mut progress)?;
            } else {
                self.copy_download(&local, &remote, size, control, &mut progress)?;
            }
        }
        control.check()?;
        progress.emit(true, true);
        Ok(())
    }
    fn copy_upload(
        &mut self,
        local: &Path,
        remote: &str,
        size: u64,
        control: &TransferControl,
        progress: &mut Progress<'_>,
    ) -> AppResult<()> {
        let mut source = local_source(local)?;
        let before = source.metadata().map_err(|e| e.to_string())?;
        if before.len() != size {
            return Err(CHANGED.into());
        }
        let exists = self.lstat_kind(remote)?;
        let prior = match exists {
            Some("file") => Some(attributes(&self.request(7, remote.as_bytes())?)?),
            None => None,
            _ => return Err(COLLISION.into()),
        };
        // Existing destinations are verified through the opened handle before truncation.
        let mut trailing = if prior.is_some() { 2u32 } else { 42u32 }
            .to_be_bytes()
            .to_vec();
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::MetadataExt;
            before.mode() & 0o777
        };
        #[cfg(not(unix))]
        let mode = 0o644u32;
        trailing.extend(4u32.to_be_bytes());
        trailing.extend(mode.to_be_bytes());
        let packet = self.request_with(3, remote.as_bytes(), &trailing)?;
        let handle = response_as(&packet, 102)?.string()?.to_vec();
        let result: AppResult<()> = (|| {
            let opened = attributes(&self.request(8, &handle)?)?;
            if prior.as_ref().is_some_and(|prior| prior != &opened) {
                return Err(COLLISION.into());
            }
            if prior.is_some() {
                success(&self.request_with(10, &handle, &[0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0])?)?;
            }
            let mut buffer = [0u8; CHUNK];
            let mut offset = 0u64;
            while offset < size {
                let mut pending = HashMap::new();
                for _ in 0..WINDOW {
                    if offset == size {
                        break;
                    }
                    control.check()?;
                    let count = (size - offset).min(CHUNK as u64) as usize;
                    source
                        .read_exact(&mut buffer[..count])
                        .map_err(|e| e.to_string())?;
                    let mut trailing = offset.to_be_bytes().to_vec();
                    text::string(&buffer[..count], &mut trailing);
                    pending.insert(self.begin_copy_request(6, &handle, &trailing)?, count);
                    offset += count as u64;
                }
                while !pending.is_empty() {
                    control.check()?;
                    let (id, packet) = self.copy_response()?;
                    let count = pending
                        .remove(&id)
                        .ok_or("Mã phản hồi SFTP không hợp lệ.")?;
                    success(&packet)?;
                    progress.add(count)?;
                }
            }
            if source.read(&mut buffer[..1]).map_err(|e| e.to_string())? != 0
                || !same_local(&before, &source.metadata().map_err(|e| e.to_string())?)
            {
                return Err(CHANGED.into());
            }
            let after = attributes(&self.request(8, &handle)?)?;
            if after.size != size || attributes(&self.request(7, remote.as_bytes())?)? != after {
                return Err(CHANGED.into());
            }
            Ok(())
        })();
        let close = self.request(4, &handle).and_then(|packet| success(&packet));
        result?;
        close
    }
    fn copy_download(
        &mut self,
        local: &Path,
        remote: &str,
        size: u64,
        control: &TransferControl,
        progress: &mut Progress<'_>,
    ) -> AppResult<()> {
        let before = attributes(&self.request(7, remote.as_bytes())?)?;
        if before.size != size {
            return Err(CHANGED.into());
        }
        let packet = self.request_with(3, remote.as_bytes(), &[0, 0, 0, 1, 0, 0, 0, 0])?;
        let handle = response_as(&packet, 102)?.string()?.to_vec();
        let result: AppResult<()> = (|| {
            if attributes(&self.request(8, &handle)?)? != before {
                return Err(CHANGED.into());
            }
            let mut target = local_target(local, before.mode)?;
            let mut offset = 0u64;
            while offset < size {
                let mut pending = HashMap::new();
                for _ in 0..WINDOW {
                    if offset == size {
                        break;
                    }
                    control.check()?;
                    let count = (size - offset).min(CHUNK as u64) as u32;
                    let mut trailing = offset.to_be_bytes().to_vec();
                    trailing.extend(count.to_be_bytes());
                    pending.insert(
                        self.begin_copy_request(5, &handle, &trailing)?,
                        (offset, count),
                    );
                    offset += count as u64;
                }
                while !pending.is_empty() {
                    control.check()?;
                    let (id, packet) = self.copy_response()?;
                    let (position, count) = pending
                        .remove(&id)
                        .ok_or("Mã phản hồi SFTP không hợp lệ.")?;
                    let mut cursor = response_as(&packet, 103)?;
                    let chunk = cursor.string()?;
                    if chunk.is_empty() || chunk.len() > count as usize || !cursor.0.is_empty() {
                        return Err(CHANGED.into());
                    }
                    target
                        .seek(SeekFrom::Start(position))
                        .map_err(|e| e.to_string())?;
                    target.write_all(chunk).map_err(|e| e.to_string())?;
                    progress.add(chunk.len())?;
                    // SFTP permits a short DATA response before EOF; request the remainder.
                    if chunk.len() < count as usize {
                        let next = position + chunk.len() as u64;
                        let remaining = count - chunk.len() as u32;
                        let mut trailing = next.to_be_bytes().to_vec();
                        trailing.extend(remaining.to_be_bytes());
                        pending.insert(
                            self.begin_copy_request(5, &handle, &trailing)?,
                            (next, remaining),
                        );
                    }
                }
            }
            // Read one extra byte: a growing source must not silently look complete.
            let mut trailing = offset.to_be_bytes().to_vec();
            trailing.extend(1u32.to_be_bytes());
            let packet = self.request_with(5, &handle, &trailing)?;
            if status(&packet)? != 1
                || attributes(&self.request(8, &handle)?)? != before
                || attributes(&self.request(7, remote.as_bytes())?)? != before
            {
                return Err(CHANGED.into());
            }
            target.flush().map_err(|e| e.to_string())?;
            let written = target.metadata().map_err(|e| e.to_string())?;
            let named = fs::symlink_metadata(local).map_err(|e| e.to_string())?;
            if written.len() != size
                || named.file_type().is_symlink()
                || !same_local(&written, &named)
            {
                return Err(COLLISION.into());
            }
            Ok(())
        })();
        let close = self.request(4, &handle).and_then(|packet| success(&packet));
        result?;
        close
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use serde_json::Value;
    fn client() -> (
        Client<std::process::ChildStdout, std::process::ChildStdin>,
        Process,
        Arc<TransferControl>,
    ) {
        let mut child = Command::new("/usr/libexec/sftp-server")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let process = Process::new(child);
        let control = Arc::new(TransferControl::default());
        control.attach(process.child.clone()).unwrap();
        let mut client = Client::new(output, input).unwrap();
        client.activity = process.done.clone();
        (client, process, control)
    }
    fn capture() -> (EventSink, Arc<Mutex<Vec<Value>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let collected = events.clone();
        (
            Arc::new(move |value| collected.lock().unwrap().push(value)),
            events,
        )
    }
    fn single() -> Tree {
        let mut tree = Tree::default();
        tree.push(String::new(), false, 0).unwrap();
        tree
    }
    #[test]
    fn streaming_roundtrip_counts_exact_acknowledged_bytes_preserves_existing_mode_and_handles_empty_files(
    ) {
        use std::os::unix::fs::PermissionsExt;
        let (mut client, _process, control) = client();
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let source = root.join("日本語 Việt source");
        let remote = root.join("remote");
        let target = root.join("download");
        let bytes: Vec<u8> = (0..1_000_003).map(|i| (i % 251) as u8).collect();
        fs::write(&source, &bytes).unwrap();
        fs::write(&remote, vec![42; 2_000_000]).unwrap();
        fs::set_permissions(&remote, fs::Permissions::from_mode(0o640)).unwrap();
        let (sink, events) = capture();
        client
            .copy_tree(
                &source,
                remote.to_str().unwrap(),
                true,
                &single(),
                &control,
                ("upload", &sink),
            )
            .unwrap();
        assert_eq!(fs::read(&remote).unwrap(), bytes);
        assert_eq!(
            fs::metadata(&remote).unwrap().permissions().mode() & 0o777,
            0o640
        );
        let captured = events.lock().unwrap();
        assert_eq!(captured.last().unwrap()["completed"], "1000003");
        assert_eq!(captured.last().unwrap()["phase"], "complete");
        let mut previous = 0;
        for event in captured.iter() {
            let completed = event["completed"].as_str().unwrap().parse::<u64>().unwrap();
            assert!(completed >= previous && completed <= 1_000_003);
            assert_eq!(event["total"], "1000003");
            previous = completed;
        }
        drop(captured);
        let (sink, events) = capture();
        client
            .copy_tree(
                &target,
                remote.to_str().unwrap(),
                false,
                &single(),
                &control,
                ("download", &sink),
            )
            .unwrap();
        assert_eq!(fs::read(&target).unwrap(), bytes);
        assert_eq!(
            events.lock().unwrap().last().unwrap()["completed"],
            "1000003"
        );
        fs::write(&source, []).unwrap();
        client
            .copy_tree(
                &source,
                remote.to_str().unwrap(),
                true,
                &single(),
                &control,
                ("empty", &sink),
            )
            .unwrap();
        assert_eq!(fs::metadata(&remote).unwrap().len(), 0);
        client
            .copy_tree(
                &target,
                remote.to_str().unwrap(),
                false,
                &single(),
                &control,
                ("empty-download", &sink),
            )
            .unwrap();
        assert_eq!(fs::metadata(&target).unwrap().len(), 0);
        assert_eq!(events.lock().unwrap().last().unwrap()["total"], "0");
    }
    #[test]
    fn streaming_trees_merge_exact_roots_copy_hidden_and_empty_directories_and_skip_links() {
        let (mut client, _process, control) = client();
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let source = root.join("source");
        let remote = root.join("remote");
        let target = root.join("download");
        fs::create_dir(&source).unwrap();
        fs::create_dir(source.join("日本語 empty")).unwrap();
        fs::write(source.join(".hidden"), b"hidden").unwrap();
        fs::write(source.join("binary"), [0, 255, 42]).unwrap();
        std::os::unix::fs::symlink(&source, source.join("loop")).unwrap();
        fs::create_dir(&remote).unwrap();
        fs::write(remote.join("existing"), b"keep").unwrap();
        let tree = crate::transfer::local_tree(&source).unwrap();
        assert_eq!(tree.skipped, 1);
        let (sink, events) = capture();
        client
            .copy_tree(
                &source,
                remote.to_str().unwrap(),
                true,
                &tree,
                &control,
                ("tree", &sink),
            )
            .unwrap();
        assert!(remote.join("日本語 empty").is_dir());
        assert!(!remote.join("loop").exists());
        assert_eq!(fs::read(remote.join("existing")).unwrap(), b"keep");
        assert_eq!(events.lock().unwrap().last().unwrap()["total"], "9");
        let mut plan = Tree::default();
        client
            .walk_tree(remote.to_str().unwrap(), "", 0, &mut plan)
            .unwrap();
        client
            .copy_tree(
                &target,
                remote.to_str().unwrap(),
                false,
                &plan,
                &control,
                ("tree-download", &sink),
            )
            .unwrap();
        assert!(target.join("日本語 empty").is_dir());
        assert!(!target.join("remote").exists());
        assert_eq!(fs::read(target.join(".hidden")).unwrap(), b"hidden");
        assert_eq!(fs::read(target.join("binary")).unwrap(), [0, 255, 42]);
    }
    #[test]
    fn streaming_rejects_root_source_and_destination_links_without_touching_the_target() {
        let (mut client, _process, control) = client();
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let source = root.join("source");
        let link = root.join("link");
        let target = root.join("target");
        fs::write(&source, b"keep").unwrap();
        std::os::unix::fs::symlink(&source, &link).unwrap();
        let (sink, _) = capture();
        assert!(client
            .copy_tree(
                &link,
                target.to_str().unwrap(),
                true,
                &single(),
                &control,
                ("link-source", &sink)
            )
            .is_err());
        assert!(!target.exists());
        assert!(client
            .copy_tree(
                &source,
                link.to_str().unwrap(),
                true,
                &single(),
                &control,
                ("remote-target-link", &sink)
            )
            .is_err());
        assert!(client
            .copy_tree(
                &link,
                source.to_str().unwrap(),
                false,
                &single(),
                &control,
                ("local-target-link", &sink)
            )
            .is_err());
        assert!(client
            .copy_tree(
                &target,
                link.to_str().unwrap(),
                false,
                &single(),
                &control,
                ("remote-source-link", &sink)
            )
            .is_err());
        assert_eq!(fs::read(&source).unwrap(), b"keep");
        assert!(!target.exists());
    }
    #[test]
    fn streaming_stop_during_either_direction_keeps_partial_bytes_and_never_reports_complete() {
        for upload in [true, false] {
            let (mut client, _process, control) = client();
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let source = root.join("source");
            let target = root.join("target");
            let bytes = vec![91; 1024 * 1024];
            fs::write(&source, &bytes).unwrap();
            let cancelled = control.clone();
            let events = Arc::new(Mutex::new(Vec::new()));
            let captured = events.clone();
            let sink: EventSink = Arc::new(move |event| {
                if event["completed"].as_str().is_some_and(|v| v != "0") {
                    cancelled.stop();
                }
                captured.lock().unwrap().push(event);
            });
            let (local, remote) = if upload {
                (&source, &target)
            } else {
                (&target, &source)
            };
            assert!(client
                .copy_tree(
                    local,
                    remote.to_str().unwrap(),
                    upload,
                    &single(),
                    &control,
                    ("stop", &sink)
                )
                .is_err());
            let copied = fs::read(&target).unwrap();
            assert!(copied.len() >= CHUNK && copied.len() <= WINDOW * CHUNK);
            assert_eq!(copied, bytes[..copied.len()]);
            assert!(events
                .lock()
                .unwrap()
                .iter()
                .all(|v| v["phase"] != "complete"));
        }
    }
    #[test]
    fn streaming_detects_sources_changed_after_size_snapshot_before_any_copy() {
        for upload in [true, false] {
            let (mut client, _process, control) = client();
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let source = root.join("source");
            let target = root.join("target");
            fs::write(&source, b"original").unwrap();
            let change = source.clone();
            let sink: EventSink = Arc::new(move |event| {
                if event["completed"] == "0" {
                    fs::write(&change, b"new size").unwrap();
                }
            });
            // Use a different size: content changes of equal length inside one mtime tick cannot be proven by SFTP v3 metadata.
            fs::write(&source, b"original bytes").unwrap();
            let (local, remote) = if upload {
                (&source, &target)
            } else {
                (&target, &source)
            };
            assert!(client
                .copy_tree(
                    local,
                    remote.to_str().unwrap(),
                    upload,
                    &single(),
                    &control,
                    ("changed", &sink)
                )
                .is_err());
            assert!(!target.exists());
        }
    }
    struct Reordered<R> {
        input: R,
        buffer: std::io::Cursor<Vec<u8>>,
        done: bool,
        kind: u8,
        duplicate: bool,
    }
    impl<R: Read> Reordered<R> {
        fn packet(&mut self) -> std::io::Result<Vec<u8>> {
            let mut size = [0; 4];
            self.input.read_exact(&mut size)?;
            let mut packet = vec![0; u32::from_be_bytes(size) as usize];
            self.input.read_exact(&mut packet)?;
            Ok(packet)
        }
    }
    impl<R: Read> Read for Reordered<R> {
        fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
            if self.buffer.position() as usize == self.buffer.get_ref().len() {
                let first = self.packet()?;
                let is_copy = first[0] == self.kind
                    && (self.kind == 103 || first.get(5..9) == Some(&[0, 0, 0, 0]));
                let mut packets = vec![first];
                if is_copy && !self.done {
                    for _ in 1..WINDOW {
                        packets.push(self.packet()?);
                    }
                    if self.duplicate {
                        let id = packets[1][1..5].to_vec();
                        packets[0][1..5].copy_from_slice(&id);
                    } else if self.kind == 103 {
                        let count = u32::from_be_bytes(packets[0][5..9].try_into().unwrap()) / 2;
                        packets[0].truncate(9 + count as usize);
                        packets[0][5..9].copy_from_slice(&count.to_be_bytes());
                    }
                    packets.reverse();
                    self.done = true;
                }
                let mut framed = Vec::new();
                for packet in packets {
                    framed.extend((packet.len() as u32).to_be_bytes());
                    framed.extend(packet);
                }
                self.buffer = std::io::Cursor::new(framed);
            }
            self.buffer.read(bytes)
        }
    }
    #[test]
    fn streaming_windows_accept_out_of_order_acks_and_short_data_but_reject_duplicate_response_ids()
    {
        for upload in [true, false] {
            for duplicate in [false, true] {
                let (original, _process, control) = client();
                let reader = Reordered {
                    input: original.reader,
                    buffer: std::io::Cursor::new(Vec::new()),
                    done: false,
                    kind: if upload { 101 } else { 103 },
                    duplicate,
                };
                let mut client = Client {
                    reader,
                    writer: original.writer,
                    id: original.id,
                    activity: original.activity,
                    posix_rename: original.posix_rename,
                    lsetstat: original.lsetstat,
                };
                let temp = tempfile::tempdir().unwrap();
                let root = temp.path().canonicalize().unwrap();
                let source = root.join("source");
                let target = root.join("target");
                let bytes: Vec<u8> = (0..CHUNK * WINDOW).map(|i| (i % 251) as u8).collect();
                fs::write(&source, &bytes).unwrap();
                let (sink, events) = capture();
                let (local, remote) = if upload {
                    (&source, &target)
                } else {
                    (&target, &source)
                };
                let result = client.copy_tree(
                    local,
                    remote.to_str().unwrap(),
                    upload,
                    &single(),
                    &control,
                    ("reordered", &sink),
                );
                if duplicate {
                    assert!(result.is_err());
                    assert!(events
                        .lock()
                        .unwrap()
                        .iter()
                        .all(|event| event["phase"] != "complete"));
                } else {
                    result.unwrap();
                    assert_eq!(fs::read(&target).unwrap(), bytes);
                    assert_eq!(
                        events.lock().unwrap().last().unwrap()["completed"],
                        (CHUNK * WINDOW).to_string()
                    );
                }
            }
        }
    }
    #[test]
    fn stopping_before_transport_registration_kills_the_late_child() {
        let control = TransferControl::default();
        control.stop();
        let child = Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let child = Arc::new(Mutex::new(child));
        assert!(control.attach(child.clone()).is_err());
        assert!(!child.lock().unwrap().wait().unwrap().success());
    }
}
