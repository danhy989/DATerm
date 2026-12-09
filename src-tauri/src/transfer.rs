//! Bounded preflight for recursive OpenSSH SFTP copies. No file contents are loaded.
use crate::model::AppResult;
use std::{
    fs,
    path::{Path, PathBuf},
};

pub const MAX_NODES: usize = 10_000;
pub const MAX_DEPTH: usize = 32;
#[derive(Debug)]
pub struct Node {
    pub relative: String,
    pub directory: bool,
}
#[derive(Default, Debug)]
pub struct Tree {
    pub nodes: Vec<Node>,
    pub skipped: usize,
}
impl Tree {
    pub fn push(&mut self, relative: String, directory: bool, depth: usize) -> AppResult<()> {
        self.check(depth)?;
        self.nodes.push(Node {
            relative,
            directory,
        });
        Ok(())
    }
    pub fn check(&self, depth: usize) -> AppResult<()> {
        if depth > MAX_DEPTH || self.nodes.len() + self.skipped >= MAX_NODES {
            return Err("Cây thư mục vượt giới hạn 10000 mục hoặc 32 cấp.".into());
        }
        Ok(())
    }
}
pub fn component(name: &str) -> AppResult<()> {
    if name.is_empty()
        || matches!(name, "." | "..")
        || name.contains('/')
        || name.chars().any(char::is_control)
    {
        return Err("Tên trong cây thư mục không được hỗ trợ.".into());
    }
    #[cfg(windows)]
    {
        let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
        if name.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
            || name.ends_with(['.', ' '])
            || ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
            || ["COM", "LPT"].iter().any(|prefix| {
                stem.strip_prefix(prefix).is_some_and(|suffix| {
                    suffix.len() == 1 && matches!(suffix.as_bytes()[0], b'1'..=b'9')
                })
            })
        {
            return Err("Tên trong cây thư mục không được hỗ trợ.".into());
        }
    }
    Ok(())
}
pub fn joined(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.into()
    } else {
        format!("{}/{name}", parent.trim_end_matches('/'))
    }
}
/// Resolve a chosen parent once, keeping the remote basename inside that directory.
pub fn download_target(parent: &Path, name: &str) -> AppResult<PathBuf> {
    component(name)?;
    if !parent.is_absolute() || !parent.is_dir() {
        return Err("Hãy chọn thư mục lưu tải về hợp lệ.".into());
    }
    let parent = fs::canonicalize(parent).map_err(|e| e.to_string())?;
    Ok(parent.join(name))
}

/// Save-as chooses a concrete file, possibly with a different name from the source.
/// Resolve its existing parent, then reject links/special files before any copy starts.
pub fn download_file_target(path: &Path) -> AppResult<PathBuf> {
    if !path.is_absolute() { return Err("Hãy chọn thư mục lưu tải về hợp lệ.".into()); }
    let name = path.file_name().and_then(|name|name.to_str()).ok_or("Tên trong cây thư mục không được hỗ trợ.")?;
    let parent = path.parent().ok_or("Hãy chọn thư mục lưu tải về hợp lệ.")?;
    let target = download_target(parent,name)?;
    let mut tree = Tree::default(); tree.push(String::new(),false,0)?;
    validate_local_target(&target,&tree)?;
    Ok(target)
}

pub fn local_tree(root: &Path) -> AppResult<Tree> {
    root.to_str()
        .ok_or("Tên trong cây thư mục không được hỗ trợ.")?;
    fn walk(root: &Path, relative: String, depth: usize, tree: &mut Tree) -> AppResult<()> {
        tree.check(depth)?;
        let path = if relative.is_empty() {
            root.to_path_buf()
        } else {
            root.join(&relative)
        };
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if metadata.file_type().is_symlink() {
            if relative.is_empty() {
                return Err("Hãy chọn thư mục thật, không chọn liên kết tượng trưng.".into());
            }
            tree.skipped += 1;
            return Ok(());
        }
        if !metadata.is_dir() && !metadata.is_file() {
            return Err("Cây thư mục chứa file đặc biệt không được hỗ trợ.".into());
        }
        let directory = metadata.is_dir();
        if relative.is_empty() && !directory {
            return Err("Đường dẫn không phải thư mục.".into());
        }
        tree.push(relative.clone(), directory, depth)?;
        if directory {
            for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let name = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| "Tên trong cây thư mục không được hỗ trợ.")?;
                component(&name)?;
                walk(root, joined(&relative, &name), depth + 1, tree)?;
            }
        }
        Ok(())
    }
    let mut tree = Tree::default();
    walk(root, String::new(), 0, &mut tree)?;
    Ok(tree)
}
pub fn validate_local_target(root: &Path, tree: &Tree) -> AppResult<()> {
    for node in &tree.nodes {
        let path = if node.relative.is_empty() {
            root.to_path_buf()
        } else {
            root.join(&node.relative)
        };
        match fs::symlink_metadata(path) {
            Ok(meta)
                if meta.file_type().is_symlink()
                    || meta.is_dir() != node.directory
                    || (!meta.is_dir() && !meta.is_file()) =>
            {
                return Err(
                    "Đích truyền có liên kết hoặc loại file không khớp. Hãy chọn thư mục khác."
                        .into(),
                )
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn save_as_validates_existing_parent_name_and_target_without_truncating() {
        let temp = tempfile::tempdir().unwrap();
        let chosen = temp.path().join("renamed 日本語.bin");
        let target = download_file_target(&chosen).unwrap();
        assert_eq!(target.parent().unwrap(),fs::canonicalize(temp.path()).unwrap());
        assert_eq!(target.file_name().unwrap(),"renamed 日本語.bin");
        assert!(!target.exists());
        fs::write(&target,b"keep existing").unwrap();
        assert_eq!(download_file_target(&chosen).unwrap(),target);
        assert_eq!(fs::read(&target).unwrap(),b"keep existing");
        assert!(download_file_target(Path::new("relative.bin")).is_err());
        assert!(download_file_target(&temp.path().join("missing/target")).is_err());
        assert!(download_file_target(&temp.path().join("bad\nname")).is_err());
        assert!(download_file_target(temp.path()).is_err());
        #[cfg(unix)] {
            let link=temp.path().join("link");
            std::os::unix::fs::symlink(&target,&link).unwrap();
            assert!(download_file_target(&link).is_err());
            fs::remove_file(&link).unwrap();
            std::os::unix::fs::symlink(temp.path().join("missing-target"),&link).unwrap();
            assert!(download_file_target(&link).is_err());
            let alias=temp.path().join("alias");
            std::os::unix::fs::symlink(temp.path(),&alias).unwrap();
            assert_eq!(download_file_target(&alias.join("renamed 日本語.bin")).unwrap(),target);
        }
    }
    #[test]
    fn download_destinations_stay_under_a_valid_parent_and_reject_collisions() {
        let parent = tempfile::tempdir().unwrap();
        let target = download_target(parent.path(), "日本語 Việt file").unwrap();
        assert_eq!(
            target.parent().unwrap(),
            fs::canonicalize(parent.path()).unwrap()
        );
        for name in ["", ".", "..", "../escape", "line\nbreak"] {
            assert!(download_target(parent.path(), name).is_err());
        }
        assert!(download_target(Path::new("relative"), "file").is_err());
        fs::write(&target, b"old").unwrap();
        assert!(download_target(&target, "file").is_err());
        let mut file = Tree::default();
        file.push(String::new(), false, 0).unwrap();
        validate_local_target(&target, &file).unwrap();
        fs::remove_file(&target).unwrap();
        fs::create_dir(&target).unwrap();
        assert!(validate_local_target(&target, &file).is_err());
        #[cfg(unix)]
        {
            fs::remove_dir(&target).unwrap();
            std::os::unix::fs::symlink(parent.path().join("missing"), &target).unwrap();
            assert!(validate_local_target(&target, &file).is_err());
        }
    }
    #[test]
    fn tree_includes_empty_hidden_unicode_and_rejects_destination_collisions_and_limits() {
        let source = tempfile::tempdir().unwrap();
        fs::create_dir(source.path().join("空の thư mục")).unwrap();
        fs::write(source.path().join(".hidden"), [0, 255]).unwrap();
        let tree = local_tree(source.path()).unwrap();
        assert_eq!(tree.nodes.len(), 3);
        let target = tempfile::tempdir().unwrap();
        validate_local_target(target.path(), &tree).unwrap();
        fs::write(target.path().join("空の thư mục"), "collision").unwrap();
        assert!(validate_local_target(target.path(), &tree).is_err());
        let mut deep = source.path().to_path_buf();
        for _ in 0..=MAX_DEPTH {
            deep.push("d");
            fs::create_dir(&deep).unwrap();
        }
        assert!(local_tree(source.path()).is_err());
        let full = Tree {
            skipped: MAX_NODES,
            ..Tree::default()
        };
        assert!(full.check(0).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn source_links_are_skipped_and_existing_destination_links_are_rejected() {
        let source = tempfile::tempdir().unwrap();
        fs::write(source.path().join("file"), "payload").unwrap();
        std::os::unix::fs::symlink(source.path(), source.path().join("loop")).unwrap();
        let tree = local_tree(source.path()).unwrap();
        assert_eq!(tree.nodes.len(), 2);
        assert_eq!(tree.skipped, 1);
        assert!(local_tree(&source.path().join("loop")).is_err());
        let target = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(source.path().join("file"), target.path().join("file")).unwrap();
        assert!(validate_local_target(target.path(), &tree).is_err());
    }
}
