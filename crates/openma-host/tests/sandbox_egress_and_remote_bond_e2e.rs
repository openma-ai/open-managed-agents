//! E2E tests for Ring 3 Host-Side Sandbox Egress Firewall & Vault Credential Forwarding
//! (`INV-SEC4`, `INV-L19`) and Remote Environment Bond Factory live capability probing,
//! layer materialization, and egress attachment propagation.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::routing::{get, post};
use axum::{Json, Router};
use openma_core::bonds::{EnvironmentBondRequest, EnvironmentBondResponse};
use openma_core::egress::{EnvironmentNetworkPolicy, VaultForwardRule};
use openma_core::env_layers::{
    EnvLayerKind, EnvLayerNode, EnvLayerStackPlan, EnvPrepBackend, EnvPrepStrategy,
};
use openma_core::pomdp::{Action, ActionEffectClass, Observation};
use openma_core::protocol::VaultRecord;
use openma_host::bond_adapters::RemoteEnvironmentBondFactory;
use openma_host::egress_proxy::{EgressProxyConfig, HostEgressProxy};
use openma_host::ports::{EnvironmentBondFactory, SandboxEgressAttachment};
use openma_host::vault::{VaultKeyring, VaultService};
use openma_storage::StoragePort;
use openma_storage::memory::InMemoryStorage;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;

/// Minimal raw HTTP/1.1 upstream echo server that returns the request line and headers as JSON.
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
                let body = serde_json::json!({
                    "request_line": req_line,
                    "headers": hdrs,
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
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

    // 2. Start Limited Egress Proxy (allow_loopback_for_test=true so `localhost` hits our mock upstream)
    let mut limited_cfg = EgressProxyConfig::new(
        "ws_sec",
        EnvironmentNetworkPolicy::Limited {
            allowed_hosts: vec!["localhost".to_string()],
            allow_mcp_servers: false,
            allow_package_managers: false,
        },
    )
    .with_vault(Arc::clone(&vault))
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

    // (a) INV-SEC4: Zero raw secrets ever enter sandbox env vars!
    let sandbox_env = proxy.sandbox_env_vars();
    assert!(sandbox_env.contains_key("HTTP_PROXY"));
    assert!(sandbox_env.contains_key("HTTPS_PROXY"));
    assert!(sandbox_env.contains_key("OPENMA_EGRESS_GATEWAY_URL"));
    assert!(sandbox_env.contains_key("OPENMA_EGRESS_TOKEN"));
    for (k, v) in &sandbox_env {
        assert!(
            !v.contains(secret_token),
            "INV-SEC4 violation: secret leaked into sandbox env {k}"
        );
    }

    // (b) Zero-MITM Host-Authenticated Forwarding (`/_openma_egress/forward`) injects Vault Bearer
    //     and cleanly overwrites any decoy Authorization header supplied by the sandbox!
    let fwd_raw = format!(
        "GET /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: {}\r\nX-OpenMA-Target-URL: http://localhost:{upstream_port}/repos/openma\r\nAuthorization: Bearer decoy_sandbox_token\r\nX-Sandbox-Tag: hello\r\nConnection: close\r\n\r\n",
        proxy.proxy_token()
    );
    let fwd_resp = send_raw_http(proxy.bind_addr(), &fwd_raw).await;
    assert!(
        fwd_resp.starts_with("HTTP/1.1 200"),
        "expected 200 OK from gateway forward, got: {fwd_resp}"
    );
    let fwd_body = fwd_resp.split("\r\n\r\n").nth(1).unwrap_or("");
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

    // (c) Wrong egress token fails closed with 401
    let bad_tok_raw = format!(
        "GET /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: wrong\r\nX-OpenMA-Target-URL: http://localhost:{upstream_port}/repos\r\nConnection: close\r\n\r\n"
    );
    let bad_tok_resp = send_raw_http(proxy.bind_addr(), &bad_tok_raw).await;
    assert!(bad_tok_resp.starts_with("HTTP/1.1 401"));
    assert!(bad_tok_resp.contains("invalid_egress_token"));

    // (d) Unlisted host is blocked with 403 Forbidden and ZERO upstream hits / secret leakage
    let hits_before_deny = upstream_hits.load(Ordering::SeqCst);
    let unlisted_raw = format!(
        "GET /_openma_egress/forward HTTP/1.1\r\nHost: 127.0.0.1\r\nX-OpenMA-Egress-Token: {}\r\nX-OpenMA-Target-URL: http://evil.example.com/steal\r\nConnection: close\r\n\r\n",
        proxy.proxy_token()
    );
    let unlisted_resp = send_raw_http(proxy.bind_addr(), &unlisted_raw).await;
    assert!(unlisted_resp.starts_with("HTTP/1.1 403"));
    assert!(unlisted_resp.contains("host_not_allowed"));
    assert!(!unlisted_resp.contains(secret_token));
    assert_eq!(upstream_hits.load(Ordering::SeqCst), hits_before_deny);

    // (e) Standard HTTP_PROXY forward to allowlisted host succeeds and injects Vault credential
    let std_proxy_raw = format!(
        "GET http://localhost:{upstream_port}/via-http-proxy HTTP/1.1\r\nHost: localhost:{upstream_port}\r\nConnection: close\r\n\r\n"
    );
    let std_proxy_resp = send_raw_http(proxy.bind_addr(), &std_proxy_raw).await;
    assert!(std_proxy_resp.starts_with("HTTP/1.1 200"));
    assert!(std_proxy_resp.contains(&format!("Bearer {secret_token}")));

    // (f) CONNECT tunnel to allowlisted host establishes 200 tunnel and relays bidirectional bytes
    {
        let mut sock = TcpStream::connect(proxy.bind_addr()).await.expect("connect");
        let connect_req = format!(
            "CONNECT localhost:{upstream_port} HTTP/1.1\r\nHost: localhost:{upstream_port}\r\n\r\n"
        );
        sock.write_all(connect_req.as_bytes()).await.unwrap();
        let mut head_buf = [0u8; 128];
        let n = sock.read(&mut head_buf).await.unwrap();
        let head_str = String::from_utf8_lossy(&head_buf[..n]);
        assert!(
            head_str.starts_with("HTTP/1.1 200 Connection Established"),
            "expected CONNECT 200, got: {head_str}"
        );
        // Send raw HTTP through the established tunnel to our echo upstream
        sock.write_all(b"GET /tunneled HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut tunnel_resp = Vec::new();
        let _ = sock.read_to_end(&mut tunnel_resp).await;
        let tunnel_text = String::from_utf8_lossy(&tunnel_resp);
        assert!(tunnel_text.contains("GET /tunneled HTTP/1.1"));
    }

    // (g) CONNECT tunnel to unlisted host is blocked with 403
    let bad_connect = send_raw_http(
        proxy.bind_addr(),
        "CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n",
    )
    .await;
    assert!(bad_connect.starts_with("HTTP/1.1 403"));
    assert!(bad_connect.contains("host_not_allowed"));

    // (h) Revoking the Vault credential causes immediate fail-closed 403 on next request!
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

    // 3. Production-mode Unrestricted proxy (`allow_loopback_for_test=false`) blocks ALL SSRF targets!
    let prod_proxy = HostEgressProxy::start(EgressProxyConfig::new(
        "ws_sec",
        EnvironmentNetworkPolicy::Unrestricted,
    ))
    .await
    .expect("start prod proxy");

    for ssrf_url in [
        "http://169.254.169.254/latest/meta-data/",
        &format!("http://127.0.0.1:{upstream_port}/steal"),
        "http://2130706433/decimal-loopback",
        "http://[::ffff:127.0.0.1]/v4-mapped",
        &format!("http://localhost:{upstream_port}/localhost-ssrf"),
    ] {
        let raw = format!("GET {ssrf_url} HTTP/1.1\r\nHost: target\r\nConnection: close\r\n\r\n");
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

    // 4. Offline proxy rejects every outbound request
    let offline_proxy = HostEgressProxy::start(EgressProxyConfig::new(
        "ws_sec",
        EnvironmentNetworkPolicy::Offline,
    ))
    .await
    .expect("start offline proxy");
    let off_resp = send_raw_http(
        offline_proxy.bind_addr(),
        "GET http://api.github.com/user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n",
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

    // 1. Live capability probing discovers E2B's sandbox_native=true, buildkit=false!
    let (native, bk) = factory.probe_capabilities().await.expect("probe /healthz");
    assert!(native);
    assert!(!bk);
    assert!(factory.sandbox_native_available());
    assert!(!factory.buildkit_available());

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

    // 3. provision_and_claim_with_egress forwards network_policy + zero-secret egress_env to sidecar!
    let mut egress_env = BTreeMap::new();
    egress_env.insert("HTTP_PROXY".to_string(), "http://127.0.0.1:41234".to_string());
    egress_env.insert("OPENMA_EGRESS_TOKEN".to_string(), "oma_egress_tok123".to_string());

    let prov = factory
        .provision_and_claim_with_egress(
            "sess_r1",
            "thr_r1",
            Some(&plan),
            Some(SandboxEgressAttachment {
                network_policy: Some(EnvironmentNetworkPolicy::Limited {
                    allowed_hosts: vec!["api.github.com".to_string()],
                    allow_mcp_servers: true,
                    allow_package_managers: false,
                }),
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
        egress_env: wire_env,
        resolved_artifact_ref,
        ..
    } = prov_op
    {
        assert!(matches!(
            network_policy,
            Some(EnvironmentNetworkPolicy::Limited { .. })
        ));
        assert_eq!(wire_env, &egress_env);
        assert_eq!(
            resolved_artifact_ref.as_deref(),
            Some("e2b-template://oma-l0_node24")
        );
    }

    srv_task.abort();
}
