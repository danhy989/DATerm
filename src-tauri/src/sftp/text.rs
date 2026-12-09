//! Bounded UTF-8 editing. Revision checks are optimistic, not a remote lock/CAS.
use super::*;
use serde::{Deserialize, Serialize};

const MAX_TEXT: usize = 2 * 1024 * 1024;
const CONFLICT: &str = "File trên server đã thay đổi. Bản nháp được giữ lại; hãy tải lại hoặc sao chép nội dung trước khi đóng.";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextFile {
    path: String,
    content: String,
    attributes: Attributes,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Attributes {
    size: u64,
    uid: u32,
    gid: u32,
    mode: u32,
    modified: u32,
}

pub fn read_text(connection: Arc<Connection>, parent: &str, name: &str) -> AppResult<TextFile> {
    entry_path(parent, name)?;
    with_client(connection, |client| {
        let parent = client.realpath(parent)?;
        let path = entry_path(&parent, name)?;
        client.read_text(&path)
    })
}
pub fn save_text(
    connection: Arc<Connection>,
    expected: &TextFile,
    content: &str,
) -> AppResult<TextFile> {
    validate_text(&expected.content)?;
    validate_text(content)?;
    if !expected.path.starts_with('/')
        || expected.path.len() > 32768
        || expected.path.contains('\0')
    {
        return Err("Đường dẫn SFTP không hợp lệ.".into());
    }
    with_client(connection, |client| client.save_text(expected, content))
}

fn validate_text(text: &str) -> AppResult<()> {
    if text.len() > MAX_TEXT {
        return Err("Trình sửa chỉ hỗ trợ file UTF-8 tối đa 2 MiB.".into());
    }
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err("File không phải văn bản UTF-8 được hỗ trợ. Hãy dùng Download.".into());
    }
    // A textarea normalizes newlines. Do not silently rewrite mixed/lone-CR files.
    let without_crlf = text.replace("\r\n", "");
    if without_crlf.contains('\r') || (text.contains("\r\n") && without_crlf.contains('\n')) {
        return Err(
            "Trình sửa chỉ hỗ trợ xuống dòng LF hoặc CRLF thống nhất. Hãy dùng Download.".into(),
        );
    }
    Ok(())
}

fn attributes(packet: &[u8]) -> AppResult<Attributes> {
    let mut cursor = response_as(packet, 105)?;
    let flags = cursor.u32()?;
    if flags & !0x8000_000f != 0 || flags & 15 != 15 {
        return Err("Server thiếu thuộc tính file để chỉnh sửa an toàn.".into());
    }
    let size = cursor.u64()?;
    let uid = cursor.u32()?;
    let gid = cursor.u32()?;
    let mode = cursor.u32()?;
    cursor.u32()?; // atime changes when we read, so it is not part of the revision.
    let modified = cursor.u32()?;
    if mode & 0o170000 != 0o100000 || mode & 0o7000 != 0 {
        return Err(
            "Chỉ sửa file thường, không có bit quyền đặc biệt hoặc liên kết tượng trưng.".into(),
        );
    }
    if size > MAX_TEXT as u64 {
        return Err("Trình sửa chỉ hỗ trợ file UTF-8 tối đa 2 MiB.".into());
    }
    Ok(Attributes {
        size,
        uid,
        gid,
        mode,
        modified,
    })
}
pub(super) fn string(value: &[u8], target: &mut Vec<u8>) {
    target.extend((value.len() as u32).to_be_bytes());
    target.extend(value);
}

impl<R: Read, W: Write> Client<R, W> {
    fn read_text(&mut self, path: &str) -> AppResult<TextFile> {
        let before = attributes(&self.request(7, path.as_bytes())?)?; // LSTAT rejects links.
        let packet = self.request_with(3, path.as_bytes(), &[0, 0, 0, 1, 0, 0, 0, 0])?;
        let handle = response_as(&packet, 102)?.string()?.to_vec();
        let result: AppResult<TextFile> = (|| {
            if attributes(&self.request(8, &handle)?)? != before {
                return Err(CONFLICT.into());
            }
            let mut bytes = Vec::with_capacity(before.size as usize);
            loop {
                let mut trailing = (bytes.len() as u64).to_be_bytes().to_vec();
                trailing.extend(32768u32.to_be_bytes());
                let packet = self.request_with(5, &handle, &trailing)?;
                if packet[0] == 101 {
                    if status(&packet)? == 1 {
                        break;
                    }
                    return Err("SFTP không hoàn tất thao tác.".into());
                }
                let mut cursor = response_as(&packet, 103)?;
                let chunk = cursor.string()?;
                if chunk.is_empty() || chunk.len() > 32768 || bytes.len() + chunk.len() > MAX_TEXT {
                    return Err("Trình sửa chỉ hỗ trợ file UTF-8 tối đa 2 MiB.".into());
                }
                bytes.extend(chunk);
            }
            if bytes.len() as u64 != before.size
                || attributes(&self.request(8, &handle)?)? != before
                || attributes(&self.request(7, path.as_bytes())?)? != before
            {
                return Err(CONFLICT.into());
            }
            let content = String::from_utf8(bytes).map_err(|_| {
                "File không phải văn bản UTF-8 được hỗ trợ. Hãy dùng Download.".to_string()
            })?;
            validate_text(&content)?;
            Ok(TextFile {
                path: path.into(),
                content,
                attributes: before,
            })
        })();
        let close = self.request(4, &handle).and_then(|packet| success(&packet));
        let text = result?;
        close?;
        Ok(text)
    }
    fn check_revision(&mut self, expected: &TextFile) -> AppResult<()> {
        if self.read_text(&expected.path)? != *expected {
            return Err(CONFLICT.into());
        }
        Ok(())
    }
    fn save_text(&mut self, expected: &TextFile, content: &str) -> AppResult<TextFile> {
        if !self.posix_rename {
            return Err(
                "Server không hỗ trợ lưu bằng thay thế nguyên tử. Bản nháp được giữ lại.".into(),
            );
        }
        self.check_revision(expected)?;
        let (parent, _) = expected
            .path
            .rsplit_once('/')
            .ok_or("Đường dẫn SFTP không hợp lệ.")?;
        let temp = entry_path(
            if parent.is_empty() { "/" } else { parent },
            &format!(".daterm-edit-{}.tmp", uuid::Uuid::new_v4()),
        )?;
        // Start private (0600). EXCL means a collision never truncates another file.
        let mut attrs = 42u32.to_be_bytes().to_vec(); // WRITE | CREAT | EXCL
        attrs.extend(4u32.to_be_bytes());
        attrs.extend(0o600u32.to_be_bytes());
        let packet = self.request_with(3, temp.as_bytes(), &attrs)?;
        let handle = response_as(&packet, 102)?.string()?.to_vec();
        let written: AppResult<Attributes> = (|| {
            let current = attributes(&self.request(8, &handle)?)?;
            if current.uid != expected.attributes.uid {
                return Err("Không thể giữ chủ sở hữu file. Bản nháp được giữ lại.".into());
            }
            for (index, chunk) in content.as_bytes().chunks(32768).enumerate() {
                let mut trailing = ((index * 32768) as u64).to_be_bytes().to_vec();
                string(chunk, &mut trailing);
                success(&self.request_with(6, &handle, &trailing)?)?;
            }
            // Preserve group and rwx permissions; a denied group change aborts the save.
            let mut attrs = 6u32.to_be_bytes().to_vec();
            attrs.extend(expected.attributes.uid.to_be_bytes());
            attrs.extend(expected.attributes.gid.to_be_bytes());
            attrs.extend((expected.attributes.mode & 0o777).to_be_bytes());
            success(&self.request_with(10, &handle, &attrs)?)?; // FSETSTAT
            let saved = attributes(&self.request(8, &handle)?)?;
            if saved.size != content.len() as u64
                || saved.uid != expected.attributes.uid
                || saved.gid != expected.attributes.gid
                || saved.mode != expected.attributes.mode
            {
                return Err("Không thể giữ chủ sở hữu file. Bản nháp được giữ lại.".into());
            }
            Ok(saved)
        })();
        let close = self.request(4, &handle).and_then(|packet| success(&packet));
        let result = (|| {
            let saved_attributes = written?;
            close?;
            // Catch edits that happened while uploading the temporary file.
            self.check_revision(expected)?;
            let mut paths = Vec::new();
            string(temp.as_bytes(), &mut paths);
            string(expected.path.as_bytes(), &mut paths);
            success(&self.request_with(200, b"posix-rename@openssh.com", &paths)?)?;
            // Do not read the path after committing: a concurrent writer may have
            // replaced it. This snapshot represents exactly what we just saved.
            let mut saved = expected.clone();
            saved.content = content.into();
            saved.attributes = saved_attributes;
            Ok(saved)
        })();
        if result.is_err() {
            let _ = self.request(13, temp.as_bytes());
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn text_validation_rejects_unsupported_encodings_controls_and_line_endings() {
        for value in ["\0", "\x1b[31m", "a\rb", "a\r\nb\n"] {
            assert!(validate_text(value).is_err(), "{value:?}");
        }
        for value in ["", "日本語 Việt\n\ttext", "\u{feff}a\r\nb\r\n"] {
            validate_text(value).unwrap();
        }
        validate_text(&"a".repeat(MAX_TEXT)).unwrap();
        assert!(validate_text(&"a".repeat(MAX_TEXT + 1)).is_err());
    }

    #[cfg(target_os = "macos")]
    fn server(
        denied: Option<&str>,
    ) -> (
        Process,
        Client<std::process::ChildStdout, std::process::ChildStdin>,
    ) {
        let mut command = Command::new("/usr/libexec/sftp-server");
        if let Some(denied) = denied {
            command.args(["-P", denied]);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        (Process::new(child), Client::new(output, input).unwrap())
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn edits_real_files_and_rejects_conflicts_links_binary_and_oversized_input() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let work = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(work.path()).unwrap();
        let path = root.join("日本語 Việt ' [config].txt");
        let path = path.to_str().unwrap();
        let (_process, mut client) = server(None);
        let original = "\u{feff}日本語 Việt\r\nsecond\r\n";
        fs::write(path, original).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o640)).unwrap();
        let expected = client.read_text(path).unwrap();
        assert_eq!(expected.content, original);
        let content = "\u{feff}changed 日本語 Việt\r\n".repeat(2500); // Several READ/WRITE packets.
        let saved = client.save_text(&expected, &content).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), content);
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o640
        );
        assert_eq!(saved, client.read_text(path).unwrap());
        // Two editors, and same-length changes within the SFTP timestamp second.
        let mut concurrent = content.clone();
        concurrent.replace_range(3..4, "C");
        fs::write(path, &concurrent).unwrap();
        assert!(client
            .save_text(&saved, "must not overwrite")
            .unwrap_err()
            .contains("đã thay đổi"));
        assert_eq!(fs::read_to_string(path).unwrap(), concurrent);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        let expected = client.read_text(path).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(client
            .save_text(&expected, "must not overwrite chmod")
            .is_err());
        let expected = client.read_text(path).unwrap();
        let empty = client.save_text(&expected, "").unwrap();
        assert_eq!(empty.content, "");
        assert_eq!(fs::read(path).unwrap(), b"");
        let link = root.join("link");
        std::os::unix::fs::symlink(path, &link).unwrap();
        assert!(client.read_text(link.to_str().unwrap()).is_err());
        fs::remove_file(path).unwrap();
        assert!(client.save_text(&empty, "deleted elsewhere").is_err());
        assert!(!std::path::Path::new(path).exists());
        fs::write(path, [0xff, 0xfe]).unwrap();
        assert!(client.read_text(path).is_err());
        fs::write(path, b"binary\0file").unwrap();
        assert!(client.read_text(path).is_err());
        fs::write(path, vec![b'a'; MAX_TEXT + 1]).unwrap();
        assert!(client.read_text(path).is_err());
        assert!(client.read_text(root.to_str().unwrap()).is_err());
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn failed_writes_and_unsupported_rename_keep_original_and_clean_temporary_files() {
        use std::fs;
        let work = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(work.path()).unwrap();
        let path = root.join("config");
        let path = path.to_str().unwrap();
        fs::write(path, "keep original").unwrap();
        for denied in [Some("write"), Some("fsetstat"), Some("posix-rename")] {
            let (_process, mut client) = server(denied);
            let expected = client.read_text(path).unwrap();
            assert!(
                client.save_text(&expected, "changed").is_err(),
                "{denied:?}"
            );
            assert_eq!(fs::read_to_string(path).unwrap(), "keep original");
            assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        }
        let (_process, mut client) = server(None);
        let expected = client.read_text(path).unwrap();
        client.posix_rename = false;
        assert!(client
            .save_text(&expected, "changed")
            .unwrap_err()
            .contains("nguyên tử"));
        assert_eq!(fs::read_to_string(path).unwrap(), "keep original");
    }
}
