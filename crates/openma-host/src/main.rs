//! Open Managed Agents v2 Host Binary (`--role=all|api|controller|mcp-bond|env-bond`, `--trial "<prompt>"`).

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use openma_bond_matter::{MatterChannelStore, SqlxSqliteMatterStore};
use openma_bond_mcp::{
    CompositeMcpTransport, McpBondStore, McpBondWorker, McpTransportPolicy, McpWorkerConfig,
    SqlxMysqlMcpBondStore, SqlxPostgresMcpBondStore, SqlxSqliteMcpBondStore,
};
use openma_bond_server_tool::ServerToolPolicy;
use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::{
    CodeModeBondPortAdapter, LocalEnvironmentBondFactory, LocalLogMatterClient,
    MatterBondPortAdapter, McpBondPortAdapter, RemoteEnvironmentBondFactory,
    ServerToolBondPortAdapter, VaultMcpCredentialProvider,
};
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::model_port::DefaultModelPort;
use openma_host::ports::EnvironmentBondFactory;
use openma_storage::{LocalFsBlobStore, StoragePort};
use openma_storage::sqlx_store::{SqlxMysqlStorage, SqlxPostgresStorage, SqlxSqliteStorage};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostRole {
    All,
    Api,
    Controller,
    McpBond,
    EnvBond,
}

impl HostRole {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "all" => Ok(Self::All),
            "api" => Ok(Self::Api),
            "controller" => Ok(Self::Controller),
            "mcp-bond" => Ok(Self::McpBond),
            "env-bond" => Ok(Self::EnvBond),
            other => Err(format!(
                "invalid --role '{other}'; expected one of: all, api, controller, mcp-bond, env-bond"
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

async fn connect_storage(
    db_url: &str,
) -> Result<
    (
        Arc<dyn StoragePort>,
        Option<Arc<dyn McpBondStore>>,
        Option<Arc<dyn MatterChannelStore>>,
    ),
    String,
> {
    if db_url.starts_with("postgres://") || db_url.starts_with("postgresql://") {
        let s = SqlxPostgresStorage::connect(db_url)
            .await
            .map_err(|e| e.to_string())?;
        let mcp = SqlxPostgresMcpBondStore::from_pool(s.pool().clone())
            .await
            .map_err(|e| e.to_string())?;
        Ok((Arc::new(s), Some(Arc::new(mcp)), None))
    } else if db_url.starts_with("mysql://") {
        let s = SqlxMysqlStorage::connect(db_url)
            .await
            .map_err(|e| e.to_string())?;
        let mcp = SqlxMysqlMcpBondStore::from_pool(s.pool().clone())
            .await
            .map_err(|e| e.to_string())?;
        Ok((Arc::new(s), Some(Arc::new(mcp)), None))
    } else {
        let s = SqlxSqliteStorage::connect(db_url)
            .await
            .map_err(|e| e.to_string())?;
        let mcp = SqlxSqliteMcpBondStore::from_pool(s.pool().clone())
            .await
            .map_err(|e| e.to_string())?;
        let matter = SqlxSqliteMatterStore::from_pool(s.pool().clone())
            .await
            .map_err(|e| e.to_string())?;
        Ok((Arc::new(s), Some(Arc::new(mcp)), Some(Arc::new(matter))))
    }
}

async fn run_local_trial(
    storage: Arc<dyn StoragePort>,
    mcp_store: Option<Arc<dyn McpBondStore>>,
    workdir: PathBuf,
    provider: &str,
    model: &str,
    mcp_servers: &[String],
    prompt: &str,
    hot_wait_override_ms: Option<u64>,
) {
    let api_key = "oma_trial_local";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_trial", "local_operator"));
    let mut state = AppState::new(storage.clone(), auth);
    let mcp_port = mcp_store
        .as_ref()
        .map(|ms| Arc::new(McpBondPortAdapter::new(ms.clone())) as Arc<dyn openma_host::ports::McpBondPort>);
    if let Some(ref mp) = mcp_port {
        state = state.with_mcp_port(mp.clone());
    }

    let env_factory = Arc::new(LocalEnvironmentBondFactory::new(workdir.clone()));
    let mut controller_cfg = ControllerConfig::from_env();
    controller_cfg.owner_id = "controller_trial_1".to_string();
    if let Some(ms) = hot_wait_override_ms {
        controller_cfg.hot_wait_window = Duration::from_millis(ms);
    }
    let mut controller_runner = EpisodeController::new(
        storage.clone(),
        state.doorbell.clone(),
        state.controller_wake.clone(),
        Arc::new(DefaultModelPort::new()),
        env_factory,
        controller_cfg,
    );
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
    let mut mcp_shutdown_tx = None;
    let mut mcp_task = None;
    if let Some(ms) = mcp_store {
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
        mcp_task = Some(tokio::spawn(worker.run_until(async move {
            let _ = rx.await;
        })));
        mcp_shutdown_tx = Some(tx);
    }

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
                if let Some(data) = line.strip_prefix("data:") {
                    if let Ok(ev) = serde_json::from_str::<serde_json::Value>(data.trim()) {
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
    if let Some(tx) = mcp_shutdown_tx {
        let _ = tx.send(());
    }
    if let Some(t) = mcp_task {
        let _ = t.await;
    }
    server_task.abort();
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut role = HostRole::All;
    let mut emit_ddl: Option<SqlDialect> = None;
    let mut db_url = std::env::var("OPENMA_DB_URL").unwrap_or_else(|_| "sqlite::memory:".into());
    let mut bind_addr =
        std::env::var("OPENMA_BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:8787".into());
    let mut api_key =
        std::env::var("OPENMA_API_KEY").unwrap_or_else(|_| "oma_dev_local".into());
    let mut workdir = std::env::temp_dir().join("openma-v2-sandboxes");
    let mut env_bond_url = std::env::var("OPENMA_ENV_BOND_URL").ok();
    let mut hot_wait_override_ms: Option<u64> = None;
    let mut trial_prompt: Option<String> = None;
    let mut mcp_servers: Vec<String> = Vec::new();
    let mut provider = "local-demo".to_string();
    let mut model = "local-demo-v2".to_string();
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
                i += 2;
            }
            "--env-bond-url" if i + 1 < args.len() => {
                env_bond_url = Some(args[i + 1].clone());
                i += 2;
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
                i += 2;
            }
            "--model" if i + 1 < args.len() => {
                model = args[i + 1].clone();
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
                    "openma-host v2\n  --role <all|api|controller|mcp-bond|env-bond>\n  --db <sqlite::memory:|sqlite://...|postgres://...|mysql://...>\n  --bind <127.0.0.1:8787>\n  --api-key <key>\n  --workdir <sandbox_root_dir>\n  --env-bond-url <http://127.0.0.1:8790>\n  --hot-wait-ms <ms> (or OPENMA_HOT_WAIT_MS; runtime hot-wait window before Cold Hibernation, default 30000; 0 parks immediately)\n  --trial <prompt> [--mcp-server openma-docs] [--provider local-demo|anthropic|openai|gemini] [--model <id>]\n  --emit-ddl <postgres|mysql|sqlite|d1>\n  --smoke"
                );
                return;
            }
            other => {
                eprintln!("unknown argument: {other}");
                std::process::exit(2);
            }
        }
    }

    if let Some(dialect) = emit_ddl {
        for stmt in render_v2_kernel_ddl(dialect) {
            println!("{stmt}\n");
        }
        return;
    }

    let (storage, mcp_store, matter_store) = connect_storage(&db_url).await.unwrap_or_else(|e| {
        eprintln!("failed to connect storage: {e}");
        std::process::exit(1);
    });

    if let Some(prompt) = trial_prompt {
        run_local_trial(
            storage,
            mcp_store,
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
        println!("openma-host v2 smoke ok (role={role:?}, db={db_url})");
        return;
    }

    let auth = Arc::new(ApiKeyAuthShell::new().with_key(&api_key, "default", "operator"));
    let blob_dir = std::env::var("OPENMA_BLOB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| workdir.join(".openma-blobs"));
    let mut state = AppState::new(storage.clone(), auth)
        .with_code_mode_port(Arc::new(CodeModeBondPortAdapter::new(storage.clone())))
        .with_server_tool_port(Arc::new(ServerToolBondPortAdapter::new(
            ServerToolPolicy::default(),
        )));
    if let Ok(fs_blobs) = LocalFsBlobStore::new(&blob_dir) {
        state = state.with_blob_store(Arc::new(fs_blobs));
    }
    let mcp_port = mcp_store
        .as_ref()
        .map(|ms| Arc::new(McpBondPortAdapter::new(ms.clone())) as Arc<dyn openma_host::ports::McpBondPort>);
    if let Some(ref mp) = mcp_port {
        state = state.with_mcp_port(mp.clone());
    }
    if let Some(ms) = matter_store {
        state = state.with_matter_port(Arc::new(MatterBondPortAdapter::new(
            storage.clone(),
            ms,
            Arc::new(LocalLogMatterClient),
        )));
    }

    if matches!(role, HostRole::All | HostRole::Controller) {
        let env_factory: Arc<dyn EnvironmentBondFactory> = match env_bond_url {
            Some(url) => Arc::new(RemoteEnvironmentBondFactory::new(url)),
            None => Arc::new(LocalEnvironmentBondFactory::new(workdir)),
        };
        let mut controller_cfg = ControllerConfig::from_env();
        if let Some(ms) = hot_wait_override_ms {
            controller_cfg.hot_wait_window = Duration::from_millis(ms);
        }
        let mut controller = EpisodeController::new(
            storage.clone(),
            state.doorbell.clone(),
            state.controller_wake.clone(),
            Arc::new(DefaultModelPort::new()),
            env_factory,
            controller_cfg,
        );
        if let Some(ref mp) = mcp_port {
            controller = controller.with_mcp_port(
                mp.clone(),
                state.mcp_wake.clone(),
                state.mcp_ready_notify.clone(),
            );
        }
        tokio::spawn(Arc::new(controller).run_until(std::future::pending()));
    }

    if matches!(role, HostRole::All | HostRole::McpBond) {
        if let Some(ms) = mcp_store {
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
    }

    let app = build_router(state);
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
        assert!(HostRole::parse("invalid").is_err());
    }
}
