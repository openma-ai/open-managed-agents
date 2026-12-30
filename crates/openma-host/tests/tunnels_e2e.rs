//! End-to-end HTTP integration tests for Reverse Tunnels & mTLS CA Certificates (`INV-S30`, `INV-L30`, `INV-SEC6`).

use std::sync::Arc;

use openma_core::pomdp::tiering::base64_encode;
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_storage::StoragePort;
use openma_storage::sqlx_store::SqlxSqliteStorage;
use serde_json::json;

fn build_synthetic_x509_pem(not_after_utc: &[u8]) -> String {
    let mut validity = Vec::new();
    let nb = b"260101000000Z";
    validity.push(0x17);
    validity.push(nb.len() as u8);
    validity.extend_from_slice(nb);
    validity.push(0x17);
    validity.push(not_after_utc.len() as u8);
    validity.extend_from_slice(not_after_utc);

    let mut tbs = Vec::new();
    tbs.extend_from_slice(&[0x02, 0x01, 0x01]);
    tbs.extend_from_slice(&[0x30, 0x00]);
    tbs.extend_from_slice(&[0x30, 0x00]);
    tbs.push(0x30);
    tbs.push(validity.len() as u8);
    tbs.extend_from_slice(&validity);

    let mut der = vec![0x30, (tbs.len() + 2) as u8, 0x30, tbs.len() as u8];
    der.extend_from_slice(&tbs);

    format!(
        "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
        base64_encode(&der)
    )
}

#[tokio::test]
async fn tunnels_http_lifecycle_token_rotation_ca_validation_and_archive_fencing_e2e() {
    let storage = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite in-memory"),
    );
    storage.migrate().await.expect("migrate v2 kernel");
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("oma_test_key", "ws_tnl", "subj_tnl"));
    let state = AppState::new(storage.clone(), auth);
    let app = build_router(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    // 1. Provision tunnel
    let create_resp = client
        .post(format!("{base}/v1/tunnels"))
        .header("x-api-key", "oma_test_key")
        .json(&json!({ "display_name": "Prod Private VPC" }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), 201);
    let created: serde_json::Value = create_resp.json().await.unwrap();
    let tid = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["type"], "tunnel");
    assert_eq!(created["display_name"], "Prod Private VPC");
    assert!(created["domain"].as_str().unwrap().starts_with(&tid));
    assert!(created["archived_at"].is_null());

    // Ensure raw bearer token is NEVER stored in the underlying `bonds` table (INV-SEC6).
    let stored_bond = storage
        .get_bond("ws_tnl", &tid)
        .await
        .unwrap()
        .expect("tunnel persisted in bonds table");
    let stored_str = serde_json::to_string(&stored_bond).unwrap();
    assert!(
        !stored_str.contains("tnl_tok_"),
        "raw connector token must never be persisted: {stored_str}"
    );

    // 2. Reveal token & verify constant-time validation
    let rev1: serde_json::Value = client
        .post(format!("{base}/v1/tunnels/{tid}/reveal_token"))
        .header("x-api-key", "oma_test_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tok1 = rev1["tunnel_token"].as_str().unwrap().to_string();
    assert!(tok1.starts_with("tnl_tok_"));
    assert_eq!(rev1["type"], "tunnel_token");
    assert_eq!(rev1["token_generation"], 1);

    let v1: serde_json::Value = client
        .post(format!("{base}/v1/tunnels/{tid}/verify_token"))
        .header("x-api-key", "oma_test_key")
        .json(&json!({ "tunnel_token": tok1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(v1["valid"], true);

    // 3. Rotate token -> old token immediately invalidated, new token accepted!
    let rot1: serde_json::Value = client
        .post(format!("{base}/v1/tunnels/{tid}/rotate_token"))
        .header("x-api-key", "oma_test_key")
        .json(&json!({ "reason": "scheduled quarterly rotation" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tok2 = rot1["tunnel_token"].as_str().unwrap().to_string();
    assert_ne!(tok1, tok2);
    assert_eq!(rot1["token_generation"], 2);

    let v_old: serde_json::Value = client
        .post(format!("{base}/v1/tunnels/{tid}/verify_token"))
        .header("x-api-key", "oma_test_key")
        .json(&json!({ "tunnel_token": tok1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(v_old["valid"], false);

    let v_new: serde_json::Value = client
        .post(format!("{base}/v1/tunnels/{tid}/verify_token"))
        .header("x-api-key", "oma_test_key")
        .json(&json!({ "tunnel_token": tok2 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(v_new["valid"], true);

    // 4. Reject private-key PEM & invalid DER fail-closed (INV-SEC6)
    let bad_priv = client
        .post(format!("{base}/v1/tunnels/{tid}/certificates"))
        .header("x-api-key", "oma_test_key")
        .json(&json!({
            "ca_certificate_pem": "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_priv.status(), 400);

    let bad_der = client
        .post(format!("{base}/v1/tunnels/{tid}/certificates"))
        .header("x-api-key", "oma_test_key")
        .json(&json!({
            "ca_certificate_pem": "-----BEGIN CERTIFICATE-----\nAQIDBA==\n-----END CERTIFICATE-----"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_der.status(), 400);

    // 5. Register valid public CA cert -> verify fingerprint, expires_at, list, get, archive
    let valid_pem = build_synthetic_x509_pem(b"310630120000Z");
    let cert_resp = client
        .post(format!("{base}/v1/tunnels/{tid}/certificates"))
        .header("x-api-key", "oma_test_key")
        .json(&json!({ "ca_certificate_pem": valid_pem }))
        .send()
        .await
        .unwrap();
    assert_eq!(cert_resp.status(), 201);
    let cert: serde_json::Value = cert_resp.json().await.unwrap();
    let cid = cert["id"].as_str().unwrap().to_string();
    assert_eq!(cert["type"], "tunnel_certificate");
    assert_eq!(cert["tunnel_id"], tid);
    assert_eq!(cert["fingerprint"].as_str().unwrap().len(), 64);
    assert_eq!(cert["expires_at"], "2031-06-30T12:00:00Z");

    let arch_cert: serde_json::Value = client
        .post(format!("{base}/v1/tunnels/{tid}/certificates/{cid}/archive"))
        .header("x-api-key", "oma_test_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(arch_cert["archived_at"].is_string());

    let active_certs: serde_json::Value = client
        .get(format!("{base}/v1/tunnels/{tid}/certificates"))
        .header("x-api-key", "oma_test_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(active_certs["data"].as_array().unwrap().len(), 0);

    let all_certs: serde_json::Value = client
        .get(format!(
            "{base}/v1/tunnels/{tid}/certificates?include_archived=true"
        ))
        .header("x-api-key", "oma_test_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(all_certs["data"].as_array().unwrap().len(), 1);

    // 6. Archive tunnel -> absorbing archive blocks reveal, rotate, cert registration, and verify_token
    let arch_resp = client
        .post(format!("{base}/v1/tunnels/{tid}/archive"))
        .header("x-api-key", "oma_test_key")
        .send()
        .await
        .unwrap();
    assert_eq!(arch_resp.status(), 200);
    let archived: serde_json::Value = arch_resp.json().await.unwrap();
    assert!(archived["archived_at"].is_string());

    assert_eq!(
        client
            .post(format!("{base}/v1/tunnels/{tid}/reveal_token"))
            .header("x-api-key", "oma_test_key")
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(
        client
            .post(format!("{base}/v1/tunnels/{tid}/rotate_token"))
            .header("x-api-key", "oma_test_key")
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(
        client
            .post(format!("{base}/v1/tunnels/{tid}/certificates"))
            .header("x-api-key", "oma_test_key")
            .json(&json!({ "ca_certificate_pem": valid_pem }))
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    let v_after_archive: serde_json::Value = client
        .post(format!("{base}/v1/tunnels/{tid}/verify_token"))
        .header("x-api-key", "oma_test_key")
        .json(&json!({ "tunnel_token": tok2 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(v_after_archive["valid"], false);
    assert_eq!(v_after_archive["archived"], true);

    srv.abort();
}
