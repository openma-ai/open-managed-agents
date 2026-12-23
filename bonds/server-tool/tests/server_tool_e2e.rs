use std::sync::Arc;

use async_trait::async_trait;
use axum::http::header;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Router;
use openma_bond_server_tool::{
    SearchBackend, SearchResultItem, ServerToolExecutor, ServerToolPolicy,
    UnconfiguredSearchBackend,
};
use openma_core::bonds::{ServerToolRequest, ServerToolResponse};
use tokio::net::TcpListener;

struct StaticSearchBackend;

#[async_trait]
impl SearchBackend for StaticSearchBackend {
    async fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchResultItem>, String> {
        Ok(vec![
            SearchResultItem {
                title: format!("OpenMA v2 Docs ({query})"),
                url: "https://docs.openma.ai/v2/architecture".to_string(),
                snippet: "Five-Ring Onion + Shielded POMDP".to_string(),
            },
            SearchResultItem {
                title: "Blocked Evil Site".to_string(),
                url: "https://evil.example.net/phish".to_string(),
                snippet: "should be filtered by allowed_hosts".to_string(),
            },
        ]
        .into_iter()
        .take(limit)
        .collect())
    }
}

#[tokio::test]
async fn server_tool_ssrf_shield_denies_metadata_private_ips_schemes_and_disallowed_hosts() {
    let exec = ServerToolExecutor::new(
        ServerToolPolicy::default(),
        Arc::new(UnconfiguredSearchBackend),
    );

    for bad_url in [
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8080/secret",
        "http://[::1]:8080/secret",
        "http://10.0.0.5/internal",
        "http://localhost/admin",
        "file:///etc/passwd",
        "https://evil.example.com/data",
    ] {
        let resp = exec
            .execute(&ServerToolRequest {
                call_id: "call_ssrf".to_string(),
                tool_name: "web_fetch".to_string(),
                workspace_id: "ws_1".to_string(),
                session_id: "sess_1".to_string(),
                allowed_hosts: vec!["*.openma.ai".to_string()],
                input: serde_json::json!({ "url": bad_url }),
            })
            .await;
        assert!(
            matches!(resp, ServerToolResponse::Denied { .. }),
            "expected SSRF/allowlist Denied for `{bad_url}`, got {resp:?}"
        );
    }
}

#[tokio::test]
async fn server_tool_web_fetch_extracts_html_to_markdown_and_blocks_redirects() {
    let app = Router::new()
        .route(
            "/doc",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                    "<html><head><style>body{color:red}</style><script>alert(1)</script></head>\
                     <body><h1>OpenMA v2</h1><p>Pure Rust &amp; ILVM.</p></body></html>",
                )
                    .into_response()
            }),
        )
        .route(
            "/redir",
            get(|| async {
                (
                    axum::http::StatusCode::FOUND,
                    [(header::LOCATION, "http://169.254.169.254/latest/meta-data/")],
                )
                    .into_response()
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let exec = ServerToolExecutor::new(
        ServerToolPolicy {
            allow_loopback_for_testing: true,
            max_response_bytes: 1024,
            default_timeout_ms: 5_000,
        },
        Arc::new(StaticSearchBackend),
    );

    // 1. Clean HTML -> Markdown extraction with scripts/styles stripped
    let ok = exec
        .execute(&ServerToolRequest {
            call_id: "call_fetch_1".to_string(),
            tool_name: "web_fetch".to_string(),
            workspace_id: "ws_1".to_string(),
            session_id: "sess_1".to_string(),
            allowed_hosts: vec!["127.0.0.1".to_string()],
            input: serde_json::json!({ "url": format!("http://{addr}/doc") }),
        })
        .await;
    match ok {
        ServerToolResponse::Ok { output, metadata } => {
            let md = output["content_markdown"].as_str().unwrap();
            assert!(md.contains("# OpenMA v2"), "got md: {md}");
            assert!(md.contains("Pure Rust & ILVM."), "got md: {md}");
            assert!(!md.contains("alert(1)"), "script must be stripped");
            assert!(!md.contains("color:red"), "style must be stripped");
            assert_eq!(metadata.get("untrusted_external_data").map(String::as_str), Some("true"));
        }
        other => panic!("expected Ok, got {other:?}"),
    }

    // 2. Redirect to metadata IP blocked fail-closed!
    let redir = exec
        .execute(&ServerToolRequest {
            call_id: "call_fetch_redir".to_string(),
            tool_name: "web_fetch".to_string(),
            workspace_id: "ws_1".to_string(),
            session_id: "sess_1".to_string(),
            allowed_hosts: vec!["127.0.0.1".to_string()],
            input: serde_json::json!({ "url": format!("http://{addr}/redir") }),
        })
        .await;
    assert!(matches!(redir, ServerToolResponse::Denied { .. }));

    // 3. web_search enforces allowed_hosts filter on results
    let search = exec
        .execute(&ServerToolRequest {
            call_id: "call_search_1".to_string(),
            tool_name: "web_search".to_string(),
            workspace_id: "ws_1".to_string(),
            session_id: "sess_1".to_string(),
            allowed_hosts: vec!["*.openma.ai".to_string()],
            input: serde_json::json!({ "query": "POMDP", "limit": 5 }),
        })
        .await;
    match search {
        ServerToolResponse::Ok { output, .. } => {
            let results = output["results"].as_array().unwrap();
            assert_eq!(results.len(), 1);
            assert_eq!(results[0]["url"], "https://docs.openma.ai/v2/architecture");
        }
        other => panic!("expected Ok search, got {other:?}"),
    }

    srv.abort();
}
