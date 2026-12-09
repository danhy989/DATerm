use crate::model::AppResult;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Local,
    Remote,
    Socks,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Forward {
    pub kind: Kind,
    pub bind_address: String,
    pub listen_port: u16,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub destination_host: String,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub destination_port: u16,
}
fn is_zero(port: &u16) -> bool {
    *port == 0
}
fn address(value: &str) -> String {
    if value.contains(':') {
        format!("[{value}]")
    } else {
        value.into()
    }
}
impl Forward {
    pub fn argument(&self) -> (&'static str, String) {
        let listen = format!("{}:{}", address(&self.bind_address), self.listen_port);
        match self.kind {
            Kind::Socks => ("-D", listen),
            Kind::Local => (
                "-L",
                format!(
                    "{listen}:{}:{}",
                    address(&self.destination_host),
                    self.destination_port
                ),
            ),
            Kind::Remote => (
                "-R",
                format!(
                    "{listen}:{}:{}",
                    address(&self.destination_host),
                    self.destination_port
                ),
            ),
        }
    }
}
fn canonical_bind(value: &str) -> Option<String> {
    if ["*", "localhost"].contains(&value) {
        Some(value.into())
    } else {
        value.parse::<IpAddr>().ok().map(|ip| ip.to_string())
    }
}
fn overlaps(a: &str, b: &str) -> bool {
    a == b
        || [a, b].iter().any(|v| ["*", "0.0.0.0", "::"].contains(v))
        || (a == "localhost" && ["127.0.0.1", "::1"].contains(&b))
        || (b == "localhost" && ["127.0.0.1", "::1"].contains(&a))
}
pub fn validate(rules: &[Forward]) -> AppResult<()> {
    if rules.len() > 20 {
        return Err("Mỗi server hỗ trợ tối đa 20 tunnel.".into());
    }
    let mut listeners = vec![];
    for rule in rules {
        let bind = canonical_bind(&rule.bind_address)
            .ok_or("Tunnel: địa chỉ lắng nghe phải là IP, localhost hoặc *.")?;
        if rule.listen_port == 0 {
            return Err("Tunnel: port phải từ 1 đến 65535.".into());
        }
        if rule.kind == Kind::Socks {
            if !rule.destination_host.is_empty() || rule.destination_port != 0 {
                return Err("SOCKS không có địa chỉ hoặc port đích cố định.".into());
            }
        } else {
            let host = &rule.destination_host;
            let dns = !host.is_empty()
                && host.len() <= 253
                && host
                    .bytes()
                    .enumerate()
                    .all(|(i, c)| c.is_ascii_alphanumeric() || (i > 0 && b".-_".contains(&c)));
            if !(dns || host.parse::<IpAddr>().is_ok()) {
                return Err("Tunnel: hostname hoặc IP đích không hợp lệ.".into());
            }
            if rule.destination_port == 0 {
                return Err("Tunnel: port phải từ 1 đến 65535.".into());
            }
        }
        let remote = rule.kind == Kind::Remote;
        if listeners.iter().any(|(r, p, b): &(bool, u16, String)| {
            *r == remote && *p == rule.listen_port && overlaps(b, &bind)
        }) {
            return Err("Các tunnel có địa chỉ và port lắng nghe chồng nhau.".into());
        }
        listeners.push((remote, rule.listen_port, bind));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    pub fn local(port: u16) -> Forward {
        Forward {
            kind: Kind::Local,
            bind_address: "127.0.0.1".into(),
            listen_port: port,
            destination_host: "localhost".into(),
            destination_port: 8080,
        }
    }
    #[test]
    fn validate_ports_addresses_and_overlapping_local_socks_remote_namespaces() {
        let a = local(1234);
        assert!(validate(std::slice::from_ref(&a)).is_ok());
        let mut b = a.clone();
        b.kind = Kind::Remote;
        assert!(validate(&[a.clone(), b.clone()]).is_ok());
        b.kind = Kind::Socks;
        b.destination_host.clear();
        b.destination_port = 0;
        assert!(validate(&[a.clone(), b.clone()]).is_err());
        b.listen_port = 1235;
        assert!(validate(&[a.clone(), b]).is_ok());
        for value in [
            "-oProxyCommand=bad",
            "127.0.0.1:123",
            "[::1]",
            "bad\nIP",
            "%h",
        ] {
            let mut bad = a.clone();
            bad.bind_address = value.into();
            assert!(validate(&[bad]).is_err());
        }
        for value in ["-bad", "host:123", "$(bad)", "%h", "a\nb"] {
            let mut bad = a.clone();
            bad.destination_host = value.into();
            assert!(validate(&[bad]).is_err());
        }
        let mut any = a.clone();
        any.bind_address = "0.0.0.0".into();
        assert!(validate(&[a.clone(), any]).is_err());
        let mut zero = a.clone();
        zero.listen_port = 0;
        assert!(validate(&[zero]).is_err());
        assert!(validate(&vec![a; 21]).is_err());
    }
    #[test]
    fn ipv6_arguments_are_bracketed_without_shell_or_option_expansion() {
        let mut rule = local(1234);
        rule.bind_address = "::1".into();
        rule.destination_host = "2001:db8::2".into();
        assert!(validate(std::slice::from_ref(&rule)).is_ok());
        assert_eq!(
            rule.argument(),
            ("-L", "[::1]:1234:[2001:db8::2]:8080".into())
        );
        let mut alias = rule.clone();
        alias.bind_address = "0:0:0:0:0:0:0:1".into();
        assert!(validate(&[rule, alias]).is_err());
    }
}
