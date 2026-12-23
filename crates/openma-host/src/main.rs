//! Open Managed Agents v2 Host Binary (`--role=all|api|brain|env-bond`).
//!
//! Stage 0 clean entrypoint validating configuration parsing, v2 DDL emission,
//! and kernel/storage wiring before Stage 1 `axum` + `sqlx` live binding.

#![forbid(unsafe_code)]

use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use openma_storage::memory::InMemoryStorage;
use openma_storage::{ThreadKey, ThreadStoragePort};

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

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut role = HostRole::All;
    let mut emit_ddl: Option<SqlDialect> = None;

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
            "--emit-ddl" if i + 1 < args.len() => {
                emit_ddl = Some(parse_dialect(&args[i + 1]).unwrap_or_else(|e| {
                    eprintln!("error: {e}");
                    std::process::exit(2);
                }));
                i += 2;
            }
            "--help" | "-h" => {
                println!(
                    "openma-host v2\n  --role <all|api|brain|env-bond>\n  --emit-ddl <postgres|mysql|sqlite|d1>"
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

    // Smoke-verify in-memory kernel wiring on Stage 0 startup.
    let mut storage = InMemoryStorage::new();
    let key = ThreadKey::new("ws_boot", "sess_boot", "main");
    let head = storage.ensure_thread(&key, 0).expect("boot ensure_thread");
    println!(
        "openma-host v2 ready (role={role:?}, boot_thread={}, phase={})",
        head.thread_id, head.phase
    );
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
