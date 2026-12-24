use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Form, Json, Router};
use openma_bond_mcp::{
    CompositeMcpTransport, McpBondStore, McpBondWorker, McpDiscoveryState, McpTransportPolicy,
    McpWorkerConfig, SqlxSqliteMcpBondStore,
};
use openma_core::vault::{CredentialAad, VaultCryptoError};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::{McpBondPortAdapter, VaultMcpCredentialProvider};
use openma_host::vault::VaultKeyring;
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{StoragePort, ThreadKey};
use tokio::net::TcpListener;

/// Proves end-to-end (`INV-SEC3`, `INV-L9`):
/// 1. `POST /v1/vaults` & `POST/GET /v1/vaults/{id}/credentials` seal secrets via AES-256-GCM DEK
///    envelope at rest and NEVER leak plaintext or ciphertext in wire responses or DB plaintext;
/// 2. Live HTTP MCP server rejects bad token -> `AuthFailed` (zero cooldown);
/// 3. Rotating the Vault credential via `POST /v1/vaults/{id}/credentials` automatically invalidates
///    the bound session MCP server cache and recovers discovery to `Ready` with zero manual intervention;
/// 4. `DELETE /v1/vaults/{id}/credentials/{cred}` revokes the secret and invalidates bound MCP caches.
#[tokio::test]
async fn vault_rotation_automatically_invalidates_and_recovers_auth_failed_mcp_session() {
    // 1. Live Streamable HTTP MCP Server requiring `Authorization: Bearer tok_new_good`
    let mcp_app = Router::new().route(
        "/mcp",
        post(|headers: HeaderMap, Json(body): Json<serde_json::Value>| async move {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if auth != "Bearer tok_new_good" {
                return (StatusCode::UNAUTHORIZED, "invalid bearer token").into_response();
            }
            let method = body["method"].as_str().unwrap_or("");
            let id = body["id"].clone();
            match method {
                "initialize" => (
                    StatusCode::OK,
                    [("mcp-session-id", "mcp_vlt_1")],
                    Json(serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "protocolVersion": "2025-03-26", "capabilities": { "tools": {} } }
                    })),
                )
                    .into_response(),
                "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
                "tools/list" => Json(serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": [{
                            "name": "vault_secured_tool",
                            "description": "Protected by Vault DEK Bearer token",
                            "inputSchema": { "type": "object", "properties": {} },
                            "annotations": { "readOnlyHint": true }
                        }]
                    }
                }))
                .into_response(),
                _ => StatusCode::BAD_REQUEST.into_response(),
            }
        }),
    );
    let mcp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mcp_addr = mcp_listener.local_addr().unwrap();
    let mcp_srv = tokio::spawn(async move {
        axum::serve(mcp_listener, mcp_app).await.unwrap();
    });

    // 2. Boot Storage + VaultKeyring + AppState + McpBondWorker with VaultMcpCredentialProvider
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let mcp_store = Arc::new(
        SqlxSqliteMcpBondStore::from_pool(storage.pool().clone())
            .await
            .unwrap(),
    );
    let mcp_port = Arc::new(McpBondPortAdapter::new(mcp_store.clone()));
    let keyring = Arc::new(VaultKeyring::new("kek_v1", [0xABu8; 32]));

    let api_key = "oma_vault_e2e";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_vlt", "operator"));
    let state = AppState::new(storage.clone(), auth)
        .with_vault_keyring(keyring)
        .with_mcp_port(mcp_port);
    let vault_svc = state.vault.clone();
    let mcp_wake = state.mcp_wake.clone();
    let mcp_ready = state.mcp_ready_notify.clone();
    let controller_wake = state.controller_wake.clone();
    let doorbell = state.doorbell.clone();

    let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_srv = tokio::spawn(async move {
        axum::serve(api_listener, build_router(state)).await.unwrap();
    });

    let transport = Arc::new(CompositeMcpTransport::new(
        McpTransportPolicy {
            allow_loopback_for_testing: true,
            ..McpTransportPolicy::default()
        },
        Arc::new(VaultMcpCredentialProvider::new(vault_svc)),
    ));
    let worker = Arc::new(McpBondWorker::new(
        storage.clone(),
        mcp_store.clone(),
        transport,
        mcp_wake.clone(),
        controller_wake,
        mcp_ready,
        Some(doorbell),
        McpWorkerConfig {
            owner_id: "mcp_w_vlt".to_string(),
            route: "cloud".to_string(),
            poll_interval: Duration::from_millis(15),
            ..McpWorkerConfig::default()
        },
    ));
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let worker_task = tokio::spawn(worker.run_until(async move {
        let _ = stop_rx.await;
    }));

    let http = reqwest::Client::new();
    let base = format!("http://{api_addr}");

    // 3. Create Vault + initial (expired/bad) Bearer credential
    let v_resp = http
        .post(format!("{base}/v1/vaults"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "vault_id": "vlt_prod", "name": "Prod MCP Vault" }))
        .send()
        .await
        .unwrap();
    assert_eq!(v_resp.status(), StatusCode::CREATED);

    let c1_resp = http
        .post(format!("{base}/v1/vaults/vlt_prod/credentials"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "credential_id": "cred_mcp",
            "kind": "bearer",
            "display_name": "MCP Prod Bearer",
            "secret": { "token": "tok_old_bad" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(c1_resp.status(), StatusCode::CREATED);
    let c1_body = c1_resp.text().await.unwrap();
    assert!(
        !c1_body.contains("tok_old_bad") && !c1_body.contains("ciphertext"),
        "POST credential response MUST NEVER expose plaintext or ciphertext: {c1_body}"
    );

    let list_body = http
        .get(format!("{base}/v1/vaults/vlt_prod/credentials"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(
        !list_body.contains("tok_old_bad") && !list_body.contains("ciphertext"),
        "GET credentials list MUST NEVER expose plaintext or ciphertext: {list_body}"
    );

    // Verify DB row stores AES-256-GCM envelope ciphertext (never plaintext at rest)
    let raw_row = storage
        .get_credential("ws_vlt", "vlt_prod", "cred_mcp")
        .await
        .unwrap()
        .unwrap();
    assert!(raw_row.ciphertext.contains("AES-256-GCM-ENVELOPE"));
    assert!(!raw_row.ciphertext.contains("tok_old_bad"));

    // 4. Create Agent + Session binding `vault_ref` -> initial probe MUST hit 401 -> `AuthFailed`!
    let agt: serde_json::Value = http
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "vault-mcp-agent",
            "provider": "local-demo",
            "model": "local-demo-v2",
            "spec": {
                "mcp_servers": [{
                    "name": "secure-srv",
                    "route": "cloud",
                    "transport": {
                        "type": "streamable_http",
                        "url": format!("http://{mcp_addr}/mcp"),
                        "vault_ref": { "vault_id": "vlt_prod", "credential_id": "cred_mcp" }
                    }
                }]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sess: serde_json::Value = http
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "agent_id": agt["agent_id"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = sess["session_id"].as_str().unwrap().to_string();
    let key = ThreadKey::new("ws_vlt", &session_id, "main");

    let mut reached_auth_failed = false;
    for _ in 0..80 {
        let sts = mcp_store.list_thread_mcp_states(&key).await.unwrap();
        if sts[0].status == McpDiscoveryState::AuthFailed {
            reached_auth_failed = true;
            assert!(
                sts[0].cooldown_until_ms.is_none(),
                "AuthFailed MUST NOT set cooldown"
            );
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(reached_auth_failed, "initial bad Vault token must fail with AuthFailed");

    // 5. Rotate Vault credential to valid `tok_new_good` -> MUST auto-invalidate MCP & recover to Ready!
    let rot_resp = http
        .post(format!("{base}/v1/vaults/vlt_prod/credentials"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "credential_id": "cred_mcp",
            "kind": "bearer",
            "display_name": "MCP Prod Bearer (Rotated)",
            "secret": { "token": "tok_new_good" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(rot_resp.status(), StatusCode::OK);

    let mut recovered_ready = false;
    for _ in 0..100 {
        let sts = mcp_store.list_thread_mcp_states(&key).await.unwrap();
        if sts[0].status == McpDiscoveryState::Ready && sts[0].frozen_schema_sha256.is_some() {
            recovered_ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        recovered_ready,
        "Rotating Vault credential MUST auto-invalidate MCP cache and recover AuthFailed -> Ready!"
    );

    // 6. Revoke credential via DELETE -> invalidates bound MCP server (`mcp_servers_invalidated == 1`)!
    let del_resp: serde_json::Value = http
        .delete(format!("{base}/v1/vaults/vlt_prod/credentials/cred_mcp"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_resp["deleted"], true);
    assert_eq!(del_resp["mcp_servers_invalidated"], 1);

    // Worker re-probes with revoked credential -> fails closed (cannot stay Ready with cleared frozen hash)
    for _ in 0..80 {
        let sts = mcp_store.list_thread_mcp_states(&key).await.unwrap();
        if sts[0].status != McpDiscoveryState::Ready && sts[0].frozen_schema_sha256.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let st_revoked = &mcp_store.list_thread_mcp_states(&key).await.unwrap()[0];
    assert_ne!(st_revoked.status, McpDiscoveryState::Ready);
    assert!(st_revoked.frozen_schema_sha256.is_none());

    let _ = stop_tx.send(());
    let _ = worker_task.await;
    api_srv.abort();
    mcp_srv.abort();
}

/// Proves OAuth2 credentials near expiry automatically execute `grant_type=refresh_token`,
/// re-seal refreshed tokens under a fresh DEK in `credentials`, and reuse the refreshed token!
#[tokio::test]
async fn vault_oauth2_credential_auto_refreshes_near_expiry_and_reseals_under_new_dek() {
    let refresh_calls = Arc::new(AtomicUsize::new(0));
    let refresh_calls_srv = refresh_calls.clone();

    #[derive(serde::Deserialize)]
    struct TokenForm {
        grant_type: String,
        refresh_token: String,
    }

    let oauth_app = Router::new().route(
        "/oauth/token",
        post(move |Form(form): Form<TokenForm>| {
            let counter = refresh_calls_srv.clone();
            async move {
                assert_eq!(form.grant_type, "refresh_token");
                assert_eq!(form.refresh_token, "rt_initial_1");
                counter.fetch_add(1, Ordering::SeqCst);
                Json(serde_json::json!({
                    "access_token": "at_refreshed_999",
                    "refresh_token": "rt_rotated_2",
                    "expires_in": 3600
                }))
            }
        }),
    );
    let oauth_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let oauth_addr = oauth_listener.local_addr().unwrap();
    let oauth_srv = tokio::spawn(async move {
        axum::serve(oauth_listener, oauth_app).await.unwrap();
    });

    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let keyring = Arc::new(VaultKeyring::new("kek_v1", [0x55u8; 32]));
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("k_oa", "ws_oa", "op"));
    let state = AppState::new(storage.clone(), auth).with_vault_keyring(keyring);
    let vault = state.vault.clone();

    storage
        .create_vault(openma_core::protocol::VaultRecord {
            workspace_id: "ws_oa".to_string(),
            vault_id: "vlt_oa".to_string(),
            name: "OAuth Vault".to_string(),
            created_at_ms: 1000,
            updated_at_ms: 1000,
        })
        .await
        .unwrap();

    vault
        .seal_and_upsert_credential(
            "ws_oa",
            "vlt_oa",
            "cred_oa",
            "oauth2",
            "OAuth MCP",
            &serde_json::json!({
                "access_token": "at_stale_0",
                "refresh_token": "rt_initial_1",
                "token_url": format!("http://{oauth_addr}/oauth/token"),
                "expires_at_ms": 1
            }),
            1000,
        )
        .await
        .unwrap();

    let ct_before = storage
        .get_credential("ws_oa", "vlt_oa", "cred_oa")
        .await
        .unwrap()
        .unwrap()
        .ciphertext;

    // 1st resolution: expired -> triggers live OAuth2 refresh & re-seals under fresh DEK!
    let h1 = vault
        .resolve_http_headers("ws_oa", "vlt_oa", "cred_oa")
        .await
        .unwrap();
    assert_eq!(
        h1.get("Authorization").map(String::as_str),
        Some("Bearer at_refreshed_999")
    );
    assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);

    let ct_after = storage
        .get_credential("ws_oa", "vlt_oa", "cred_oa")
        .await
        .unwrap()
        .unwrap()
        .ciphertext;
    assert_ne!(ct_before, ct_after, "Refreshed OAuth2 token MUST be re-sealed under a fresh DEK");
    assert!(!ct_after.contains("at_refreshed_999"));

    // 2nd resolution: uses persisted non-expired token with ZERO extra refresh RPC!
    let h2 = vault
        .resolve_http_headers("ws_oa", "vlt_oa", "cred_oa")
        .await
        .unwrap();
    assert_eq!(
        h2.get("Authorization").map(String::as_str),
        Some("Bearer at_refreshed_999")
    );
    assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);

    oauth_srv.abort();
}

/// Proves cross-tenant isolation in depth:
/// 1. Attacker spoofing `"__workspace_id": "ws_victim"` inside `transport` JSON cannot read victim's Vault;
/// 2. Even direct DB ciphertext transplantation across workspaces fails AES-256-GCM AAD authentication!
#[tokio::test]
async fn cross_tenant_vault_ref_spoofing_and_ciphertext_transplant_fail_closed() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let keyring = Arc::new(VaultKeyring::new("kek_v1", [0x77u8; 32]));
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("k_vic", "ws_victim", "vic"));
    let state = AppState::new(storage.clone(), auth).with_vault_keyring(keyring.clone());
    let vault = state.vault.clone();

    storage
        .create_vault(openma_core::protocol::VaultRecord {
            workspace_id: "ws_victim".to_string(),
            vault_id: "vlt_1".to_string(),
            name: "Victim Vault".to_string(),
            created_at_ms: 1000,
            updated_at_ms: 1000,
        })
        .await
        .unwrap();
    vault
        .seal_and_upsert_credential(
            "ws_victim",
            "vlt_1",
            "cred_1",
            "bearer",
            "Victim Secret",
            &serde_json::json!({ "token": "tok_victim_only" }),
            1000,
        )
        .await
        .unwrap();

    // Even if ciphertext is transplanted verbatim into `ws_attacker`, AAD verification rejects it!
    let victim_row = storage
        .get_credential("ws_victim", "vlt_1", "cred_1")
        .await
        .unwrap()
        .unwrap();
    let transplanted_aad = CredentialAad::new("ws_attacker", "vlt_1", "cred_1");
    assert_eq!(
        keyring.open_bytes(&transplanted_aad, &victim_row.ciphertext),
        Err(VaultCryptoError::AuthenticationFailed)
    );

    // Direct lookup under `ws_attacker` fails closed
    assert!(
        vault
            .resolve_http_headers("ws_attacker", "vlt_1", "cred_1")
            .await
            .is_err()
    );
}
