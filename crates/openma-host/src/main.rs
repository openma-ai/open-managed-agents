//! Open Managed Agents v2 Host Binary (`--role=all|api|brain|env-bond`).

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::sync::Arc;

use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_storage::StoragePort;
use openma_storage::sqlx_store::{SqlxMysqlStorage, SqlxPostgresStorage, SqlxSqliteStorage};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostRole {
    All,
    Api,
    Brain,
    EnvBond,
}

impl HostRole {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "all" => Ok(Self::All),
            "api" => Ok(Self::Api),
            "brain" => Ok(Self::Brain),
            "env-bond" => Ok(Self::EnvBond),
            other => Err(format!(
                "invalid --role '{other}'; expected one of: all, api, brain, env-bond"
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

async fn connect_storage(db_url: &str) -> Result<Arc<dyn StoragePort>, String> {
    if db_url.starts_with("postgres://") || db_url.starts_with("postgresql://") {
        let s = SqlxPostgresStorage::connect(db_url)
            .await
            .map_err(|e| e.to_string())?;
        Ok(Arc::new(s))
    } else if db_url.starts_with("mysql://") {
        let s = SqlxMysqlStorage::connect(db_url)
            .await
            .map_err(|e| e.to_string())?;
        Ok(Arc::new(s))
    } else {
        let s = SqlxSqliteStorage::connect(db_url)
            .await
            .map_err(|e| e.to_string())?;
        Ok(Arc::new(s))
    }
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
                    "openma-host v2\n  --role <all|api|brain|env-bond>\n  --db <sqlite::memory:|sqlite://...|postgres://...|mysql://...>\n  --bind <127.0.0.1:8787>\n  --api-key <key>\n  --emit-ddl <postgres|mysql|sqlite|d1>\n  --smoke"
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

    let storage = connect_storage(&db_url).await.unwrap_or_else(|e| {
        eprintln!("failed to connect storage: {e}");
        std::process::exit(1);
    });

    if smoke_only {
        println!("openma-host v2 smoke ok (role={role:?}, db={db_url})");
        return;
    }

    let auth = Arc::new(ApiKeyAuthShell::new().with_key(&api_key, "default", "operator"));
    let app = build_router(AppState::new(storage, auth));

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_host_roles() {
        assert_eq!(HostRole::parse("all").unwrap(), HostRole::All);
        assert_eq!(HostRole::parse("api").unwrap(), HostRole::Api);
        assert_eq!(HostRole::parse("brain").unwrap(), HostRole::Brain);
        assert_eq!(HostRole::parse("env-bond").unwrap(), HostRole::EnvBond);
        assert!(HostRole::parse("invalid").is_err());
    }
}
