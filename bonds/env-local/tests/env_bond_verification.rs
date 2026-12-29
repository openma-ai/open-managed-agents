use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use openma_bond_env_local::{
    LayerMaterializer, LocalEnvironmentBond, LocalLayerCache,
};
use openma_bond_env_local::generated::environment_bond_lease_v1 as ebl;
use openma_bond_env_local::generated::environment_build_cache_v1 as ebc;
use openma_core::env_layers::{
    EnvLayerNode, EnvLayerPlanRequest, EnvPackagesSpec, EnvPrepBackend, EnvPrepStrategy,
    GithubRepoLayerInput, plan_environment_layer_stack,
};
use openma_core::pomdp::{Action, ActionEffectClass, Environment, Observation};

#[test]
fn environment_bond_lease_ilvm_zero_grace_token_and_absorbing_tombstone() {
    let mut m = ebl::Machine::new();
    let mut port = ebl::InMemoryPort::new();

    // Layered startup: PreparingLayers -> LayersReady -> Provisioning -> Ready -> Active
    ebl::drive_with_port(&mut m, ebl::Input::StartPrepareLayers, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.instance_state, ebl::InstanceState::LayersReady);
    assert_eq!(m.state.prep_mode, ebl::PrepMode::LayeredCache);

    ebl::drive_with_port(&mut m, ebl::Input::StartBeginProvisionLayered, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.instance_state, ebl::InstanceState::Ready);
    assert_eq!(m.state.prep_mode, ebl::PrepMode::Booted);

    ebl::drive_with_port(&mut m, ebl::Input::StartClaimLease, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.instance_state, ebl::InstanceState::Active);
    assert_eq!(m.state.token_state, ebl::TokenState::Bound);
    assert_eq!(m.state.token_epoch, 1);

    // Heartbeat renew stays Active with valid token
    ebl::drive_with_port(&mut m, ebl::Input::StartRenewLease, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.instance_state, ebl::InstanceState::Active);
    assert_eq!(m.state.token_state, ebl::TokenState::Bound);

    // TrueTime clock uncertainty immediately revokes token with zero grace period
    m.observe(
        ebl::Input::StartMarkClockUncertain,
        ebl::OnViolation::FailFast,
        |_| {},
        |_| panic!("unexpected invariant violation"),
    )
    .expect("clock uncertain ok");
    assert_eq!(m.state.token_state, ebl::TokenState::Revoked);
    assert_eq!(m.state.lease_clock, ebl::LeaseClock::Uncertain);
    assert_eq!(m.state.instance_state, ebl::InstanceState::Ready);

    // Cold Hibernation (Ready -> Snapshotting -> Hibernated -> Hydrating -> Ready)
    ebl::drive_with_port(&mut m, ebl::Input::StartBeginSnapshot, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.instance_state, ebl::InstanceState::Hibernated);
    ebl::drive_with_port(&mut m, ebl::Input::StartHydrateFromSnapshot, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.instance_state, ebl::InstanceState::Ready);

    // Reclaim epoch 2 then expire lease
    ebl::drive_with_port(&mut m, ebl::Input::StartClaimLease, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.token_epoch, 2);
    m.observe(
        ebl::Input::StartDriftOrExpireLease,
        ebl::OnViolation::FailFast,
        |_| {},
        |_| panic!("unexpected invariant violation"),
    )
    .expect("drift ok");
    assert_eq!(m.state.token_state, ebl::TokenState::Revoked);
    assert_eq!(m.state.instance_state, ebl::InstanceState::Ready);

    // Tombstone is irreversible
    ebl::drive_with_port(&mut m, ebl::Input::StartTombstone, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.instance_state, ebl::InstanceState::Tombstoned);
    assert_eq!(m.state.tombstoned_rank, 1);
    assert!(m.step(ebl::Input::StartClaimLease).is_err());
    assert!(m.step(ebl::Input::StartPrepareLayers).is_err());
    assert!(m.step(ebl::Input::StartBeginProvisionDirect).is_err());
}

#[test]
fn environment_bond_lease_anti_vacuity_catches_stale_token() {
    let mut broken = ebl::EnvironmentBondLease::<ebl::UnitOpaques>::initial();
    broken.instance_state = ebl::InstanceState::Active;
    broken.prep_mode = ebl::PrepMode::Booted;
    broken.provisioned_rank = 1;
    broken.epoch = 2;
    broken.token_epoch = 1; // Stale token epoch!
    broken.token_state = ebl::TokenState::Bound;
    broken.lease_clock = ebl::LeaseClock::Valid;

    let err = ebl::check_state_invariants(&broken).expect_err("must reject stale token epoch");
    assert_eq!(err.0, "INV_EBL_TOKEN_BOUND_ONLY_WHEN_ACTIVE");

    // Also catch booting LayeredCache without resolved artifact!
    let mut unprepped = ebl::EnvironmentBondLease::<ebl::UnitOpaques>::initial();
    unprepped.instance_state = ebl::InstanceState::Provisioning;
    unprepped.prep_mode = ebl::PrepMode::LayeredCache;
    unprepped.provisioned_rank = 1;
    unprepped.resolved_artifact = None;
    let err2 = ebl::check_state_invariants(&unprepped)
        .expect_err("must reject layered provision without resolved artifact");
    assert_eq!(err2.0, "INV_EBL_STRATEGY_BEFORE_PROVISION");
}

#[test]
fn environment_build_cache_anti_vacuity_catches_unscrubbed_ready_and_double_builder() {
    // 1. Unscrubbed artifact marked Ready -> MUST fail INV_EBC_SECRETS_SCRUBBED_BEFORE_READY
    let mut unscrubbed = ebc::EnvironmentBuildCache::<ebc::UnitOpaques>::initial();
    unscrubbed.state = ebc::LayerState::Ready;
    unscrubbed.parent_ready = true;
    unscrubbed.backend_used = ebc::BuildBackend::BuildKit;
    unscrubbed.artifact = Some(ebc::LayerArtifact);
    unscrubbed.secrets_scrubbed = false;
    let err1 = ebc::check_state_invariants(&unscrubbed)
        .expect_err("must reject Ready layer with unscrubbed secrets");
    assert_eq!(err1.0, "INV_EBC_SECRETS_SCRUBBED_BEFORE_READY");

    // 2. Concurrent double builder (`active_builders = 2`) -> MUST fail INV_EBC_SINGLE_FLIGHT
    let mut double_build = ebc::EnvironmentBuildCache::<ebc::UnitOpaques>::initial();
    double_build.state = ebc::LayerState::Building;
    double_build.parent_ready = true;
    double_build.backend_used = ebc::BuildBackend::BuildKit;
    double_build.build_epoch = 1;
    double_build.active_builders = 2;
    let err2 = ebc::check_state_invariants(&double_build)
        .expect_err("must reject concurrent duplicate layer builders");
    assert_eq!(err2.0, "INV_EBC_SINGLE_FLIGHT");

    // 3. BuildKit used when buildkit_available == false -> MUST fail INV_EBC_STRATEGY_RESPECTED
    let mut wrong_backend = ebc::EnvironmentBuildCache::<ebc::UnitOpaques>::initial();
    wrong_backend.strategy = ebc::BuildStrategy::BuildKitFirst;
    wrong_backend.buildkit_available = false;
    wrong_backend.state = ebc::LayerState::Building;
    wrong_backend.parent_ready = true;
    wrong_backend.backend_used = ebc::BuildBackend::BuildKit;
    wrong_backend.build_epoch = 1;
    wrong_backend.active_builders = 1;
    let err3 = ebc::check_state_invariants(&wrong_backend)
        .expect_err("must reject BuildKit backend when buildkit_available == false");
    assert_eq!(err3.0, "INV_EBC_STRATEGY_RESPECTED");
}

#[tokio::test]
async fn buildkit_first_single_flight_dedups_concurrent_boots_stacks_github_and_falls_back_to_snapshot() {
    struct CountingSlowMaterializer {
        build_calls: Arc<AtomicUsize>,
    }

    impl LayerMaterializer for CountingSlowMaterializer {
        fn materialize_layer<'a>(
            &'a self,
            node: &'a EnvLayerNode,
            parent_dir: Option<&'a std::path::Path>,
            target_dir: &'a std::path::Path,
            backend: EnvPrepBackend,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
            Box::pin(async move {
                self.build_calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(60)).await;
                openma_bond_env_local::DefaultLocalLayerExecutor
                    .materialize_layer(node, parent_dir, target_dir, backend)
                    .await
            })
        }
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root_base = std::env::temp_dir().join(format!("openma-v2-buildkit-sf-{stamp}"));
    let cache_dir = root_base.join("cache");
    let build_calls = Arc::new(AtomicUsize::new(0));
    let cache = Arc::new(LocalLayerCache::with_executor(
        cache_dir.clone(),
        true,
        Arc::new(CountingSlowMaterializer {
            build_calls: Arc::clone(&build_calls),
        }),
    ));

    let plan = plan_environment_layer_stack(&EnvLayerPlanRequest {
        workspace_id: "ws_sf".into(),
        provider: "local-buildkit".into(),
        base_image: "ubuntu:24.04".into(),
        image_alias: Some("default".into()),
        arch: Some("linux/arm64".into()),
        strategy: EnvPrepStrategy::BuildKitFirst,
        sandbox_native_available: false,
        buildkit_available: true,
        packages: EnvPackagesSpec {
            apt: vec!["git".into()],
            ..Default::default()
        },
        pip_index_url: None,
        acp_install: None,
        github_repos: vec![GithubRepoLayerInput {
            url: "https://token:ghp_SECRET123@github.com/openma-ai/open-managed-agents.git".into(),
            resolved_commit_sha: "29ce6992deadbeef".into(),
            requested_ref: Some("v2".into()),
            mount_path: "repo".into(),
            is_private: true,
        }],
        setup_version: None,
    })
    .expect("plan ok");
    assert_eq!(plan.layers.len(), 3);

    // Launch 5 concurrent environment boots for the SAME (env, github@sha) stack:
    // Single-Flight MUST build each of the 3 layers EXACTLY ONCE (total build_calls == 3)!
    let mut handles = Vec::new();
    for idx in 0..5usize {
        let cache_c = Arc::clone(&cache);
        let plan_c = plan.clone();
        let sb_dir = root_base.join(format!("sb_{idx}"));
        handles.push(tokio::spawn(async move {
            LocalEnvironmentBond::provision_with_layer_plan(sb_dir, &cache_c, &plan_c).await
        }));
    }
    let mut total_joins = 0usize;
    let mut total_hits = 0usize;
    let mut bonds = Vec::new();
    for h in handles {
        let bond = h.await.unwrap().expect("provision_with_layer_plan ok");
        assert_eq!(bond.prep_backend(), EnvPrepBackend::BuildKit);
        let rl = bond.resolved_layers().expect("resolved layers present");
        total_joins += rl.single_flight_joins;
        total_hits += rl.layers_hit;
        assert!(bond.root().join(".openma_layer_l0_base.json").exists());
        assert!(bond.root().join(".openma_layer_l1_packages.json").exists());
        assert!(bond.root().join(".openma_layer_github.json").exists());
        assert!(bond.root().join("repo/.openma_repo_overlay.json").exists());
        assert!(!bond.root().join(".git-credentials").exists());
        bonds.push(bond);
    }
    assert_eq!(
        build_calls.load(Ordering::SeqCst),
        3,
        "Single-Flight MUST materialize each of the 3 layers (Base -> Packages -> GitHub) exactly once across 5 concurrent sessions"
    );
    assert!(
        total_joins + total_hits >= 12,
        "4 concurrent followers must hit or join Single-Flight (joins={total_joins}, hits={total_hits})"
    );

    // 6th sequential boot hits all 3 layers from cache (0 new builds!)
    let sb_hit = root_base.join("sb_hit");
    let hit_bond = LocalEnvironmentBond::provision_with_layer_plan(sb_hit, &cache, &plan)
        .await
        .expect("cached boot ok");
    assert_eq!(build_calls.load(Ordering::SeqCst), 3);
    assert_eq!(hit_bond.resolved_layers().unwrap().layers_hit, 3);
    hit_bond.renew_lease().expect("renew ok");
    hit_bond.hibernate_and_wake_cycle().expect("hibernate+hydrate ok");

    // Invalidate top GitHub layer (`gone`) -> rebuilds ONLY top layer (total builds 3 -> 4)!
    assert!(cache.invalidate_gone(&plan.top_layer_key));
    let sb_rebuilt = root_base.join("sb_rebuilt");
    let rebuilt = LocalEnvironmentBond::provision_with_layer_plan(sb_rebuilt, &cache, &plan)
        .await
        .expect("rebuilt ok");
    assert_eq!(build_calls.load(Ordering::SeqCst), 4);
    assert_eq!(rebuilt.resolved_layers().unwrap().layers_hit, 2);
    assert_eq!(rebuilt.resolved_layers().unwrap().layers_built, 1);

    // When BuildKit is unavailable -> BuildKitFirst transparently falls back to Snapshot!
    let snap_cache = LocalLayerCache::new(root_base.join("snap_cache"), false);
    let snap_bond = LocalEnvironmentBond::provision_with_layer_plan(
        root_base.join("sb_snap"),
        &snap_cache,
        &plan,
    )
    .await
    .expect("snapshot fallback ok");
    assert_eq!(snap_bond.prep_backend(), EnvPrepBackend::Snapshot);

    // When SandboxNative image baking IS available (zero OCI registry needed!):
    // both SandboxNativeFirst and BuildKitFirst (without BuildKit) resolve cleanly to SandboxNative!
    let native_cache =
        LocalLayerCache::new(root_base.join("native_cache"), false).with_sandbox_native_available(true);
    let mut native_plan = plan.clone();
    native_plan.strategy = EnvPrepStrategy::SandboxNativeFirst;
    native_plan.sandbox_native_available = true;
    native_plan.buildkit_available = false;
    native_plan.effective_backend = EnvPrepBackend::SandboxNative;
    let native_bond = LocalEnvironmentBond::provision_with_layer_plan(
        root_base.join("sb_native"),
        &native_cache,
        &native_plan,
    )
    .await
    .expect("sandbox native ok");
    assert_eq!(native_bond.prep_backend(), EnvPrepBackend::SandboxNative);
    assert!(
        native_bond
            .resolved_layers()
            .unwrap()
            .top_artifact
            .artifact_ref
            .starts_with("sandbox-native://")
    );
    let _ = native_bond.release_and_tombstone();

    // Explicit DirectLiveSetup strategy skips layer cache completely!
    let mut direct_plan = plan.clone();
    direct_plan.strategy = EnvPrepStrategy::DirectLiveSetup;
    direct_plan.effective_backend = EnvPrepBackend::DirectLive;
    direct_plan.skip_layer_cache = true;
    let direct_bond = LocalEnvironmentBond::provision_with_layer_plan(
        root_base.join("sb_direct"),
        &cache,
        &direct_plan,
    )
    .await
    .expect("direct live ok");
    assert_eq!(direct_bond.prep_backend(), EnvPrepBackend::DirectLive);
    assert!(direct_bond.resolved_layers().is_none());

    for b in bonds {
        let _ = b.release_and_tombstone();
    }
    let _ = hit_bond.release_and_tombstone();
    let _ = rebuilt.release_and_tombstone();
    let _ = snap_bond.release_and_tombstone();
    let _ = direct_bond.release_and_tombstone();
    let _ = std::fs::remove_dir_all(&root_base);
}

#[tokio::test]
async fn real_buildkit_argv_and_snapshot_tar_with_real_git_repo_overlay_and_secret_scrub() {
    use openma_bond_env_local::{
        BuildKitAndSnapshotExecutor, BuildKitCliConfig, BuildKitImageStore, BuildKitMode,
    };

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("openma-v2-real-bk-snap-{stamp}"));
    let cache_dir = root.join("cache");
    let repo_src = root.join("origin_repo");
    std::fs::create_dir_all(repo_src.join("src")).unwrap();
    std::fs::write(repo_src.join("src/hello.txt"), "hello from real git overlay!").unwrap();

    // Initialize a real local git repository and commit (clearing inherited GIT_* hook vars)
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
            .env("GIT_AUTHOR_NAME", "OpenMA Test")
            .env("GIT_AUTHOR_EMAIL", "test@openma.dev")
            .env("GIT_COMMITTER_NAME", "OpenMA Test")
            .env("GIT_COMMITTER_EMAIL", "test@openma.dev")
            .status()
            .expect("git spawn");
        assert!(st.success(), "git {args:?} failed");
    };
    run_git(&["init", "-q"]);
    run_git(&["add", "."]);
    run_git(&["commit", "-q", "-m", "initial commit"]);
    let sha_out = std::process::Command::new("git")
        .current_dir(&repo_src)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .args(["rev-parse", "HEAD"])
        .output()
        .expect("git rev-parse");
    let commit_sha = String::from_utf8(sha_out.stdout).unwrap().trim().to_string();

    // 1. Verify secret-safe BuildKit CLI argv generation for local, Docker daemon, and OCI Registry stores
    let bk_cfg = BuildKitCliConfig {
        mode: BuildKitMode::SnapshotTar,
        buildctl_addr: Some("unix:///run/buildkit/buildkitd.sock".into()),
        cache_dir: cache_dir.join("buildkit-cache"),
        registry_ref_prefix: None,
        image_store: BuildKitImageStore::LocalRootfsDir,
        github_secret_file: None,
    };
    let secret_path = root.join("ephemeral_gh_token");
    let (prog_ctl, args_ctl) = bk_cfg.build_cli_argv(
        BuildKitMode::Buildctl,
        &root,
        "l2_stage",
        &root.join("out"),
        Some(&secret_path),
    );
    assert_eq!(prog_ctl, "buildctl");
    assert!(args_ctl.iter().any(|a| a == "--secret"));
    assert!(args_ctl.iter().any(|a| a.starts_with("id=gh_token,src=")));
    assert!(args_ctl.iter().any(|a| a == "target=l2_stage"));

    let oci_cfg = BuildKitCliConfig {
        mode: BuildKitMode::Buildctl,
        buildctl_addr: Some("tcp://buildkit:1234".into()),
        cache_dir: cache_dir.join("buildkit-cache"),
        registry_ref_prefix: Some("ghcr.io/openma-ai/env-layers".into()),
        image_store: BuildKitImageStore::OciRegistry {
            ref_prefix: "ghcr.io/openma-ai/env-layers".into(),
        },
        github_secret_file: None,
    };
    let (_, oci_args) = oci_cfg.build_cli_argv(
        BuildKitMode::Buildctl,
        &root,
        "l2_stage",
        &root.join("out"),
        Some(&secret_path),
    );
    assert!(
        oci_args
            .iter()
            .any(|a| a == "type=image,name=ghcr.io/openma-ai/env-layers:l2_stage,push=true"),
        "OCI Registry BuildKit store must emit --output type=image,...,push=true"
    );
    assert!(
        oci_args
            .iter()
            .any(|a| a == "type=registry,ref=ghcr.io/openma-ai/env-layers:cache-l2_stage,mode=max")
    );

    let docker_cfg = BuildKitCliConfig {
        mode: BuildKitMode::DockerBuildx,
        buildctl_addr: None,
        cache_dir: cache_dir.join("buildkit-cache"),
        registry_ref_prefix: None,
        image_store: BuildKitImageStore::LocalDockerDaemon {
            repo_prefix: "openma-layers".into(),
        },
        github_secret_file: None,
    };
    let (_, docker_args) = docker_cfg.build_cli_argv(
        BuildKitMode::DockerBuildx,
        &root,
        "l2_stage",
        &root.join("out"),
        None,
    );
    assert!(docker_args.iter().any(|a| a == "type=docker,name=openma-layers:l2_stage"));

    let (prog_bx, args_bx) = bk_cfg.build_cli_argv(
        BuildKitMode::DockerBuildx,
        &root,
        "l2_stage",
        &root.join("out"),
        Some(&secret_path),
    );
    assert_eq!(prog_bx, "docker");
    assert_eq!(args_bx[0], "buildx");
    assert!(args_bx.iter().any(|a| a == "--secret"));

    // 2. SnapshotTar executor builds real layers, clones real `file://` git repo at exact commit SHA,
    //    and seals content-addressed `.tar` snapshot archives!
    let exec = Arc::new(BuildKitAndSnapshotExecutor::new(&cache_dir, bk_cfg));
    let cache = LocalLayerCache::with_executor(cache_dir.clone(), false, exec.clone());
    let plan = plan_environment_layer_stack(&EnvLayerPlanRequest {
        workspace_id: "ws_real_git".into(),
        provider: "local-snapshot".into(),
        base_image: "ubuntu:24.04".into(),
        image_alias: None,
        arch: None,
        strategy: EnvPrepStrategy::BuildKitFirst,
        sandbox_native_available: false,
        buildkit_available: false,
        packages: EnvPackagesSpec {
            apt: vec!["git".into()],
            ..Default::default()
        },
        pip_index_url: None,
        acp_install: None,
        github_repos: vec![GithubRepoLayerInput {
            url: format!("file://{}", repo_src.display()),
            resolved_commit_sha: commit_sha.clone(),
            requested_ref: Some("main".into()),
            mount_path: "repo".into(),
            is_private: true,
        }],
        setup_version: None,
    })
    .unwrap();
    assert_eq!(plan.effective_backend, EnvPrepBackend::Snapshot);

    let sb1 = root.join("sb1");
    let bond1 = LocalEnvironmentBond::provision_with_layer_plan(sb1, &cache, &plan)
        .await
        .expect("snapshot provision with real git clone ok");
    assert_eq!(bond1.prep_backend(), EnvPrepBackend::Snapshot);
    let cloned_content = std::fs::read_to_string(bond1.root().join("repo/src/hello.txt")).unwrap();
    assert_eq!(cloned_content, "hello from real git overlay!");
    // Real content-addressed `.tar` archive exists on disk!
    let top_tar = cache.snapshot_archive_for(&plan.top_layer_key);
    assert!(top_tar.exists(), "snapshot .tar archive must exist on disk");
    assert!(
        bond1
            .resolved_layers()
            .unwrap()
            .top_artifact
            .artifact_ref
            .starts_with("snapshot://tar/")
    );

    // Simulate extracted layer dir eviction while `.tar` snapshot archive stays intact:
    // fresh cache instance MUST restore straight from the `.tar` archive!
    let _ = std::fs::remove_dir_all(cache.layer_dir_for(&plan.top_layer_key));
    let cache2 = LocalLayerCache::with_executor(cache_dir.clone(), false, exec);
    let sb2 = root.join("sb2");
    let bond2 = LocalEnvironmentBond::provision_with_layer_plan(sb2, &cache2, &plan)
        .await
        .expect("restore from snapshot tar ok");
    assert_eq!(
        std::fs::read_to_string(bond2.root().join("repo/src/hello.txt")).unwrap(),
        "hello from real git overlay!"
    );

    let _ = bond1.release_and_tombstone();
    let _ = bond2.release_and_tombstone();
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn local_env_bond_forbids_path_traversal_and_absolute_escapes() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("openma-v2-env-escape-{stamp}"));
    let mut bond = LocalEnvironmentBond::provision_and_claim(dir.clone()).unwrap();

    for bad_path in ["../secret.txt", "/etc/passwd"] {
        let obs = bond.step(&Action {
            id: "act_escape".to_string(),
            kind: "read_file".to_string(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "path": bad_path }),
        });
        match obs {
            Observation::Deterministic { payload, .. } => {
                assert!(payload["error"].as_str().unwrap().contains("forbidden"));
            }
            other => panic!("expected confinement error for {bad_path}, got {other:?}"),
        }
    }

    let _ = bond.release_and_tombstone();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn async_bash_timeout_returns_ambiguous_without_blocking_runtime() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("openma-v2-env-timeout-{stamp}"));
    let bond = LocalEnvironmentBond::provision_and_claim(dir.clone()).unwrap();

    let started = Instant::now();
    let ticker = tokio::spawn(async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        42usize
    });

    let action = Action {
        id: "act_timeout_1".to_string(),
        kind: "bash".to_string(),
        effect_class: ActionEffectClass::ExternalMutating,
        estimated_cost_picodollars: 0,
        params: serde_json::json!({
            "command": "sleep 5",
            "timeout_ms": 120
        }),
    };
    let obs = bond.step_async(&action, Duration::from_secs(10)).await;
    let elapsed = started.elapsed();

    assert_eq!(ticker.await.unwrap(), 42);
    assert!(elapsed < Duration::from_secs(2));
    match obs {
        Observation::Ambiguous { action_id, reason } => {
            assert_eq!(action_id, "act_timeout_1");
            assert!(reason.contains("timed out"));
        }
        other => panic!("expected Observation::Ambiguous on timeout, got {other:?}"),
    }

    let _ = bond.release_and_tombstone();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ring4_opt_in_hs_speculative_cow_commits_disjoint_and_reruns_on_raw_conflict() {
    use openma_bond_env_local::{SpeculativeHsMode, execute_bash_batch_speculative};

    // Part A: Conflict-free opaque bash commands commit speculatively in parallel (~2x speedup!)
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir_ok = std::env::temp_dir().join(format!("openma-v2-hs-ok-{stamp}"));
    std::fs::create_dir_all(&dir_ok).unwrap();
    std::fs::write(dir_ok.join("a.txt"), "alpha").unwrap();
    std::fs::write(dir_ok.join("b.txt"), "beta").unwrap();

    let actions_disjoint = vec![
        Action {
            id: "hs_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "sleep 0.45 && cat a.txt > out1.txt" }),
        },
        Action {
            id: "hs_2".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "sleep 0.45 && cat b.txt > out2.txt" }),
        },
    ];
    let t0 = Instant::now();
    let (obs_ok, rep_ok) = execute_bash_batch_speculative(
        &dir_ok,
        &actions_disjoint,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    let elapsed = t0.elapsed();

    assert_eq!(obs_ok.len(), 2);
    assert_eq!(rep_ok.speculative_committed, 1);
    assert_eq!(rep_ok.conflict_aborted_and_rerun, 0);
    assert!(
        elapsed < Duration::from_millis(820),
        "expected Ring 4 hS CoW parallel execution (<820ms vs 900ms+ serial), took {:?}",
        elapsed
    );
    assert_eq!(std::fs::read_to_string(dir_ok.join("out1.txt")).unwrap(), "alpha");
    assert_eq!(std::fs::read_to_string(dir_ok.join("out2.txt")).unwrap(), "beta");
    let _ = std::fs::remove_dir_all(&dir_ok);

    // Part B: True RAW conflict (`shared.txt` written by cmd1 and read by cmd2) -> Abort & Rerun!
    let dir_conflict = std::env::temp_dir().join(format!("openma-v2-hs-raw-{stamp}"));
    std::fs::create_dir_all(&dir_conflict).unwrap();
    std::fs::write(dir_conflict.join("shared.txt"), "v1").unwrap();

    let actions_raw = vec![
        Action {
            id: "hs_raw_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "printf v2 > shared.txt" }),
        },
        Action {
            id: "hs_raw_2".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "cat shared.txt > derived.txt" }),
        },
    ];
    let (obs_raw, rep_raw) = execute_bash_batch_speculative(
        &dir_conflict,
        &actions_raw,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;

    assert_eq!(obs_raw.len(), 2);
    assert_eq!(rep_raw.speculative_committed, 0);
    assert_eq!(rep_raw.conflict_aborted_and_rerun, 1);
    // Exact serial equivalence: derived.txt MUST contain "v2", never stale "v1"!
    assert_eq!(
        std::fs::read_to_string(dir_conflict.join("derived.txt")).unwrap(),
        "v2"
    );
    let _ = std::fs::remove_dir_all(&dir_conflict);
}

#[test]
fn speculative_cow_exec_ilvm_anti_vacuity_catches_unsafe_draft_commit_and_staging_leak() {
    use openma_bond_env_local::generated::speculative_cow_exec_v1 as hs;

    // 1. Conflicting draft committed directly -> MUST fail INV_HS_ZERO_UNSAFE_DRAFT_COMMIT
    let mut unsafe_commit = hs::SpeculativeCowExec::initial();
    unsafe_commit.head_phase = hs::HeadPhase::Committed;
    unsafe_commit.spec_phase = hs::SpecPhase::Committed;
    unsafe_commit.head_mutated_overlap = true;
    unsafe_commit.spec_committed_from_draft = true;
    unsafe_commit.head_runs = 1;
    unsafe_commit.draft_runs = 1;
    unsafe_commit.commits = 2;
    let err1 = hs::check_state_invariants(&unsafe_commit)
        .expect_err("must reject unsafe draft commit with head overlap");
    assert_eq!(err1.0, "INV_HS_ZERO_UNSAFE_DRAFT_COMMIT");

    // 2. Spec rerun started after Head settled Ambiguous -> MUST fail INV_HS_AMBIGUOUS_FAIL_CLOSED
    let mut amb_rerun = hs::SpeculativeCowExec::initial();
    amb_rerun.head_phase = hs::HeadPhase::FailedAmbiguous;
    amb_rerun.spec_phase = hs::SpecPhase::RerunRunning;
    amb_rerun.head_runs = 1;
    amb_rerun.draft_runs = 1;
    amb_rerun.rollbacks = 1;
    amb_rerun.reruns = 1;
    let err2 = hs::check_state_invariants(&amb_rerun)
        .expect_err("must reject trailing rerun after Head Ambiguous");
    assert_eq!(err2.0, "INV_HS_AMBIGUOUS_FAIL_CLOSED");

    // 3. Staging directory leaked after Committed -> MUST fail INV_HS_STAGING_CONSERVATION
    let mut leaked_staging = hs::SpeculativeCowExec::initial();
    leaked_staging.head_phase = hs::HeadPhase::Committed;
    leaked_staging.spec_phase = hs::SpecPhase::Committed;
    leaked_staging.spec_committed_from_draft = true;
    leaked_staging.staging_dirty = true;
    leaked_staging.head_runs = 1;
    leaked_staging.draft_runs = 1;
    leaked_staging.commits = 2;
    let err3 = hs::check_state_invariants(&leaked_staging)
        .expect_err("must reject leaked staging_dirty after commit");
    assert_eq!(err3.0, "INV_HS_STAGING_CONSERVATION");

    // 4. Out-of-order commit before Head commits -> MUST fail INV_HS_IN_ORDER_COMMIT
    let mut out_of_order = hs::SpeculativeCowExec::initial();
    out_of_order.head_phase = hs::HeadPhase::Running;
    out_of_order.spec_phase = hs::SpecPhase::Committed;
    out_of_order.spec_committed_from_draft = true;
    out_of_order.head_runs = 1;
    out_of_order.draft_runs = 1;
    out_of_order.commits = 1;
    let err4 = hs::check_state_invariants(&out_of_order)
        .expect_err("must reject out-of-order spec commit before Head commits");
    assert_eq!(err4.0, "INV_HS_IN_ORDER_COMMIT");
}

#[tokio::test]
async fn ring4_hs_handles_file_deletion_phantom_ls_redirect_and_head_ambiguous_fail_closed() {
    use openma_bond_env_local::{SpeculativeHsMode, execute_bash_batch_speculative};

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();

    // Case 1: File deletion hazard (`rm a.txt` then `cat a.txt`) -> MUST detect deletion in W_0 and rerun!
    let dir_del = std::env::temp_dir().join(format!("openma-v2-hs-del-{stamp}"));
    std::fs::create_dir_all(&dir_del).unwrap();
    std::fs::write(dir_del.join("a.txt"), "secret").unwrap();
    let del_actions = vec![
        Action {
            id: "del_0".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "rm a.txt" }),
        },
        Action {
            id: "del_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "cat a.txt" }),
        },
    ];
    let (obs_del, rep_del) = execute_bash_batch_speculative(
        &dir_del,
        &del_actions,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert_eq!(rep_del.speculative_committed, 0);
    assert_eq!(rep_del.conflict_aborted_and_rerun, 1);
    assert!(!dir_del.join("a.txt").exists());
    assert!(!dir_del.join(".openma_hs_staging").exists());
    match &obs_del[1] {
        Observation::Deterministic { payload, .. } => {
            assert_ne!(
                payload["exit_code"].as_i64().unwrap(),
                0,
                "cat a.txt after rm a.txt must fail just like serial execution"
            );
        }
        other => panic!("expected deterministic error observation, got {other:?}"),
    }
    let _ = std::fs::remove_dir_all(&dir_del);

    // Case 2: Phantom-read hazard (`printf hi > new.txt` then `ls`) -> MUST abort & rerun so `ls` sees `new.txt`!
    let dir_ls = std::env::temp_dir().join(format!("openma-v2-hs-ls-{stamp}"));
    std::fs::create_dir_all(&dir_ls).unwrap();
    std::fs::write(dir_ls.join("orig.txt"), "0").unwrap();
    let ls_actions = vec![
        Action {
            id: "ls_0".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "printf hi > new.txt" }),
        },
        Action {
            id: "ls_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "ls" }),
        },
    ];
    let (obs_ls, rep_ls) = execute_bash_batch_speculative(
        &dir_ls,
        &ls_actions,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert_eq!(rep_ls.speculative_committed, 0);
    assert_eq!(rep_ls.conflict_aborted_and_rerun, 1);
    match &obs_ls[1] {
        Observation::Deterministic { payload, .. } => {
            let stdout = payload["stdout"].as_str().unwrap();
            assert!(
                stdout.contains("new.txt"),
                "phantom read guard must rerun ls so new.txt is visible; got stdout={stdout:?}"
            );
        }
        other => panic!("expected deterministic ls observation, got {other:?}"),
    }
    let _ = std::fs::remove_dir_all(&dir_ls);

    // Case 3: Redirected phantom-read hazard (`printf hi > new.txt` then `ls > listing.txt`)!
    let dir_ls_redir = std::env::temp_dir().join(format!("openma-v2-hs-ls-redir-{stamp}"));
    std::fs::create_dir_all(&dir_ls_redir).unwrap();
    std::fs::write(dir_ls_redir.join("orig.txt"), "0").unwrap();
    let ls_redir_actions = vec![
        Action {
            id: "lsr_0".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "printf hi > new.txt" }),
        },
        Action {
            id: "lsr_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "ls > listing.txt" }),
        },
    ];
    let (_obs_lsr, rep_lsr) = execute_bash_batch_speculative(
        &dir_ls_redir,
        &ls_redir_actions,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert_eq!(rep_lsr.speculative_committed, 0);
    assert_eq!(rep_lsr.conflict_aborted_and_rerun, 1);
    let listing = std::fs::read_to_string(dir_ls_redir.join("listing.txt")).unwrap();
    assert!(
        listing.contains("new.txt"),
        "redirected ls must rerun and include new.txt; got listing={listing:?}"
    );
    let _ = std::fs::remove_dir_all(&dir_ls_redir);

    // Case 4: Head Ambiguous timeout -> MUST fail closed, fence trailing command, zero side effects, zero staging leak!
    let dir_amb = std::env::temp_dir().join(format!("openma-v2-hs-amb-{stamp}"));
    std::fs::create_dir_all(&dir_amb).unwrap();
    let amb_actions = vec![
        Action {
            id: "amb_0".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "sleep 5", "timeout_ms": 80 }),
        },
        Action {
            id: "amb_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "printf bad > side.txt" }),
        },
    ];
    let (obs_amb, rep_amb) = execute_bash_batch_speculative(
        &dir_amb,
        &amb_actions,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert_eq!(rep_amb.speculative_committed, 0);
    assert_eq!(rep_amb.conflict_aborted_and_rerun, 0);
    assert_eq!(rep_amb.halted_on_ambiguous, 1);
    assert!(matches!(obs_amb[0], Observation::Ambiguous { .. }));
    assert!(matches!(obs_amb[1], Observation::Ambiguous { .. }));
    assert!(
        !dir_amb.join("side.txt").exists(),
        "fenced speculative command must NEVER merge side.txt after Head Ambiguous"
    );
    assert!(
        !dir_amb.join(".openma_hs_staging").exists(),
        "zero staging directory leaks after Ambiguous halt"
    );
    let _ = std::fs::remove_dir_all(&dir_amb);
}

#[tokio::test]
async fn ring4_hs_100_case_randomized_differential_oracle_matches_strict_serial() {
    use std::collections::BTreeMap;
    use std::path::Path;

    use openma_bond_env_local::{SpeculativeHsMode, execute_bash_batch_speculative};

    struct SplitMix64(u64);
    impl SplitMix64 {
        fn next_u64(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
            z ^ (z >> 31)
        }
        fn next_usize(&mut self, bound: usize) -> usize {
            (self.next_u64() as usize) % bound
        }
    }

    fn read_tree_exact(root: &Path) -> BTreeMap<String, Vec<u8>> {
        let mut out = BTreeMap::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(rd) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in rd.flatten() {
                let p = entry.path();
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                if meta.is_dir() {
                    stack.push(p);
                } else if meta.is_file()
                    && let Ok(rel) = p.strip_prefix(root)
                {
                    out.insert(rel.to_string_lossy().to_string(), std::fs::read(&p).unwrap());
                }
            }
        }
        out
    }

    fn obs_signature(obs: &[Observation]) -> Vec<(i64, String, String)> {
        obs.iter()
            .map(|o| match o {
                Observation::Deterministic { payload, .. } => (
                    payload["exit_code"].as_i64().unwrap_or(-99),
                    payload["stdout"].as_str().unwrap_or("").to_string(),
                    payload["stderr"].as_str().unwrap_or("").to_string(),
                ),
                Observation::Ambiguous { reason, .. } => (-999, reason.clone(), String::new()),
                other => (-1000, format!("{other:?}"), String::new()),
            })
            .collect()
    }

    let files = ["f0.txt", "f1.txt", "f2.txt", "f3.txt"];
    let mut rng = SplitMix64(0x2026_0421_CAFE_BABEu64);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base_dir = std::env::temp_dir().join(format!("openma-v2-hs-oracle-{stamp}"));
    std::fs::create_dir_all(&base_dir).unwrap();

    let mut total_speculative_committed = 0usize;
    let mut total_conflict_reruns = 0usize;

    for case_id in 0..100usize {
        let oracle_dir = base_dir.join(format!("c{case_id}_oracle"));
        let sut_dir = base_dir.join(format!("c{case_id}_sut"));
        std::fs::create_dir_all(&oracle_dir).unwrap();
        std::fs::create_dir_all(&sut_dir).unwrap();

        // Seed identical random initial workspace files across Oracle and SUT
        for (fi, fname) in files.iter().enumerate() {
            if rng.next_usize(10) < 7 {
                let init_content = format!("init_{case_id}_{fi}_{}", rng.next_usize(100));
                std::fs::write(oracle_dir.join(fname), &init_content).unwrap();
                std::fs::write(sut_dir.join(fname), &init_content).unwrap();
            }
        }

        let batch_len = 2 + rng.next_usize(2); // 2 or 3 commands
        let mut actions = Vec::with_capacity(batch_len);
        let mut cmds = Vec::with_capacity(batch_len);
        for step in 0..batch_len {
            let a = files[rng.next_usize(files.len())];
            let b = files[rng.next_usize(files.len())];
            let val = format!("v{case_id}_{step}_{}", rng.next_usize(50));
            let cmd = match rng.next_usize(12) {
                0 => format!("printf {val} > {a}"),
                1 => format!("cat {a} > {b}"),
                2 => format!("cp {a} {b}"),
                3 => format!("mv {a} {b}"),
                4 => format!("printf {val} >> {a}"),
                5 => format!("touch {a}"),
                6 => format!("rm -f {a}"),
                7 => format!("rm {a}"),
                8 => format!("cat {a}"),
                9 => "ls".to_string(),
                10 => format!("ls > {a}"),
                _ => format!("echo hi_{case_id}_{step}"),
            };
            cmds.push(cmd.clone());
            actions.push(Action {
                id: format!("c{case_id}_s{step}"),
                kind: "bash".into(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({ "command": cmd }),
            });
        }

        let (oracle_obs, _) = execute_bash_batch_speculative(
            &oracle_dir,
            &actions,
            SpeculativeHsMode::Disabled,
            Duration::from_secs(5),
            None,
        )
        .await;
        let (sut_obs, sut_rep) = execute_bash_batch_speculative(
            &sut_dir,
            &actions,
            SpeculativeHsMode::StagingCow,
            Duration::from_secs(5),
            None,
        )
        .await;

        assert!(
            !sut_dir.join(".openma_hs_staging").exists(),
            "case {case_id}: staging dir leaked for cmds={cmds:?}"
        );
        let oracle_fs = read_tree_exact(&oracle_dir);
        let sut_fs = read_tree_exact(&sut_dir);
        assert_eq!(
            sut_fs, oracle_fs,
            "case {case_id}: final workspace mismatch for cmds={cmds:?} (report={sut_rep:?})"
        );
        assert_eq!(
            obs_signature(&sut_obs),
            obs_signature(&oracle_obs),
            "case {case_id}: observation (exit_code, stdout, stderr) mismatch for cmds={cmds:?} (report={sut_rep:?})"
        );

        total_speculative_committed += sut_rep.speculative_committed;
        total_conflict_reruns += sut_rep.conflict_aborted_and_rerun;
    }

    let _ = std::fs::remove_dir_all(&base_dir);

    // Anti-vacuity: both fast-path speculative commits AND conflict rollbacks MUST fire!
    assert!(
        total_speculative_committed >= 15,
        "anti-vacuity: expected substantial speculative commits across 100 cases, got {total_speculative_committed}"
    );
    assert!(
        total_conflict_reruns >= 15,
        "anti-vacuity: expected substantial conflict reruns across 100 cases, got {total_conflict_reruns}"
    );
}
