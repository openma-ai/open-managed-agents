//! Open Managed Agents v2 Host Binary (`--role=all|api|controller|mcp-bond|env-bond|acp`, `--trial "<prompt>"`).

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
#[cfg(feature = "bond-acp")]
use openma_bond_acp::{AcpBridgeConfig, run_stdio_acp_bridge};
#[cfg(feature = "bond-matter")]
use openma_bond_matter::{BondsTableMatterStore, MatterStore};
#[cfg(all(feature = "bond-matter", feature = "db-sqlite"))]
use openma_bond_matter::SqlxSqliteMatterStore;
#[cfg(feature = "bond-mcp")]
use openma_bond_mcp::{
    CompositeMcpTransport, McpBondStore, McpBondWorker, McpTransportPolicy, McpWorkerConfig,
};
#[cfg(all(feature = "bond-mcp", feature = "db-mysql"))]
use openma_bond_mcp::SqlxMysqlMcpBondStore;
#[cfg(all(feature = "bond-mcp", feature = "db-postgres"))]
use openma_bond_mcp::SqlxPostgresMcpBondStore;
#[cfg(all(feature = "bond-mcp", feature = "db-sqlite"))]
use openma_bond_mcp::SqlxSqliteMcpBondStore;
#[cfg(feature = "bond-server-tool")]
use openma_bond_server_tool::ServerToolPolicy;
use openma_core::egress::{WorkerChannelKeyMaterial, WorkerChannelVaultRef};
use openma_core::llm::LlmWireProvider;
use openma_core::schema::{SqlDialect, try_render_v2_kernel_ddl};
use openma_host::api::{AppState, build_router};
use openma_host::auth::{ApiKeyAuthShell, CompositeAuthShell};
use openma_host::blob_s3::resolve_blob_store_from_env;
#[cfg(feature = "bond-acp-harness")]
use openma_host::bond_adapters::AcpHarnessPortAdapter;
#[cfg(feature = "bond-code-mode")]
use openma_host::bond_adapters::CodeModeBondPortAdapter;
#[cfg(feature = "bond-env-local")]
use openma_host::bond_adapters::LocalEnvironmentBondFactory;
#[cfg(feature = "bond-matter")]
use openma_host::bond_adapters::{LocalLogMatterClient, MatterBondPortAdapter};
#[cfg(feature = "bond-mcp")]
use openma_host::bond_adapters::{McpBondPortAdapter, VaultMcpCredentialProvider};
use openma_host::bond_adapters::RemoteEnvironmentBondFactory;
#[cfg(feature = "bond-server-tool")]
use openma_host::bond_adapters::ServerToolBondPortAdapter;
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::env_bond_server::{EnvBondServerState, build_env_bond_router};
use openma_host::model_port::{DefaultModelPort, resolve_default_llm_preset};
use openma_host::ports::EnvironmentBondFactory;
#[cfg(not(feature = "bond-env-local"))]
use openma_host::ports::NoopEnvironmentBondFactory;
use openma_storage::StoragePort;
use openma_storage::memory::InMemoryStorage;
#[cfg(feature = "db-mysql")]
use openma_storage::sqlx_store::SqlxMysqlStorage;
#[cfg(feature = "db-postgres")]
use openma_storage::sqlx_store::SqlxPostgresStorage;
#[cfg(feature = "db-sqlite")]
use openma_storage::sqlx_store::SqlxSqliteStorage;

struct ConnectedStores {
    storage: Arc<dyn StoragePort>,
    #[cfg(feature = "bond-mcp")]
    mcp_store: Option<Arc<dyn McpBondStore>>,
    #[cfg(feature = "bond-matter")]
    matter_store: Option<Arc<dyn MatterStore>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostRole {
    All,
    Api,
    Controller,
    McpBond,
    EnvBond,
    Acp,
}

impl HostRole {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "all" => Ok(Self::All),
            "api" => Ok(Self::Api),
            "controller" => Ok(Self::Controller),
            "mcp-bond" => Ok(Self::McpBond),
            "env-bond" => Ok(Self::EnvBond),
            "acp" => Ok(Self::Acp),
            other => Err(format!(
                "invalid --role '{other}'; expected one of: all, api, controller, mcp-bond, env-bond, acp"
            )),
        }
    }
}

fn parse_dialect(raw: &str) -> Result<SqlDialect, String> {
    match raw {
        "postgres" | "pg" => Ok(SqlDialect::Postgres),
        "mysql" => Ok(SqlDialect::Mysql),
        "sqlite" => Ok(SqlDialect::Sqlite),
        "d1" => Ok(SqlDialect::D1),
        other => Err(format!(
            "invalid dialect '{other}'; expected one of: postgres, mysql, sqlite, d1"
        )),
    }
}

async fn connect_storage(db_url: &str) -> Result<ConnectedStores, String> {
    if db_url == "inmemory://" || db_url == "memory" {
        let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
        #[cfg(feature = "bond-matter")]
        let matter_store: Option<Arc<dyn MatterStore>> =
            Some(Arc::new(BondsTableMatterStore::new(storage.clone())));
        return Ok(ConnectedStores {
            storage,
            #[cfg(feature = "bond-mcp")]
            mcp_store: None,
            #[cfg(feature = "bond-matter")]
            matter_store,
        });
    }
    if db_url.starts_with("postgres://") || db_url.starts_with("postgresql://") {
        #[cfg(feature = "db-postgres")]
        {
            let s = SqlxPostgresStorage::connect(db_url)
                .await
                .map_err(|e| e.to_string())?;
            #[cfg(feature = "bond-mcp")]
            let mcp_store = Some(
                Arc::new(
                    SqlxPostgresMcpBondStore::from_pool(s.pool().clone())
                        .await
                        .map_err(|e| e.to_string())?,
                ) as Arc<dyn McpBondStore>,
            );
            let storage: Arc<dyn StoragePort> = Arc::new(s);
            #[cfg(feature = "bond-matter")]
            let matter_store: Option<Arc<dyn MatterStore>> =
                Some(Arc::new(BondsTableMatterStore::new(storage.clone())));
            Ok(ConnectedStores {
                storage,
                #[cfg(feature = "bond-mcp")]
                mcp_store,
                #[cfg(feature = "bond-matter")]
                matter_store,
            })
        }
        #[cfg(not(feature = "db-postgres"))]
        return Err(
            "PostgreSQL backend is disabled in this minimal build (compile with feature `db-postgres`)"
                .to_string(),
        );
    } else if db_url.starts_with("mysql://") {
        #[cfg(feature = "db-mysql")]
        {
            let s = SqlxMysqlStorage::connect(db_url)
                .await
                .map_err(|e| e.to_string())?;
            #[cfg(feature = "bond-mcp")]
            let mcp_store = Some(
                Arc::new(
                    SqlxMysqlMcpBondStore::from_pool(s.pool().clone())
                        .await
                        .map_err(|e| e.to_string())?,
                ) as Arc<dyn McpBondStore>,
            );
            let storage: Arc<dyn StoragePort> = Arc::new(s);
            #[cfg(feature = "bond-matter")]
            let matter_store: Option<Arc<dyn MatterStore>> =
                Some(Arc::new(BondsTableMatterStore::new(storage.clone())));
            Ok(ConnectedStores {
                storage,
                #[cfg(feature = "bond-mcp")]
                mcp_store,
                #[cfg(feature = "bond-matter")]
                matter_store,
            })
        }
        #[cfg(not(feature = "db-mysql"))]
        return Err(
            "MySQL backend is disabled in this minimal build (compile with feature `db-mysql`)"
                .to_string(),
        );
    } else {
        #[cfg(feature = "db-sqlite")]
        {
            let s = SqlxSqliteStorage::connect(db_url)
                .await
                .map_err(|e| e.to_string())?;
            #[cfg(feature = "bond-mcp")]
            let mcp_store = Some(
                Arc::new(
                    SqlxSqliteMcpBondStore::from_pool(s.pool().clone())
                        .await
                        .map_err(|e| e.to_string())?,
                ) as Arc<dyn McpBondStore>,
            );
            #[cfg(feature = "bond-matter")]
            let matter_store = Some(
                Arc::new(
                    SqlxSqliteMatterStore::from_pool(s.pool().clone())
                        .await
                        .map_err(|e| e.to_string())?,
                ) as Arc<dyn MatterStore>,
            );
            Ok(ConnectedStores {
                storage: Arc::new(s),
                #[cfg(feature = "bond-mcp")]
                mcp_store,
                #[cfg(feature = "bond-matter")]
                matter_store,
            })
        }
        #[cfg(not(feature = "db-sqlite"))]
        return Err(
            "SQLite backend is disabled in this minimal build (compile with feature `db-sqlite` or pass `--db inmemory://`)"
                .to_string(),
        );
    }
}

fn default_env_factory(_workdir: PathBuf) -> Arc<dyn EnvironmentBondFactory> {
    #[cfg(feature = "bond-env-local")]
    {
        Arc::new(LocalEnvironmentBondFactory::new(_workdir))
    }
    #[cfg(not(feature = "bond-env-local"))]
    {
        Arc::new(NoopEnvironmentBondFactory)
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_local_trial(
    stores: ConnectedStores,
    workdir: PathBuf,
    provider: &str,
    model: &str,
    mcp_servers: &[String],
    prompt: &str,
    hot_wait_override_ms: Option<u64>,
) {
    let storage = stores.storage;
    let api_key = "oma_trial_local";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_trial", "local_operator"));
    #[allow(unused_mut)]
    let mut state = AppState::new(storage.clone(), auth);

    #[cfg(feature = "bond-mcp")]
    let mcp_port = stores
        .mcp_store
        .as_ref()
        .map(|ms| Arc::new(McpBondPortAdapter::new(ms.clone())) as Arc<dyn openma_host::ports::McpBondPort>);
    #[cfg(feature = "bond-mcp")]
    if let Some(ref mp) = mcp_port {
        state = state.with_mcp_port(mp.clone());
    }

    let env_factory = default_env_factory(workdir.clone());
    state = state.with_env_factory(env_factory.clone());
    let mut controller_cfg = ControllerConfig::from_env();
    controller_cfg.owner_id = "controller_trial_1".to_string();
    if let Some(ms) = hot_wait_override_ms {
        controller_cfg.hot_wait_window = Duration::from_millis(ms);
    }
    #[allow(unused_mut)]
    let mut controller_runner = EpisodeController::new(
        storage.clone(),
        state.doorbell.clone(),
        state.controller_wake.clone(),
        Arc::new(DefaultModelPort::new()),
        env_factory,
        controller_cfg,
    )
    .with_admission_hook(state.admission.clone());
    #[cfg(feature = "bond-server-tool")]
    {
        let st = Arc::new(ServerToolBondPortAdapter::new(ServerToolPolicy::default()));
        state = state.with_server_tool_port(st.clone());
        controller_runner = controller_runner.with_server_tool_port(st);
    }
    #[cfg(feature = "bond-code-mode")]
    {
        let cm = Arc::new(CodeModeBondPortAdapter::new(storage.clone()));
        state = state.with_code_mode_port(cm.clone());
        controller_runner = controller_runner.with_code_mode_port(cm);
    }
    #[cfg(feature = "bond-mcp")]
    if let Some(ref mp) = mcp_port {
        controller_runner = controller_runner.with_mcp_port(
            mp.clone(),
            state.mcp_wake.clone(),
            state.mcp_ready_notify.clone(),
        );
    }
    let controller = Arc::new(controller_runner);

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let controller_task = tokio::spawn(controller.run_until(async move {
        let _ = shutdown_rx.await;
    }));

    // Co-locate independent EventLog-driven McpBondWorker in the same process when MCP store is active
    #[cfg(feature = "bond-mcp")]
    let (mcp_shutdown_tx, mcp_task) = if let Some(ms) = stores.mcp_store {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let transport = Arc::new(CompositeMcpTransport::new(
            McpTransportPolicy::from_env(),
            Arc::new(VaultMcpCredentialProvider::new(state.vault.clone())),
        ));
        let worker = Arc::new(McpBondWorker::new(
            storage,
            ms,
            transport,
            state.mcp_wake.clone(),
            state.controller_wake.clone(),
            state.mcp_ready_notify.clone(),
            Some(state.doorbell.clone()),
            McpWorkerConfig::default(),
        ));
        (
            Some(tx),
            Some(tokio::spawn(worker.run_until(async move {
                let _ = rx.await;
            }))),
        )
    } else {
        (None, None)
    };

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind trial listener");
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    println!("=== OpenMA v2 Local Harness Trial ===");
    println!("  endpoint : {base}");
    println!("  provider : {provider} / {model}");
    println!("  sandbox  : {}", workdir.display());
    if !mcp_servers.is_empty() {
        println!("  mcp      : {}", mcp_servers.join(", "));
    }
    println!("  prompt   : {prompt}");
    println!("-------------------------------------");

    let agent: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "Local Trial Agent",
            "provider": provider,
            "model": model,
            "harness": "default"
        }))
        .send()
        .await
        .expect("create agent")
        .json()
        .await
        .expect("agent json");
    let agent_id = agent["agent_id"].as_str().unwrap().to_string();

    let session_config = if mcp_servers.is_empty() {
        serde_json::json!({})
    } else {
        let parsed: Vec<serde_json::Value> = mcp_servers
            .iter()
            .map(|raw| parse_cli_mcp_server_spec(raw))
            .collect();
        serde_json::json!({ "mcp_servers": parsed })
    };
    let session: serde_json::Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "agent_id": agent_id,
            "config": session_config
        }))
        .send()
        .await
        .expect("create session")
        .json()
        .await
        .expect("session json");
    let session_id = session["session_id"].as_str().unwrap().to_string();
    println!("[created] agent={agent_id} session={session_id}");

    // Open live SSE stream BEFORE sending the user message
    let sse_resp = client
        .get(format!("{base}/v1/sessions/{session_id}/stream"))
        .header("x-api-key", api_key)
        .send()
        .await
        .expect("open sse");
    assert_eq!(sse_resp.status(), 200);
    let mut stream = sse_resp.bytes_stream();

    // Send user input via standard HTTP API
    let post_resp = client
        .post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", api_key)
        .header("idempotency-key", "trial-input-1")
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": prompt } }]
        }))
        .send()
        .await
        .expect("post user event");
    assert_eq!(post_resp.status(), 201);

    // Stream live SSE frames until session.status_idle or session.error
    let mut buf = String::new();
    let mut done = false;
    while !done {
        let next = tokio::time::timeout(Duration::from_secs(60), stream.next())
            .await
            .expect("SSE trial timed out");
        let Some(Ok(chunk)) = next else { break };
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find("\n\n") {
            let block = buf[..pos].to_string();
            buf = buf[pos + 2..].to_string();
            for line in block.lines() {
                if let Some(data) = line.strip_prefix("data:")
                    && let Ok(ev) = serde_json::from_str::<serde_json::Value>(data.trim()) {
                        let seq = ev["thread_seq"].as_u64().unwrap_or(0);
                        let etype = ev["event_type"].as_str().unwrap_or("unknown");
                        println!("  [seq={seq:02}] {etype:22} => {}", ev["payload"]);
                        if etype == "session.status_idle" || etype == "session.error" {
                            done = true;
                        }
                    }
            }
        }
    }

    tokio::time::sleep(Duration::from_millis(50)).await;
    let head: serde_json::Value = client
        .get(format!("{base}/v1/sessions/{session_id}/threads/main"))
        .header("x-api-key", api_key)
        .send()
        .await
        .expect("read head")
        .json()
        .await
        .expect("head json");
    println!("-------------------------------------");
    println!(
        "[settled] phase={} applied_seq={} settled_seq={} calls_settled_seq={} last_input={} consumed_input={} ready_kind={}",
        head["phase"],
        head["applied_seq"],
        head["settled_seq"],
        head["calls_settled_seq"],
        head["last_input_seq"],
        head["consumed_input_seq"],
        head["ready_kind"],
    );

    let _ = shutdown_tx.send(());
    let _ = controller_task.await;
    #[cfg(feature = "bond-mcp")]
    {
        if let Some(tx) = mcp_shutdown_tx {
            let _ = tx.send(());
        }
        if let Some(t) = mcp_task {
            let _ = t.await;
        }
    }
    server_task.abort();
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let default_llm = resolve_default_llm_preset();
    let mut role = HostRole::All;
    let mut emit_ddl: Option<SqlDialect> = None;
    let default_db = option_env!("OPENMA_PRESET_DB_URL").unwrap_or_else(|| {
        if cfg!(feature = "db-sqlite") {
            "sqlite::memory:"
        } else {
            "inmemory://"
        }
    });
    let mut db_url = std::env::var("OPENMA_DB_URL").unwrap_or_else(|_| default_db.into());
    let mut bind_addr =
        std::env::var("OPENMA_BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:8787".into());
    let mut api_key =
        std::env::var("OPENMA_API_KEY").unwrap_or_else(|_| "oma_dev_local".into());
    let mut workdir = std::env::temp_dir().join("openma-v2-sandboxes");
    #[allow(unused_variables, unused_assignments)]
    let mut workdir_explicit = false;
    let mut env_bond_url = std::env::var("OPENMA_ENV_BOND_URL").ok();
    #[allow(unused_variables, unused_assignments)]
    let mut remote_url = std::env::var("OPENMA_URL")
        .ok()
        .filter(|s| !s.trim().is_empty());
    #[allow(unused_variables, unused_assignments)]
    let mut auto_approve = false;
    let mut hot_wait_override_ms: Option<u64> = None;
    let mut trial_prompt: Option<String> = None;
    let mut mcp_servers: Vec<String> = Vec::new();
    let mut provider = default_llm.provider.clone();
    let mut model = default_llm.model.clone();
    #[allow(unused_variables, unused_assignments)]
    let mut provider_explicit = false;
    #[allow(unused_variables, unused_assignments)]
    let mut model_explicit = false;
    let mut smoke_only = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--role" if i + 1 < args.len() => {
                role = HostRole::parse(&args[i + 1]).unwrap_or_else(|e| {
                    eprintln!("error: {e}");
                    std::process::exit(2);
                });
                i += 2;
            }
            "--db" if i + 1 < args.len() => {
                db_url = args[i + 1].clone();
                i += 2;
            }
            "--bind" if i + 1 < args.len() => {
                bind_addr = args[i + 1].clone();
                i += 2;
            }
            "--api-key" if i + 1 < args.len() => {
                api_key = args[i + 1].clone();
                i += 2;
            }
            "--workdir" if i + 1 < args.len() => {
                workdir = PathBuf::from(&args[i + 1]);
                workdir_explicit = true;
                i += 2;
            }
            "--env-bond-url" if i + 1 < args.len() => {
                env_bond_url = Some(args[i + 1].clone());
                i += 2;
            }
            "--url" if i + 1 < args.len() => {
                remote_url = Some(args[i + 1].clone());
                i += 2;
            }
            "--auto-approve" => {
                auto_approve = true;
                i += 1;
            }
            "--hot-wait-ms" if i + 1 < args.len() => {
                let ms: u64 = args[i + 1].parse().unwrap_or_else(|_| {
                    eprintln!("error: invalid --hot-wait-ms '{}'; expected non-negative integer milliseconds", args[i + 1]);
                    std::process::exit(2);
                });
                hot_wait_override_ms = Some(ms);
                i += 2;
            }
            "--provider" if i + 1 < args.len() => {
                provider = args[i + 1].clone();
                provider_explicit = true;
                i += 2;
            }
            "--model" if i + 1 < args.len() => {
                model = args[i + 1].clone();
                model_explicit = true;
                i += 2;
            }
            "--mcp-server" if i + 1 < args.len() => {
                mcp_servers.push(args[i + 1].clone());
                i += 2;
            }
            "--trial" if i + 1 < args.len() => {
                trial_prompt = Some(args[i + 1].clone());
                i += 2;
            }
            "--emit-ddl" if i + 1 < args.len() => {
                emit_ddl = Some(parse_dialect(&args[i + 1]).unwrap_or_else(|e| {
                    eprintln!("error: {e}");
                    std::process::exit(2);
                }));
                i += 2;
            }
            "--smoke" => {
                smoke_only = true;
                i += 1;
            }
            "--help" | "-h" => {
                println!(
                    "openma-host v2\n  --role <all|api|controller|mcp-bond|env-bond|acp>\n  --db <sqlite::memory:|sqlite://...|postgres://...|mysql://...>\n  --bind <127.0.0.1:8787>\n  --api-key <key>\n  --url <https://...> (remote OpenMA v2 endpoint for --role acp)\n  --auto-approve (auto-approve remote hibernated tool calls in --role acp)\n  --workdir <sandbox_root_dir>\n  --env-bond-url <http://127.0.0.1:8790>\n  --hot-wait-ms <ms> (or OPENMA_HOT_WAIT_MS; runtime hot-wait window before Cold Hibernation, default 30000; 0 parks immediately)\n  --trial <prompt> [--mcp-server openma-docs] [--provider local-demo|anthropic|openai|gemini] [--model <id>]\n  --emit-ddl <postgres|mysql|sqlite|d1>\n  --smoke"
                );
                return;
            }
            other => {
                eprintln!("unknown argument: {other}");
                std::process::exit(2);
            }
        }
    }

    #[cfg(not(feature = "bond-acp"))]
    let _ = (
        &workdir_explicit,
        &remote_url,
        auto_approve,
        provider_explicit,
        model_explicit,
    );

    if let Some(dialect) = emit_ddl {
        let stmts = try_render_v2_kernel_ddl(dialect).unwrap_or_else(|e| {
            eprintln!("error: {e}");
            std::process::exit(2);
        });
        for stmt in stmts {
            println!("{stmt}\n");
        }
        return;
    }

    if role == HostRole::Acp {
        #[cfg(not(feature = "bond-acp"))]
        {
            eprintln!("error: --role=acp requires feature `bond-acp`");
            std::process::exit(2);
        }
        #[cfg(feature = "bond-acp")]
        {
            if !workdir_explicit
                && let Ok(cwd) = std::env::current_dir()
            {
                workdir = cwd;
            }
            if let Some(url) = remote_url {
                let mut acp_cfg = AcpBridgeConfig {
                    base_url: url,
                    api_key: api_key.clone(),
                    default_cwd: workdir.to_string_lossy().into_owned(),
                    auto_approve,
                    ..AcpBridgeConfig::default()
                };
                if provider_explicit {
                    acp_cfg.provider = Some(provider.clone());
                }
                if model_explicit {
                    acp_cfg.model = Some(model.clone());
                }
                if let Err(err) = run_stdio_acp_bridge(acp_cfg).await {
                    eprintln!("openma-host acp bridge error: {err}");
                    std::process::exit(1);
                }
                return;
            }
        }
    }

    if role == HostRole::EnvBond {
        let env_factory = default_env_factory(workdir.clone());
        let provider_name = if cfg!(feature = "bond-env-local") {
            "rust-env-local"
        } else {
            "noop"
        };
        let mut srv_state = EnvBondServerState::new(provider_name, env_factory);
        if let Some(vault_ref) = parse_worker_vault_ref_from_env() {
            let stores = connect_storage(&db_url).await.unwrap_or_else(|e| {
                eprintln!("failed to connect Vault storage for --role=env-bond: {e}");
                std::process::exit(1);
            });
            let vault = Arc::new(openma_host::vault::VaultService::new(
                stores.storage,
                Arc::new(openma_host::vault::VaultKeyring::from_env()),
            ));
            srv_state = srv_state.with_vault_worker_auth(vault, vault_ref);
        } else if let Ok(raw_key) = std::env::var("OPENMA_WORKER_HMAC_KEY")
            && raw_key.trim().len() >= 16
        {
            srv_state = srv_state.with_static_worker_hmac_key(WorkerChannelKeyMaterial {
                key_id: "env/worker_hmac@v1".to_string(),
                signing_key: raw_key.trim().to_string(),
                previous_signing_key: std::env::var("OPENMA_WORKER_HMAC_PREV_KEY")
                    .ok()
                    .filter(|s| !s.trim().is_empty()),
                key_version: 1,
            });
        }
        let app = build_env_bond_router(srv_state);
        let addr: SocketAddr = bind_addr.parse().unwrap_or_else(|e| {
            eprintln!("invalid --bind '{bind_addr}': {e}");
            std::process::exit(2);
        });
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .unwrap_or_else(|e| {
                eprintln!("failed to bind {addr}: {e}");
                std::process::exit(1);
            });
        println!("openma-host v2 Environment Bond CRI/CSI server listening on http://{addr} (provider={provider_name}, workdir={})", workdir.display());
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = tokio::signal::ctrl_c().await;
            })
            .await
            .expect("axum serve env-bond");
        return;
    }

    let stores = connect_storage(&db_url).await.unwrap_or_else(|e| {
        eprintln!("failed to connect storage: {e}");
        std::process::exit(1);
    });

    if let Some(prompt) = trial_prompt {
        run_local_trial(
            stores,
            workdir,
            &provider,
            &model,
            &mcp_servers,
            &prompt,
            hot_wait_override_ms,
        )
        .await;
        return;
    }

    if smoke_only {
        println!(
            "openma-host v2 smoke ok (role={role:?}, db={db_url}, llm={:?}, default={}/{})",
            LlmWireProvider::enabled_providers(),
            default_llm.provider,
            default_llm.model
        );
        return;
    }

    let storage = stores.storage;
    let auth = Arc::new(CompositeAuthShell::from_env(&api_key, "default"));
    auth.warmup_and_spawn_jwks().await;
    let fallback_blob_dir = workdir.join(".openma-blobs");
    let blob_store = resolve_blob_store_from_env(Some(&fallback_blob_dir));
    #[allow(unused_mut)]
    let mut state = AppState::new(storage.clone(), auth).with_blob_store(blob_store.clone());

    #[cfg(feature = "bond-code-mode")]
    let code_mode_port: Arc<dyn openma_host::ports::CodeModeBondPort> =
        Arc::new(CodeModeBondPortAdapter::new(storage.clone()));
    #[cfg(feature = "bond-code-mode")]
    {
        state = state.with_code_mode_port(code_mode_port.clone());
    }
    #[cfg(feature = "bond-server-tool")]
    let server_tool_port: Arc<dyn openma_host::ports::ServerToolBondPort> = Arc::new(
        ServerToolBondPortAdapter::new(ServerToolPolicy::default()),
    );
    #[cfg(feature = "bond-server-tool")]
    {
        state = state.with_server_tool_port(server_tool_port.clone());
    }
    #[cfg(feature = "bond-mcp")]
    let mcp_port = stores
        .mcp_store
        .as_ref()
        .map(|ms| Arc::new(McpBondPortAdapter::new(ms.clone())) as Arc<dyn openma_host::ports::McpBondPort>);
    #[cfg(feature = "bond-mcp")]
    if let Some(ref mp) = mcp_port {
        state = state.with_mcp_port(mp.clone());
    }
    #[cfg(feature = "bond-matter")]
    if let Some(ms) = stores.matter_store {
        state = state.with_matter_port(Arc::new(MatterBondPortAdapter::new(
            storage.clone(),
            ms,
            Arc::new(LocalLogMatterClient),
        )));
    }

    let env_factory: Arc<dyn EnvironmentBondFactory> = match env_bond_url {
        Some(url) => {
            let mut remote = RemoteEnvironmentBondFactory::new(url);
            if let Some(vault_ref) = parse_worker_vault_ref_from_env() {
                remote = remote.with_vault_channel(state.vault.clone(), vault_ref);
            }
            let _ = remote.probe_capabilities().await;
            Arc::new(remote)
        }
        None => default_env_factory(workdir.clone()),
    };
    state = state.with_env_factory(env_factory.clone());

    if matches!(role, HostRole::All | HostRole::Controller | HostRole::Acp) {
        let mut controller_cfg = ControllerConfig::from_env();
        if let Some(ms) = hot_wait_override_ms {
            controller_cfg.hot_wait_window = Duration::from_millis(ms);
        }
        #[allow(unused_mut)]
        let mut controller = EpisodeController::new(
            storage.clone(),
            state.doorbell.clone(),
            state.controller_wake.clone(),
            Arc::new(DefaultModelPort::new()),
            env_factory,
            controller_cfg,
        )
        .with_admission_hook(state.admission.clone())
        .with_vault(state.vault.clone())
        .with_blob_store(blob_store);
        #[cfg(feature = "bond-server-tool")]
        {
            controller = controller.with_server_tool_port(server_tool_port);
        }
        #[cfg(feature = "bond-code-mode")]
        {
            controller = controller.with_code_mode_port(code_mode_port);
        }
        #[cfg(feature = "bond-acp-harness")]
        {
            controller =
                controller.with_acp_harness_port(Arc::new(AcpHarnessPortAdapter::default()));
        }
        #[cfg(feature = "bond-mcp")]
        if let Some(ref mp) = mcp_port {
            controller = controller.with_mcp_port(
                mp.clone(),
                state.mcp_wake.clone(),
                state.mcp_ready_notify.clone(),
            );
        }
        tokio::spawn(Arc::new(controller).run_until(std::future::pending()));
    }

    #[cfg(feature = "bond-mcp")]
    if matches!(role, HostRole::All | HostRole::McpBond | HostRole::Acp)
        && let Some(ms) = stores.mcp_store {
            let transport = Arc::new(CompositeMcpTransport::new(
                McpTransportPolicy::from_env(),
                Arc::new(VaultMcpCredentialProvider::new(state.vault.clone())),
            ));
            let worker = Arc::new(McpBondWorker::new(
                storage,
                ms,
                transport,
                state.mcp_wake.clone(),
                state.controller_wake.clone(),
                state.mcp_ready_notify.clone(),
                Some(state.doorbell.clone()),
                McpWorkerConfig::default(),
            ));
            if role == HostRole::McpBond {
                println!("openma-host v2 MCP Bond worker running (role=McpBond)");
                worker
                    .run_until(async {
                        let _ = tokio::signal::ctrl_c().await;
                    })
                    .await;
                return;
            }
            tokio::spawn(worker.run_until(std::future::pending()));
        }
    #[cfg(not(feature = "bond-mcp"))]
    if role == HostRole::McpBond {
        eprintln!("error: --role=mcp-bond requires feature `bond-mcp`");
        std::process::exit(2);
    }

    let app = build_router(state);

    #[cfg(feature = "bond-acp")]
    if role == HostRole::Acp {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap_or_else(|e| {
                eprintln!("failed to bind embedded ACP loopback listener: {e}");
                std::process::exit(1);
            });
        let local_addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let mut acp_cfg = AcpBridgeConfig {
            base_url: format!("http://{local_addr}"),
            api_key: api_key.clone(),
            default_cwd: workdir.to_string_lossy().into_owned(),
            auto_approve,
            ..AcpBridgeConfig::default()
        };
        if provider_explicit {
            acp_cfg.provider = Some(provider.clone());
        }
        if model_explicit {
            acp_cfg.model = Some(model.clone());
        }
        let res = run_stdio_acp_bridge(acp_cfg).await;
        server_task.abort();
        if let Err(err) = res {
            eprintln!("openma-host acp bridge error: {err}");
            std::process::exit(1);
        }
        return;
    }

    let addr: SocketAddr = bind_addr.parse().unwrap_or_else(|e| {
        eprintln!("invalid --bind '{bind_addr}': {e}");
        std::process::exit(2);
    });
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .unwrap_or_else(|e| {
            eprintln!("failed to bind {addr}: {e}");
            std::process::exit(1);
        });
    println!("openma-host v2 listening on http://{addr} (role={role:?})");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .expect("axum serve");
}

/// Parses `OPENMA_WORKER_VAULT_REF` (`workspace_id/vault_id/credential_id` or `vault_id/credential_id`,
/// defaulting workspace to `"default"`) for Vault-backed Worker <-> Control Plane HMAC auth (`INV-SEC7`).
fn parse_worker_vault_ref_from_env() -> Option<WorkerChannelVaultRef> {
    let raw = std::env::var("OPENMA_WORKER_VAULT_REF").ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parts: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    match parts.as_slice() {
        [ws, vlt, cred] => Some(WorkerChannelVaultRef {
            workspace_id: (*ws).to_string(),
            vault_id: (*vlt).to_string(),
            credential_id: (*cred).to_string(),
        }),
        [vlt, cred] => Some(WorkerChannelVaultRef {
            workspace_id: "default".to_string(),
            vault_id: (*vlt).to_string(),
            credential_id: (*cred).to_string(),
        }),
        _ => None,
    }
}

/// Parses `--mcp-server` CLI specs into normalized session `mcp_servers` JSON entries:
/// - Raw JSON object: `{"name":"docs","transport":{...}}`
/// - Streamable HTTP: `docs=https://mcp.example.com/mcp`
/// - Legacy SSE: `docs=sse+https://mcp.example.com/sse`
/// - Local stdio: `fs=stdio:node:/path/to/mcp-server.js` (colon-separated program & args)
/// - Built-in demo: `openma-docs`
fn parse_cli_mcp_server_spec(raw: &str) -> serde_json::Value {
    let trimmed = raw.trim();
    if trimmed.starts_with('{')
        && let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed)
    {
        return v;
    }
    if let Some((name, spec)) = trimmed.split_once('=') {
        let name = name.trim();
        let spec = spec.trim();
        if let Some(sse_url) = spec.strip_prefix("sse+") {
            return serde_json::json!({
                "name": name,
                "route": "cloud",
                "transport": { "type": "sse", "url": sse_url }
            });
        }
        if spec.starts_with("http://") || spec.starts_with("https://") {
            return serde_json::json!({
                "name": name,
                "route": "cloud",
                "transport": { "type": "streamable_http", "url": spec }
            });
        }
        if let Some(stdio_spec) = spec.strip_prefix("stdio:") {
            let mut parts = stdio_spec.split(':');
            if let Some(command) = parts.next() {
                let args: Vec<&str> = parts.collect();
                return serde_json::json!({
                    "name": name,
                    "route": "cloud",
                    "transport": { "type": "stdio", "command": command, "args": args }
                });
            }
        }
    }
    serde_json::Value::String(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_host_roles() {
        assert_eq!(HostRole::parse("all").unwrap(), HostRole::All);
        assert_eq!(HostRole::parse("api").unwrap(), HostRole::Api);
        assert_eq!(HostRole::parse("controller").unwrap(), HostRole::Controller);
        assert_eq!(HostRole::parse("mcp-bond").unwrap(), HostRole::McpBond);
        assert_eq!(HostRole::parse("env-bond").unwrap(), HostRole::EnvBond);
        assert_eq!(HostRole::parse("acp").unwrap(), HostRole::Acp);
        assert!(HostRole::parse("invalid").is_err());
    }
}
