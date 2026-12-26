//! Standalone `openma-acp` CLI binary: attaches any ACP 2.0 client (Martty, Zed, T3 Code)
//! over stdio to a remote or local Open Managed Agents v2 HTTP+SSE server.

#![forbid(unsafe_code)]

use openma_bond_acp::{AcpBridgeConfig, run_stdio_acp_bridge};

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut cfg = AcpBridgeConfig::default();

    if let Ok(url) = std::env::var("OPENMA_URL")
        && !url.trim().is_empty()
    {
        cfg.base_url = url;
    }
    if let Ok(key) = std::env::var("OPENMA_API_KEY")
        && !key.trim().is_empty()
    {
        cfg.api_key = key;
    }
    if let Ok(prov) = std::env::var("OPENMA_DEFAULT_PROVIDER")
        && !prov.trim().is_empty()
    {
        cfg.provider = Some(prov);
    }
    if let Ok(model) = std::env::var("OPENMA_DEFAULT_MODEL")
        && !model.trim().is_empty()
    {
        cfg.model = Some(model);
    }

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--url" if i + 1 < args.len() => {
                cfg.base_url = args[i + 1].clone();
                i += 2;
            }
            "--api-key" if i + 1 < args.len() => {
                cfg.api_key = args[i + 1].clone();
                i += 2;
            }
            "--agent-id" if i + 1 < args.len() => {
                cfg.agent_id = Some(args[i + 1].clone());
                i += 2;
            }
            "--provider" if i + 1 < args.len() => {
                cfg.provider = Some(args[i + 1].clone());
                i += 2;
            }
            "--model" if i + 1 < args.len() => {
                cfg.model = Some(args[i + 1].clone());
                i += 2;
            }
            "--cwd" | "--workdir" if i + 1 < args.len() => {
                cfg.default_cwd = args[i + 1].clone();
                i += 2;
            }
            "--auto-approve" => {
                cfg.auto_approve = true;
                i += 1;
            }
            "--help" | "-h" => {
                eprintln!(
                    "openma-acp — ACP 2.0 stdio bridge for Open Managed Agents v2\n\
                     USAGE:\n\
                       martty --agent openma-acp --agent-arg --url --agent-arg https://...\n\n\
                     OPTIONS:\n\
                       --url <base-url>     OpenMA v2 HTTP/SSE endpoint (or $OPENMA_URL)\n\
                       --api-key <key>      API key (or $OPENMA_API_KEY)\n\
                       --agent-id <id>      Reuse an existing OpenMA agent_id\n\
                       --provider <name>    Provider for auto-created agents\n\
                       --model <id>         Model for auto-created agents\n\
                       --cwd <dir>          Default workspace directory\n\
                       --auto-approve       Auto-approve remote hibernated tool calls"
                );
                return;
            }
            other => {
                eprintln!("unknown argument: {other}");
                std::process::exit(2);
            }
        }
    }

    if let Err(err) = run_stdio_acp_bridge(cfg).await {
        eprintln!("openma-acp fatal: {err}");
        std::process::exit(1);
    }
}
