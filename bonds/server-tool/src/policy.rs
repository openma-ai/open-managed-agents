//! Fail-closed URL, SSRF, DNS-resolved IP, and `allowed_hosts` policy guard for Server Tools.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone)]
pub struct ServerToolPolicy {
    pub allow_loopback_for_testing: bool,
    pub max_response_bytes: usize,
    pub default_timeout_ms: u64,
}

impl Default for ServerToolPolicy {
    fn default() -> Self {
        Self {
            allow_loopback_for_testing: false,
            max_response_bytes: 64 * 1024,
            default_timeout_ms: 10_000,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUrl {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub raw: String,
}

/// Validates URL syntax, scheme (`http`/`https`), host allowlist, and literal IP SSRF blocks.
pub fn validate_url_static(
    raw_url: &str,
    allowed_hosts: &[String],
    policy: &ServerToolPolicy,
) -> Result<ParsedUrl, String> {
    let trimmed = raw_url.trim();
    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or_else(|| "URL must include scheme (`https://` or `http://`)".to_string())?;
    let scheme_l = scheme.to_ascii_lowercase();
    if scheme_l != "http" && scheme_l != "https" {
        return Err(format!(
            "scheme `{scheme_l}` forbidden; only http/https allowed"
        ));
    }

    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return Err("URL missing host".to_string());
    }
    if authority.contains('@') {
        return Err("userinfo (`@`) in URL authority is forbidden".to_string());
    }

    let default_port = if scheme_l == "https" { 443 } else { 80 };
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let (ip_part, after) = bracketed
            .split_once(']')
            .ok_or_else(|| "unterminated IPv6 literal in URL".to_string())?;
        let port = if let Some(p_str) = after.strip_prefix(':') {
            p_str
                .parse::<u16>()
                .map_err(|_| format!("invalid port `{p_str}`"))?
        } else if after.is_empty() {
            default_port
        } else {
            return Err("invalid authority after IPv6 bracket".to_string());
        };
        (ip_part.to_ascii_lowercase(), port)
    } else if let Some((h, p_str)) = authority.rsplit_once(':') {
        let port = p_str
            .parse::<u16>()
            .map_err(|_| format!("invalid port `{p_str}`"))?;
        (h.to_ascii_lowercase(), port)
    } else {
        (authority.to_ascii_lowercase(), default_port)
    };

    if host.is_empty() {
        return Err("empty host".to_string());
    }

    // Check literal IP or well-known internal hostnames unless test loopback override is active.
    if let Ok(ip) = host.parse::<IpAddr>() {
        check_ip_allowed(ip, policy)?;
    } else if !policy.allow_loopback_for_testing && is_forbidden_hostname(&host) {
        return Err(format!("SSRF blocked internal hostname `{host}`"));
    }

    // Enforce explicit `allowed_hosts` allowlist when supplied.
    if !allowed_hosts.is_empty() && !host_matches_allowlist(&host, allowed_hosts) {
        return Err(format!(
            "host `{host}` denied by allowed_hosts policy ({allowed_hosts:?})"
        ));
    }

    Ok(ParsedUrl {
        scheme: scheme_l,
        host,
        port,
        raw: trimmed.to_string(),
    })
}

/// Validates every DNS-resolved IP address before connecting (prevents DNS rebinding SSRF).
pub fn check_ip_allowed(ip: IpAddr, policy: &ServerToolPolicy) -> Result<(), String> {
    if policy.allow_loopback_for_testing && ip.is_loopback() {
        return Ok(());
    }
    let forbidden = match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6),
    };
    if forbidden {
        return Err(format!("SSRF blocked non-public IP address `{ip}`"));
    }
    Ok(())
}

fn is_forbidden_hostname(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host == "metadata.google.internal"
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (a == 100 && (64..=127).contains(&b)) // RFC 6598 CGNAT
        || a == 0
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_forbidden_ipv4(mapped);
    }
    let seg0 = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (seg0 & 0xfe00) == 0xfc00 // fc00::/7 ULA
        || (seg0 & 0xffc0) == 0xfe80 // fe80::/10 link-local
}

fn host_matches_allowlist(host: &str, allowed_hosts: &[String]) -> bool {
    for pattern in allowed_hosts {
        let p = pattern.trim().to_ascii_lowercase();
        if p == "*" {
            return true;
        }
        if let Some(suffix) = p.strip_prefix("*.") {
            if host == suffix || host.ends_with(&format!(".{suffix}")) {
                return true;
            }
        } else if host == p {
            return true;
        }
    }
    false
}
