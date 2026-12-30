#![cfg(feature = "bond-env-local")]
//! Wave 2 End-to-End Closed-Loop Verification:
//! - Real `git init` repository + `POST /v1/environments` (`build_kit_first` -> Snapshot `.tar` fallback)
//! - Two sessions bound to `environment_id` + `resources: [{ type: "github_repository", ... }]`
//! - `EpisodeController` automatically resolves & Single-Flight deduplicates the first-class
//!   `environment_build` (`envb_*`), materializes the stacked layers (`L0 -> L1 -> L2(git)`),
//!   boots the sandbox, and lets the Agent's `read_file` tool read the real checked-out git file!
//! - Also verifies eager `POST /v1/environment_builds/:id/materialize` and live cache eviction
//!   on `POST /v1/environment_builds/:id/invalidate`.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use openma_bond_env_local::{
    BuildKitAndSnapshotExecutor, BuildKitCliConfig, BuildKitImageStore, BuildKitMode,
    LocalLayerCache,
};
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{Action, ActionEffectClass, Belief, Proposal};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::LocalEnvironmentBondFactory;
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::model_port::{ModelPort, ModelTurnOutput};
use openma_storage::memory::InMemoryStorage;

/// Scripted model that invokes `read_file("repo/src/hello.txt")` on step 0, then echoes its
/// contents back in `Terminate` on step 1 to prove the real GitHub overlay materialized in-sandbox!
struct ReadRepoFileModelPort;

#[async_trait]
impl ModelPort for ReadRepoFileModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let events = belief
            .projected_context
            .get("events")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if let Some(tool_res) = events
            .iter()
            .rev()
            .find(|e| e.get("type").and_then(|t| t.as_str()) == Some("agent.tool_result"))
        {
            let content = tool_res
                .get("payload")
                .and_then(|p| p.get("observation"))
                .and_then(|o| o.get("Deterministic"))
                .and_then(|d| d.get("payload"))
                .and_then(|p| p.get("content"))
                .and_then(|v| v.as_str())
                .unwrap_or("(missing)");
            return Ok(ModelTurnOutput {
                proposal: Proposal::Terminate {
                    output: serde_json::json!({ "text": format!("READ_OK:{content}") }),
                },
                input_tokens: 20,
                output_tokens: 10,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            });
        }
        Ok(ModelTurnOutput {
            proposal: Proposal::InvokeAction(Action {
                id: format!("act_read_repo_{step_index}"),
                kind: "read_file".to_string(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({ "path": "repo/src/hello.txt" }),
            }),
            input_tokens: 20,
            output_tokens: 10,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

#[tokio::test]
async fn session_autobuilds_single_flight_environment_build_and_reads_real_git_overlay_e2e() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("openma-v2-autobuild-e2e-{stamp}"));
    let repo_src = root.join("origin_repo");
    let workdir = root.join("workdirs");
    let cache_dir = workdir.join(".openma_layer_cache");
    std::fs::create_dir_all(repo_src.join("src")).unwrap();
    std::fs::write(repo_src.join("src/hello.txt"), "AUTOBUILD_GIT_LAYER_42").unwrap();

    // Real local git repo commit (clearing inherited GIT_* hook vars)
    let run_git = |args: &[&str]| {
        let st = std::process::Command::new("git")
            .current_dir(&repo_src)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_COMMON_DIR")
            .env_remove("GIT_OBJECT_DIRECTORY")
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .args(args)
            .env("GIT_AUTHOR_NAME", "OpenMA E2E")
            .env("GIT_AUTHOR_EMAIL", "e2e@openma.dev")
            .env("GIT_COMMITTER_NAME", "OpenMA E2E")
            .env("GIT_COMMITTER_EMAIL", "e2e@openma.dev")
            .status()
            .expect("git spawn");
        assert!(st.success());
    };
    run_git(&["init", "-q"]);
    run_git(&["add", "."]);
    run_git(&["commit", "-q", "-m", "seed repo"]);
    let commit_sha = String::from_utf8(
        std::process::Command::new("git")
            .current_dir(&repo_src)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_COMMON_DIR")
            .args(["rev-parse", "HEAD"])
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_string();

    // Wrap BuildKitAndSnapshotExecutor (SnapshotTar fallback mode) with a build counter to prove Single-Flight!
    struct CountingSnapshotExec {
        inner: BuildKitAndSnapshotExecutor,
        calls: Arc<AtomicUsize>,
    }
    impl openma_bond_env_local::LayerMaterializer for CountingSnapshotExec {
        fn materialize_layer<'a>(
            &'a self,
            node: &'a openma_core::env_layers::EnvLayerNode,
            parent_dir: Option<&'a std::path::Path>,
            target_dir: &'a std::path::Path,
            backend: openma_core::env_layers::EnvPrepBackend,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.inner
                .materialize_layer(node, parent_dir, target_dir, backend)
        }
    }

    let build_calls = Arc::new(AtomicUsize::new(0));
    let exec = Arc::new(CountingSnapshotExec {
        inner: BuildKitAndSnapshotExecutor::new(
            &cache_dir,
            BuildKitCliConfig {
                mode: BuildKitMode::SnapshotTar,
                buildctl_addr: None,
                cache_dir: cache_dir.join("buildkit-cache"),
                registry_ref_prefix: None,
                image_store: BuildKitImageStore::LocalRootfsDir,
                github_secret_file: None,
            },
        ),
        calls: Arc::clone(&build_calls),
    });
    let layer_cache = Arc::new(LocalLayerCache::with_executor(
        cache_dir.clone(),
        false, // BuildKit unavailable -> automatic Snapshot fallback!
        exec,
    ));
    let env_factory = Arc::new(
        LocalEnvironmentBondFactory::new(workdir.clone()).with_layer_cache(Arc::clone(&layer_cache)),
    );

    let storage = Arc::new(InMemoryStorage::new());
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("key_auto", "ws_auto", "op"));
    let state = AppState::new(storage.clone(), auth).with_env_factory(env_factory.clone());

    let cfg = ControllerConfig {
        poll_interval: Duration::from_millis(15),
        ..ControllerConfig::default()
    };
    let controller = Arc::new(EpisodeController::new(
        storage.clone(),
        state.doorbell.clone(),
        state.controller_wake.clone(),
        Arc::new(ReadRepoFileModelPort),
        env_factory.clone(),
        cfg,
    ));

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let ctrl_task = tokio::spawn(controller.run_until(async move {
        let _ = shutdown_rx.await;
    }));

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // 1. Create Environment (`build_kit_first` -> will fall back cleanly to `snapshot`)
    let env_obj: serde_json::Value = http
        .post(format!("{base}/v1/environments"))
        .header("x-api-key", "key_auto")
        .json(&serde_json::json!({
            "name": "AutoBuild Env",
            "prep_strategy": "build_kit_first",
            "config": { "type": "cloud", "packages": { "apt": ["git"] } },
            "_oma": { "sandbox_image": "ubuntu:24.04" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let env_id = env_obj["id"].as_str().unwrap().to_string();

    // 2. Create Agent
    let agt: serde_json::Value = http
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", "key_auto")
        .json(&serde_json::json!({
            "name": "Repo Reader",
            "provider": "local-demo",
            "model": "local-demo-v2"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agt_id = agt["agent_id"].as_str().unwrap().to_string();

    // 3. Create Session 1 bound to `environment_id` + real `file://` git repository resource
    let repo_url = format!("file://{}", repo_src.display());
    let s1: serde_json::Value = http
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", "key_auto")
        .json(&serde_json::json!({
            "agent_id": agt_id,
            "config": {
                "environment_id": env_id,
                "resources": [{
                    "id": "res_repo_1",
                    "type": "github_repository",
                    "url": repo_url,
                    "resolved_commit_sha": commit_sha,
                    "mount_path": "repo",
                    "is_private": true
                }]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let s1_id = s1["session_id"].as_str().unwrap().to_string();

    // Send user prompt to trigger EpisodeController auto-build + sandbox boot + read_file!
    let r = http
        .post(format!("{base}/v1/sessions/{s1_id}/events"))
        .header("x-api-key", "key_auto")
        .json(&serde_json::json!({
            "events": [{ "type": "user.message", "payload": { "text": "read repo file" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 201);

    // Wait for agent.message confirming the real cloned git file was read inside sandbox!
    let mut s1_msg = String::new();
    for _ in 0..200 {
        let evs: serde_json::Value = http
            .get(format!("{base}/v1/sessions/{s1_id}/events"))
            .header("x-api-key", "key_auto")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(m) = evs["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["event_type"] == "agent.message")
        {
            s1_msg = m["payload"]["content"]["text"]
                .as_str()
                .unwrap_or("")
                .to_string();
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(s1_msg, "READ_OK:AUTOBUILD_GIT_LAYER_42");
    assert_eq!(
        build_calls.load(Ordering::SeqCst),
        3,
        "First session must build 3 layers (Base -> Packages -> GitHub)"
    );

    // Verify `environment_build` (`envb_*`) was automatically persisted as `ready` with Snapshot `.tar`!
    let builds1: serde_json::Value = http
        .get(format!("{base}/v1/environments/{env_id}/builds"))
        .header("x-api-key", "key_auto")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let b_list = builds1["data"].as_array().unwrap();
    assert_eq!(b_list.len(), 1);
    let build_id = b_list[0]["id"].as_str().unwrap().to_string();
    let top_key = b_list[0]["top_layer_key"].as_str().unwrap().to_string();
    assert_eq!(b_list[0]["status"], "ready");
    assert_eq!(b_list[0]["backend"], "snapshot");
    assert_eq!(b_list[0]["secrets_scrubbed"], true);
    assert!(b_list[0]["artifact_ref"]
        .as_str()
        .unwrap()
        .starts_with("snapshot://tar/"));
    assert!(layer_cache.snapshot_archive_for(&top_key).exists());

    // 4. Launch Session 2 with SAME `(environment_id, git@sha)` -> MUST hit Single-Flight cache (0 new builds!)
    let s2: serde_json::Value = http
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", "key_auto")
        .json(&serde_json::json!({
            "agent_id": agt_id,
            "config": {
                "environment_id": env_id,
                "resources": [{
                    "id": "res_repo_2",
                    "type": "github_repository",
                    "url": repo_url,
                    "resolved_commit_sha": commit_sha,
                    "mount_path": "repo",
                    "is_private": true
                }]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let s2_id = s2["session_id"].as_str().unwrap().to_string();
    http.post(format!("{base}/v1/sessions/{s2_id}/events"))
        .header("x-api-key", "key_auto")
        .json(&serde_json::json!({
            "events": [{ "type": "user.message", "payload": { "text": "read cached repo file" } }]
        }))
        .send()
        .await
        .unwrap();

    let mut s2_msg = String::new();
    for _ in 0..200 {
        let evs: serde_json::Value = http
            .get(format!("{base}/v1/sessions/{s2_id}/events"))
            .header("x-api-key", "key_auto")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(m) = evs["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["event_type"] == "agent.message")
        {
            s2_msg = m["payload"]["content"]["text"]
                .as_str()
                .unwrap_or("")
                .to_string();
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(s2_msg, "READ_OK:AUTOBUILD_GIT_LAYER_42");
    assert_eq!(
        build_calls.load(Ordering::SeqCst),
        3,
        "Second session MUST hit Single-Flight cache with ZERO extra layer builds!"
    );

    let b_after_hit: serde_json::Value = http
        .get(format!("{base}/v1/environment_builds/{build_id}"))
        .header("x-api-key", "key_auto")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_after_hit["cache_hits"], 1);

    // 5. Invalidate (`gone`) MUST evict BOTH storage status AND live LocalLayerCache + `.tar` archive!
    let inv: serde_json::Value = http
        .post(format!("{base}/v1/environment_builds/{build_id}/invalidate"))
        .header("x-api-key", "key_auto")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(inv["status"], "gone");
    assert!(!layer_cache.snapshot_archive_for(&top_key).exists());

    // 6. Eager `POST /v1/environment_builds/:id/materialize` rebuilds ONLY the evicted top layer (3 -> 4)!
    let mat: serde_json::Value = http
        .post(format!("{base}/v1/environment_builds/{build_id}/materialize"))
        .header("x-api-key", "key_auto")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mat["status"], "ready");
    assert_eq!(mat["materialization"]["layers_hit"], 2);
    assert_eq!(mat["materialization"]["layers_built"], 1);
    assert_eq!(build_calls.load(Ordering::SeqCst), 4);

    let _ = shutdown_tx.send(());
    let _ = ctrl_task.await;
    srv_task.abort();
    let _ = std::fs::remove_dir_all(&root);
}
