//! Portable connection settings. Credentials and key contents never enter this format.
use crate::model::{AppResult, AuthMethod, Host, SshOptions, Store};
use serde::{Deserialize, Serialize};
use std::{io::Write, path::Path};

const MAX_BYTES: u64 = 16 * 1024 * 1024;
const FORMAT: &str = "daterm-connections";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    name: String,
    group: String,
    hostname: String,
    port: u16,
    username: String,
    #[serde(default)]
    auth_method: AuthMethod,
    #[serde(default)]
    key_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    jump_host: Option<usize>,
    #[serde(default, skip_serializing_if = "SshOptions::is_default")]
    ssh_options: SshOptions,
    note: String,
}
impl Profile {
    fn from_host(host: &Host) -> Self {
        Self {
            name: host.name.clone(),
            group: host.group.clone(),
            hostname: host.hostname.clone(),
            port: host.port,
            username: host.username.clone(),
            auth_method: host.auth_method,
            key_path: if host.auth_method == AuthMethod::Key {
                host.key_path.clone()
            } else {
                String::new()
            },
            note: host.note.clone(),
            jump_host: None,
            ssh_options: host.ssh_options.clone(),
        }
    }
    fn into_host(self) -> Host {
        Host {
            id: uuid::Uuid::new_v4().to_string(),
            name: self.name,
            group: self.group,
            hostname: self.hostname,
            port: self.port,
            username: self.username,
            auth_method: self.auth_method,
            key_path: if self.auth_method == AuthMethod::Key {
                self.key_path
            } else {
                String::new()
            },
            note: self.note,
            jump_host_id: None,
            ssh_options: self.ssh_options,
        }
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    format: String,
    version: u32,
    hosts: Vec<Profile>,
}

pub fn decode(bytes: &[u8]) -> AppResult<Vec<Host>> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err("File cấu hình quá lớn.".into());
    }
    let document: Document = serde_json::from_slice(bytes).map_err(|_| {
        "File kết nối JSON không hợp lệ. Không có cấu hình nào bị thay đổi.".to_string()
    })?;
    if document.format != FORMAT || ![1, 2, 3, 4].contains(&document.version) {
        return Err("Định dạng hoặc phiên bản file kết nối chưa được hỗ trợ.".into());
    }
    let jumps: Vec<_> = document
        .hosts
        .iter()
        .map(|profile| profile.jump_host)
        .collect();
    if document.version == 1 && jumps.iter().any(Option::is_some) {
        return Err("Định dạng hoặc phiên bản file kết nối chưa được hỗ trợ.".into());
    }
    if document.version < 3
        && document.hosts.iter().any(|profile| {
            !profile.ssh_options.is_default() || profile.auth_method == AuthMethod::Agent
        })
    {
        return Err("Định dạng hoặc phiên bản file kết nối chưa được hỗ trợ.".into());
    }
    if document.version < 4
        && document
            .hosts
            .iter()
            .any(|profile| !profile.ssh_options.forwards.is_empty())
    {
        return Err("Định dạng hoặc phiên bản file kết nối chưa được hỗ trợ.".into());
    }
    let mut hosts: Vec<_> = document.hosts.into_iter().map(Profile::into_host).collect();
    let ids: Vec<_> = hosts.iter().map(|host| host.id.clone()).collect();
    for (host, jump) in hosts.iter_mut().zip(jumps) {
        host.jump_host_id = jump
            .map(|index| {
                ids.get(index)
                    .cloned()
                    .ok_or("Không tìm thấy SSH gateway trong cấu hình.")
            })
            .transpose()?;
    }
    Store::validate_hosts(&hosts)?;
    Ok(hosts)
}

#[cfg(test)]
pub fn read(path: &Path) -> AppResult<Vec<Host>> {
    use std::io::Read;
    // Bound the actual read too: the file may grow between metadata() and read().
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .map_err(|e| e.to_string())?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    decode(&bytes)
}

fn encode(hosts: &[Host]) -> AppResult<Vec<u8>> {
    Store::validate_hosts(hosts)?;
    let mut profiles: Vec<_> = hosts.iter().map(Profile::from_host).collect();
    for (host, profile) in hosts.iter().zip(profiles.iter_mut()) {
        profile.jump_host = host
            .jump_host_id
            .as_ref()
            .map(|id| hosts.iter().position(|gateway| &gateway.id == id).unwrap());
    }
    let bytes = serde_json::to_vec_pretty(&Document {
        format: FORMAT.into(),
        // Old readers must reject a routed export rather than silently connect directly.
        version: if profiles
            .iter()
            .any(|profile| !profile.ssh_options.forwards.is_empty())
        {
            4
        } else if profiles.iter().any(|profile| {
            !profile.ssh_options.is_default() || profile.auth_method == AuthMethod::Agent
        }) {
            3
        } else if profiles.iter().any(|profile| profile.jump_host.is_some()) {
            2
        } else {
            1
        },
        hosts: profiles,
    })
    .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("File cấu hình quá lớn.".into());
    }
    Ok(bytes)
}

pub fn export(path: &Path, hosts: &[Host], protected: &Path) -> AppResult<()> {
    // A save dialog may point at the live store, including through a symlink.
    let parent = path
        .parent()
        .ok_or("Đường dẫn xuất cấu hình không hợp lệ.")?;
    let filename = path
        .file_name()
        .ok_or("Đường dẫn xuất cấu hình không hợp lệ.")?;
    let destination = parent
        .canonicalize()
        .map_err(|e| e.to_string())?
        .join(filename);
    let protected_parent = protected
        .parent()
        .ok_or("Đường dẫn xuất cấu hình không hợp lệ.")?;
    let protected_path = protected_parent
        .canonicalize()
        .ok()
        .map(|directory| directory.join(protected.file_name().unwrap()));
    if protected_path.as_ref() == Some(&destination)
        || (path.canonicalize().ok().is_some()
            && path.canonicalize().ok() == protected.canonicalize().ok())
    {
        return Err("Hãy xuất ra file khác với cấu hình đang sử dụng.".into());
    }
    let bytes = encode(hosts)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temporary.write_all(&bytes).map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn append(store: &mut Store, hosts: Vec<Host>) -> AppResult<usize> {
    Store::validate_hosts(&hosts)?;
    let count = hosts.len();
    if count == 0 {
        return Ok(0);
    }
    let mut combined = store.hosts.clone();
    // Ignore incoming IDs. Imported profiles must never inherit an existing vault account.
    let ids: std::collections::HashMap<_, _> = hosts
        .iter()
        .map(|host| (host.id.as_str(), uuid::Uuid::new_v4().to_string()))
        .collect();
    combined.extend(hosts.iter().map(|host| {
        let mut imported = Profile::from_host(host).into_host();
        imported.id = ids[host.id.as_str()].clone();
        imported.jump_host_id = host
            .jump_host_id
            .as_ref()
            .map(|id| ids[id.as_str()].clone());
        imported
    }));
    store.save(combined)?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::tests::host;
    use std::fs;

    #[test]
    fn portable_roundtrip_preserves_settings_but_never_exports_ids_or_secret_fields() {
        let mut key = host();
        key.name = "日本語 · Tiếng Việt".into();
        key.note = "note\nline 2".into();
        key.key_path = "/not-a-real-key/private".into(); // Export does not open this path.
        let mut password = host();
        password.auth_method = AuthMethod::Password;
        password.key_path = "stale sensitive path".into();
        let bytes = encode(&[key.clone(), password]).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(value["hosts"][0].get("id").is_none());
        assert!(value["hosts"][0].get("password").is_none());
        assert_eq!(value["hosts"][1]["keyPath"], "");
        let restored = decode(&bytes).unwrap();
        assert_ne!(restored[0].id, key.id);
        assert_eq!(restored[0].name, key.name);
        assert_eq!(restored[0].note, key.note);
        assert_eq!(restored[0].key_path, key.key_path);
        assert_eq!(restored[1].auth_method, AuthMethod::Password);
        assert_ne!(decode(&bytes).unwrap()[0].id, restored[0].id);
    }

    #[test]
    fn import_strips_unknown_secrets_ids_and_commands_and_rejects_bad_documents() {
        let mut value: serde_json::Value =
            serde_json::from_slice(&encode(&[host()]).unwrap()).unwrap();
        value["hosts"][0]["password"] = "never save this".into();
        value["hosts"][0]["privateKey"] = "key contents".into();
        value["hosts"][0]["proxyCommand"] = "never execute".into();
        value["hosts"][0]["id"] = host().id.into();
        let imported = decode(&serde_json::to_vec(&value).unwrap()).unwrap();
        let sanitized = String::from_utf8(encode(&imported).unwrap()).unwrap();
        for forbidden in [
            "never save this",
            "key contents",
            "never execute",
            "proxyCommand",
        ] {
            assert!(!sanitized.contains(forbidden));
        }
        for patch in [
            serde_json::json!({"version":99}),
            serde_json::json!({"format":"other"}),
            serde_json::json!({"hosts":[{"name":"incomplete"}]}),
        ] {
            let mut invalid = value.clone();
            for (key, entry) in patch.as_object().unwrap() {
                invalid[key] = entry.clone();
            }
            assert!(decode(&serde_json::to_vec(&invalid).unwrap()).is_err());
        }
        value["hosts"][0]["hostname"] = "-oProxyCommand=evil".into();
        assert!(decode(&serde_json::to_vec(&value).unwrap()).is_err());
        assert!(decode(b"broken").is_err());
        assert!(decode(&vec![b' '; MAX_BYTES as usize + 1]).is_err());
    }

    #[test]
    fn append_is_atomic_adds_new_ids_and_preserves_existing_profiles_and_broken_stores() {
        let temp = tempfile::tempdir().unwrap();
        let original = host();
        let mut store = Store::new(temp.path().into());
        store.save(vec![original.clone()]).unwrap();
        assert_eq!(append(&mut store, vec![original.clone()]).unwrap(), 1);
        assert_eq!(store.hosts[0], original);
        assert_ne!(store.hosts[1].id, original.id);
        let before = fs::read(temp.path().join("hosts.json")).unwrap();
        let mut invalid = original.clone();
        invalid.port = 0;
        assert!(append(&mut store, vec![host(), invalid]).is_err());
        assert_eq!(fs::read(temp.path().join("hosts.json")).unwrap(), before);
        let mut full: Vec<_> = (0..2000).map(|_| host()).collect();
        full[0] = original.clone();
        store.save(full).unwrap();
        assert!(append(&mut store, vec![original.clone()]).is_err());
        assert_eq!(store.hosts.len(), 2000);
        fs::write(temp.path().join("hosts.json"), b"broken").unwrap();
        let mut broken = Store::new(temp.path().into());
        assert!(append(&mut broken, vec![original]).is_err());
        assert_eq!(fs::read(temp.path().join("hosts.json")).unwrap(), b"broken");
    }

    #[test]
    fn file_export_is_atomic_private_and_cannot_replace_the_live_configuration() {
        let temp = tempfile::tempdir().unwrap();
        let protected = temp.path().join("hosts.json");
        fs::write(&protected, b"original").unwrap();
        assert!(export(&protected, &[host()], &protected).is_err());
        assert_eq!(fs::read(&protected).unwrap(), b"original");
        let path = temp.path().join("connections.json");
        fs::write(&path, b"old export").unwrap();
        let mut invalid = host();
        invalid.username = "bad\nusername".into();
        assert!(export(&path, &[invalid], &protected).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"old export");
        export(&path, &[host()], &protected).unwrap();
        assert_eq!(read(&path).unwrap().len(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            let alias = temp.path().join("alias.json");
            symlink(&protected, &alias).unwrap();
            assert!(export(&alias, &[host()], &protected).is_err());
        }
    }
    #[test]
    fn gateway_exports_require_v2_and_import_remaps_every_dependency_to_new_ids() {
        let gateway = host();
        let mut target = host();
        target.jump_host_id = Some(gateway.id.clone());
        let original = vec![gateway, target];
        let bytes = encode(&original).unwrap();
        let mut document: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(document["version"], 2);
        assert_eq!(document["hosts"][1]["jumpHost"], 0);
        assert!(document["hosts"][1].get("jumpHostID").is_none());
        let decoded = decode(&bytes).unwrap();
        assert_eq!(
            decoded[1].jump_host_id.as_deref(),
            Some(decoded[0].id.as_str())
        );
        assert_ne!(decoded[0].id, original[0].id);
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::new(temp.path().into());
        store.save(original.clone()).unwrap();
        assert!(append(&mut store, vec![decoded[1].clone()]).is_err());
        append(&mut store, decoded).unwrap();
        assert_eq!(&store.hosts[..2], original);
        assert_ne!(store.hosts[2].id, original[0].id);
        assert_eq!(
            store.hosts[3].jump_host_id.as_deref(),
            Some(store.hosts[2].id.as_str())
        );
        document["version"] = 1.into();
        assert!(decode(&serde_json::to_vec(&document).unwrap()).is_err());
        document["version"] = 2.into();
        document["hosts"][1]["jumpHost"] = 99.into();
        assert!(decode(&serde_json::to_vec(&document).unwrap()).is_err());
        document["hosts"][1]["jumpHost"] = 1.into();
        assert!(decode(&serde_json::to_vec(&document).unwrap()).is_err());
    }
    #[test]
    fn tunnel_profiles_require_v4_and_round_trip_without_listening() {
        use crate::forwarding::{Forward, Kind};
        let mut original = host();
        original.ssh_options.forwards = vec![Forward {
            kind: Kind::Socks,
            bind_address: "127.0.0.1".into(),
            listen_port: 1080,
            destination_host: String::new(),
            destination_port: 0,
        }];
        let bytes = encode(&[original.clone()]).unwrap();
        let mut document: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(document["version"], 4);
        assert_eq!(decode(&bytes).unwrap()[0].ssh_options, original.ssh_options);
        for version in [1, 2, 3] {
            document["version"] = version.into();
            assert!(decode(&serde_json::to_vec(&document).unwrap()).is_err());
        }
    }
    #[test]
    fn advanced_profiles_require_v3_and_preserve_settings_without_running_them() {
        let mut original = host();
        original.auth_method = AuthMethod::Agent;
        original.key_path.clear();
        original.ssh_options.command = "printf 'review only'".into();
        original.ssh_options.compression = true;
        original.ssh_options.environment = vec![crate::model::EnvironmentVariable {
            name: "DATERM_ENV".into(),
            value: "日本語 100%".into(),
        }];
        let encoded = encode(&[original.clone()]).unwrap();
        let mut document: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(document["version"], 3);
        assert!(document["hosts"][0].get("id").is_none());
        let restored = decode(&encoded).unwrap();
        assert_eq!(restored[0].ssh_options, original.ssh_options);
        assert_eq!(restored[0].auth_method, AuthMethod::Agent);
        for old in [1, 2] {
            document["version"] = old.into();
            assert!(decode(&serde_json::to_vec(&document).unwrap()).is_err());
        }
    }
}
