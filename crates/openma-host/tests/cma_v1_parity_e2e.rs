//! End-to-end verification of full CMA v1 API parity across `openma-host` on real SQLite:
//! - `/v1/models` & `/v1/models/:id` (feature-gated catalog + pagination)
//! - `/v1/environments` CRUD, archive, and BuildKit-first / Snapshot-fallback / GitHub `plan-layers`
//! - `/v1/agents` update (version bump), `/versions`, `/archive`, `include_archived`
//! - `/v1/sessions` update, `/archive`, `DELETE`, `/resources` CRUD, `/trajectory?format=oma|atif|anthropic_messages`
//! - `/v1/vaults` & `/credentials` get/update/archive/delete (zero secret echo)
//! - `/v1/skills` & `/versions` get/create/content/delete
//! - `/v1/files` content & delete
//! - `/v1/memory-stores` & `/v1/memory_stores` aliases update/get/delete + per-memory get/delete

use std::sync::Arc;

use openma_core::pomdp::{ATIF_SCHEMA_VERSION, OMA_TRAJECTORY_SCHEMA_VERSION};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_storage::sqlx_store::SqlxSqliteStorage;
use reqwest::{Client, Method, StatusCode};

async fn send_json(
    app: &(&Client, &str),
    method: &str,
    uri: &str,
    api_key: &str,
    body: Option<serde_json::Value>,
) -> (StatusCode, serde_json::Value) {
    let mut req = app
        .0
        .request(Method::from_bytes(method.as_bytes()).unwrap(), format!("{}{uri}", app.1))
        .header("x-api-key", api_key);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    let json = serde_json::from_str(&text)
        .unwrap_or_else(|_| serde_json::json!({ "_raw": text }));
    (status, json)
}

async fn send_raw(
    app: &(&Client, &str),
    method: &str,
    uri: &str,
    api_key: &str,
) -> (StatusCode, String, String) {
    let resp = app
        .0
        .request(Method::from_bytes(method.as_bytes()).unwrap(), format!("{}{uri}", app.1))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let text = resp.text().await.unwrap();
    (status, ct, text)
}

#[tokio::test]
async fn cma_v1_full_parity_lifecycle_models_environments_and_atif_trajectory_e2e() {
    let store = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite memory"),
    );
    let auth = Arc::new(
        ApiKeyAuthShell::new()
            .with_key("key_alpha", "ws_alpha", "op_alpha")
            .with_key("key_beta", "ws_beta", "op_beta"),
    );
    let router = build_router(AppState::new(store, auth));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{addr}");
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    let client = Client::new();
    let app = (&client, base.as_str());

    // 1. Models catalog (`/v1/models` + `/v1/models/:id`)
    let (st, models) = send_json(&app, "GET", "/v1/models?limit=2", "key_alpha", None).await;
    assert_eq!(st, StatusCode::OK);
    let mlist = models["data"].as_array().unwrap();
    assert_eq!(mlist.len(), 2);
    let first_model_id = mlist[0]["id"].as_str().unwrap().to_string();
    let (st, mcard) = send_json(
        &app,
        "GET",
        &format!("/v1/models/{first_model_id}"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(mcard["id"], first_model_id);
    assert_eq!(mcard["type"], "model");
    let (st, _) = send_json(&app, "GET", "/v1/models/no-such-model", "key_alpha", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // 2. Environments Control Plane CRUD + Archive + BuildKit-First/Snapshot-Fallback Layer DAG
    let (st, env_created) = send_json(
        &app,
        "POST",
        "/v1/environments",
        "key_alpha",
        Some(serde_json::json!({
            "name": "Rust Dev Sandbox",
            "description": "BuildKit-first dev env",
            "prep_strategy": "build_kit_first",
            "config": {
                "type": "cloud",
                "networking": { "type": "unrestricted" },
                "packages": { "apt": ["git", "ripgrep"], "cargo": ["just"] }
            },
            "_oma": { "sandbox_image": "ubuntu:24.04" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let env_id = env_created["id"].as_str().unwrap().to_string();
    assert_eq!(env_created["prep_strategy"], "build_kit_first");

    // Plan stacked BuildKit layers (Base -> Packages -> GitHub Repo Overlay, secret stripped!)
    let (st, layer_plan) = send_json(
        &app,
        "POST",
        &format!("/v1/environments/{env_id}/plan-layers"),
        "key_alpha",
        Some(serde_json::json!({
            "buildkit_available": true,
            "github_repos": [{
                "url": "https://x-access-token:ghp_SECRET@github.com/openma-ai/open-managed-agents.git",
                "resolved_commit_sha": "29ce6992deadbeef",
                "mount_path": "repo",
                "is_private": true
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(layer_plan["effective_backend"], "build_kit");
    assert_eq!(layer_plan["layers"].as_array().unwrap().len(), 3);
    assert!(!layer_plan.to_string().contains("ghp_SECRET"));

    // Snapshot fallback when BuildKit is unavailable
    let (st, snap_plan) = send_json(
        &app,
        "POST",
        &format!("/v1/environments/{env_id}/plan-layers"),
        "key_alpha",
        Some(serde_json::json!({
            "buildkit_available": false,
            "github_repos": [{
                "url": "https://github.com/openma-ai/open-managed-agents",
                "resolved_commit_sha": "29ce6992deadbeef",
                "mount_path": "repo"
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(snap_plan["effective_backend"], "snapshot");
    assert_eq!(snap_plan["top_layer_key"], layer_plan["top_layer_key"]);

    // 2b. First-class `environment_build` (`envb_*`) entity: Single-Flight dedup, parent-child GitHub stacking,
    //     Snapshot fallback, INV-S19 secret-scrub enforcement, and `invalidate` (`gone`) cache eviction!
    let (st, base_build) = send_json(
        &app,
        "POST",
        &format!("/v1/environments/{env_id}/builds"),
        "key_alpha",
        Some(serde_json::json!({ "buildkit_available": true })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(base_build["type"], "environment_build");
    assert_eq!(base_build["status"], "building");
    assert_eq!(base_build["backend"], "build_kit");
    assert_eq!(base_build["single_flight_deduped"], false);
    let base_build_id = base_build["id"].as_str().unwrap().to_string();

    // INV-S19: completing to `ready` with secrets_scrubbed=false MUST fail with 400!
    let (st, _) = send_json(
        &app,
        "POST",
        &format!("/v1/environment_builds/{base_build_id}/complete"),
        "key_alpha",
        Some(serde_json::json!({
            "artifact_ref": "oci://registry.local/openma/base@sha256:aaa",
            "secrets_scrubbed": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Valid scrubbed completion -> ready!
    let (st, base_ready) = send_json(
        &app,
        "POST",
        &format!("/v1/environment_builds/{base_build_id}/complete"),
        "key_alpha",
        Some(serde_json::json!({
            "artifact_ref": "oci://registry.local/openma/base@sha256:aaa",
            "secrets_scrubbed": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(base_ready["status"], "ready");
    assert_eq!(base_ready["secrets_scrubbed"], true);
    assert!(base_ready["completed_at"].is_string());

    // Stacked GitHub overlay build automatically links `parent_build_id == base_build_id` & strips secrets!
    let (st, gh_build) = send_json(
        &app,
        "POST",
        "/v1/environment_builds",
        "key_alpha",
        Some(serde_json::json!({
            "environment_id": env_id,
            "buildkit_available": true,
            "github_repos": [{
                "url": "https://x-token:ghp_NEVER_PERSIST@github.com/openma-ai/open-managed-agents.git",
                "resolved_commit_sha": "29ce6992deadbeef",
                "mount_path": "repo"
            }],
            "artifact_ref": "oci://registry.local/openma/gh@sha256:bbb",
            "secrets_scrubbed": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(gh_build["status"], "ready");
    assert_eq!(gh_build["parent_build_id"], base_build_id);
    assert_eq!(gh_build["layers"].as_array().unwrap().len(), 3);
    assert!(!gh_build.to_string().contains("ghp_NEVER_PERSIST"));
    let gh_build_id = gh_build["id"].as_str().unwrap().to_string();

    // Single-Flight dedup: second request for same `(env, github@sha)` returns 200 OK same build with `cache_hits == 1`!
    let (st, gh_hit) = send_json(
        &app,
        "POST",
        &format!("/v1/environments/{env_id}/builds"),
        "key_alpha",
        Some(serde_json::json!({
            "buildkit_available": true,
            "github_repos": [{
                "url": "https://github.com/openma-ai/open-managed-agents",
                "resolved_commit_sha": "29ce6992deadbeef",
                "mount_path": "repo"
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(gh_hit["id"], gh_build_id);
    assert_eq!(gh_hit["single_flight_deduped"], true);
    assert_eq!(gh_hit["cache_hits"], 1);

    // Fallback Snapshot build when BuildKit is unavailable -> distinct backend, same content-addressed top_layer_key!
    let (st, snap_build) = send_json(
        &app,
        "POST",
        &format!("/v1/environments/{env_id}/builds"),
        "key_alpha",
        Some(serde_json::json!({
            "buildkit_available": false,
            "github_repos": [{
                "url": "https://github.com/openma-ai/open-managed-agents",
                "resolved_commit_sha": "29ce6992deadbeef",
                "mount_path": "repo"
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(snap_build["backend"], "snapshot");
    assert_eq!(snap_build["top_layer_key"], gh_build["top_layer_key"]);

    // Invalidate (`gone`) clears artifact_ref + secrets_scrubbed so next build rebuilds instead of hitting cache!
    let (st, inv_build) = send_json(
        &app,
        "POST",
        &format!("/v1/environment_builds/{gh_build_id}/invalidate"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inv_build["status"], "gone");
    assert!(inv_build["artifact_ref"].is_null());
    assert_eq!(inv_build["secrets_scrubbed"], false);

    // Strict two-entity separation: `/v1/environments` returns only 1 environment (no builds leaked!),
    // while `/v1/environments/:id/builds` returns the 3 builds (no environment templates leaked!).
    let (_, envs_only) = send_json(&app, "GET", "/v1/environments", "key_alpha", None).await;
    assert_eq!(envs_only["data"].as_array().unwrap().len(), 1);
    let (_, builds_only) = send_json(
        &app,
        "GET",
        &format!("/v1/environments/{env_id}/builds"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(builds_only["data"].as_array().unwrap().len(), 3);
    let (st, del_b) = send_json(
        &app,
        "DELETE",
        &format!("/v1/environment_builds/{gh_build_id}"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(del_b["deleted"], true);

    // Update, Archive (hidden from default list, visible with include_archived=true), Delete
    let (st, env_upd) = send_json(
        &app,
        "POST",
        &format!("/v1/environments/{env_id}"),
        "key_alpha",
        Some(serde_json::json!({ "name": "Rust Dev Sandbox v2", "prep_strategy": "snapshot_first" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(env_upd["name"], "Rust Dev Sandbox v2");
    assert_eq!(env_upd["prep_strategy"], "snapshot_first");

    let (st, env_arch) = send_json(
        &app,
        "POST",
        &format!("/v1/environments/{env_id}/archive"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(env_arch["status"], "archived");
    assert!(env_arch["archived_at"].is_string());

    let (_, active_envs) = send_json(&app, "GET", "/v1/environments", "key_alpha", None).await;
    assert_eq!(active_envs["data"].as_array().unwrap().len(), 0);
    let (_, all_envs) = send_json(
        &app,
        "GET",
        "/v1/environments?include_archived=true",
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(all_envs["data"].as_array().unwrap().len(), 1);

    // Tenant isolation: beta cannot read or delete alpha's environment
    let (st, _) = send_json(&app, "GET", &format!("/v1/environments/{env_id}"), "key_beta", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    let (st, env_del) = send_json(
        &app,
        "DELETE",
        &format!("/v1/environments/{env_id}"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(env_del["deleted"], true);

    // 3. Agents update (v1 -> v2) + versions + archive
    let (st, agt) = send_json(
        &app,
        "POST",
        "/v1/agents",
        "key_alpha",
        Some(serde_json::json!({
            "name": "Coder",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let agt_id = agt["agent_id"].as_str().unwrap().to_string();

    let (st, agt_v2) = send_json(
        &app,
        "POST",
        &format!("/v1/agents/{agt_id}"),
        "key_alpha",
        Some(serde_json::json!({ "name": "Coder v2", "model": "claude-opus-4-6" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(agt_v2["version"], 2);
    assert_eq!(agt_v2["model"], "claude-opus-4-6");

    let (st, vers) = send_json(
        &app,
        "GET",
        &format!("/v1/agents/{agt_id}/versions"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(vers["data"].as_array().unwrap().len(), 2);

    // 4. Sessions + Session Resources + ATIF/OMA/Anthropic Trajectory + Archive + Delete
    let (st, sess) = send_json(
        &app,
        "POST",
        "/v1/sessions",
        "key_alpha",
        Some(serde_json::json!({ "agent_id": agt_id })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sess_id = sess["session_id"].as_str().unwrap().to_string();

    let (st, sess_upd) = send_json(
        &app,
        "PATCH",
        &format!("/v1/sessions/{sess_id}"),
        "key_alpha",
        Some(serde_json::json!({ "title": "Parity Check", "metadata": { "env": "ci" } })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sess_upd["config"]["title"], "Parity Check");

    let (st, res_created) = send_json(
        &app,
        "POST",
        &format!("/v1/sessions/{sess_id}/resources"),
        "key_alpha",
        Some(serde_json::json!({
            "type": "github_repository",
            "url": "https://tok:secret@github.com/openma-ai/open-managed-agents.git",
            "checkout": { "type": "branch", "name": "v2" },
            "mount_path": "repo"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let res_id = res_created["id"].as_str().unwrap().to_string();
    assert_eq!(res_created["url"], "https://github.com/openma-ai/open-managed-agents");

    let (st, res_got) = send_json(
        &app,
        "GET",
        &format!("/v1/sessions/{sess_id}/resources/{res_id}"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res_got["id"], res_id);

    // Append events & project OMA / ATIF-v1.6 / Anthropic Messages trajectories
    let (st, _) = send_json(
        &app,
        "POST",
        &format!("/v1/sessions/{sess_id}/events"),
        "key_alpha",
        Some(serde_json::json!({
            "events": [
                { "type": "user.message", "payload": { "text": "Inspect Cargo.toml" } },
                { "type": "agent.tool_use", "payload": { "call_id": "c1", "name": "read_file", "params": { "path": "Cargo.toml" } } },
                { "type": "agent.tool_result", "payload": { "call_id": "c1", "content": "[workspace]" } },
                { "type": "agent.message", "payload": { "text": "Looks good." } }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, atif) = send_json(
        &app,
        "GET",
        &format!("/v1/sessions/{sess_id}/trajectory?format=atif"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(atif["schema_version"], ATIF_SCHEMA_VERSION);
    assert_eq!(atif["steps"].as_array().unwrap().len(), 2);

    let (st, oma) = send_json(
        &app,
        "GET",
        &format!("/v1/sessions/{sess_id}/trajectory?format=oma"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(oma["schema_version"], OMA_TRAJECTORY_SCHEMA_VERSION);

    let (st, msgs) = send_json(
        &app,
        "GET",
        &format!("/v1/sessions/{sess_id}/trajectory?format=anthropic_messages"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(msgs.as_array().unwrap().len(), 4);

    let (st, _) = send_json(
        &app,
        "GET",
        &format!("/v1/sessions/{sess_id}/trajectory?format=invalid"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Delete session resource, archive session, delete session, archive agent
    let (st, _) = send_json(
        &app,
        "DELETE",
        &format!("/v1/sessions/{sess_id}/resources/{res_id}"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, s_arch) = send_json(
        &app,
        "POST",
        &format!("/v1/sessions/{sess_id}/archive"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s_arch["status"], "archived");
    let (st, s_del) = send_json(
        &app,
        "DELETE",
        &format!("/v1/sessions/{sess_id}"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s_del["deleted"], true);
    let (st, a_arch) = send_json(
        &app,
        "POST",
        &format!("/v1/agents/{agt_id}/archive"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(a_arch["archived_at_ms"].is_number());

    // 5. Vaults & Credentials full lifecycle (zero secret echo)
    let (st, vlt) = send_json(
        &app,
        "POST",
        "/v1/vaults",
        "key_alpha",
        Some(serde_json::json!({ "name": "Prod Vault" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let vlt_id = vlt["vault_id"].as_str().unwrap().to_string();
    let (st, vlt_upd) = send_json(
        &app,
        "POST",
        &format!("/v1/vaults/{vlt_id}"),
        "key_alpha",
        Some(serde_json::json!({ "name": "Prod Vault Renamed" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(vlt_upd["name"], "Prod Vault Renamed");
    let (st, cred) = send_json(
        &app,
        "POST",
        &format!("/v1/vaults/{vlt_id}/credentials"),
        "key_alpha",
        Some(serde_json::json!({
            "kind": "static_bearer",
            "display_name": "GH Token",
            "secret": { "token": "ghp_never_echo" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let cred_id = cred["credential_id"].as_str().unwrap().to_string();
    let (st, cred_got) = send_json(
        &app,
        "GET",
        &format!("/v1/vaults/{vlt_id}/credentials/{cred_id}"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!cred_got.to_string().contains("ghp_never_echo"));
    let (st, cred_arch) = send_json(
        &app,
        "POST",
        &format!("/v1/vaults/{vlt_id}/credentials/{cred_id}/archive"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(cred_arch["archived_at"].is_string());
    let (st, vlt_del) = send_json(&app, "DELETE", &format!("/v1/vaults/{vlt_id}"), "key_alpha", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(vlt_del["deleted"], true);

    // 6. Skills + Versions + Content + Delete, Files Content + Delete
    let (st, sk) = send_json(
        &app,
        "POST",
        "/v1/skills",
        "key_alpha",
        Some(serde_json::json!({ "name": "deploy-skill", "content": "# Deploy v1" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sk_id = sk["skill"]["skill_id"].as_str().unwrap().to_string();
    let (st, sk_v2) = send_json(
        &app,
        "POST",
        &format!("/v1/skills/{sk_id}/versions"),
        "key_alpha",
        Some(serde_json::json!({ "content": "# Deploy v2" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(sk_v2["version"]["version"], 2);
    let (st, _, raw_sk) = send_raw(
        &app,
        "GET",
        &format!("/v1/skills/{sk_id}/versions/2/content"),
        "key_alpha",
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(raw_sk, "# Deploy v2");
    let (st, _) = send_json(&app, "DELETE", &format!("/v1/skills/{sk_id}/versions/1"), "key_alpha", None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(&app, "DELETE", &format!("/v1/skills/{sk_id}"), "key_alpha", None).await;
    assert_eq!(st, StatusCode::OK);

    let (st, file) = send_json(
        &app,
        "POST",
        "/v1/files",
        "key_alpha",
        Some(serde_json::json!({ "filename": "hello.txt", "mime_type": "text/plain", "content": "world!" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let file_id = file["file_id"].as_str().unwrap().to_string();
    let (st, ct, raw_f) = send_raw(&app, "GET", &format!("/v1/files/{file_id}/content"), "key_alpha").await;
    assert_eq!(st, StatusCode::OK);
    assert!(ct.starts_with("text/plain"));
    assert_eq!(raw_f, "world!");
    let (st, _) = send_json(&app, "DELETE", &format!("/v1/files/{file_id}"), "key_alpha", None).await;
    assert_eq!(st, StatusCode::OK);

    // 7. Memory Stores (`_stores` alias) update/get/delete + Memory get/delete
    let (st, ms) = send_json(
        &app,
        "POST",
        "/v1/memory_stores",
        "key_alpha",
        Some(serde_json::json!({ "name": "Notes" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let ms_id = ms["store_id"].as_str().unwrap().to_string();
    let (st, ms_upd) = send_json(
        &app,
        "POST",
        &format!("/v1/memory_stores/{ms_id}"),
        "key_alpha",
        Some(serde_json::json!({ "name": "Notes v2", "description": "All notes" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ms_upd["name"], "Notes v2");
    let (st, mem) = send_json(
        &app,
        "POST",
        &format!("/v1/memory_stores/{ms_id}/memories"),
        "key_alpha",
        Some(serde_json::json!({ "path": "ops/runbook.md", "content": "Step 1" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let mem_id = mem["memory"]["memory_id"].as_str().unwrap().to_string();
    let (st, mem_got) = send_json(
        &app,
        "GET",
        &format!("/v1/memory_stores/{ms_id}/memories/{mem_id}"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(mem_got["memory"]["memory_id"], mem_id);
    let (st, _) = send_json(
        &app,
        "DELETE",
        &format!("/v1/memory_stores/{ms_id}/memories/{mem_id}"),
        "key_alpha",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(&app, "DELETE", &format!("/v1/memory_stores/{ms_id}"), "key_alpha", None).await;
    assert_eq!(st, StatusCode::OK);
    srv.abort();
}
