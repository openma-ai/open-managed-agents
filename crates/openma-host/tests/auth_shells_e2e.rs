//! E2E tests for Ring 3 Pluggable Production Auth Shells (`ApiKeyAuthShell`, `JwtAuthShell`,
//! `TrustedProxyAuthShell`, `CompositeAuthShell`) and `GET /v1/auth/session` over live HTTP.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use openma_host::api::{AppState, build_router};
use openma_host::auth::{
    ApiKeyAuthShell, AuthShell, CompositeAuthShell, JwtAuthShell, TrustedProxyAuthShell,
    base64url_encode,
};
use openma_storage::memory::InMemoryStorage;
use tokio::net::TcpListener;

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[tokio::test]
async fn composite_auth_shell_serves_api_key_oidc_jwt_cookie_and_bff_proxy_headers_e2e() {
    let storage = Arc::new(InMemoryStorage::new());
    let jwt_shell = JwtAuthShell::new(b"jwt-super-secret-256-bits".to_vec())
        .with_issuer("https://sso.openma.ai")
        .with_audience("openma-console")
        .with_cookie_name("openma_session");
    let proxy_secret = b"bff-proxy-hmac-secret";
    let composite = Arc::new(CompositeAuthShell::new(vec![
        Arc::new(TrustedProxyAuthShell::new(proxy_secret.to_vec())),
        Arc::new(jwt_shell.clone()),
        Arc::new(ApiKeyAuthShell::new().with_key("oma_test_key", "ws_api", "sdk_bot")),
    ]));

    let app = build_router(AppState::new(storage, composite));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("http://{addr}/v1/auth/session");
    let now = now_unix_secs();

    // 1. Missing credentials fail closed with 401
    let unauth = client.get(&url).send().await.unwrap();
    assert_eq!(unauth.status().as_u16(), 401);

    // 2. Static API key authenticates cleanly
    let api_res = client
        .get(&url)
        .header("x-api-key", "oma_test_key")
        .send()
        .await
        .unwrap();
    assert_eq!(api_res.status().as_u16(), 200);
    let api_body: serde_json::Value = api_res.json().await.unwrap();
    assert_eq!(api_body["authenticated"], true);
    assert_eq!(api_body["workspace_id"], "ws_api");
    assert_eq!(api_body["subject_id"], "sdk_bot");

    // 3. Valid OIDC / HS256 JWT in `Authorization: Bearer` authenticates and binds org_id -> workspace_id
    let valid_jwt = jwt_shell.sign_hs256_jwt(&serde_json::json!({
        "sub": "usr_alice",
        "iss": "https://sso.openma.ai",
        "aud": ["openma-console", "openma-api"],
        "org_id": "ws_enterprise",
        "allowed_workspaces": ["ws_enterprise", "ws_staging"],
        "scope": "agents:read agents:write",
        "exp": now + 600,
    }));
    let jwt_res = client
        .get(&url)
        .header("authorization", format!("Bearer {valid_jwt}"))
        .send()
        .await
        .unwrap();
    assert_eq!(jwt_res.status().as_u16(), 200);
    let jwt_body: serde_json::Value = jwt_res.json().await.unwrap();
    assert_eq!(jwt_body["subject_id"], "usr_alice");
    assert_eq!(jwt_body["workspace_id"], "ws_enterprise");
    assert_eq!(
        jwt_body["scopes"],
        serde_json::json!(["agents:read", "agents:write"])
    );

    // 4. Allowed workspace switch via `x-openma-workspace` succeeds, unauthorized workspace fails closed!
    let ws_ok = client
        .get(&url)
        .header("authorization", format!("Bearer {valid_jwt}"))
        .header("x-openma-workspace", "ws_staging")
        .send()
        .await
        .unwrap();
    assert_eq!(ws_ok.status().as_u16(), 200);
    let ws_ok_body: serde_json::Value = ws_ok.json().await.unwrap();
    assert_eq!(ws_ok_body["workspace_id"], "ws_staging");

    let ws_denied = client
        .get(&url)
        .header("authorization", format!("Bearer {valid_jwt}"))
        .header("x-openma-workspace", "ws_victim_tenant")
        .send()
        .await
        .unwrap();
    assert_eq!(ws_denied.status().as_u16(), 401);

    // 5. HttpOnly Cookie (`Cookie: openma_session=<jwt>`) authenticates cleanly
    let cookie_res = client
        .get(&url)
        .header("cookie", format!("theme=dark; openma_session={valid_jwt}"))
        .send()
        .await
        .unwrap();
    assert_eq!(cookie_res.status().as_u16(), 200);
    let cookie_body: serde_json::Value = cookie_res.json().await.unwrap();
    assert_eq!(cookie_body["subject_id"], "usr_alice");

    // 6. Anti-forgery checks: `alg: none`, wrong signature, expired `exp`, wrong `iss` ALL reject!
    let alg_none_tok = format!(
        "{}.{}.",
        base64url_encode(br#"{"alg":"none","typ":"JWT"}"#),
        base64url_encode(
            serde_json::to_vec(&serde_json::json!({
                "sub": "attacker",
                "iss": "https://sso.openma.ai",
                "aud": "openma-console",
                "exp": now + 600
            }))
            .unwrap()
            .as_slice()
        )
    );
    let expired_jwt = jwt_shell.sign_hs256_jwt(&serde_json::json!({
        "sub": "usr_old",
        "iss": "https://sso.openma.ai",
        "aud": "openma-console",
        "exp": now - 600,
    }));
    let wrong_iss_jwt = jwt_shell.sign_hs256_jwt(&serde_json::json!({
        "sub": "usr_evil",
        "iss": "https://evil.example.com",
        "aud": "openma-console",
        "exp": now + 600,
    }));
    let wrong_sig_jwt = JwtAuthShell::new(b"wrong-secret".to_vec()).sign_hs256_jwt(
        &serde_json::json!({
            "sub": "usr_forged",
            "iss": "https://sso.openma.ai",
            "aud": "openma-console",
            "exp": now + 600,
        }),
    );

    for bad_tok in [alg_none_tok, expired_jwt, wrong_iss_jwt, wrong_sig_jwt] {
        let resp = client
            .get(&url)
            .header("authorization", format!("Bearer {bad_tok}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 401);
    }

    // 7. Signed Better Auth / BFF TrustedProxy headers authenticate, tampered/expired fail closed!
    let proxy_hdrs = TrustedProxyAuthShell::sign_proxy_headers(
        proxy_secret,
        "usr_bff_bob",
        "ws_bff",
        now + 120,
        &["sessions:*", "agents:read"],
    );
    let mut req_builder = client.get(&url);
    for (k, v) in &proxy_hdrs {
        req_builder = req_builder.header(k.as_str(), v.as_str());
    }
    let proxy_res = req_builder.send().await.unwrap();
    assert_eq!(proxy_res.status().as_u16(), 200);
    let proxy_body: serde_json::Value = proxy_res.json().await.unwrap();
    assert_eq!(proxy_body["subject_id"], "usr_bff_bob");
    assert_eq!(proxy_body["workspace_id"], "ws_bff");

    // Tampering workspace invalidates HMAC signature immediately
    let mut tampered = client.get(&url);
    for (k, v) in &proxy_hdrs {
        let val = if k == "x-openma-proxy-workspace" {
            "ws_tampered"
        } else {
            v.as_str()
        };
        tampered = tampered.header(k.as_str(), val);
    }
    let tampered_res = tampered.send().await.unwrap();
    assert_eq!(tampered_res.status().as_u16(), 401);

    // Direct unit check on expired proxy assertion
    let expired_proxy = TrustedProxyAuthShell::new(proxy_secret.to_vec());
    let mut hdr_map = axum::http::HeaderMap::new();
    for (k, v) in TrustedProxyAuthShell::sign_proxy_headers(
        proxy_secret,
        "usr_old",
        "ws_bff",
        now - 120,
        &["*"],
    ) {
        hdr_map.insert(
            axum::http::header::HeaderName::from_bytes(k.as_bytes()).unwrap(),
            axum::http::HeaderValue::from_str(&v).unwrap(),
        );
    }
    let exp_err = expired_proxy.authenticate(&hdr_map).unwrap_err();
    assert_eq!(exp_err.code, "proxy_signature_expired");

    srv_task.abort();
}
