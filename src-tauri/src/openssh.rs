//! Static OpenSSH profiles. Parsing never invokes ssh, shells, Match exec or key files.
use crate::model::{AppResult, AuthMethod, Host, SshOptions, Store};
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::File,
    io::Read,
    path::Path,
    sync::Arc,
};

const LIMIT: u64 = 16 * 1024 * 1024;
#[derive(Serialize)]
pub struct Preview {
    pub hosts: Vec<Host>,
    pub warnings: Vec<String>,
    pub source: &'static str,
}
struct Directive {
    key: String,
    values: Vec<String>,
    patterns: Arc<Vec<String>>,
    line: usize,
}
fn error(key: &str, detail: impl std::fmt::Display) -> String {
    format!("{}: {detail}", crate::locale::text(key))
}

// OpenSSH uses quotes, selective backslash escapes, whitespace or '=' after the keyword,
// and comments at argument boundaries. Preserve Windows path backslashes. No shell expansion.
fn tokens(line: &str) -> AppResult<Vec<String>> {
    let line = line.trim_start();
    if line.is_empty() || line.starts_with('#') {
        return Ok(vec![]);
    }
    let split = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let mut words = vec![line[..split].to_string()];
    let rest = line[split..].trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest).trim_start();
    let mut word = String::new();
    let (mut quote, mut started) = (None, false);
    let mut chars = rest.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if chars.peek().is_some_and(|next| {
                *next == '\\'
                    || *next == '\''
                    || *next == '"'
                    || (quote.is_none() && next.is_whitespace())
            }) {
                word.push(chars.next().unwrap());
            } else {
                word.push(c);
            }
            started = true;
            continue;
        }
        if Some(c) == quote {
            quote = None;
            continue;
        }
        if (c == '"' || c == '\'') && quote.is_none() {
            quote = Some(c);
            started = true;
            continue;
        }
        if c == '#' && quote.is_none() && !started {
            break;
        }
        if quote.is_none() && c.is_whitespace() {
            if started {
                words.push(std::mem::take(&mut word));
                started = false;
            }
        } else {
            word.push(c);
            started = true;
        }
    }
    if quote.is_some() {
        return Err(crate::locale::text("Cú pháp OpenSSH không hợp lệ."));
    }
    if started {
        words.push(word);
    }
    Ok(words)
}
fn pattern(pattern: &str, host: &str) -> bool {
    let p = pattern.to_ascii_lowercase().into_bytes();
    let h = host.to_ascii_lowercase().into_bytes();
    let mut row = vec![false; h.len() + 1];
    row[0] = true;
    for c in p {
        let mut next = vec![false; h.len() + 1];
        if c == b'*' {
            next[0] = row[0];
        }
        for j in 1..=h.len() {
            next[j] = if c == b'*' {
                row[j] || next[j - 1]
            } else {
                row[j - 1] && (c == b'?' || c == h[j - 1])
            };
        }
        row = next;
    }
    row[h.len()]
}
fn matches(patterns: &[String], host: &str) -> bool {
    let mut yes = false;
    for p in patterns {
        if let Some(p) = p.strip_prefix('!') {
            if pattern(p, host) {
                return false;
            }
        } else {
            yes |= pattern(p, host);
        }
    }
    yes
}
fn boolean(value: &str) -> AppResult<bool> {
    match value {
        "yes" => Ok(true),
        "no" => Ok(false),
        _ => Err(crate::locale::text("Giá trị OpenSSH chưa được hỗ trợ.")),
    }
}
fn expand(
    value: &str,
    alias: &str,
    hostname: &str,
    username: &str,
    port: u16,
) -> AppResult<String> {
    let mut result = String::new();
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            result.push(c);
            continue;
        }
        match chars.next() {
            Some('%') => result.push('%'),
            Some('n') => result.push_str(alias),
            Some('h') => result.push_str(hostname),
            Some('r') => result.push_str(username),
            Some('p') => result.push_str(&port.to_string()),
            _ => return Err(crate::locale::text("Giá trị OpenSSH chưa được hỗ trợ.")),
        }
    }
    if result.contains("${") || result.chars().any(char::is_control) {
        return Err(crate::locale::text("Giá trị OpenSSH chưa được hỗ trợ."));
    }
    Ok(result)
}

pub fn read(path: &Path) -> AppResult<Preview> {
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|e| e.to_string())?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("json"))
        || bytes.iter().find(|c| !c.is_ascii_whitespace()) == Some(&b'{')
    {
        return Ok(Preview {
            hosts: crate::connections::decode(&bytes)?,
            warnings: vec![],
            source: "json",
        });
    }
    let local_user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default();
    decode(&bytes, &local_user)
}
pub fn decode(bytes: &[u8], local_user: &str) -> AppResult<Preview> {
    if bytes.len() as u64 > LIMIT {
        return Err(crate::locale::text("File cấu hình quá lớn."));
    }
    let text = std::str::from_utf8(bytes)
        .map_err(|_| crate::locale::text("Cú pháp OpenSSH không hợp lệ."))?;
    let mut directives = vec![];
    let mut aliases = vec![];
    let mut seen = HashSet::new();
    let mut pattern_bytes = 0;
    let mut patterns = Arc::new(vec!["*".into()]);
    for (index, line) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        if index >= 20_000 || line.len() > 65_536 {
            return Err(crate::locale::text("File cấu hình quá lớn."));
        }
        let mut words = tokens(line).map_err(|e| format!("{e}: {}", index + 1))?;
        if words.is_empty() {
            continue;
        }
        let key = words.remove(0).to_ascii_lowercase();
        if words.is_empty() {
            return Err(error("Cú pháp OpenSSH không hợp lệ.", index + 1));
        }
        if key == "include" || key == "match" {
            // Evaluating these incompletely could change every subsequent Host's meaning.
            return Err(error(
                "Chưa thể nhập file có Include hoặc Match. Hãy dùng file Host tĩnh.",
                index + 1,
            ));
        }
        if key == "host" {
            pattern_bytes += words.iter().map(String::len).sum::<usize>();
            if pattern_bytes > 262_144 {
                return Err(crate::locale::text("File cấu hình quá lớn."));
            }
            if words.len() > 2000 || words.iter().any(|v| v.len() > 253) {
                return Err(crate::locale::text("Giá trị OpenSSH chưa được hỗ trợ."));
            }
            for alias in &words {
                if !alias.contains(['*', '?', '!']) && seen.insert(alias.to_ascii_lowercase()) {
                    aliases.push(alias.clone());
                }
            }
            if aliases.len() > 2000 {
                return Err(crate::locale::text("Tối đa 2000 server."));
            }
            patterns = Arc::new(words);
        } else {
            directives.push(Directive {
                key,
                values: words,
                patterns: patterns.clone(),
                line: index + 1,
            });
        }
    }
    let supported = [
        "hostname",
        "user",
        "port",
        "identityfile",
        "proxyjump",
        "compression",
        "forwardagent",
        "serveraliveinterval",
        "serveralivecountmax",
        "preferredauthentications",
        "pubkeyauthentication",
        "passwordauthentication",
        "kbdinteractiveauthentication",
        "identitiesonly",
    ];
    let mut preview = Preview {
        hosts: vec![],
        warnings: vec![],
        source: "openssh",
    };
    let mut jumps = HashMap::new();
    for alias in aliases {
        let result = (|| -> AppResult<(Host, Option<String>)> {
            let mut values = BTreeMap::new();
            let mut identity = None;
            let mut matched = HashMap::new();
            for d in &directives {
                if *matched
                    .entry(Arc::as_ptr(&d.patterns) as usize)
                    .or_insert_with(|| matches(&d.patterns, &alias))
                {
                    if !supported.contains(&d.key.as_str()) {
                        return Err(format!(
                            "{} ({}, {})",
                            crate::locale::text("Tuỳ chọn OpenSSH chưa được hỗ trợ."),
                            d.key,
                            d.line
                        ));
                    }
                    if d.values.len() != 1 {
                        return Err(error("Giá trị OpenSSH chưa được hỗ trợ.", d.line));
                    }
                    if d.key == "identityfile" {
                        if identity.is_some() {
                            return Err(crate::locale::text(
                                "Chưa hỗ trợ nhiều IdentityFile cho một host.",
                            ));
                        }
                        identity = Some(d.values[0].clone());
                    }
                    values.entry(d.key.as_str()).or_insert(d.values[0].as_str());
                }
            }
            let get = |key| values.get(key).copied();
            for key in [
                "pubkeyauthentication",
                "passwordauthentication",
                "kbdinteractiveauthentication",
                "identitiesonly",
            ] {
                if let Some(value) = get(key) {
                    boolean(value)?;
                }
            }
            if get("preferredauthentications").is_some_and(|value| {
                value
                    .split(',')
                    .any(|v| !matches!(v, "publickey" | "password" | "keyboard-interactive"))
            }) {
                return Err(crate::locale::text("Giá trị OpenSSH chưa được hỗ trợ."));
            }
            let hostname = expand(
                get("hostname").unwrap_or(&alias),
                &alias,
                &alias,
                local_user,
                22,
            )?;
            let username = get("user").unwrap_or(local_user).to_string();
            let port = get("port")
                .unwrap_or("22")
                .parse::<u16>()
                .map_err(|_| crate::locale::text("Port phải từ 1 đến 65535."))?;
            let (auth_method, key_path) = if get("pubkeyauthentication") == Some("no")
                || get("preferredauthentications").is_some_and(|v| {
                    v.split(',')
                        .all(|v| matches!(v, "password" | "keyboard-interactive"))
                }) {
                if get("passwordauthentication") == Some("no")
                    && get("kbdinteractiveauthentication") == Some("no")
                {
                    return Err(crate::locale::text("Phương thức đăng nhập không hợp lệ."));
                }
                (AuthMethod::Password, String::new())
            } else if let Some(key) = identity {
                if key == "none" {
                    (AuthMethod::Agent, String::new())
                } else {
                    (
                        AuthMethod::Key,
                        expand(&key, &alias, &hostname, &username, port)?,
                    )
                }
            } else {
                return Err(crate::locale::text("Chưa xác định được phương thức đăng nhập. Cần IdentityFile hoặc cấu hình xác thực rõ ràng."));
            };
            let mut ssh_options = SshOptions::default();
            if let Some(value) = get("compression") {
                ssh_options.compression = boolean(value)?;
            }
            if let Some(value) = get("forwardagent") {
                ssh_options.forward_agent = boolean(value)?;
            }
            // Preserve OpenSSH's default keepalive (disabled), rather than DATerm's 30s default.
            ssh_options.alive_interval = get("serveraliveinterval")
                .unwrap_or("0")
                .parse()
                .map_err(|_| crate::locale::text("Giá trị OpenSSH chưa được hỗ trợ."))?;
            ssh_options.alive_count_max = get("serveralivecountmax")
                .unwrap_or("3")
                .parse()
                .map_err(|_| crate::locale::text("Giá trị OpenSSH chưa được hỗ trợ."))?;
            let host = Host {
                id: uuid::Uuid::new_v4().to_string(),
                name: alias.clone(),
                group: "OpenSSH".into(),
                hostname,
                username,
                port,
                auth_method,
                key_path,
                jump_host_id: None,
                ssh_options,
                note: String::new(),
            };
            host.validate()?;
            Ok((
                host,
                get("proxyjump")
                    .filter(|v| *v != "none")
                    .map(str::to_string),
            ))
        })();
        match result {
            Ok((host, jump)) => {
                jumps.insert(alias.to_ascii_lowercase(), jump);
                preview.hosts.push(host);
            }
            Err(e) => preview.warnings.push(format!("{alias}: {e}")),
        }
    }
    // A DATerm profile has one preceding gateway. Only a named gateway can be
    // represented without inventing authentication or overriding another alias's route.
    let ids: HashMap<_, _> = preview
        .hosts
        .iter()
        .map(|h| (h.name.to_ascii_lowercase(), h.id.clone()))
        .collect();
    let mut rejected = HashSet::new();
    for host in &mut preview.hosts {
        if let Some(Some(jump)) = jumps.get(&host.name.to_ascii_lowercase()) {
            if let Some(id) = ids.get(&jump.to_ascii_lowercase()) {
                host.jump_host_id = Some(id.clone());
            } else {
                rejected.insert(host.id.clone());
                preview.warnings.push(error(
                    "Không thể nhập tuyến ProxyJump của host.",
                    &host.name,
                ));
            }
        }
    }
    loop {
        let mut added = vec![];
        for host in &preview.hosts {
            if !rejected.contains(&host.id)
                && (host
                    .jump_host_id
                    .as_ref()
                    .is_some_and(|id| rejected.contains(id))
                    || crate::model::route(&preview.hosts, &host.id).is_err())
            {
                added.push(host.id.clone());
                preview.warnings.push(error(
                    "Không thể nhập tuyến ProxyJump của host.",
                    &host.name,
                ));
            }
        }
        if added.is_empty() {
            break;
        }
        rejected.extend(added);
    }
    preview.hosts.retain(|h| !rejected.contains(&h.id));
    Store::validate_hosts(&preview.hosts)?;
    Ok(preview)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn aliases_defaults_negation_first_value_and_literal_quoted_paths() {
        let p = decode(
            br##"User local
Host prod alias
 HostName=127.0.0.1 # comment
 User ignored
 Port = 2201
 IdentityFile "/fixture/key #one"
Host * !alias
 Compression yes
Host *
 Port 22
 ForwardAgent no
"##,
            "fallback",
        )
        .unwrap();
        assert!(p.warnings.is_empty());
        assert_eq!(p.hosts.len(), 2);
        for h in &p.hosts {
            assert_eq!(h.username, "local");
            assert_eq!(h.hostname, "127.0.0.1");
            assert_eq!(h.port, 2201);
            assert_eq!(h.key_path, "/fixture/key #one");
            assert_eq!(h.ssh_options.alive_interval, 0);
        }
        assert!(p.hosts[0].ssh_options.compression);
        assert!(!p.hosts[1].ssh_options.compression);
    }
    #[test]
    fn named_jump_chains_are_remapped_and_unsupported_hosts_propagate_to_dependents() {
        let p = decode(b"Host first\n IdentityFile /fixture/a\nHost second\n IdentityFile /fixture/b\n ProxyJump first\nHost third\n IdentityFile none\n ProxyJump second\nHost bad\n ProxyCommand touch /never\nHost dependent\n IdentityFile none\n ProxyJump bad\nHost *\n User fixture\n", "local").unwrap();
        assert_eq!(p.hosts.len(), 3);
        assert_eq!(p.warnings.len(), 2);
        assert_eq!(
            crate::model::route(&p.hosts, &p.hosts[2].id).unwrap().len(),
            3
        );
        assert_eq!(p.hosts[2].auth_method, AuthMethod::Agent);
        let temp = tempfile::tempdir().unwrap();
        let mut store = Store::new(temp.path().into());
        crate::connections::append(&mut store, p.hosts.clone()).unwrap();
        assert_ne!(store.hosts[0].id, p.hosts[0].id);
        assert_eq!(
            store.hosts[1].jump_host_id.as_deref(),
            Some(store.hosts[0].id.as_str())
        );
    }
    #[test]
    fn imported_static_values_match_real_openssh_without_connecting() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config");
        let source = "User fixture\nHost prod alias\n HostName=127.0.0.1\n Port = 2201\n IdentityFile \"/fixture/key #one\"\nHost * !alias\n Compression yes\nHost *\n Port 22\n ForwardAgent no\n";
        std::fs::write(&path, source).unwrap();
        let parsed = decode(source.as_bytes(), "ignored").unwrap();
        for host in parsed.hosts {
            let output = std::process::Command::new("ssh")
                .args(["-G", "-F"])
                .arg(&path)
                .arg(&host.name)
                .output()
                .expect("OpenSSH required by the fixture");
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let output = String::from_utf8(output.stdout).unwrap();
            for line in [
                format!("hostname {}", host.hostname),
                format!("user {}", host.username),
                format!("port {}", host.port),
                format!("identityfile {}", host.key_path),
                format!(
                    "compression {}",
                    if host.ssh_options.compression {
                        "yes"
                    } else {
                        "no"
                    }
                ),
                format!("serveraliveinterval {}", host.ssh_options.alive_interval),
            ] {
                assert!(
                    output.lines().any(|actual| {
                        actual == line
                            // Apple's macOS 15 OpenSSH dump uses UNKNOWN for yes.
                            || (cfg!(target_os = "macos")
                                && line == "compression yes"
                                && actual == "compression UNKNOWN")
                    }),
                    "{line}: {output}"
                );
            }
        }
        assert!(decode(
            b"Host bad\n Port==2201\n IdentityFile /fixture/key",
            "fixture"
        )
        .unwrap()
        .hosts
        .is_empty());
    }
    #[test]
    fn quotes_hashes_and_windows_path_escapes_match_real_openssh() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config");
        for value in [
            "\"/fixture/key \\\"one\\\"\"",
            "\"C:\\Users\\fixture\\key\"",
            "/fixture/key\\ space",
            "/fixture/key#one",
            "'/fixture/key one'",
            "/fixture/key\\#one",
            "\"/fixture/key\\ space\"",
            "/fixture/key\\x",
            "\"/fixture/key\\\\x\"",
            "\"/fixture/key\"#one",
            "/fixture/key #one",
        ] {
            let source = format!("Host fixture\n User fixture\n IdentityFile {value}\n");
            std::fs::write(&path, &source).unwrap();
            let parsed = decode(source.as_bytes(), "ignored").unwrap();
            assert!(parsed.warnings.is_empty(), "{value}");
            let output = std::process::Command::new("ssh")
                .args(["-G", "-F"])
                .arg(&path)
                .arg("fixture")
                .output()
                .unwrap();
            assert!(output.status.success());
            assert!(
                String::from_utf8(output.stdout)
                    .unwrap()
                    .lines()
                    .any(|line| line == format!("identityfile {}", parsed.hosts[0].key_path)),
                "{value}"
            );
        }
    }
    #[test]
    fn portable_json_is_still_detected_without_a_filename_extension() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("export");
        let protected = temp.path().join("hosts.json");
        crate::connections::export(&path, &[crate::model::tests::host()], &protected).unwrap();
        let preview = read(&path).unwrap();
        assert_eq!(preview.source, "json");
        assert_eq!(preview.hosts.len(), 1);
        assert!(preview.warnings.is_empty());
    }
    #[test]
    fn invalid_syntax_dynamic_files_and_ambiguous_auth_do_not_guess_or_execute() {
        for bytes in [
            b"Include ~/.ssh/*".as_slice(),
            b"Match exec \"touch /never\"",
            b"Host \"unclosed",
            b"Port",
            b"Host a\n IdentityFile /a\n IdentityFile /b",
        ] {
            let result = decode(bytes, "fixture");
            assert!(result.is_err() || result.unwrap().hosts.is_empty());
        }
        let p = decode(b"Host a\nHost b\n PubkeyAuthentication no\nHost c\n IdentityFile /bad.pub\nHost d\n IdentityFile none\n ProxyJump d\n", "fixture").unwrap();
        assert_eq!(p.hosts.len(), 1);
        assert_eq!(p.hosts[0].name, "b");
        assert_eq!(p.hosts[0].auth_method, AuthMethod::Password);
        assert_eq!(p.warnings.len(), 3);
        assert!(decode(&vec![b' '; LIMIT as usize + 1], "fixture").is_err());
        assert!(decode(&[255], "fixture").is_err());
    }
}
