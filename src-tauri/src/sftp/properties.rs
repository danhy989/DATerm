//! Metadata and single-entry permissions over SFTP, without shell commands.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Properties {
    path: String,
    kind: String,
    // Decimal string preserves all u64 bytes through JavaScript/JSON.
    size: Option<String>,
    uid: Option<u32>,
    gid: Option<u32>,
    mode: Option<u32>,
    accessed: Option<u32>,
    modified: Option<u32>,
    target: Option<String>,
    can_chmod: bool,
}
impl Properties {
    fn same_revision(&self, other: &Self) -> bool {
        // Reading a file may update atime; do not treat that as a conflicting edit.
        self.path == other.path
            && self.kind == other.kind
            && self.size == other.size
            && self.uid == other.uid
            && self.gid == other.gid
            && self.mode == other.mode
            && self.modified == other.modified
            && self.target == other.target
    }
}
pub fn properties(connection: Arc<Connection>, parent: &str, name: &str) -> AppResult<Properties> {
    entry_path(parent, name)?;
    with_client(connection, |client| {
        let parent = client.realpath(parent)?;
        client.properties(&entry_path(&parent, name)?)
    })
}
pub fn chmod(
    connection: Arc<Connection>,
    expected: &Properties,
    mode: &str,
) -> AppResult<Properties> {
    let mode = parse_mode(mode)?;
    with_client(connection, |client| client.chmod(expected, mode))
}
fn parse_mode(value: &str) -> AppResult<u32> {
    if !(3..=4).contains(&value.len()) || !value.bytes().all(|byte| (b'0'..=b'7').contains(&byte)) {
        return Err("Quyền phải gồm 3 hoặc 4 chữ số từ 0 đến 7 (ví dụ 0644).".into());
    }
    u32::from_str_radix(value, 8).map_err(|e| e.to_string())
}
fn decode(path: &str, packet: &[u8], lsetstat: bool) -> AppResult<Properties> {
    let mut cursor = response_as(packet, 105)?;
    let flags = cursor.u32()?;
    if flags & !0x8000_000f != 0 {
        return Err("Thuộc tính SFTP không hợp lệ.".into());
    }
    let size = if flags & 1 != 0 {
        Some(cursor.u64()?.to_string())
    } else {
        None
    };
    let (uid, gid) = if flags & 2 != 0 {
        (Some(cursor.u32()?), Some(cursor.u32()?))
    } else {
        (None, None)
    };
    let mode = if flags & 4 != 0 {
        Some(cursor.u32()?)
    } else {
        None
    };
    let (accessed, modified) = if flags & 8 != 0 {
        (Some(cursor.u32()?), Some(cursor.u32()?))
    } else {
        (None, None)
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
    if !cursor.0.is_empty() {
        return Err("Dữ liệu SFTP dư thừa.".into());
    }
    let kind = match mode.unwrap_or(0) & 0o170000 {
        0o100000 => "file",
        0o040000 => "directory",
        0o120000 => "symlink",
        _ => "other",
    };
    Ok(Properties {
        path: path.into(),
        kind: kind.into(),
        size,
        uid,
        gid,
        mode: mode.map(|mode| mode & 0o7777),
        accessed,
        modified,
        target: None,
        can_chmod: lsetstat && matches!(kind, "file" | "directory"),
    })
}
impl<R: Read, W: Write> Client<R, W> {
    fn properties(&mut self, path: &str) -> AppResult<Properties> {
        if !path.starts_with('/') || path.len() > 32768 || path.contains('\0') {
            return Err("Đường dẫn SFTP không hợp lệ.".into());
        }
        let packet = self.request(7, path.as_bytes())?; // LSTAT, including the link itself.
        let mut props = decode(path, &packet, self.lsetstat)?;
        if props.kind == "symlink" {
            let packet = self.request(19, path.as_bytes())?; // READLINK; do not resolve.
            let mut cursor = response_as(&packet, 104)?;
            if cursor.u32()? != 1 {
                return Err("Đích liên kết SFTP không hợp lệ.".into());
            }
            props.target = Some(cursor.text()?);
        }
        Ok(props)
    }
    fn chmod(&mut self, expected: &Properties, mode: u32) -> AppResult<Properties> {
        if !self.lsetstat {
            return Err(
                "Server không hỗ trợ đổi quyền không theo liên kết. Chỉ có thể xem thông tin."
                    .into(),
            );
        }
        if mode > 0o7777
            || expected.mode.is_none()
            || !matches!(expected.kind.as_str(), "file" | "directory")
        {
            return Err("Chỉ đổi quyền một file thường hoặc thư mục, không áp dụng cho liên kết hay file đặc biệt.".into());
        }
        if expected.path == "/" {
            return Err("Đường dẫn SFTP không hợp lệ.".into());
        }
        let current = self.properties(&expected.path)?;
        if !current.same_revision(expected) {
            return Err(
                "Thông tin file đã thay đổi. Hãy đóng và mở lại thông tin trước khi đổi quyền."
                    .into(),
            );
        }
        if current.mode == Some(mode) {
            return Ok(current);
        }
        let mut trailing = (expected.path.len() as u32).to_be_bytes().to_vec();
        trailing.extend(expected.path.as_bytes());
        trailing.extend(4u32.to_be_bytes()); // ATTRS: permissions only; never uid/size/time.
        trailing.extend(mode.to_be_bytes());
        // lsetstat is no-follow for the final path component. No SETSTAT fallback.
        success(&self.request_with(200, b"lsetstat@openssh.com", &trailing)?)?;
        let updated = self.properties(&expected.path)?;
        if updated.mode != Some(mode) || updated.kind != expected.kind {
            return Err(
                "Server chưa xác nhận đúng quyền mới. Hãy mở lại thông tin để kiểm tra.".into(),
            );
        }
        Ok(updated)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn octal_modes_and_partial_attributes_are_validated_without_precision_loss() {
        for value in [
            "", "64", "10000", "0888", "-644", " 644", "0o644", "644;id", "644\n",
        ] {
            assert!(parse_mode(value).is_err(), "{value:?}");
        }
        for value in ["000", "0000", "644", "0755", "7777"] {
            assert!(parse_mode(value).unwrap() <= 0o7777);
        }
        let mut packet = vec![105, 0, 0, 0, 1];
        packet.extend(1u32.to_be_bytes());
        packet.extend(u64::MAX.to_be_bytes());
        let props = decode("/file", &packet, true).unwrap();
        assert_eq!(props.size.as_deref(), Some("18446744073709551615"));
        assert_eq!(props.mode, None);
        assert!(!props.can_chmod);
        packet.push(0);
        assert!(decode("/file", &packet, true).is_err());
        assert!(decode("/file", &[105, 0, 0, 0, 1, 0, 0, 0, 15], true).is_err());
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn reads_links_without_following_and_changes_one_entry_preserving_file_identity() {
        use std::{
            fs,
            os::unix::fs::{MetadataExt, PermissionsExt},
        };
        let work = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(work.path()).unwrap();
        let path = root.join("日本語 Việt ' $; [file]");
        fs::write(&path, b"keep bytes").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let hardlink = root.join("hardlink");
        fs::hard_link(&path, &hardlink).unwrap();
        let link = root.join("link");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        let folder = root.join("folder");
        fs::create_dir(&folder).unwrap();
        let child = folder.join("child");
        fs::write(&child, b"child").unwrap();
        fs::set_permissions(&child, fs::Permissions::from_mode(0o644)).unwrap();
        let mut process = Command::new("/usr/libexec/sftp-server")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut client = Client::new(
            process.stdout.take().unwrap(),
            process.stdin.take().unwrap(),
        )
        .unwrap();
        let _guard = Process::new(process);
        let expected = client.properties(path.to_str().unwrap()).unwrap();
        assert_eq!(expected.size.as_deref(), Some("10"));
        assert_eq!(expected.mode, Some(0o640));
        assert!(expected.can_chmod);
        let ino = fs::metadata(&path).unwrap().ino();
        let updated = client
            .chmod(&expected, parse_mode("0600").unwrap())
            .unwrap();
        assert_eq!(updated.mode, Some(0o600));
        assert_eq!(fs::metadata(&path).unwrap().ino(), ino);
        assert_eq!(
            fs::metadata(&hardlink).unwrap().permissions().mode() & 0o7777,
            0o600
        );
        assert_eq!(fs::read(&path).unwrap(), b"keep bytes");
        assert!(client.chmod(&expected, 0o777).is_err()); // stale permission snapshot
        let props = client.properties(link.to_str().unwrap()).unwrap();
        assert_eq!(props.target.as_deref(), path.to_str());
        assert_eq!(props.kind, "symlink");
        assert!(!props.can_chmod);
        assert!(client.chmod(&props, 0o777).is_err());
        let props = client.properties(folder.to_str().unwrap()).unwrap();
        client.chmod(&props, 0o750).unwrap();
        let props = client.properties(folder.to_str().unwrap()).unwrap();
        client.chmod(&props, 0o1700).unwrap();
        assert_eq!(
            fs::metadata(&folder).unwrap().permissions().mode() & 0o7777,
            0o1700
        );
        assert_eq!(
            fs::metadata(&child).unwrap().permissions().mode() & 0o7777,
            0o644
        );
        let props = client.properties(path.to_str().unwrap()).unwrap();
        fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(&child, &path).unwrap();
        assert!(client.chmod(&props, 0o777).is_err());
        assert_eq!(
            fs::metadata(&child).unwrap().permissions().mode() & 0o7777,
            0o644
        );
        client.lsetstat = false;
        let props = client.properties(folder.to_str().unwrap()).unwrap();
        assert!(!props.can_chmod);
        assert!(client.chmod(&props, 0o777).is_err());
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn denied_permission_change_keeps_existing_mode_and_bytes() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let work = tempfile::tempdir().unwrap();
        let file = fs::canonicalize(work.path()).unwrap().join("denied");
        fs::write(&file, b"unchanged").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();
        let mut child = Command::new("/usr/libexec/sftp-server")
            .args(["-P", "lsetstat"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut client =
            Client::new(child.stdout.take().unwrap(), child.stdin.take().unwrap()).unwrap();
        let _guard = Process::new(child);
        let expected = client.properties(file.to_str().unwrap()).unwrap();
        assert!(client.chmod(&expected, 0o777).is_err());
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o7777,
            0o640
        );
        assert_eq!(fs::read(&file).unwrap(), b"unchanged");
    }
}
