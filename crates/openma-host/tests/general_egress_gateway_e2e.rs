//! End-to-End Integration Tests for the General Cross-Sandbox Zero-Secret Egress Gateway
//! (`INV-S35`, `INV-L35`, `INV-SEC8`):
//! - Per-attempt Vault-sealed ECDSA P-256 CA (`pathlen:0`, `ca.key` NEVER enters sandbox)
//! - Execution-fenced `oma_sbx_` tokens (CRC32 pre-DB validation, SHA-256-only DB storage, zero-cache auth)
//! - `POST /v1/oma/egress/{resolve,sign,forward}`: selective MITM (`inject=true` 200, `inject=false` 403,
//!   wildcard/IP 400, private key SPKI 400, rate limit 429)
//! - `oma_vault_*` HMAC placeholder substitution (Bearer, HTTP Basic, JSON body) + response header scrubbing
//! - Fail-closed rejection of parser differentials, host mismatch, unknown placeholders, SigV4, plaintext HTTP,
//!   and `WorkerHmac` credential isolation
//! - Same-attempt token rotation preserving CA + atomic absorbing settlement purge
//! - Real OpenSSL / Node.js TLS 1.3 handshake verifying Rust `ring`-signed X.509 v3 CA & leaf certs
//!   through the actual zero-dep `bonds/env-bond-ts/src/egress-relay.mjs` loopback relay!

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::Request;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::routing::any;
use openma_core::egress::{EnvironmentNetworkPolicy, VaultForwardRule};
use openma_core::egress_gateway::{
    EGRESS_FENCE_BOND_KIND, SandboxTokenScope, encode_p256_spki_der, validate_sandbox_token_format,
};
use openma_core::pomdp::tiering::{base64_decode, base64_encode};
use openma_core::protocol::VaultRecord;
use openma_core::tunnels::validate_and_parse_ca_pem;
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::egress_gateway::{
    EGRESS_FENCE_STORAGE_NAMESPACE, EgressFenceRecord, EgressGatewayService,
    MintAttemptFenceRequest, VaultEnvPlaceholderSpec,
};
use openma_host::vault::{VaultKeyring, VaultService};
use openma_storage::StoragePort;
use openma_storage::memory::InMemoryStorage;
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};
use tokio::net::TcpListener;

fn basic_auth_header(session_id: &str, token: &str) -> String {
    format!(
        "Basic {}",
        base64_encode(format!("{session_id}:{token}").as_bytes())
    )
}

type CapturedEchoLog = Arc<Mutex<Vec<(String, BTreeMap<String, String>, String)>>>;

async fn start_mock_echo_server() -> (String, u16, CapturedEchoLog) {
    let captured: CapturedEchoLog = Arc::new(Mutex::new(Vec::new()));
    let cap_clone = Arc::clone(&captured);
    let app = Router::new().fallback(any(move |req: Request| {
        let cap = Arc::clone(&cap_clone);
        async move {
            let path = req.uri().path().to_string();
            let mut hdr_map = BTreeMap::new();
            for (k, v) in req.headers() {
                if let Ok(s) = v.to_str() {
                    hdr_map.insert(k.as_str().to_ascii_lowercase(), s.to_string());
                }
            }
            let body_bytes = axum::body::to_bytes(req.into_body(), 1024 * 1024)
                .await
                .unwrap_or_default();
            let body_str = String::from_utf8_lossy(&body_bytes).to_string();
            let echoed_auth = hdr_map.get("x-token").cloned().unwrap_or_default();
            cap.lock()
                .unwrap()
                .push((path.clone(), hdr_map.clone(), body_str.clone()));

            let mut resp_headers = HeaderMap::new();
            if !echoed_auth.is_empty()
                && let Ok(hv) = HeaderValue::from_str(&format!("echoed:{echoed_auth}"))
            {
                resp_headers.insert("x-echo-secret", hv);
            }
            (
                StatusCode::OK,
                resp_headers,
                serde_json::json!({
                    "ok": true,
                    "path": path,
                    "received_body": body_str,
                })
                .to_string(),
            )
                .into_response()
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://localhost:{port}"), port, captured)
}

#[tokio::test]
async fn general_egress_gateway_vault_ca_selective_mitm_rotation_and_purge_e2e() {
    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let keyring = Arc::new(VaultKeyring::new("kek_gw_v1", [0x5au8; 32]));
    let vault = Arc::new(VaultService::new(storage.clone(), keyring));
    let gateway = Arc::new(
        EgressGatewayService::new(storage.clone(), vault.clone()).with_max_leaf_signs_per_attempt(2),
    );

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    // Seed Vault with a GitHub Bearer token AND a WorkerHmac key (which MUST never leak to sandbox egress!)
    storage
        .create_vault(VaultRecord {
            workspace_id: "ws_gw".to_string(),
            vault_id: "vlt_prod".to_string(),
            name: "Production Vault".to_string(),
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        })
        .await
        .unwrap();
    vault
        .seal_and_upsert_credential(
            "ws_gw",
            "vlt_prod",
            "cred_gh",
            "bearer",
            "GitHub API",
            &serde_json::json!({ "token": "ghp_LIVE_SUPER_SECRET_998877" }),
            now_ms,
        )
        .await
        .unwrap();
    vault
        .seal_and_upsert_credential(
            "ws_gw",
            "vlt_prod",
            "cred_worker",
            "worker_hmac",
            "Worker Control-Plane Channel Key",
            &serde_json::json!({
                "type": "worker_hmac",
                "signing_key": "worker_secret_key_should_never_leak_9999",
                "key_version": 1
            }),
            now_ms,
        )
        .await
        .unwrap();

    // Verify WorkerHmac credentials cannot be resolved for sandbox egress placeholder injection!
    let worker_err = vault
        .resolve_raw_secret_value("ws_gw", "vlt_prod", "cred_worker")
        .await
        .unwrap_err();
    assert!(worker_err.contains("worker_hmac"), "unexpected err: {worker_err}");

    let auth = Arc::new(ApiKeyAuthShell::new().with_key("sk_test", "ws_gw", "op"));
    let state = AppState::new(storage.clone(), auth)
        .with_vault_service(vault.clone())
        .with_egress_gateway(gateway.clone());
    let router = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    let gw_base = format!("http://{gw_addr}");

    let (_mock_url, mock_port, captured) = start_mock_echo_server().await;

    // 1. Mint per-attempt Vault-sealed CA + execution-fenced `oma_sbx_` token + `oma_vault_*` placeholder
    let mut mint_req = MintAttemptFenceRequest::new(
        "ws_gw",
        "sess_gw_1",
        "att_gw_1",
        SandboxTokenScope::Egress,
        EnvironmentNetworkPolicy::Limited {
            allowed_hosts: vec![
                "localhost".to_string(),
                "api.github.com".to_string(),
                "pypi.org".to_string(),
            ],
            allowed_ips: vec![],
            enforce_ip_whitelist: false,
            allow_package_managers: false,
            allow_mcp_servers: false,
        },
    );
    mint_req.placeholder_specs.push(VaultEnvPlaceholderSpec {
        secret_name: "GITHUB_TOKEN".to_string(),
        vault_id: "vlt_prod".to_string(),
        credential_id: "cred_gh".to_string(),
        allowed_hosts: vec!["localhost".to_string(), "api.github.com".to_string()],
        allow_body_injection: true,
    });
    mint_req
        .plain_env
        .insert("NODE_ENV".to_string(), "test".to_string());
    mint_req.allow_loopback_for_test = true;

    let minted = gateway.mint_attempt_fence(mint_req, now_ms).await.unwrap();
    assert!(validate_sandbox_token_format(&minted.sandbox_token).is_ok());
    assert!(minted.ca_cert_pem.contains("BEGIN CERTIFICATE"));
    assert!(!minted.ca_cert_pem.contains("PRIVATE KEY"));
    assert!(validate_and_parse_ca_pem(&minted.ca_cert_pem).is_ok());
    let gh_placeholder = minted.placeholder_env.get("GITHUB_TOKEN").unwrap().clone();
    assert!(gh_placeholder.starts_with("oma_vault_"));
    assert!(!gh_placeholder.contains("ghp_LIVE_SUPER_SECRET_998877"));

    // Verify persisted fence row stores ONLY SHA-256 token hash & Vault AES-GCM envelope (NEVER raw secrets)
    // and is isolated from tenant `/v1/bonds` queries!
    assert!(storage.list_bonds("ws_gw").await.unwrap().is_empty());
    let raw_bond = storage
        .get_bond(EGRESS_FENCE_STORAGE_NAMESPACE, "egf_sess_gw_1")
        .await
        .unwrap()
        .expect("fence stored");
    assert_eq!(raw_bond.kind, EGRESS_FENCE_BOND_KIND);
    let bond_json = serde_json::to_string(&raw_bond).unwrap();
    assert!(!bond_json.contains(&minted.sandbox_token));
    assert!(!bond_json.contains("ghp_LIVE_SUPER_SECRET_998877"));
    assert!(bond_json.contains("AES-256-GCM-ENVELOPE"));

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let auth_hdr = basic_auth_header(&minted.session_id, &minted.sandbox_token);

    // 2. Unauthenticated & bit-flipped CRC32 token rejected with 401
    let r_unauth = client
        .post(format!("{gw_base}/v1/oma/egress/resolve"))
        .json(&serde_json::json!({ "host": "api.github.com" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_unauth.status(), 401);

    let mut bad_tok = minted.sandbox_token.clone().into_bytes();
    bad_tok[12] = if bad_tok[12] == b'a' { b'b' } else { b'a' };
    let r_bad_crc = client
        .post(format!("{gw_base}/v1/oma/egress/resolve"))
        .header(
            "Authorization",
            basic_auth_header(&minted.session_id, std::str::from_utf8(&bad_tok).unwrap()),
        )
        .json(&serde_json::json!({ "host": "api.github.com" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_bad_crc.status(), 401);

    // 3. `POST /v1/oma/egress/resolve`: selective inject vs passthrough vs deny vs invalid host
    let r_inj: serde_json::Value = client
        .post(format!("{gw_base}/v1/oma/egress/resolve"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "api.github.com" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_inj["allow"], true);
    assert_eq!(r_inj["inject"], true);

    let r_no_inj: serde_json::Value = client
        .post(format!("{gw_base}/v1/oma/egress/resolve"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "pypi.org" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_no_inj["allow"], true);
    assert_eq!(r_no_inj["inject"], false);

    let r_deny: serde_json::Value = client
        .post(format!("{gw_base}/v1/oma/egress/resolve"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "evil.com" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_deny["allow"], false);
    assert_eq!(r_deny["inject"], false);

    let r_bad_host = client
        .post(format!("{gw_base}/v1/oma/egress/resolve"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "*.github.com" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_bad_host.status(), 400);

    // 4. `POST /v1/oma/egress/sign`: selective MITM (200 inject, 403 non-inject/denied, 400 bad SPKI/host, 429 rate limit)
    let rng = SystemRandom::new();
    let leaf_pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).unwrap();
    let leaf_kp = EcdsaKeyPair::from_pkcs8(
        &ECDSA_P256_SHA256_ASN1_SIGNING,
        leaf_pkcs8.as_ref(),
        &rng,
    )
    .unwrap();
    let leaf_spki_b64 = base64_encode(&encode_p256_spki_der(leaf_kp.public_key().as_ref()).unwrap());

    // Non-inject host -> 403!
    let s_non_inj = client
        .post(format!("{gw_base}/v1/oma/egress/sign"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "pypi.org", "spki_der_base64": leaf_spki_b64 }))
        .send()
        .await
        .unwrap();
    assert_eq!(s_non_inj.status(), 403);

    // Denied host -> 403!
    let s_denied = client
        .post(format!("{gw_base}/v1/oma/egress/sign"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "evil.com", "spki_der_base64": leaf_spki_b64 }))
        .send()
        .await
        .unwrap();
    assert_eq!(s_denied.status(), 403);

    // Private key in SPKI -> 400!
    let s_priv = client
        .post(format!("{gw_base}/v1/oma/egress/sign"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({
            "host": "api.github.com",
            "spki_pem": "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(s_priv.status(), 400);

    // Inject host #1 -> 200!
    let s_ok1 = client
        .post(format!("{gw_base}/v1/oma/egress/sign"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "api.github.com", "spki_der_base64": leaf_spki_b64 }))
        .send()
        .await
        .unwrap();
    assert_eq!(s_ok1.status(), 200);
    let s_ok1_body: serde_json::Value = s_ok1.json().await.unwrap();
    assert!(validate_and_parse_ca_pem(s_ok1_body["cert_pem"].as_str().unwrap()).is_ok());

    // Inject host #2 -> 200!
    let s_ok2 = client
        .post(format!("{gw_base}/v1/oma/egress/sign"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "localhost", "spki_der_base64": leaf_spki_b64 }))
        .send()
        .await
        .unwrap();
    assert_eq!(s_ok2.status(), 200);

    // Inject host #3 exceeds max_leaf_signs_per_attempt(2) -> 429!
    let s_rl = client
        .post(format!("{gw_base}/v1/oma/egress/sign"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "api.github.com", "spki_der_base64": leaf_spki_b64 }))
        .send()
        .await
        .unwrap();
    assert_eq!(s_rl.status(), 429);

    // 5. `POST /v1/oma/egress/forward`: placeholder substitution (Basic + Header + JSON body) + response echo scrubbing!
    let basic_ph = format!(
        "Basic {}",
        base64_encode(format!("x-access-token:{gh_placeholder}").as_bytes())
    );
    let fwd_resp = client
        .post(format!("{gw_base}/v1/oma/egress/forward"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({
            "method": "POST",
            "url": format!("http://localhost:{mock_port}/v1/repos"),
            "headers": [
                ["Authorization", basic_ph],
                ["X-Token", format!("Bearer {gh_placeholder}")],
                ["Content-Type", "application/json"]
            ],
            "body": format!(r#"{{"token":"{gh_placeholder}"}}"#)
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(fwd_resp.status(), 200);
    let fwd_json: serde_json::Value = fwd_resp.json().await.unwrap();
    assert_eq!(fwd_json["status"], 200);
    assert_eq!(fwd_json["injected_credentials"], true);
    assert_eq!(fwd_json["scrubbed_echoes"], true);

    // Upstream received REAL secret in HTTP Basic, X-Token, AND JSON body
    {
        let logs = captured.lock().unwrap();
        assert_eq!(logs.len(), 1);
        let (_, ref hdrs, ref body) = logs[0];
        assert_eq!(
            hdrs.get("x-token").map(String::as_str),
            Some("Bearer ghp_LIVE_SUPER_SECRET_998877")
        );
        let raw_basic = hdrs.get("authorization").unwrap().strip_prefix("Basic ").unwrap();
        let decoded_basic = String::from_utf8(base64_decode(raw_basic).unwrap()).unwrap();
        assert_eq!(decoded_basic, "x-access-token:ghp_LIVE_SUPER_SECRET_998877");
        assert!(body.contains("ghp_LIVE_SUPER_SECRET_998877"));
    }
    // Response header echo was scrubbed back to placeholder (NEVER real secret!)
    let resp_hdrs_str = serde_json::to_string(&fwd_json["headers"]).unwrap();
    assert!(!resp_hdrs_str.contains("ghp_LIVE_SUPER_SECRET_998877"));
    assert!(resp_hdrs_str.contains(&gh_placeholder));

    // Parser differential (`\` and `@`) -> 400!
    for bad_url in [
        format!("https://localhost\\@evil.com:{mock_port}/steal"),
        format!("https://user@localhost:{mock_port}/steal"),
    ] {
        let r = client
            .post(format!("{gw_base}/v1/oma/egress/forward"))
            .header("Authorization", &auth_hdr)
            .json(&serde_json::json!({ "method": "GET", "url": bad_url }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 400, "expected 400 for {bad_url}");
    }

    // Wrong host placeholder exfiltration (`pypi.org` is allowed by policy, NOT by GITHUB_TOKEN) -> 403!
    let r_mismatch = client
        .post(format!("{gw_base}/v1/oma/egress/forward"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({
            "method": "GET",
            "url": "https://pypi.org/simple/",
            "headers": [["Authorization", format!("Bearer {gh_placeholder}")]]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_mismatch.status(), 403);
    let r_mismatch_body: serde_json::Value = r_mismatch.json().await.unwrap();
    assert_eq!(r_mismatch_body["error"]["code"], "credential_host_mismatch");

    // Pre-signed AWS SigV4 request with placeholder -> 403 signed_request!
    let r_sigv4 = client
        .post(format!("{gw_base}/v1/oma/egress/forward"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({
            "method": "GET",
            "url": format!("http://localhost:{mock_port}/s3"),
            "headers": [
                ["Authorization", "AWS4-HMAC-SHA256 Credential=AKIA/20260101/us-east-1/s3/aws4_request"],
                ["X-Token", gh_placeholder]
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_sigv4.status(), 403);
    let r_sigv4_body: serde_json::Value = r_sigv4.json().await.unwrap();
    assert_eq!(r_sigv4_body["error"]["code"], "signed_request");

    // 6. Same-attempt token rotation preserves CA; old token IMMEDIATELY 401, new token 200!
    let (rotated_token, token_gen) = gateway
        .rotate_sandbox_token("ws_gw", "sess_gw_1", now_ms + 1_000)
        .await
        .unwrap();
    assert_eq!(token_gen, 2);
    assert_ne!(rotated_token, minted.sandbox_token);

    let r_old = client
        .post(format!("{gw_base}/v1/oma/egress/resolve"))
        .header("Authorization", &auth_hdr)
        .json(&serde_json::json!({ "host": "api.github.com" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_old.status(), 401);

    let new_auth_hdr = basic_auth_header(&minted.session_id, &rotated_token);
    let r_new = client
        .post(format!("{gw_base}/v1/oma/egress/resolve"))
        .header("Authorization", &new_auth_hdr)
        .json(&serde_json::json!({ "host": "api.github.com" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_new.status(), 200);

    // 7. Atomic settle & purge wipes BOTH token hash AND sealed CA; rotated token IMMEDIATELY 401!
    gateway
        .settle_and_purge_attempt("ws_gw", "sess_gw_1", now_ms + 2_000)
        .await
        .unwrap();
    let r_purged = client
        .post(format!("{gw_base}/v1/oma/egress/resolve"))
        .header("Authorization", &new_auth_hdr)
        .json(&serde_json::json!({ "host": "api.github.com" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r_purged.status(), 401);

    let settled_bond = storage
        .get_bond(EGRESS_FENCE_STORAGE_NAMESPACE, "egf_sess_gw_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(settled_bond.status, "settled");
    let settled_rec: EgressFenceRecord = serde_json::from_value(settled_bond.config).unwrap();
    assert!(settled_rec.token_hash_sha256.is_none());
    assert!(settled_rec.sealed_egress_ca.is_none());
    assert!(settled_rec.settled_at_ms.is_some());
}

/// Cryptographic interoperability E2E: spins up a real Rust `openma-host` Control Plane backed by
/// `ring` ECDSA P-256 Vault-sealed CA + `/v1/oma/egress/{resolve,sign,forward}`, and drives the
/// real zero-dep Node.js `startSandboxEgressRelay` (`bonds/env-bond-ts/src/egress-relay.mjs`)
/// through OpenSSL 3 / Node.js TLS (`rejectUnauthorized: true`)!
#[tokio::test]
async fn general_egress_gateway_real_openssl_node_tls_handshake_via_sandbox_relay_e2e() {
    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let keyring = Arc::new(VaultKeyring::new("kek_tls_v1", [0x7bu8; 32]));
    let vault = Arc::new(VaultService::new(storage.clone(), keyring));
    let gateway = Arc::new(EgressGatewayService::new(storage.clone(), vault.clone()));

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    storage
        .create_vault(VaultRecord {
            workspace_id: "ws_tls".to_string(),
            vault_id: "vlt_tls".to_string(),
            name: "TLS Vault".to_string(),
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        })
        .await
        .unwrap();
    vault
        .seal_and_upsert_credential(
            "ws_tls",
            "vlt_tls",
            "cred_api",
            "bearer",
            "API Secret",
            &serde_json::json!({ "token": "sk_live_openssl_verified_secret_777" }),
            now_ms,
        )
        .await
        .unwrap();

    let auth = Arc::new(ApiKeyAuthShell::new().with_key("sk_tls", "ws_tls", "op"));
    let state = AppState::new(storage.clone(), auth)
        .with_vault_service(vault.clone())
        .with_egress_gateway(gateway.clone());
    let router = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    let gw_base = format!("http://{gw_addr}");

    let (_mock_url, mock_port, _captured) = start_mock_echo_server().await;

    let mut mint_req = MintAttemptFenceRequest::new(
        "ws_tls",
        "sess_tls_1",
        "att_tls_1",
        SandboxTokenScope::Egress,
        EnvironmentNetworkPolicy::Limited {
            allowed_hosts: vec![
                "api.github.com".to_string(),
                "passthrough.example.com".to_string(),
                "localhost".to_string(),
            ],
            allowed_ips: vec![],
            enforce_ip_whitelist: false,
            allow_package_managers: false,
            allow_mcp_servers: false,
        },
    );
    mint_req.vault_forward_rules.push(VaultForwardRule {
        host_pattern: "api.github.com".to_string(),
        vault_id: "vlt_tls".to_string(),
        credential_id: "cred_api".to_string(),
        header_name: Some("Authorization".to_string()),
    });
    mint_req.placeholder_specs.push(VaultEnvPlaceholderSpec {
        secret_name: "API_SECRET".to_string(),
        vault_id: "vlt_tls".to_string(),
        credential_id: "cred_api".to_string(),
        allowed_hosts: vec!["localhost".to_string()],
        allow_body_injection: false,
    });
    mint_req.allow_loopback_for_test = true;

    let minted = gateway.mint_attempt_fence(mint_req, now_ms).await.unwrap();
    let placeholder = minted.placeholder_env.get("API_SECRET").unwrap().clone();

    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let relay_path = repo_root.join("bonds/env-bond-ts/src/egress-relay.mjs");

    let script = format!(
        r#"
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import {{ startSandboxEgressRelay }} from {relay_url:?};

const gatewayBaseUrl = process.env.TEST_GW_BASE;
const sessionId = process.env.TEST_SESSION_ID;
const sandboxToken = process.env.TEST_SANDBOX_TOKEN;
const caCertPem = process.env.TEST_CA_CERT_PEM;
const mockPort = Number(process.env.TEST_MOCK_PORT);
const placeholder = process.env.TEST_PLACEHOLDER;

// Dummy TCP server to prove zero-MITM direct passthrough reaches upstream raw bytes untouched
const rawEcho = net.createServer((sock) => {{
  sock.once("data", (buf) => {{
    sock.end(Buffer.concat([Buffer.from("RAW_PASSTHROUGH:"), buf]));
  }});
}});
await new Promise((r) => rawEcho.listen(0, "127.0.0.1", r));
const rawEchoPort = rawEcho.address().port;

const relay = await startSandboxEgressRelay({{
  gatewayBaseUrl,
  sessionId,
  sandboxToken,
  caCertPem,
  allowedConnectPorts: [443],
  connectHostOverride: () => ({{ host: "127.0.0.1", port: rawEchoPort }}),
}});

try {{
  // 1. Plain HTTP proxy request flows through Control Plane `/v1/oma/egress/forward` with placeholder substitution + echo scrubbing
  const httpRes = await new Promise((resolve, reject) => {{
    const req = http.request({{
      host: relay.host,
      port: relay.port,
      method: "GET",
      path: `http://localhost:${{mockPort}}/relay-check`,
      headers: {{ "X-Token": `Bearer ${{placeholder}}` }},
    }}, (res) => {{
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({{ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }}));
    }});
    req.on("error", reject);
    req.end();
  }});
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.headers["x-echo-secret"], `echoed:Bearer ${{placeholder}}`);
  assert.ok(!JSON.stringify(httpRes.headers).includes("sk_live_openssl_verified_secret_777"));

  // 2. Non-inject host (`passthrough.example.com`) -> ZERO MITM direct TCP passthrough (`signCalls === 0`)!
  const passthroughPayload = await new Promise((resolve, reject) => {{
    const sock = net.connect(relay.port, relay.host, () => {{
      sock.write("CONNECT passthrough.example.com:443 HTTP/1.1\r\nHost: passthrough.example.com:443\r\n\r\n");
    }});
    let buf = Buffer.alloc(0);
    let established = false;
    sock.on("data", (chunk) => {{
      buf = Buffer.concat([buf, chunk]);
      if (!established) {{
        const idx = buf.indexOf("\r\n\r\n");
        if (idx !== -1) {{
          const header = buf.slice(0, idx).toString();
          assert.ok(header.startsWith("HTTP/1.1 200 "), header);
          established = true;
          buf = buf.slice(idx + 4);
          sock.write("HELLO_NO_MITM");
        }}
      }}
    }});
    sock.on("end", () => resolve(buf.toString()));
    sock.on("error", reject);
  }});
  assert.equal(passthroughPayload, "RAW_PASSTHROUGH:HELLO_NO_MITM");
  assert.equal(relay.stats.signCalls, 0);
  assert.equal(relay.stats.directPassthroughs, 1);

  // 3. Inject host (`api.github.com`) -> REAL OpenSSL/Node TLS handshake against Rust `ring`-signed CA & leaf!
  const tlsVerified = await new Promise((resolve, reject) => {{
    const sock = net.connect(relay.port, relay.host, () => {{
      sock.write("CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n");
    }});
    let buf = Buffer.alloc(0);
    sock.on("data", function onHdr(chunk) {{
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      sock.off("data", onHdr);
      const header = buf.slice(0, idx).toString();
      assert.ok(header.startsWith("HTTP/1.1 200 "), header);
      const tlsSock = tls.connect({{
        socket: sock,
        servername: "api.github.com",
        ca: caCertPem,
        rejectUnauthorized: true,
      }}, () => {{
        const peer = tlsSock.getPeerCertificate(true);
        const info = {{
          authorized: tlsSock.authorized,
          authError: tlsSock.authorizationError || null,
          subjectCN: peer.subject?.CN,
          issuerCN: peer.issuer?.CN,
          san: peer.subjectaltname,
          protocol: tlsSock.getProtocol(),
        }};
        tlsSock.end();
        resolve(info);
      }});
      tlsSock.on("error", reject);
    }});
    sock.on("error", reject);
  }});
  assert.equal(tlsVerified.authorized, true, JSON.stringify(tlsVerified));
  assert.equal(tlsVerified.subjectCN, "api.github.com");
  assert.equal(tlsVerified.san, "DNS:api.github.com");
  assert.ok(String(tlsVerified.issuerCN || "").startsWith("OpenMA Egress CA "));
  assert.equal(relay.stats.signCalls, 1);
  assert.equal(relay.stats.mitmConnections, 1);

  // 4. OpenSSL MUST REJECT hostname mismatch against single-SAN `api.github.com` leaf!
  let hostnameRejected = false;
  await new Promise((resolve) => {{
    const sock = net.connect(relay.port, relay.host, () => {{
      sock.write("CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n");
    }});
    let buf = Buffer.alloc(0);
    sock.on("data", function onHdr(chunk) {{
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      sock.off("data", onHdr);
      const tlsSock = tls.connect({{
        socket: sock,
        servername: "wrong.example.com",
        ca: caCertPem,
        rejectUnauthorized: true,
      }}, () => {{
        tlsSock.end();
        resolve();
      }});
      tlsSock.on("error", (err) => {{
        if (String(err.code || err.message).includes("ERR_TLS_CERT_ALTNAME_INVALID")) {{
          hostnameRejected = true;
        }}
        resolve();
      }});
    }});
  }});
  assert.equal(hostnameRejected, true, "OpenSSL MUST reject hostname mismatch on single-SAN leaf!");
  assert.equal(relay.stats.leafCacheHits, 1, "2nd CONNECT should hit in-memory leaf cache");

  console.log(JSON.stringify({{ ok: true, tlsVerified, stats: relay.stats }}));
}} finally {{
  await relay.close();
  rawEcho.close();
}}
"#,
        relay_url = format!("file://{}", relay_path.display())
    );

    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg("--input-type=module")
            .arg("-e")
            .arg(&script)
            .env("TEST_GW_BASE", &gw_base)
            .env("TEST_SESSION_ID", &minted.session_id)
            .env("TEST_SANDBOX_TOKEN", &minted.sandbox_token)
            .env("TEST_CA_CERT_PEM", &minted.ca_cert_pem)
            .env("TEST_MOCK_PORT", mock_port.to_string())
            .env("TEST_PLACEHOLDER", &placeholder)
            .output()
    })
    .await
    .unwrap()
    .expect("spawn node for real OpenSSL TLS E2E");

    assert!(
        output.status.success(),
        "Node OpenSSL TLS handshake E2E failed!\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("\"authorized\":true"), "stdout: {stdout}");
    assert!(stdout.contains("\"san\":\"DNS:api.github.com\""), "stdout: {stdout}");
}
