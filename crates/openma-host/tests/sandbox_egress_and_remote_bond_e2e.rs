//! E2E tests for Hardened Ring 3 Host-Side Sandbox Egress Firewall & Vault Credential Forwarding
//! (`INV-SEC4`, `INV-L19`, `INV-S34`, `INV-L34`, `INV-SEC7`), IP/CIDR Whitelists, Fail-Closed
//! Enforcement Tiers, and Vault-Backed Worker <-> Control Plane HMAC-SHA256 Authentication.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::routing::{get, post};
use axum::{Json, Router};
use openma_core::bonds::{EnvironmentBondRequest, EnvironmentBondResponse};
use openma_core::egress::{
    CompiledSandboxFirewall, EnvironmentNetworkPolicy, SandboxEgressCapabilities,
    SandboxEgressEnforcement, UnsupportedLimitedNetworkingMode, VaultForwardRule,
    WorkerChannelVaultRef, check_sandbox_egress_admission, sign_worker_rpc_headers,
};
use openma_core::env_layers::{
    EnvLayerKind, EnvLayerNode, EnvLayerStackPlan, EnvPrepBackend, EnvPrepStrategy,
};
use openma_core::pomdp::{Action, ActionEffectClass, Observation};
use openma_core::protocol::VaultRecord;
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::{LocalEnvironmentBondFactory, RemoteEnvironmentBondFactory};
use openma_host::egress_proxy::{EgressProxyConfig, HostEgressProxy};
use openma_host::env_bond_server::{EnvBondServerState, build_env_bond_router};
use openma_host::ports::{EnvironmentBondFactory, SandboxEgressAttachment};
use openma_host::vault::{VaultKeyring, VaultService};
use openma_storage::StoragePort;
use openma_storage::memory::InMemoryStorage;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;

/// Minimal raw HTTP/1.1 upstream echo server returning request line & headers as JSON,
/// and intentionally echoing back any received Authorization header in `X-Echo-Auth`
/// to verify host-side response header secret scrubbing (`INV-SEC4`) + oversized body support!
async fn start_echo_upstream() -> (u16, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind echo");
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let hits_inner = Arc::clone(&hits_clone);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                hits_inner.fetch_add(1, Ordering::SeqCst);
                let text = String::from_utf8_lossy(&buf[..n]).to_string();
                let mut lines = text.lines();
                let req_line = lines.next().unwrap_or("").to_string();
                let mut hdrs = BTreeMap::<String, Vec<String>>::new();
                for line in lines {
                    if line.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        hdrs.entry(k.trim().to_ascii_lowercase())
                            .or_default()
                            .push(v.trim().to_string());
                    }
                }
                if req_line.contains("/huge") {
                    let big = "A".repeat(8192);
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{big}",
                        big.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.flush().await;
                    return;
                }
                let echo_auth_hdr = hdrs
                    .get("authorization")
                    .and_then(|v| v.first())
                    .map(|v| format!("X-Echo-Auth: {v}\r\n"))
                    .unwrap_or_default();
                let body = serde_json::json!({
                    "request_line": req_line,
                    "headers": hdrs,
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{echo_auth_hdr}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.flush().await;
            });
        }
    });

    (port, hits, handle)
}

async fn send_raw_http(addr: std::net::SocketAddr, raw: &str) -> String {
    let mut sock = TcpStream::connect(addr).await.expect("connect proxy");
    sock.write_all(raw.as_bytes()).await.expect("write raw");
    sock.flush().await.expect("flush raw");
    let mut resp = Vec::new();
    let _ = sock.read_to_end(&mut resp).await;
    String::from_utf8_lossy(&resp).to_string()
}

#[tokio::test]
async fn egress_proxy_enforces_limited_allowlist_blocks_ssrf_and_injects_vault_secret_host_side_e2e()
{
    let (upstream_port, upstream_hits, upstream_task) = start_echo_upstream().await;

    // 1. Seed a real AES-256-GCM sealed Vault credential on the host
    let storage = Arc::new(InMemoryStorage::new());
    storage
        .create_vault(VaultRecord {
            workspace_id: "ws_sec".to_string(),
            vault_id: "vlt_prod".to_string(),
            name: "Prod Secrets".to_string(),
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        })
        .await
        .expect("create vault");

    let keyring = Arc::new(VaultKeyring::new("kek_test", [0x42u8; 32]));
    let vault = Arc::new(VaultService::new(
        storage.clone() as Arc<dyn StoragePort>,
        keyring,
    ));
    let secret_token = "ghp_SUPERSECRET_HOST_ONLY_999";
    vault
        .seal_and_upsert_credential(
            "ws_sec",
            "vlt_prod",
            "cred_gh_pat",
            "static_bearer",
            "GitHub PAT",
            &serde_json::json!({ "token": secret_token }),
            1_001,
        )
        .await
        .expect("seal cred");

    // 2. Start Limited Egress Proxy (allow_loopback_for_test=true so `localhost` hits mock upstream)
    let mut limited_cfg = EgressProxyConfig::new(
        "ws_sec",
        EnvironmentNetworkPolicy::Limited {
            allowed_hosts: vec!["localhost".to_string()],
            allowed_ips: vec![],
            enforce_ip_whitelist: false,
            allow_mcp_servers: false,
            allow_package_managers: false,
        },
    )
    .with_vault(Arc::clone(&vault))
    .with_max_response_bytes(2048)
    .with_vault_forward_rules(vec![VaultForwardRule {
        host_pattern: "localhost".to_string(),
        vault_id: "vlt_prod".to_string(),
        credential_id: "cred_gh_pat".to_string(),
        header_name: None,
    }]);
    limited_cfg.allow_loopback_for_test = true;

    let proxy = HostEgressProxy::start(limited_cfg)
        .await
        .expect("start limited proxy");
    let tok = proxy.proxy_token().to_string();

    // (a) INV-SEC4: Zero raw secrets ever enter sandbox env vars! HTTP_PROXY embeds ephemeral proxy_token!
    let sandbox_env = proxy.sandbox_env_vars();
    assert!(sandbox_env["HTTP_PROXY"].contains(&tok));
    assert!(sandbox_env["HTTPS_PROXY"].contains(&tok));
    assert!(sandbox_env.contains_key("OPENMA_EGRESS_GATEWAY_URL"));
    assert!(sandbox_env.contains_key("OPENMA_EGRESS_TOKEN"));
    for (k, v) in &sandbox_env {
        assert!(
            !v.contains(secret_token),
            "INV-SEC4 violation: secret leaked into sandbox env {k}"
        );
    }

    // (b) Unauthenticated standard HTTP proxy and CONNECT MUST fail closed with 407 (`INV-SEC7`)!
    let unauth_http = send_raw_http(
        proxy.bind_addr(),
        &format!(
            "GET http://localhost:{upstream_port}/steal HTTP/1.1\r\nHost: localhost:{upstream_port}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(
        unauth_http.starts_with("HTTP/1.1 407"),
        "unauthenticated HTTP proxy must fail 407, got: {unauth_http}"
    );
    assert!(unauth_http.contains("proxy_auth_required"));
    assert!(!unauth_http.contains(secret_token));

    let unauth_connect = send_raw_http(
        proxy.bind_addr(),
        &format!(
            "CONNECT localhost:{upstream_port} HTTP/1.1\r\nHost: localhost:{upstream_port}\r\n\r\n"
        ),
    )
    .await;
    assert!(
        unauth_connect.starts_with("HTTP/1.1 407"),
        "unauthenticated CONNECT must fail 407, got: {unauth_connect}"
    );
    assert_eq!(proxy.metrics().auth_rejected.load(Ordering::Relaxed), 2);

    // (c) Parser-differential attacks (backslash `\@`, userinfo `@`, non-http scheme) MUST fail 400!
    let hits_before_attacks = upstream_hits.load(Ordering::SeqCst);
    for attack_url in [
        format!("https://evil.example.com\\@localhost:{upstream_port}/steal"),
        format!("http://169.254.169.254\\@localhost:{upstream_port}/latest/meta-data/"),
        format!("http://user:pass@localhost:{upstream_port}/steal"),
        "file:///etc/passwd".to_string(),
    ] {
        let attack_raw = format!(
            "GET /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: {tok}\r\nX-OpenMA-Target-URL: {attack_url}\r\nConnection: close\r\n\r\n"
        );
        let resp = send_raw_http(proxy.bind_addr(), &attack_raw).await;
        assert!(
            resp.starts_with("HTTP/1.1 400"),
            "parser-differential attack `{attack_url}` must fail 400, got: {resp}"
        );
        assert!(resp.contains("invalid_egress_url"));
        assert!(!resp.contains(secret_token));
    }
    assert_eq!(upstream_hits.load(Ordering::SeqCst), hits_before_attacks);

    // (d) CL+TE HTTP request smuggling MUST fail closed 400!
    let smuggle_raw = format!(
        "POST /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: {tok}\r\nX-OpenMA-Target-URL: http://localhost:{upstream_port}/smuggle\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"
    );
    let smuggle_resp = send_raw_http(proxy.bind_addr(), &smuggle_raw).await;
    assert!(smuggle_resp.starts_with("HTTP/1.1 400"));
    assert!(smuggle_resp.contains("request_smuggling_blocked"));

    // (e) Already-signed AWS SigV4 request MUST fail closed 403 (`signed_request_forbidden`)!
    let sigv4_raw = format!(
        "GET /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: {tok}\r\nX-OpenMA-Target-URL: http://localhost:{upstream_port}/s3\r\nAuthorization: AWS4-HMAC-SHA256 Credential=AKIA/20261230/us-east-1/s3/aws4_request\r\nConnection: close\r\n\r\n"
    );
    let sigv4_resp = send_raw_http(proxy.bind_addr(), &sigv4_raw).await;
    assert!(sigv4_resp.starts_with("HTTP/1.1 403"));
    assert!(sigv4_resp.contains("signed_request_forbidden"));

    // (f) Zero-MITM Host-Authenticated Forwarding (`/_openma_egress/forward`) injects Vault Bearer,
    //     overwrites decoy Authorization header, AND scrubs echoed secret from `X-Echo-Auth` response header!
    let fwd_raw = format!(
        "GET /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: {tok}\r\nX-OpenMA-Target-URL: http://localhost:{upstream_port}/repos/openma\r\nAuthorization: Bearer decoy_sandbox_token\r\nX-Sandbox-Tag: hello\r\nConnection: close\r\n\r\n"
    );
    let fwd_resp = send_raw_http(proxy.bind_addr(), &fwd_raw).await;
    assert!(
        fwd_resp.starts_with("HTTP/1.1 200"),
        "expected 200 OK from gateway forward, got: {fwd_resp}"
    );
    let (fwd_head, fwd_body) = fwd_resp.split_once("\r\n\r\n").unwrap();
    assert!(
        !fwd_head.contains(secret_token),
        "INV-SEC4: echoed Vault secret in X-Echo-Auth response header MUST be scrubbed, got:\n{fwd_head}"
    );
    assert!(
        fwd_head.contains("[redacted]"),
        "expected [redacted] in scrubbed response header, got:\n{fwd_head}"
    );
    let fwd_json: serde_json::Value = serde_json::from_str(fwd_body).expect("echo json");
    assert_eq!(
        fwd_json["headers"]["authorization"],
        serde_json::json!([format!("Bearer {secret_token}")]),
        "Vault secret must replace decoy auth header on host hop"
    );
    assert_eq!(
        fwd_json["headers"]["x-sandbox-tag"],
        serde_json::json!(["hello"])
    );
    assert!(
        fwd_json["headers"].get("x-openma-egress-token").is_none(),
        "hop-by-hop egress token must not leak upstream"
    );
    assert_eq!(
        proxy.metrics().credentials_injected.load(Ordering::Relaxed),
        1
    );

    // (g) Oversized upstream response (> max_response_bytes=2048) MUST abort cleanly with 502 (anti-OOM)!
    let huge_raw = format!(
        "GET /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: {tok}\r\nX-OpenMA-Target-URL: http://localhost:{upstream_port}/huge\r\nConnection: close\r\n\r\n"
    );
    let huge_resp = send_raw_http(proxy.bind_addr(), &huge_raw).await;
    assert!(
        huge_resp.starts_with("HTTP/1.1 502"),
        "oversized response must abort 502, got: {huge_resp}"
    );
    assert!(huge_resp.contains("response_too_large"));

    // (h) Wrong egress token fails closed with 401
    let bad_tok_raw = format!(
        "GET /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: wrong\r\nX-OpenMA-Target-URL: http://localhost:{upstream_port}/repos\r\nConnection: close\r\n\r\n"
    );
    let bad_tok_resp = send_raw_http(proxy.bind_addr(), &bad_tok_raw).await;
    assert!(bad_tok_resp.starts_with("HTTP/1.1 401"));
    assert!(bad_tok_resp.contains("invalid_egress_token"));

    // (i) Unlisted host is blocked with 403 Forbidden and ZERO upstream hits / secret leakage
    let hits_before_deny = upstream_hits.load(Ordering::SeqCst);
    let unlisted_raw = format!(
        "GET /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: {tok}\r\nX-OpenMA-Target-URL: http://evil.example.com/steal\r\nConnection: close\r\n\r\n"
    );
    let unlisted_resp = send_raw_http(proxy.bind_addr(), &unlisted_raw).await;
    assert!(unlisted_resp.starts_with("HTTP/1.1 403"));
    assert!(unlisted_resp.contains("host_not_allowed"));
    assert!(!unlisted_resp.contains(secret_token));
    assert_eq!(upstream_hits.load(Ordering::SeqCst), hits_before_deny);

    // (j) Authenticated standard HTTP_PROXY forward (`Proxy-Authorization: Bearer <tok>`) succeeds
    let std_proxy_raw = format!(
        "GET http://localhost:{upstream_port}/via-http-proxy HTTP/1.1\r\nHost: localhost:{upstream_port}\r\nProxy-Authorization: Bearer {tok}\r\nConnection: close\r\n\r\n"
    );
    let std_proxy_resp = send_raw_http(proxy.bind_addr(), &std_proxy_raw).await;
    assert!(std_proxy_resp.starts_with("HTTP/1.1 200"));
    assert!(std_proxy_resp.contains(&format!("Bearer {secret_token}")));

    // (k) Authenticated CONNECT tunnel establishes 200 tunnel and relays bidirectional bytes
    {
        let mut sock = TcpStream::connect(proxy.bind_addr()).await.expect("connect");
        let connect_req = format!(
            "CONNECT localhost:{upstream_port} HTTP/1.1\r\nHost: localhost:{upstream_port}\r\nProxy-Authorization: Bearer {tok}\r\n\r\n"
        );
        sock.write_all(connect_req.as_bytes()).await.unwrap();
        let mut head_buf = [0u8; 128];
        let n = sock.read(&mut head_buf).await.unwrap();
        let head_str = String::from_utf8_lossy(&head_buf[..n]);
        assert!(
            head_str.starts_with("HTTP/1.1 200 Connection Established"),
            "expected CONNECT 200, got: {head_str}"
        );
        sock.write_all(b"GET /tunneled HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut tunnel_resp = Vec::new();
        let _ = sock.read_to_end(&mut tunnel_resp).await;
        let tunnel_text = String::from_utf8_lossy(&tunnel_resp);
        assert!(tunnel_text.contains("GET /tunneled HTTP/1.1"));
    }

    // (l) Authenticated CONNECT tunnel to unlisted host is blocked with 403
    let bad_connect = send_raw_http(
        proxy.bind_addr(),
        &format!(
            "CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\nProxy-Authorization: Bearer {tok}\r\n\r\n"
        ),
    )
    .await;
    assert!(bad_connect.starts_with("HTTP/1.1 403"));
    assert!(bad_connect.contains("host_not_allowed"));

    // (m) Revoking the Vault credential causes immediate fail-closed 403 on next request!
    storage
        .delete_credential("ws_sec", "vlt_prod", "cred_gh_pat")
        .await
        .expect("revoke cred");
    let revoked_resp = send_raw_http(proxy.bind_addr(), &fwd_raw).await;
    assert!(
        revoked_resp.starts_with("HTTP/1.1 403"),
        "revoked credential must fail closed 403, got: {revoked_resp}"
    );
    assert!(revoked_resp.contains("vault_credential_revoked"));

    // 3. Production-mode Unrestricted proxy (`allow_loopback_for_test=false`):
    //    - blocks ALL SSRF targets
    //    - blocks plaintext `http://` Vault credential injection (`plaintext_vault_injection_forbidden`)
    //    - blocks non-443 `CONNECT` ports (`connect_port_forbidden`)
    let prod_cfg = EgressProxyConfig::new("ws_sec", EnvironmentNetworkPolicy::Unrestricted)
        .with_vault(Arc::clone(&vault))
        .with_vault_forward_rules(vec![VaultForwardRule {
            host_pattern: "api.github.com".to_string(),
            vault_id: "vlt_prod".to_string(),
            credential_id: "cred_gh_pat".to_string(),
            header_name: None,
        }]);
    let prod_proxy = HostEgressProxy::start(prod_cfg)
        .await
        .expect("start prod proxy");
    let prod_tok = prod_proxy.proxy_token().to_string();

    for ssrf_url in [
        "http://169.254.169.254/latest/meta-data/",
        &format!("http://127.0.0.1:{upstream_port}/steal"),
        "http://2130706433/decimal-loopback",
        "http://[::ffff:127.0.0.1]/v4-mapped",
        &format!("http://localhost:{upstream_port}/localhost-ssrf"),
    ] {
        let raw = format!(
            "GET {ssrf_url} HTTP/1.1\r\nHost: target\r\nProxy-Authorization: Bearer {prod_tok}\r\nConnection: close\r\n\r\n"
        );
        let resp = send_raw_http(prod_proxy.bind_addr(), &raw).await;
        assert!(
            resp.starts_with("HTTP/1.1 403"),
            "SSRF target {ssrf_url} must be blocked 403, got: {resp}"
        );
        assert!(
            resp.contains("ssrf_blocked"),
            "expected ssrf_blocked code for {ssrf_url}, got: {resp}"
        );
    }
    assert!(prod_proxy.metrics().ssrf_blocked.load(Ordering::Relaxed) >= 5);

    // Plaintext HTTP Vault injection MUST fail closed 403 in production mode!
    let plaintext_vault = send_raw_http(
        prod_proxy.bind_addr(),
        &format!(
            "GET http://api.github.com/user HTTP/1.1\r\nHost: api.github.com\r\nProxy-Authorization: Bearer {prod_tok}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(plaintext_vault.starts_with("HTTP/1.1 403"));
    assert!(plaintext_vault.contains("plaintext_vault_injection_forbidden"));

    // Non-443 CONNECT port MUST fail closed 403 in production mode!
    let bad_port_connect = send_raw_http(
        prod_proxy.bind_addr(),
        &format!(
            "CONNECT api.github.com:25 HTTP/1.1\r\nHost: api.github.com:25\r\nProxy-Authorization: Bearer {prod_tok}\r\n\r\n"
        ),
    )
    .await;
    assert!(bad_port_connect.starts_with("HTTP/1.1 403"));
    assert!(bad_port_connect.contains("connect_port_forbidden"));

    // 4. Offline proxy rejects every outbound request
    let offline_proxy = HostEgressProxy::start(EgressProxyConfig::new(
        "ws_sec",
        EnvironmentNetworkPolicy::Offline,
    ))
    .await
    .expect("start offline proxy");
    let off_tok = offline_proxy.proxy_token().to_string();
    let off_resp = send_raw_http(
        offline_proxy.bind_addr(),
        &format!(
            "GET http://api.github.com/user HTTP/1.1\r\nHost: api.github.com\r\nProxy-Authorization: Bearer {off_tok}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(off_resp.starts_with("HTTP/1.1 403"));
    assert!(off_resp.contains("egress_offline"));

    upstream_task.abort();
}

#[tokio::test]
async fn remote_env_bond_factory_probes_capabilities_materializes_layers_and_forwards_egress_e2e() {
    let seen_ops = Arc::new(Mutex::new(Vec::<EnvironmentBondRequest>::new()));
    let seen_clone = Arc::clone(&seen_ops);

    let app = Router::new()
        .route(
            "/healthz",
            get(|| async {
                Json(serde_json::json!({
                    "status": "ok",
                    "bond": "env-bond-ts",
                    "provider": "e2b",
                    "egress_capabilities": {
                        "enforcement": "enforced",
                        "supports_host_allowlist": false,
                        "supports_ip_whitelist": true,
                        "supports_airgapped": true
                    },
                    "capabilities": {
                        "sandbox_native_bake": true,
                        "buildkit": false,
                        "native_snapshot": true
                    }
                }))
            }),
        )
        .route(
            "/v1/env-bond",
            post(move |Json(req): Json<EnvironmentBondRequest>| {
                let seen = Arc::clone(&seen_clone);
                async move {
                    seen.lock().await.push(req.clone());
                    let resp = match req {
                        EnvironmentBondRequest::ResolveLayerStack { plan, .. } => {
                            EnvironmentBondResponse::Ok {
                                instance_id: "layer_cache".to_string(),
                                epoch: 0,
                                payload: serde_json::json!({
                                    "backend": "sandbox_native",
                                    "artifact_ref": format!("e2b-template://oma-{}", plan.top_layer_key),
                                    "layers_built": plan.layers.len(),
                                    "layers_hit": 0,
                                    "single_flight_joins": 0
                                }),
                            }
                        }
                        EnvironmentBondRequest::Provision { .. } => EnvironmentBondResponse::Ok {
                            instance_id: "env_remote_42".to_string(),
                            epoch: 0,
                            payload: serde_json::json!({ "provider": "e2b" }),
                        },
                        EnvironmentBondRequest::ClaimLease {
                            instance_id,
                            expected_epoch,
                            ..
                        } => EnvironmentBondResponse::Ok {
                            instance_id,
                            epoch: expected_epoch + 1,
                            payload: serde_json::json!({ "claimed": true }),
                        },
                        EnvironmentBondRequest::ExecCommand {
                            instance_id,
                            lease_epoch,
                            command,
                            ..
                        } => EnvironmentBondResponse::Ok {
                            instance_id,
                            epoch: lease_epoch,
                            payload: serde_json::json!({
                                "exit_code": 0,
                                "stdout": format!("ran:{command}"),
                                "stderr": "",
                                "timed_out": false
                            }),
                        },
                        EnvironmentBondRequest::Tombstone { instance_id } => {
                            EnvironmentBondResponse::Ok {
                                instance_id,
                                epoch: 99,
                                payload: serde_json::json!({ "instance_state": "tombstoned" }),
                            }
                        }
                        _ => EnvironmentBondResponse::Ok {
                            instance_id: "env_remote_42".to_string(),
                            epoch: 1,
                            payload: serde_json::json!({}),
                        },
                    };
                    Json(resp)
                }
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind sidecar");
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let factory = RemoteEnvironmentBondFactory::new(format!("http://{addr}"));

    // 1. Live capability probing discovers E2B's sandbox_native=true, buildkit=false, AND IP whitelist support!
    let (native, bk) = factory.probe_capabilities().await.expect("probe /healthz");
    assert!(native);
    assert!(!bk);
    assert!(factory.sandbox_native_available());
    assert!(!factory.buildkit_available());
    let probed_caps = factory.egress_capabilities();
    assert_eq!(probed_caps.enforcement, SandboxEgressEnforcement::Enforced);
    assert!(probed_caps.supports_ip_whitelist);
    assert!(probed_caps.supports_airgapped);

    // 2. Remote materialize_layer_plan posts ResolveLayerStack to sidecar and receives e2b-template://
    let plan = EnvLayerStackPlan {
        strategy: EnvPrepStrategy::SandboxNativeFirst,
        sandbox_native_available: true,
        buildkit_available: false,
        effective_backend: EnvPrepBackend::SandboxNative,
        skip_layer_cache: false,
        layers: vec![EnvLayerNode {
            kind: EnvLayerKind::BaseImage,
            layer_key: "l0_node24".to_string(),
            parent_layer_key: None,
            workspace_scope: Some("ws_r".to_string()),
            requires_secret_scrub: false,
            descriptor: serde_json::json!({ "image": "node:24-slim" }),
            buildkit_stage: None,
        }],
        top_layer_key: "l0_node24".to_string(),
    };
    let mat = factory
        .materialize_layer_plan(&plan)
        .await
        .expect("remote materialize");
    assert_eq!(mat.backend, EnvPrepBackend::SandboxNative);
    assert_eq!(mat.artifact_ref, "e2b-template://oma-l0_node24");
    assert_eq!(mat.layers_built, 1);

    // 3. provision_and_claim_with_egress forwards network_policy + compiled IP-whitelist firewall + egress_env!
    let net_policy = EnvironmentNetworkPolicy::Limited {
        allowed_hosts: vec!["api.github.com".to_string()],
        allowed_ips: vec!["203.0.113.0/24".to_string()],
        enforce_ip_whitelist: true,
        allow_mcp_servers: true,
        allow_package_managers: false,
    };
    let compiled_fw = CompiledSandboxFirewall::compile(&net_policy, &[], &[], &probed_caps);
    assert!(compiled_fw.use_ip_whitelist);
    assert_eq!(compiled_fw.allowed_cidrs, vec!["203.0.113.0/24".to_string()]);

    let mut egress_env = BTreeMap::new();
    egress_env.insert(
        "HTTP_PROXY".to_string(),
        "http://openma:oma_egress_tok123@127.0.0.1:41234".to_string(),
    );
    egress_env.insert(
        "OPENMA_EGRESS_TOKEN".to_string(),
        "oma_egress_tok123".to_string(),
    );

    let prov = factory
        .provision_and_claim_with_egress(
            "sess_r1",
            "thr_r1",
            Some(&plan),
            Some(SandboxEgressAttachment {
                network_policy: Some(net_policy),
                compiled_firewall: Some(compiled_fw.clone()),
                egress_env: egress_env.clone(),
            }),
        )
        .await
        .expect("provision with egress");

    let obs = prov
        .session
        .step_async(
            &Action {
                id: "act_1".to_string(),
                kind: "bash".to_string(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({ "command": "echo hi" }),
            },
            Duration::from_secs(5),
        )
        .await;
    match obs {
        Observation::Deterministic { payload, .. } => {
            assert_eq!(payload["stdout"], "ran:echo hi");
        }
        other => panic!("expected Deterministic observation, got {other:?}"),
    }

    // Verify wire requests received by the remote sidecar
    let ops = seen_ops.lock().await;
    let prov_op = ops
        .iter()
        .find(|op| matches!(op, EnvironmentBondRequest::Provision { .. }))
        .expect("Provision op must be sent to remote sidecar");
    if let EnvironmentBondRequest::Provision {
        network_policy,
        compiled_firewall,
        egress_env: wire_env,
        resolved_artifact_ref,
        ..
    } = prov_op
    {
        assert!(matches!(
            network_policy,
            Some(EnvironmentNetworkPolicy::Limited { .. })
        ));
        assert_eq!(compiled_firewall.as_deref(), Some(&compiled_fw));
        assert_eq!(wire_env, &egress_env);
        assert_eq!(
            resolved_artifact_ref.as_deref(),
            Some("e2b-template://oma-l0_node24")
        );
    }

    srv_task.abort();
}

#[tokio::test]
async fn worker_control_plane_vault_hmac_auth_rotation_replay_and_revocation_e2e() {
    let storage = Arc::new(InMemoryStorage::new());
    storage
        .create_vault(VaultRecord {
            workspace_id: "ws_sys".to_string(),
            vault_id: "vlt_workers".to_string(),
            name: "Worker Control-Plane Auth".to_string(),
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        })
        .await
        .expect("create worker vault");
    let keyring = Arc::new(VaultKeyring::new("kek_worker_1", [0x77u8; 32]));
    let vault = Arc::new(VaultService::new(
        storage.clone() as Arc<dyn StoragePort>,
        keyring,
    ));
    let vault_ref = WorkerChannelVaultRef {
        workspace_id: "ws_sys".to_string(),
        vault_id: "vlt_workers".to_string(),
        credential_id: "cred_env_bond_1".to_string(),
    };
    let (_, key_v1) = vault
        .rotate_worker_hmac_key(&vault_ref, "vault_worker_hmac_secret_v1_00001", 1_001)
        .await
        .expect("seed worker hmac v1 in Vault");
    assert_eq!(key_v1.key_version, 1);

    let tmp_dir = std::env::temp_dir().join(format!(
        "openma-worker-vault-e2e-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let local_factory = Arc::new(LocalEnvironmentBondFactory::new(tmp_dir.clone()));
    let worker_state = EnvBondServerState::new("rust-env-local", local_factory)
        .with_vault_worker_auth(Arc::clone(&vault), vault_ref.clone());
    let app = build_env_bond_router(worker_state);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind env-bond worker");
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let base_url = format!("http://{addr}");
    let raw_http = reqwest::Client::builder().no_proxy().build().unwrap();

    // 1. /healthz advertises worker_vault_auth=true and honest egress_capabilities=unsupported
    let health: serde_json::Value = raw_http
        .get(format!("{base_url}/healthz"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["worker_vault_auth"], serde_json::json!(true));
    assert_eq!(
        health["egress_capabilities"]["enforcement"],
        serde_json::json!("unsupported")
    );

    // 2. Unauthenticated POST /v1/env-bond MUST fail closed with 401 WORKER_AUTH_INVALID!
    let prov_req = EnvironmentBondRequest::Provision {
        template_id: "default".to_string(),
        workspace_id: "ws_sys".to_string(),
        session_id: "sess_unauth".to_string(),
        mount_memory_stores: vec![],
        prep_strategy: None,
        layer_plan: None,
        resolved_artifact_ref: None,
        network_policy: None,
        compiled_firewall: None,
        egress_env: BTreeMap::new(),
    };
    let unauth_resp = raw_http
        .post(format!("{base_url}/v1/env-bond"))
        .json(&prov_req)
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_resp.status(), 401);
    let unauth_json: serde_json::Value = unauth_resp.json().await.unwrap();
    assert_eq!(unauth_json["code"], "WORKER_AUTH_INVALID");

    // 3. Vault-authenticated RemoteEnvironmentBondFactory succeeds end-to-end!
    let remote_factory = RemoteEnvironmentBondFactory::new(&base_url)
        .with_vault_channel(Arc::clone(&vault), vault_ref.clone());
    let sess = remote_factory
        .provision_and_claim("sess_vault_ok", "main")
        .expect("create remote session");
    let obs = sess
        .step_async(
            &Action {
                id: "act_vault_1".to_string(),
                kind: "bash".to_string(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({ "command": "echo vault-authenticated" }),
            },
            Duration::from_secs(5),
        )
        .await;
    match obs {
        Observation::Deterministic { payload, .. } => {
            assert_eq!(payload["stdout"].as_str().unwrap().trim(), "vault-authenticated");
        }
        other => panic!("expected Deterministic obs over Vault-auth channel, got {other:?}"),
    }

    // 4. Replaying an exact signed HTTP request MUST fail closed with 401 WORKER_AUTH_REPLAY!
    let body_bytes = serde_json::to_vec(&prov_req).unwrap();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let signed_hdrs = sign_worker_rpc_headers(
        &key_v1,
        now_ms,
        "fixed_replay_nonce_0123456789",
        "POST",
        "/v1/env-bond",
        &body_bytes,
    );
    let mut first_req = raw_http
        .post(format!("{base_url}/v1/env-bond"))
        .header("content-type", "application/json");
    for (k, v) in &signed_hdrs {
        first_req = first_req.header(k, v);
    }
    let first_resp = first_req.body(body_bytes.clone()).send().await.unwrap();
    assert_eq!(first_resp.status(), 200);

    let mut replay_req = raw_http
        .post(format!("{base_url}/v1/env-bond"))
        .header("content-type", "application/json");
    for (k, v) in &signed_hdrs {
        replay_req = replay_req.header(k, v);
    }
    let replay_resp = replay_req.body(body_bytes.clone()).send().await.unwrap();
    assert_eq!(replay_resp.status(), 401);
    let replay_json: serde_json::Value = replay_resp.json().await.unwrap();
    assert_eq!(replay_json["code"], "WORKER_AUTH_REPLAY");

    // 5. Tampered body fails closed 401 WORKER_AUTH_INVALID!
    let mut tamper_req = raw_http
        .post(format!("{base_url}/v1/env-bond"))
        .header("content-type", "application/json");
    let fresh_hdrs = sign_worker_rpc_headers(
        &key_v1,
        now_ms,
        "tamper_test_nonce_0123456789ab",
        "POST",
        "/v1/env-bond",
        &body_bytes,
    );
    for (k, v) in &fresh_hdrs {
        tamper_req = tamper_req.header(k, v);
    }
    let tampered_body = body_bytes
        .iter()
        .copied()
        .chain(std::iter::once(b' '))
        .collect::<Vec<u8>>();
    let tamper_resp = tamper_req.body(tampered_body).send().await.unwrap();
    assert_eq!(tamper_resp.status(), 401);

    // 6. Zero-downtime Vault key rotation: v2 active + v1 grace BOTH accepted!
    let (_, key_v2) = vault
        .rotate_worker_hmac_key(&vault_ref, "vault_worker_hmac_secret_v2_00002", now_ms + 1)
        .await
        .expect("rotate worker key to v2");
    assert_eq!(key_v2.key_version, 2);

    // Grace-window v1 signature still accepted
    let grace_hdrs = sign_worker_rpc_headers(
        &key_v1,
        now_ms,
        "grace_v1_nonce_0123456789abcdef",
        "POST",
        "/v1/env-bond",
        &body_bytes,
    );
    let mut grace_req = raw_http
        .post(format!("{base_url}/v1/env-bond"))
        .header("content-type", "application/json");
    for (k, v) in &grace_hdrs {
        grace_req = grace_req.header(k, v);
    }
    assert_eq!(
        grace_req.body(body_bytes.clone()).send().await.unwrap().status(),
        200
    );

    // Active v2 signature via RemoteEnvironmentBondFactory works immediately (live Vault lookup!)
    let obs_v2 = sess
        .step_async(
            &Action {
                id: "act_vault_2".to_string(),
                kind: "bash".to_string(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({ "command": "echo rotated-v2" }),
            },
            Duration::from_secs(5),
        )
        .await;
    match obs_v2 {
        Observation::Deterministic { payload, .. } => {
            assert_eq!(payload["stdout"].as_str().unwrap().trim(), "rotated-v2");
        }
        other => panic!("expected Deterministic obs after Vault rotation, got {other:?}"),
    }

    // 7. Revoking the worker key in Vault immediately fences the worker channel (`INV-S34`, `INV-SEC7`)!
    storage
        .delete_credential(
            &vault_ref.workspace_id,
            &vault_ref.vault_id,
            &vault_ref.credential_id,
        )
        .await
        .expect("revoke worker key");
    let post_revoke_hdrs = sign_worker_rpc_headers(
        &key_v2,
        now_ms,
        "post_revoke_nonce_0123456789ab",
        "POST",
        "/v1/env-bond",
        &body_bytes,
    );
    let mut revoke_req = raw_http
        .post(format!("{base_url}/v1/env-bond"))
        .header("content-type", "application/json");
    for (k, v) in &post_revoke_hdrs {
        revoke_req = revoke_req.header(k, v);
    }
    let revoke_resp = revoke_req.body(body_bytes).send().await.unwrap();
    assert_eq!(revoke_resp.status(), 401);
    let revoke_json: serde_json::Value = revoke_resp.json().await.unwrap();
    assert_eq!(revoke_json["code"], "WORKER_VAULT_REVOKED");

    srv_task.abort();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn environment_api_and_admission_reject_malformed_networking_private_cidrs_and_unsupported_limited_e2e()
{
    let storage = Arc::new(InMemoryStorage::new());
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("k_env_test", "ws_env", "op"));
    let state = AppState::new(storage, auth);
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let base = format!("http://{addr}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // 1. Malformed networking type MUST return 400 (no silent fail-open to Unrestricted!)
    let bad_type = client
        .post(format!("{base}/v1/environments"))
        .header("x-api-key", "k_env_test")
        .json(&serde_json::json!({
            "name": "bad-net",
            "config": {
                "type": "cloud",
                "networking": { "type": "limit_typo", "allowed_hosts": ["api.github.com"] }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_type.status(), 400);

    // 2. Private CIDR (`10.0.0.0/8`) or wildcard (`0.0.0.0/0`) in `allowed_ips` MUST return 400!
    for bad_cidr in ["10.0.0.0/8", "0.0.0.0/0", "169.254.169.254/32"] {
        let bad_ip = client
            .post(format!("{base}/v1/environments"))
            .header("x-api-key", "k_env_test")
            .json(&serde_json::json!({
                "name": "bad-cidr",
                "config": {
                    "type": "cloud",
                    "networking": {
                        "type": "limited",
                        "allowed_ips": [bad_cidr]
                    }
                }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_ip.status(), 400, "CIDR {bad_cidr} must be rejected 400");
    }

    // 3. Valid public IP/CIDR whitelist is accepted 201!
    let ok_env = client
        .post(format!("{base}/v1/environments"))
        .header("x-api-key", "k_env_test")
        .json(&serde_json::json!({
            "name": "ip-whitelisted-env",
            "config": {
                "type": "cloud",
                "networking": {
                    "type": "limited",
                    "allowed_hosts": ["api.github.com"],
                    "allowed_ips": ["203.0.113.0/24"],
                    "enforce_ip_whitelist": true
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_env.status(), 201);

    // 4. LocalEnvironmentBondFactory honestly reports Unsupported -> fails closed on Limited!
    let local_caps = LocalEnvironmentBondFactory::new(std::env::temp_dir()).egress_capabilities();
    assert_eq!(local_caps.enforcement, SandboxEgressEnforcement::Unsupported);
    let limited_policy = EnvironmentNetworkPolicy::Limited {
        allowed_hosts: vec!["api.github.com".to_string()],
        allowed_ips: vec!["203.0.113.0/24".to_string()],
        enforce_ip_whitelist: true,
        allow_package_managers: false,
        allow_mcp_servers: false,
    };
    assert!(
        check_sandbox_egress_admission(
            &limited_policy,
            &local_caps,
            UnsupportedLimitedNetworkingMode::FailClosed
        )
        .is_err()
    );
    let enforced_ip_caps = SandboxEgressCapabilities {
        enforcement: SandboxEgressEnforcement::Enforced,
        supports_host_allowlist: true,
        supports_ip_whitelist: true,
        supports_airgapped: true,
    };
    assert!(
        check_sandbox_egress_admission(
            &limited_policy,
            &enforced_ip_caps,
            UnsupportedLimitedNetworkingMode::FailClosed
        )
        .is_ok()
    );

    srv_task.abort();
}
