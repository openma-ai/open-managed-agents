import type { RuntimeResourceFence } from "./fence";
import type { ManagedRuntimeProfile } from "./profile";
import type { ManagedSandboxLease } from "./sandbox";
import type { RuntimeResourceScope } from "./scope";
import type { RuntimeSessionSnapshot } from "./session-inputs";

export type CredentialEgressRequirement = "required" | "best_effort" | "disabled";
export type CredentialEgressEnforcement = "enforced" | "advisory" | "unsupported";
export type CredentialEgressMode = "live" | "snapshot";
export type CredentialEgressProtocol = "http" | "https" | "tcp";

export interface CredentialEgressCapabilities {
  enforcement: CredentialEgressEnforcement;
  credentialMode: CredentialEgressMode;
  interceptedProtocols: readonly CredentialEgressProtocol[];
}

/**
 * Transient, non-secret identity for one prepared egress grant. Implementations
 * keep provider credentials and proxy capabilities behind this opaque id. The
 * binding must never be persisted in a sandbox lease or checkpoint.
 */
export interface CredentialEgressBinding {
  bindingId: string;
  enforcement: Exclude<CredentialEgressEnforcement, "unsupported">;
  credentialMode: CredentialEgressMode;
}

export type CredentialEgressRevokeReason = "completed" | "failed" | "lease_lost";

/** Runtime-host lifecycle for sandbox Vault access; not a Managed Agents API shape. */
export interface CredentialEgressPort {
  capabilities(scope: RuntimeResourceScope): Promise<CredentialEgressCapabilities>;
  prepare(input: {
    scope: RuntimeResourceScope;
    fence: RuntimeResourceFence;
    requirement: Exclude<CredentialEgressRequirement, "disabled">;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<CredentialEgressBinding | null>;
  attach(input: {
    scope: RuntimeResourceScope;
    fence: RuntimeResourceFence;
    binding: CredentialEgressBinding;
    sandbox: ManagedSandboxLease;
    signal: AbortSignal;
  }): Promise<void>;
  /** Revoke authorization before stopping or retaining provider compute. */
  revoke(input: {
    scope: RuntimeResourceScope;
    fence: RuntimeResourceFence;
    binding: CredentialEgressBinding;
    reason: CredentialEgressRevokeReason;
  }): Promise<void>;
  /** Idempotent resource cleanup after revoke. */
  release(input: {
    scope: RuntimeResourceScope;
    fence: RuntimeResourceFence;
    binding: CredentialEgressBinding;
  }): Promise<void>;
}

/**
 * OpenMA CMA SDK / Runtime Host extension for injecting plain Environment
 * variables alongside Vault `environment_variable` egress without modifying
 * Anthropic's public CMA `Environment` JSON schema (`BetaCloudConfigParams`).
 */
export interface RuntimeEnvironmentVariablesExtension {
  /** Plain (non-secret) environment variables injected as real string values
   * into the harness / sandbox process environment (OpenAI Agents API
   * `environment.env` semantics). Reserved names and keys overlapping
   * `vaultEnvNames` fail closed before compute allocation. */
  plainEnv?: Readonly<Record<string, string>>;
  /** Env var names claimed by attached Vault `environment_variable`
   * (`secret_name`) or `cap_cli` credentials. Used to reject collisions with
   * `plainEnv` and to auto-escalate `CredentialEgressPort` to `required`. */
  vaultEnvNames?: readonly string[];
  /** Override the Vault credential egress requirement for this run. When
   * omitted and `vaultEnvNames` is non-empty, defaults to `"required"` so
   * Vault env-var secrets fail closed when enforced egress is unavailable. */
  vaultCredentialEgress?: CredentialEgressRequirement;
}

export interface RuntimeEnvironmentExtensionContext {
  scope: RuntimeResourceScope;
  profile: ManagedRuntimeProfile;
  session?: RuntimeSessionSnapshot;
}

/**
 * CMA Runtime Host extension hook so OpenMA and self-hosted Environment Workers
 * can register plain `env` and bind Vault `environment_variable` egress through
 * `CredentialEgressPort` without forking Anthropic's public `Environment` schema.
 */
export interface RuntimeEnvironmentExtensionPort {
  resolve(
    context: RuntimeEnvironmentExtensionContext,
  ): Promise<RuntimeEnvironmentVariablesExtension> | RuntimeEnvironmentVariablesExtension;
}
