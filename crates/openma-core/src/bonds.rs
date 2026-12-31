//! Language-agnostic outer Bond, Auth, and ModelPort wire contracts.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Outer Auth principal injected by the pluggable Auth shell (Rust API Key / OIDC / JWT / external GW).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthPrincipal {
    pub workspace_id: String,
    pub subject_id: String,
    pub scopes: Vec<String>,
}

/// `pi`-style `(provider, model)` descriptor — kernel carries zero vendor SDKs.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ModelDescriptor {
    pub provider: String,
    pub model: String,
    pub provider_config_id: Option<String>,
}

/// First-class outer Bond categories — all isolated by language-agnostic wire contracts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BondKind {
    Environment,
    ServerTool,
    Mcp,
    Channel,
}

/// Pinned MCP Bond tool descriptor enforcing schema-hash anti-rug-pull & lazy context injection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpPinnedTool {
    pub name: String,
    pub short_summary: String,
    pub schema_sha256: String,
    pub effect_class: crate::pomdp::ActionEffectClass,
}

/// Context-injection discipline for MCP Bonds inside `BeliefEstimator`:
/// - Never dump full schemas of every connected MCP server blindly into system prompt (lazy discovery).
/// - Always pin `catalog_sha256` per episode to catch mid-session MCP schema rug-pull mutations.
/// - Always frame MCP descriptions/resources/results as untrusted external data outside system instructions.
/// - Always bound raw observation payload size before projecting into `Belief`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpBondContextPolicy {
    pub bond_id: String,
    pub catalog_sha256: String,
    pub lazy_schema_discovery: bool,
    pub max_observation_bytes: usize,
    pub pinned_tools: Vec<McpPinnedTool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BondDescriptor {
    pub bond_id: String,
    pub kind: BondKind,
    pub endpoint: String,
    pub capabilities: Vec<String>,
}

use crate::env_layers::{EnvLayerStackPlan, EnvPrepStrategy};

/// Language-agnostic Environment Bond wire request (CRI/CSI for Agent Sandboxes).
/// Shared identically across Rust native (`local`/`docker`/`oma worker`), TS cloud sandbox
/// bridge (`bonds/env-bond-ts`), Python GPU/Ray adapters, and Go Kata/Firecracker adapters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum EnvironmentBondRequest {
    /// Phase 1: Resolve a SandboxNative / BuildKit / Snapshot Single-Flight layer stack
    /// (`Base -> EnvPackages -> GitHub Repo Overlays`) BEFORE sandbox provisioning (`INV-S19`).
    ResolveLayerStack {
        workspace_id: String,
        #[serde(default)]
        strategy: EnvPrepStrategy,
        #[serde(default)]
        sandbox_native_available: Option<bool>,
        #[serde(default)]
        buildkit_available: Option<bool>,
        plan: EnvLayerStackPlan,
    },
    Provision {
        template_id: String,
        workspace_id: String,
        session_id: String,
        mount_memory_stores: Vec<String>,
        #[serde(default)]
        prep_strategy: Option<EnvPrepStrategy>,
        #[serde(default)]
        layer_plan: Option<EnvLayerStackPlan>,
        #[serde(default)]
        resolved_artifact_ref: Option<String>,
        #[serde(default)]
        network_policy: Option<crate::egress::EnvironmentNetworkPolicy>,
        #[serde(default)]
        compiled_firewall: Option<Box<crate::egress::CompiledSandboxFirewall>>,
        #[serde(default)]
        egress_env: BTreeMap<String, String>,
    },
    ClaimLease {
        instance_id: String,
        expected_epoch: u64,
        owner_id: String,
        ttl_ms: u64,
    },
    RenewLease {
        instance_id: String,
        lease_epoch: u64,
        owner_id: String,
        ttl_ms: u64,
    },
    ReleaseLease {
        instance_id: String,
        lease_epoch: u64,
        owner_id: String,
    },
    ExecCommand {
        instance_id: String,
        lease_epoch: u64,
        command: String,
        timeout_ms: u64,
    },
    ReadFile {
        instance_id: String,
        lease_epoch: u64,
        path: String,
    },
    WriteFile {
        instance_id: String,
        lease_epoch: u64,
        path: String,
        content_base64: String,
    },
    Snapshot {
        instance_id: String,
        lease_epoch: u64,
    },
    Hibernate {
        instance_id: String,
    },
    Hydrate {
        instance_id: String,
    },
    ReconcileProbe {
        instance_id: String,
    },
    Tombstone {
        instance_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum EnvironmentBondResponse {
    Ok {
        instance_id: String,
        epoch: u64,
        payload: serde_json::Value,
    },
    Rejected {
        code: String,
        message: String,
    },
    Ambiguous {
        reason: String,
    },
}

/// First-class Server Tool wire request (`web_fetch`, `web_search`, `doc_convert`, enterprise tools).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerToolRequest {
    pub call_id: String,
    pub tool_name: String,
    pub workspace_id: String,
    pub session_id: String,
    pub allowed_hosts: Vec<String>,
    pub input: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ServerToolResponse {
    Ok {
        output: serde_json::Value,
        metadata: BTreeMap<String, String>,
    },
    Denied {
        reason: String,
    },
    Failed {
        message: String,
        retryable: bool,
    },
    Ambiguous {
        reason: String,
    },
}
