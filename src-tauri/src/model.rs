use regex::Regex;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

pub type AppResult<T> = Result<T, String>;
static HOSTNAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9.:%_-]*$").unwrap());
static USERNAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$").unwrap());

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum AuthMethod {
    #[default]
    Key,
    Password,
    Agent,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SshOptions {
    pub compression: bool,
    pub forward_agent: bool,
    pub alive_interval: u16,
    pub alive_count_max: u8,
    pub command: String,
    pub environment: Vec<EnvironmentVariable>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub forwards: Vec<crate::forwarding::Forward>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct EnvironmentVariable {
    pub name: String,
    pub value: String,
}
impl Default for SshOptions {
    fn default() -> Self {
        Self {
            compression: false,
            forward_agent: false,
            alive_interval: 30,
            alive_count_max: 3,
            command: String::new(),
            environment: vec![],
            forwards: vec![],
        }
    }
}
impl SshOptions {
    pub fn is_default(&self) -> bool {
        self == &Self::default()
    }
    pub fn validate(&self) -> AppResult<()> {
        crate::forwarding::validate(&self.forwards)?;
        if self.alive_interval > 3600 || !(1..=10).contains(&self.alive_count_max) {
            return Err("Keepalive: khoảng gửi từ 0 đến 3600 giây, số lần chờ từ 1 đến 10.".into());
        }
        if self.command.chars().count() > 16_384 || self.command.contains('\0') {
            return Err("Lệnh SSH tối đa 16384 ký tự và không được chứa NUL.".into());
        }
        let mut names = std::collections::HashSet::new();
        let mut size = 0;
        for variable in &self.environment {
            let valid_name = !variable.name.is_empty()
                && variable.name.len() <= 128
                && variable.name.bytes().enumerate().all(|(index, byte)| {
                    byte.is_ascii_alphabetic()
                        || byte == b'_'
                        || (index > 0 && byte.is_ascii_digit())
                });
            if !valid_name
                || !names.insert(&variable.name)
                || variable.value.chars().any(char::is_control)
                || variable.value.contains("${")
            {
                return Err("Biến môi trường: tên duy nhất dạng NAME=value, không có ký tự điều khiển hoặc ${ trong giá trị.".into());
            }
            size += variable.name.len() + variable.value.len();
        }
        if self.environment.len() > 50 || size > 8192 {
            return Err("Tối đa 50 biến môi trường và 8192 byte.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub id: String,
    pub name: String,
    pub group: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub auth_method: AuthMethod,
    #[serde(default)]
    pub key_path: String,
    #[serde(
        default,
        rename = "jumpHostID",
        skip_serializing_if = "Option::is_none"
    )]
    pub jump_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "SshOptions::is_default")]
    pub ssh_options: SshOptions,
    pub note: String,
}
impl Host {
    pub fn validate(&self) -> AppResult<()> {
        self.ssh_options.validate()?;
        if uuid::Uuid::parse_str(&self.id).is_err() {
            return Err("ID server không hợp lệ.".into());
        }
        if self
            .jump_host_id
            .as_ref()
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_err())
        {
            return Err("ID SSH gateway không hợp lệ.".into());
        }
        if self.name.trim().is_empty()
            || self.name.chars().count() > 120
            || self.group.chars().count() > 120
            || self.note.chars().count() > 4000
        {
            return Err("Tên server tối đa 120 ký tự, ghi chú tối đa 4000 ký tự.".into());
        }
        if self.hostname.len() > 253 || !HOSTNAME.is_match(&self.hostname) {
            return Err("IP hoặc hostname không hợp lệ.".into());
        }
        if !USERNAME.is_match(&self.username) {
            return Err("Tài khoản SSH không hợp lệ.".into());
        }
        if self.port == 0 {
            return Err("Port phải từ 1 đến 65535.".into());
        }
        if self.auth_method == AuthMethod::Key
            && (self.key_path.is_empty()
                || self.key_path.ends_with(".pub")
                || self.key_path.chars().any(char::is_control))
        {
            return Err("Chọn private key trên máy này, không chọn file .pub.".into());
        }
        Ok(())
    }
    pub fn key(&self) -> AppResult<PathBuf> {
        expand_home(&self.key_path)
    }
    pub fn endpoint(&self) -> String {
        let host = if self.hostname.contains(':') {
            format!("[{}]", self.hostname)
        } else {
            self.hostname.clone()
        };
        format!("{}@{host}", self.username)
    }
    pub fn check_authentication(&self) -> AppResult<()> {
        self.validate()?;
        if self.auth_method == AuthMethod::Key && !self.key()?.is_file() {
            return Err(
                "Không tìm thấy private key. Hãy chọn key trên máy này trong cài đặt server."
                    .into(),
            );
        }
        Ok(())
    }
}

pub fn expand_home(value: &str) -> AppResult<PathBuf> {
    if let Some(rest) = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        return dirs::home_dir()
            .map(|home| home.join(rest))
            .ok_or_else(|| "Không tìm thấy thư mục home.".into());
    }
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err("Đường dẫn key phải là đường dẫn đầy đủ hoặc bắt đầu bằng ~/ .".into());
    }
    Ok(path)
}

pub struct Store {
    pub directory: PathBuf,
    pub hosts: Vec<Host>,
    pub load_error: Option<String>,
}
impl Store {
    pub fn move_group(
        &mut self,
        source: &str,
        destination: &str,
        expected: &[GroupMember],
    ) -> AppResult<usize> {
        if destination.chars().count() > 120 || destination.chars().any(char::is_control) {
            return Err("Đường dẫn nhóm tối đa 120 ký tự và không có ký tự điều khiển.".into());
        }
        let source = group_parts(source);
        let destination = group_parts(destination);
        if source == destination || (!source.is_empty() && destination.starts_with(&source)) {
            return Err(
                "Chọn nhóm đích khác và không nằm trong chính nhánh đang di chuyển.".into(),
            );
        }
        let members: Vec<_> = self
            .hosts
            .iter()
            .filter(|host| group_contains(&group_parts(&host.group), &source))
            .collect();
        let expected_count = expected.len();
        let expected: std::collections::HashMap<_, _> = expected
            .iter()
            .map(|member| (&member.id, &member.group))
            .collect();
        if members.is_empty()
            || expected.len() != expected_count
            || members.len() != expected.len()
            || members
                .iter()
                .any(|host| expected.get(&host.id) != Some(&&host.group))
        {
            return Err("Nhóm đã thay đổi. Hãy mở lại thao tác để kiểm tra danh sách mới.".into());
        }
        let count = members.len();
        let mut hosts = self.hosts.clone();
        for host in &mut hosts {
            let parts = group_parts(&host.group);
            if group_contains(&parts, &source) {
                host.group = destination
                    .iter()
                    .chain(parts[source.len()..].iter())
                    .copied()
                    .collect::<Vec<_>>()
                    .join("/");
                if host.group.chars().count() > 120 || host.group.chars().any(char::is_control) {
                    return Err(
                        "Đường dẫn nhóm tối đa 120 ký tự và không có ký tự điều khiển.".into(),
                    );
                }
            }
        }
        self.save(hosts)?;
        Ok(count)
    }
    pub fn new(directory: PathBuf) -> Self {
        match Self::read(&directory.join("hosts.json")) {
            Ok(hosts) => Self {
                directory,
                hosts,
                load_error: None,
            },
            Err(error) => Self {
                directory,
                hosts: vec![],
                load_error: Some(error),
            },
        }
    }
    fn read(file: &Path) -> AppResult<Vec<Host>> {
        if !file.exists() {
            return Ok(vec![]);
        }
        if fs::metadata(file).map_err(|e| e.to_string())?.len() > 16 * 1024 * 1024 {
            return Err("File cấu hình quá lớn.".into());
        }
        let hosts: Vec<Host> = serde_json::from_slice(&fs::read(file).map_err(|e| e.to_string())?)
            .map_err(|e| {
                format!("Không đọc được cấu hình server: {e}. File gốc được giữ nguyên.")
            })?;
        Self::validate_hosts(&hosts)?;
        Ok(hosts)
    }
    pub(crate) fn validate_hosts(hosts: &[Host]) -> AppResult<()> {
        let mut ids = std::collections::HashSet::new();
        if hosts.len() > 2000 {
            return Err("Tối đa 2000 server.".into());
        }
        for host in hosts {
            host.validate()?;
            if !ids.insert(&host.id) {
                return Err("ID server bị trùng.".into());
            }
        }
        let indexed = hosts.iter().map(|host| (host.id.as_str(), host)).collect();
        for host in hosts {
            route_in(host, &indexed)?;
        }
        Ok(())
    }
    pub fn save(&mut self, hosts: Vec<Host>) -> AppResult<()> {
        if let Some(error) = &self.load_error {
            return Err(error.clone());
        }
        Self::validate_hosts(&hosts)?;
        let bytes = serde_json::to_vec_pretty(&hosts).map_err(|e| e.to_string())?;
        if bytes.len() > 16 * 1024 * 1024 {
            return Err("File cấu hình quá lớn.".into());
        }
        private_directory(&self.directory)?;
        let mut temp =
            tempfile::NamedTempFile::new_in(&self.directory).map_err(|e| e.to_string())?;
        use std::io::Write;
        temp.write_all(&bytes).map_err(|e| e.to_string())?;
        temp.as_file().sync_all().map_err(|e| e.to_string())?;
        temp.persist(self.directory.join("hosts.json"))
            .map_err(|e| e.to_string())?;
        self.hosts = hosts;
        Ok(())
    }
}

fn route_in<'a>(
    host: &'a Host,
    indexed: &std::collections::HashMap<&str, &'a Host>,
) -> AppResult<Vec<&'a Host>> {
    let mut chain = vec![];
    let mut seen = std::collections::HashSet::new();
    let mut current = host;
    loop {
        if !seen.insert(current.id.as_str()) {
            return Err("Cấu hình SSH gateway tạo vòng lặp.".into());
        }
        chain.push(current);
        if chain.len() > 9 {
            return Err("Mỗi kết nối hỗ trợ tối đa 8 SSH gateway.".into());
        }
        match &current.jump_host_id {
            None => break,
            Some(id) => {
                current = indexed
                    .get(id.as_str())
                    .copied()
                    .ok_or("Không tìm thấy SSH gateway trong cấu hình.")?
            }
        }
    }
    chain.reverse();
    Ok(chain)
}
pub fn route(hosts: &[Host], host_id: &str) -> AppResult<Vec<Host>> {
    let indexed = hosts
        .iter()
        .map(|host| (host.id.as_str(), host))
        .collect::<std::collections::HashMap<_, _>>();
    let host = indexed
        .get(host_id)
        .copied()
        .ok_or("Không tìm thấy server. Hãy lưu server trước.")?;
    Ok(route_in(host, &indexed)?.into_iter().cloned().collect())
}
#[derive(Deserialize)]
pub struct GroupMember {
    pub id: String,
    pub group: String,
}
fn group_parts(value: &str) -> Vec<&str> {
    value
        .split('/')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect()
}
fn group_contains(parts: &[&str], source: &[&str]) -> bool {
    if source.is_empty() {
        parts.is_empty()
    } else {
        parts.starts_with(source)
    }
}
pub fn private_directory(directory: &Path) -> AppResult<()> {
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    fn members(hosts: &[Host], source: &str) -> Vec<GroupMember> {
        hosts
            .iter()
            .filter(|host| group_contains(&group_parts(&host.group), &group_parts(source)))
            .map(|host| GroupMember {
                id: host.id.clone(),
                group: host.group.clone(),
            })
            .collect()
    }
    #[test]
    fn moving_groups_is_atomic_preserves_profiles_and_detects_stale_members() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::new(temp.path().into());
        let mut root = host();
        root.group = " Customer / ".into();
        let mut child = host();
        child.group = "Customer/Production".into();
        child.jump_host_id = Some(root.id.clone());
        let mut similar = host();
        similar.group = "Customers/Production".into();
        let mut destination = host();
        destination.group = "Moved/Production".into();
        store
            .save(vec![
                root.clone(),
                child.clone(),
                similar.clone(),
                destination.clone(),
            ])
            .unwrap();
        let expected = members(&store.hosts, "Customer");
        assert_eq!(store.move_group("Customer", "Moved", &expected).unwrap(), 2);
        root.group = "Moved".into();
        child.group = "Moved/Production".into();
        assert_eq!(
            store.hosts,
            vec![root.clone(), child.clone(), similar.clone(), destination]
        );
        assert_eq!(Store::new(temp.path().into()).hosts, store.hosts);
        let bytes = fs::read(temp.path().join("hosts.json")).unwrap();
        assert!(store
            .move_group("Customer", "Other", &expected)
            .unwrap_err()
            .contains("đã thay đổi"));
        let expected = members(&store.hosts, "Moved");
        let duplicated: Vec<_> = expected
            .iter()
            .chain(expected.iter())
            .map(|member| GroupMember {
                id: member.id.clone(),
                group: member.group.clone(),
            })
            .collect();
        assert!(store
            .move_group("Moved", "Other", &duplicated)
            .unwrap_err()
            .contains("đã thay đổi"));
        for target in ["Moved", "Moved/Inside", "bad\nname", "bad\n", "\nTarget"] {
            assert!(store.move_group("Moved", target, &expected).is_err());
        }
        let long = "日".repeat(115);
        assert!(store.move_group("Moved", &long, &expected).is_err());
        assert_eq!(fs::read(temp.path().join("hosts.json")).unwrap(), bytes);
        assert_eq!(store.move_group("Moved", "", &expected).unwrap(), 3);
        assert!(store.hosts[0].group.is_empty());
        assert_eq!(store.hosts[1].group, "Production");
        assert_eq!(store.hosts[2], similar);
        let expected = members(&store.hosts, "");
        assert_eq!(store.move_group("", "New", &expected).unwrap(), 1);
        assert_eq!(store.hosts[0].group, "New");
    }
    #[test]
    fn group_moves_preserve_memory_and_disk_on_write_failure_and_stale_child_changes() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::new(temp.path().into());
        let mut h = host();
        h.group = "A/B".into();
        store.save(vec![h.clone()]).unwrap();
        let expected = members(&store.hosts, "A");
        store.hosts[0].group = "A/C".into();
        assert!(store
            .move_group("A", "Target", &expected)
            .unwrap_err()
            .contains("đã thay đổi"));
        store.hosts[0] = h;
        let before = store.hosts.clone();
        let old_bytes = fs::read(temp.path().join("hosts.json")).unwrap();
        let obstruction = temp.path().join("blocked");
        fs::write(&obstruction, b"not a directory").unwrap();
        store.directory = obstruction;
        assert!(store.move_group("A", "Target", &expected).is_err());
        assert_eq!(store.hosts, before);
        assert_eq!(fs::read(temp.path().join("hosts.json")).unwrap(), old_bytes);
    }
    pub fn host() -> Host {
        Host {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Example server".into(),
            group: "Development".into(),
            hostname: "192.0.2.10".into(),
            port: 2222,
            username: "demo".into(),
            auth_method: AuthMethod::Key,
            key_path: "~/.ssh/id_ed25519".into(),
            jump_host_id: None,
            ssh_options: SshOptions::default(),
            note: String::new(),
        }
    }
    #[test]
    fn advanced_options_validate_and_agent_profiles_need_no_private_key() {
        let mut h = host();
        h.auth_method = AuthMethod::Agent;
        h.key_path.clear();
        h.check_authentication().unwrap();
        let mut options = SshOptions {
            forwards: vec![],
            compression: true,
            forward_agent: true,
            alive_interval: 0,
            alive_count_max: 10,
            command: "printf '日本語 · Việt\\n'; exit 7".into(),
            environment: vec![EnvironmentVariable {
                name: "DATERM_ENV".into(),
                value: "space = 'quote' \\ 100% 日本語".into(),
            }],
        };
        options.validate().unwrap();
        h.ssh_options = options.clone();
        let restored: Host = serde_json::from_slice(&serde_json::to_vec(&h).unwrap()).unwrap();
        assert_eq!(restored, h);
        options.alive_interval = 3601;
        assert!(options.validate().is_err());
        options.alive_interval = 30;
        options.alive_count_max = 0;
        assert!(options.validate().is_err());
        options.alive_count_max = 3;
        for value in ["bad\nvalue", "${HOME}", "bad\0value"] {
            options.environment[0].value = value.into();
            assert!(options.validate().is_err());
        }
        options.environment[0].value = "good".into();
        options.environment.push(options.environment[0].clone());
        assert!(options.validate().is_err());
        options.environment.pop();
        options.environment[0].name = "-bad".into();
        assert!(options.validate().is_err());
        options.environment.clear();
        options.command = "x".repeat(16_385);
        assert!(options.validate().is_err());
        let legacy: Host = serde_json::from_str(&serde_json::to_string(&host()).unwrap()).unwrap();
        assert!(legacy.ssh_options.is_default());
    }
    #[test]
    fn password_hosts_need_no_key_and_roundtrip_without_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let mut h = host();
        h.auth_method = AuthMethod::Password;
        h.key_path.clear();
        assert!(h.check_authentication().is_ok());
        let mut store = Store::new(temp.path().into());
        store.save(vec![h.clone()]).unwrap();
        assert_eq!(Store::new(temp.path().into()).hosts, vec![h]);
        let value: serde_json::Value =
            serde_json::from_slice(&fs::read(temp.path().join("hosts.json")).unwrap()).unwrap();
        assert_eq!(value[0]["authMethod"], "password");
        assert!(value[0].get("password").is_none());
    }
    #[test]
    fn old_hosts_keep_key_authentication_and_unknown_methods_are_rejected() {
        let mut value = serde_json::to_value(host()).unwrap();
        value.as_object_mut().unwrap().remove("authMethod");
        let h: Host = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(h.auth_method, AuthMethod::Key);
        let mut missing_key = h;
        missing_key.key_path.clear();
        assert!(missing_key.validate().is_err());
        value["authMethod"] = "unexpected".into();
        assert!(serde_json::from_value::<Host>(value).is_err());
    }
    #[test]
    fn validation_blocks_options_and_public_keys() {
        for hostname in [
            "-oProxyCommand=evil",
            "host;evil",
            "user@host",
            "host\nother",
        ] {
            let mut h = host();
            h.hostname = hostname.into();
            assert!(h.validate().is_err());
        }
        let mut h = host();
        h.key_path.push_str(".pub");
        assert!(h.validate().is_err());
        h = host();
        h.hostname = "2001:db8::1".into();
        assert!(h.validate().is_ok());
        assert_eq!(h.endpoint(), "demo@[2001:db8::1]");
    }
    #[test]
    fn store_is_atomic_and_private() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::new(temp.path().join("config"));
        let h = host();
        store.save(vec![h.clone()]).unwrap();
        assert!(store.save(vec![h.clone(), h.clone()]).is_err());
        assert_eq!(Store::new(store.directory.clone()).hosts, vec![h]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(store.directory.join("hosts.json"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }
    #[test]
    fn malformed_config_is_never_overwritten() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("hosts.json"), b"broken").unwrap();
        let mut store = Store::new(temp.path().into());
        assert!(store.save(vec![]).is_err());
        assert_eq!(fs::read(temp.path().join("hosts.json")).unwrap(), b"broken");
    }
    #[test]
    fn save_cannot_create_a_store_larger_than_the_read_limit() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::new(temp.path().into());
        let original = host();
        store.save(vec![original.clone()]).unwrap();
        let before = fs::read(temp.path().join("hosts.json")).unwrap();
        let large: Vec<_> = (0..1100)
            .map(|_| {
                let mut h = host();
                h.note = "🔑".repeat(4000);
                h
            })
            .collect();
        assert!(store.save(large).unwrap_err().contains("quá lớn"));
        assert_eq!(store.hosts, vec![original]);
        assert_eq!(fs::read(temp.path().join("hosts.json")).unwrap(), before);
    }
    #[test]
    fn fresh_store_does_not_import_other_configurations() {
        let temp = tempfile::tempdir().unwrap();
        let old = temp.path().join("old.json");
        fs::write(&old, serde_json::to_vec(&vec![host()]).unwrap()).unwrap();
        let store = Store::new(temp.path().join("DATerm"));
        assert!(store.hosts.is_empty());
        assert!(!store.directory.join("hosts.json").exists());
        assert!(old.exists());
    }
    #[test]
    fn gateway_routes_are_ordered_and_invalid_graphs_never_replace_the_store() {
        let temp = tempfile::tempdir().unwrap();
        let first = host();
        let mut middle = host();
        let mut target = host();
        middle.jump_host_id = Some(first.id.clone());
        target.jump_host_id = Some(middle.id.clone());
        let all = vec![target.clone(), first.clone(), middle.clone()];
        assert_eq!(
            route(&all, &target.id).unwrap(),
            vec![first.clone(), middle.clone(), target.clone()]
        );
        let mut store = Store::new(temp.path().into());
        store.save(all.clone()).unwrap();
        let before = fs::read(temp.path().join("hosts.json")).unwrap();
        assert!(store.save(vec![target.clone(), middle.clone()]).is_err());
        let mut cyclic = all.clone();
        cyclic[1].jump_host_id = Some(target.id.clone());
        assert!(store.save(cyclic).unwrap_err().contains("vòng lặp"));
        let mut self_cycle = first.clone();
        self_cycle.jump_host_id = Some(first.id.clone());
        assert!(Store::validate_hosts(&[self_cycle]).is_err());
        assert_eq!(store.hosts, all);
        assert_eq!(fs::read(temp.path().join("hosts.json")).unwrap(), before);
        let mut chain = vec![first];
        for _ in 0..8 {
            let mut next = host();
            next.jump_host_id = Some(chain.last().unwrap().id.clone());
            chain.push(next);
        }
        assert_eq!(route(&chain, &chain[8].id).unwrap().len(), 9);
        let mut extra = host();
        extra.jump_host_id = Some(chain[8].id.clone());
        chain.push(extra);
        assert!(Store::validate_hosts(&chain)
            .unwrap_err()
            .contains("8 SSH gateway"));
        let mut old = serde_json::to_value(host()).unwrap();
        old.as_object_mut().unwrap().remove("jumpHostID");
        assert!(serde_json::from_value::<Host>(old)
            .unwrap()
            .jump_host_id
            .is_none());
    }
}
