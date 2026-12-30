//! Pure Sans-I/O Reverse Tunnel & mTLS CA Protocol (`INV-S30`, `INV-L30`, `INV-SEC6`).
//!
//! 100% `#![forbid(unsafe_code)]`, zero I/O, `wasm32-unknown-unknown`-clean:
//! - Deterministic HMAC-SHA256 connector token derivation (`tnl_tok_<base64url>`) with
//!   zero plaintext token persistence and constant-time verification.
//! - Fail-closed X.509 CA PEM/DER validator: rejects private keys (`-----BEGIN ... PRIVATE KEY-----`),
//!   oversized PEM (> 8192 bytes), multiple cert blocks, malformed base64/DER; computes SHA-256
//!   lowercase hex fingerprint and extracts ASN.1 `TBSCertificate.validity.notAfter` when present.
//! - Online Runtime Verification against the Z3-proved `tunnel_lifecycle_v1` ILVM state machine.

use serde::{Deserialize, Serialize};

use crate::env_layers::{sha256_bytes, sha256_hex};
use crate::generated::tunnel_lifecycle_v1 as tnl;
use crate::pomdp::tiering::{base64_decode, base64_encode};

pub const TUNNEL_BOND_KIND: &str = "tunnel";
pub const MAX_CA_PEM_BYTES: usize = 8192;
pub const MAX_DISPLAY_NAME_LEN: usize = 255;

const PEM_BEGIN: &str = "-----BEGIN CERTIFICATE-----";
const PEM_END: &str = "-----END CERTIFICATE-----";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TunnelCertificateRecord {
    pub id: String,
    pub tunnel_id: String,
    pub fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    pub created_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
}

/// First-class Reverse Tunnel aggregate stored cleanly outside the 16+2 Pure Kernel tables
/// (`bonds.kind = "tunnel"`, `endpoint = domain`).
///
/// Notice `connector_token_id` is stored — NEVER the derived bearer token (`INV-SEC6`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TunnelRecord {
    pub id: String,
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub domain: String,
    pub connector_token_id: String,
    pub token_generation: u64,
    #[serde(default)]
    pub certificates: Vec<TunnelCertificateRecord>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
}

/// Validated metadata extracted from an uploaded CA certificate PEM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedCaCertificate {
    pub fingerprint: String,
    pub expires_at: Option<String>,
}

/// Zero-dependency RFC-2104 HMAC-SHA256 (100% pure Rust, `wasm32`-clean).
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256_bytes(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Vec::with_capacity(64 + message.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(message);
    let inner_digest = sha256_bytes(&inner);

    let mut outer = [0u8; 96];
    outer[..64].copy_from_slice(&opad);
    outer[64..].copy_from_slice(&inner_digest);
    sha256_bytes(&outer)
}

/// Constant-time byte slice equality preventing timing side channels on bearer token verification.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn base64url_encode(bytes: &[u8]) -> String {
    base64_encode(bytes)
        .replace('+', "-")
        .replace('/', "_")
        .trim_end_matches('=')
        .to_string()
}

/// Deterministically derives a connector bearer token (`tnl_tok_<base64url(HMAC-SHA256)>`)
/// compatible byte-for-byte with v1's `WebCryptoTunnelTokenManager`.
///
/// The derived token is NEVER persisted in storage (`INV-SEC6`).
pub fn derive_tunnel_connector_token(
    root_secret: &str,
    workspace_id: &str,
    tunnel_id: &str,
    connector_token_id: &str,
) -> Result<String, String> {
    if root_secret.is_empty() {
        return Err("Tunnel token derivation requires a non-empty platform root secret".to_string());
    }
    if workspace_id.is_empty() || tunnel_id.is_empty() || connector_token_id.is_empty() {
        return Err("workspace_id, tunnel_id, and connector_token_id must be non-empty".to_string());
    }
    let msg = format!("{workspace_id}\0{tunnel_id}\0{connector_token_id}");
    let mac = hmac_sha256(root_secret.as_bytes(), msg.as_bytes());
    Ok(format!("tnl_tok_{}", base64url_encode(&mac)))
}

/// Verifies a presented connector bearer token against a `TunnelRecord` in constant time.
///
/// Strictly rejects archived tunnels (`archived_at_ms.is_some()`), zero-generation records,
/// and any stale pre-rotation token (`INV-S30`, `INV-SEC6`).
pub fn verify_tunnel_connector_token(
    root_secret: &str,
    rec: &TunnelRecord,
    presented_token: &str,
) -> bool {
    if rec.archived_at_ms.is_some() || rec.token_generation == 0 || presented_token.is_empty() {
        return false;
    }
    let Ok(expected) = derive_tunnel_connector_token(
        root_secret,
        &rec.workspace_id,
        &rec.id,
        &rec.connector_token_id,
    ) else {
        return false;
    };
    constant_time_eq(expected.as_bytes(), presented_token.as_bytes())
}

/// Validates a tunnel `display_name` (optional; if present must be 1..=255 non-control chars).
pub fn validate_display_name(display_name: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = display_name else {
        return Ok(None);
    };
    if raw.is_empty() || raw.len() > MAX_DISPLAY_NAME_LEN {
        return Err(format!(
            "display_name must contain 1 to {MAX_DISPLAY_NAME_LEN} characters"
        ));
    }
    if raw.chars().any(|c| c.is_control()) {
        return Err("display_name must not contain control characters".to_string());
    }
    Ok(Some(raw.to_string()))
}

/// Builds a tunnel FQDN `<tunnel_id>.<trimmed_suffix>`.
pub fn build_tunnel_domain(tunnel_id: &str, domain_suffix: &str) -> Result<String, String> {
    let suffix = domain_suffix.trim().trim_matches('.');
    if tunnel_id.is_empty() || suffix.is_empty() {
        return Err("Tunnel provisioning requires non-empty tunnel_id and domain_suffix".to_string());
    }
    Ok(format!("{tunnel_id}.{suffix}"))
}

fn contains_private_key_header(pem: &str) -> bool {
    // Reject any PEM block like `-----BEGIN PRIVATE KEY-----`, `-----BEGIN RSA PRIVATE KEY-----`,
    // `-----BEGIN EC PRIVATE KEY-----`, `-----BEGIN ENCRYPTED PRIVATE KEY-----`, etc.
    for line in pem.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("-----BEGIN ")
            && let Some(label) = rest.strip_suffix("-----")
            && label.contains("PRIVATE KEY")
        {
            return true;
        }
    }
    false
}

/// Classifies a CA PEM input for ILVM `tunnel_lifecycle_v1::CertInput` routing AND extracts
/// its SHA-256 fingerprint + optional X.509 `notAfter` expiration timestamp.
pub fn validate_and_parse_ca_pem(
    ca_certificate_pem: &str,
) -> Result<ValidatedCaCertificate, (tnl::CertInput, String)> {
    if contains_private_key_header(ca_certificate_pem) {
        return Err((
            tnl::CertInput::PrivateKeyPem,
            "CA certificate must contain one public certificate and no private key".to_string(),
        ));
    }
    if ca_certificate_pem.is_empty() || ca_certificate_pem.len() > MAX_CA_PEM_BYTES {
        return Err((
            tnl::CertInput::InvalidDer,
            format!("CA certificate PEM must be between 1 and {MAX_CA_PEM_BYTES} bytes"),
        ));
    }
    let begin_count = ca_certificate_pem.matches(PEM_BEGIN).count();
    let end_count = ca_certificate_pem.matches(PEM_END).count();
    if begin_count != 1 || end_count != 1 {
        return Err((
            tnl::CertInput::InvalidDer,
            "CA certificate must contain exactly one public CERTIFICATE PEM block".to_string(),
        ));
    }
    let begin_idx = ca_certificate_pem.find(PEM_BEGIN).unwrap() + PEM_BEGIN.len();
    let end_idx = ca_certificate_pem[begin_idx..]
        .find(PEM_END)
        .map(|rel| begin_idx + rel)
        .ok_or_else(|| {
            (
                tnl::CertInput::InvalidDer,
                "CA certificate PEM markers are out of order".to_string(),
            )
        })?;
    let body_b64: String = ca_certificate_pem[begin_idx..end_idx]
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    if body_b64.is_empty() {
        return Err((
            tnl::CertInput::InvalidDer,
            "CA certificate PEM body is empty".to_string(),
        ));
    }
    let der = base64_decode(&body_b64).map_err(|_| {
        (
            tnl::CertInput::InvalidDer,
            "CA certificate PEM is not valid base64".to_string(),
        )
    })?;
    if der.len() < 2 || der[0] != 0x30 {
        return Err((
            tnl::CertInput::InvalidDer,
            "CA certificate DER must start with an ASN.1 SEQUENCE (0x30)".to_string(),
        ));
    }
    let fingerprint = sha256_hex(&der);
    let expires_at = parse_x509_not_after_iso(&der);
    Ok(ValidatedCaCertificate {
        fingerprint,
        expires_at,
    })
}

/// Best-effort pure-Rust ASN.1 DER parser for X.509 `Certificate.tbsCertificate.validity.notAfter`.
/// Returns RFC-3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) if cleanly parsed, else `None`.
fn parse_x509_not_after_iso(der: &[u8]) -> Option<String> {
    let (cert_tag, cert_val, _) = read_tlv(der)?;
    if cert_tag != 0x30 {
        return None;
    }
    let (tbs_tag, tbs_val, _) = read_tlv(cert_val)?;
    if tbs_tag != 0x30 {
        return None;
    }
    let mut rest = tbs_val;
    // Optional [0] EXPLICIT version (tag 0xA0)
    if let Some((tag, _, next)) = read_tlv(rest)
        && tag == 0xA0
    {
        rest = next;
    }
    // serialNumber (INTEGER 0x02)
    let (t, _, next) = read_tlv(rest)?;
    if t != 0x02 {
        return None;
    }
    rest = next;
    // signature AlgorithmIdentifier (SEQUENCE 0x30)
    let (t, _, next) = read_tlv(rest)?;
    if t != 0x30 {
        return None;
    }
    rest = next;
    // issuer Name (SEQUENCE 0x30)
    let (t, _, next) = read_tlv(rest)?;
    if t != 0x30 {
        return None;
    }
    rest = next;
    // validity Validity (SEQUENCE { notBefore Time, notAfter Time })
    let (t, validity_val, _) = read_tlv(rest)?;
    if t != 0x30 {
        return None;
    }
    let (_nb_tag, _nb_val, after_nb) = read_tlv(validity_val)?;
    let (na_tag, na_val, _) = read_tlv(after_nb)?;
    let s = core::str::from_utf8(na_val).ok()?;
    match na_tag {
        // UTCTime: YYMMDDHHMMSSZ
        0x17 if s.len() == 13 && s.ends_with('Z') => {
            let yy: u32 = s[0..2].parse().ok()?;
            let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
            Some(format!(
                "{year:04}-{}-{}T{}:{}:{}Z",
                &s[2..4],
                &s[4..6],
                &s[6..8],
                &s[8..10],
                &s[10..12]
            ))
        }
        // GeneralizedTime: YYYYMMDDHHMMSSZ
        0x18 if s.len() == 15 && s.ends_with('Z') => Some(format!(
            "{}-{}-{}T{}:{}:{}Z",
            &s[0..4],
            &s[4..6],
            &s[6..8],
            &s[8..10],
            &s[10..12],
            &s[12..14]
        )),
        _ => None,
    }
}

fn read_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    if input.len() < 2 {
        return None;
    }
    let tag = input[0];
    let len_byte = input[1];
    let (len, hdr_len) = if (len_byte & 0x80) == 0 {
        (len_byte as usize, 2usize)
    } else {
        let num_octets = (len_byte & 0x7f) as usize;
        if num_octets == 0 || num_octets > 4 || input.len() < 2 + num_octets {
            return None;
        }
        let mut len = 0usize;
        for &b in &input[2..2 + num_octets] {
            len = (len << 8) | (b as usize);
        }
        (len, 2 + num_octets)
    };
    let end = hdr_len.checked_add(len)?;
    if end > input.len() {
        return None;
    }
    Some((tag, &input[hdr_len..end], &input[end..]))
}

/// Concrete opaque carrier for `tunnel_lifecycle_v1` online runtime verification.
#[derive(Debug, Clone)]
pub struct TunnelStringOpaques;

impl tnl::OpaqueTypes for TunnelStringOpaques {
    type TunnelDomain = String;
    type ConnectorToken = String;
}

/// Projects a persisted `TunnelRecord` into the Z3-proved `tunnel_lifecycle_v1::TunnelLifecycle`
/// state and verifies every Ring 0 safety invariant (`INV-S30`, `INV-SEC6`).
pub fn check_tunnel_invariants(rec: &TunnelRecord) -> Result<(), String> {
    let archived = rec.archived_at_ms.is_some();
    let certs_registered = rec.certificates.len() as u64;
    let certs_archived = rec
        .certificates
        .iter()
        .filter(|c| c.archived_at_ms.is_some())
        .count() as u64;
    let state = tnl::TunnelLifecycle::<TunnelStringOpaques> {
        phase: if archived {
            tnl::TunnelPhase::Archived
        } else {
            tnl::TunnelPhase::Active
        },
        token_state: if archived {
            tnl::TokenState::Revoked
        } else {
            tnl::TokenState::ActiveToken
        },
        token_generation: rec.token_generation,
        archived_rank: u64::from(archived),
        certs_registered,
        certs_archived,
        domain: if rec.domain.is_empty() {
            None
        } else {
            Some(rec.domain.clone())
        },
        plaintext_token_persisted: false,
        private_key_accepted: false,
        ambiguous_op: false,
    };
    state
        .check_invariants()
        .map_err(|(id, msg)| format!("{id}: {msg}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_sha256_matches_rfc4231_test_case_2() {
        // RFC 4231 Section 4.3 (Test Case 2): key = "Jefe", data = "what do ya want for nothing?"
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let mut hex = String::with_capacity(64);
        for b in mac {
            use std::fmt::Write;
            let _ = write!(&mut hex, "{b:02x}");
        }
        assert_eq!(
            hex,
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn connector_token_derivation_rotation_and_archive_fencing() {
        let secret = "openma_root_test_secret_32_bytes_min";
        let mut rec = TunnelRecord {
            id: "tnl_01".to_string(),
            workspace_id: "ws_1".to_string(),
            display_name: Some("Corp Ingress".to_string()),
            domain: "tnl_01.tunnels.openma.local".to_string(),
            connector_token_id: "ttok_1".to_string(),
            token_generation: 1,
            certificates: vec![],
            created_at_ms: 1_700_000_000_000,
            updated_at_ms: 1_700_000_000_000,
            archived_at_ms: None,
        };
        check_tunnel_invariants(&rec).expect("active tunnel satisfies ILVM invariants");

        let tok1 =
            derive_tunnel_connector_token(secret, &rec.workspace_id, &rec.id, &rec.connector_token_id)
                .unwrap();
        assert!(tok1.starts_with("tnl_tok_"));
        assert!(verify_tunnel_connector_token(secret, &rec, &tok1));

        // Rotate token -> old token immediately rejected!
        rec.connector_token_id = "ttok_2".to_string();
        rec.token_generation = 2;
        let tok2 =
            derive_tunnel_connector_token(secret, &rec.workspace_id, &rec.id, &rec.connector_token_id)
                .unwrap();
        assert_ne!(tok1, tok2);
        assert!(!verify_tunnel_connector_token(secret, &rec, &tok1));
        assert!(verify_tunnel_connector_token(secret, &rec, &tok2));

        // Archive tunnel -> even latest token immediately rejected!
        rec.archived_at_ms = Some(1_700_000_005_000);
        check_tunnel_invariants(&rec).expect("archived tunnel satisfies ILVM invariants");
        assert!(!verify_tunnel_connector_token(secret, &rec, &tok2));
    }

    #[test]
    fn ca_pem_validator_rejects_private_keys_and_parses_x509_not_after() {
        let priv_pem = "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----";
        let (kind, _) = validate_and_parse_ca_pem(priv_pem).unwrap_err();
        assert_eq!(kind, tnl::CertInput::PrivateKeyPem);

        let mixed = "-----BEGIN CERTIFICATE-----\nMAA=\n-----END CERTIFICATE-----\n-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----";
        let (kind2, _) = validate_and_parse_ca_pem(mixed).unwrap_err();
        assert_eq!(kind2, tnl::CertInput::PrivateKeyPem);

        // Minimal synthetic X.509 DER with TBSCertificate -> serial, alg, issuer, validity(UTCTime)
        let mut validity = Vec::new();
        let nb = b"260101000000Z";
        let na = b"301231235959Z";
        validity.push(0x17);
        validity.push(nb.len() as u8);
        validity.extend_from_slice(nb);
        validity.push(0x17);
        validity.push(na.len() as u8);
        validity.extend_from_slice(na);

        let mut tbs = Vec::new();
        tbs.extend_from_slice(&[0x02, 0x01, 0x01]); // serialNumber = 1
        tbs.extend_from_slice(&[0x30, 0x00]); // signature alg
        tbs.extend_from_slice(&[0x30, 0x00]); // issuer
        tbs.push(0x30);
        tbs.push(validity.len() as u8);
        tbs.extend_from_slice(&validity);

        let mut cert_der = vec![0x30, (tbs.len() + 2) as u8, 0x30, tbs.len() as u8];
        cert_der.extend_from_slice(&tbs);

        let pem = format!(
            "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
            base64_encode(&cert_der)
        );
        let parsed = validate_and_parse_ca_pem(&pem).expect("valid synthetic X.509 DER");
        assert_eq!(parsed.fingerprint.len(), 64);
        assert_eq!(parsed.expires_at.as_deref(), Some("2030-12-31T23:59:59Z"));
    }

    #[test]
    fn tunnel_lifecycle_ilvm_anti_vacuity_catches_archived_active_token_and_plaintext_leak() {
        let mut bad_archived = tnl::TunnelLifecycle::<TunnelStringOpaques> {
            phase: tnl::TunnelPhase::Archived,
            token_state: tnl::TokenState::ActiveToken, // forbidden!
            token_generation: 1,
            archived_rank: 1,
            certs_registered: 0,
            certs_archived: 0,
            domain: Some("tnl_1.tunnels.openma.local".to_string()),
            plaintext_token_persisted: false,
            private_key_accepted: false,
            ambiguous_op: false,
        };
        assert!(bad_archived.check_invariants().is_err());

        bad_archived.phase = tnl::TunnelPhase::Active;
        bad_archived.archived_rank = 0;
        bad_archived.plaintext_token_persisted = true;
        assert!(bad_archived.check_invariants().is_err());

        bad_archived.plaintext_token_persisted = false;
        bad_archived.private_key_accepted = true;
        assert!(bad_archived.check_invariants().is_err());
    }
}
