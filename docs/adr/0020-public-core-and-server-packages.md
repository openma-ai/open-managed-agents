# ADR 0020: Public `@openma/core` & `@openma/server` Package Surface and Semver Policy

**Status**: Accepted (2026-12-22)
**Owner**: @openma
**Tracking**: #434
**Supersedes**: None
**Related**: [`0019-control-plane-and-stateless-brain-decoupling.md`](./0019-control-plane-and-stateless-brain-decoupling.md), `#666`, `#451`

---

## Context

Open Managed Agents previously published only client-facing packages (`@openma/cli` and `@openma/sdk`) to npm. All domain models, inbound/outbound Ports, module composition primitives (`packages/managed-agents-app`), white-box usage/quota helpers (`#451`), and the Node control-plane assembly (`packages/control-plane-node`, `apps/main-node`) lived exclusively in private `@open-managed-agents/*` monorepo packages.

Two prerequisites landed on `main`:

1. **Pure Port separation (`#666`)**: `packages/managed-agents-ports` extracted domain models, inbound application Ports, outbound Ports, and tiny pure no-op/error helpers out of `packages/managed-agents-application` with a strict purity boundary test (`packages/managed-agents-ports/test/ports-purity-boundary.test.ts`).
2. **White-box usage, virtual-unit pricing, and generic admission hooks (`#451`)**: `packages/managed-agents-domain/src/usage-pricing.ts`, `packages/managed-agents-application/src/sessions/workspace-quota-admission.ts`, `packages/managed-agents-adapters-sql/src/workspace-usage-sql-source.ts`, and `packages/control-plane-node/src/lib/node-whitebox-quota.ts` added deterministic picodollar pricing, optional workspace quotas, `WorkspaceUsageSourcePort`, and `SessionCreateAdmissionPort` with zero wallet billing or customer charging in OSS.

External self-hosters, enterprise embedders, and custom distributions need a stable, installable npm surface to assemble a Node control plane, swap any storage adapter or admission hook by passing values, and typecheck custom adapters without depending on the monorepo or private `@open-managed-agents/*` packages.

---

## Decision

### 1. Public Package Names and Responsibilities

Open Managed Agents publishes exactly two new control-plane packages under the `@openma` npm scope alongside `@openma/cli` and `@openma/sdk`:

1. **`@openma/core` (`packages/core`) — Pure Contracts & Ports Package**:
   - Must contain **types and interfaces only**, plus strictly allowlisted pure, zero-dependency contract values:
     - `admitAllSessionCreates` (`SessionCreateAdmissionPort` no-op default)
     - `admitAllSessionWork` (`SessionWorkAdmissionPort` no-op default)
     - `CustomInvocationConflict` (`Error` subclass)
     - `SessionBudgetReachedError` (`Error` subclass)
     - `projectionEventIdCollision` and `projectionEventIdCollisionWarning` (pure tagged result helpers)
   - Must have **zero runtime external dependencies** (`dependencies`, `peerDependencies`, and `optionalDependencies` must be empty/absent).
   - Must contain **zero business logic implementations, zero I/O, zero runtime bindings (`node:*`, `cloudflare:*`), and zero wallet/billing logic**.
   - Must ship self-contained `dist/index.js` and `dist/**/*.d.ts` with **zero `@open-managed-agents/*` specifiers** in `package.json`, `dist/*.js`, or `dist/**/*.d.ts`.

2. **`@openma/server` (`packages/server`) — Server Composition Facade**:
   - Re-exports the module/Port composition kernel (`createApp`, `createPortToken`, `bindPort`, `providePort`, `defineAppModule`, `createManagedAgentsApp`, `managedAgentsPortTokens`, `managedAgentsApplicationPortsToken`, `managedAgentsApplicationPortsModule`, `managedAgentsFeatureModules`, capability and store Port tokens, `AppCompositionError`, `AppLifecycleError`).
   - Re-exports the Node control-plane composition API (`loadNodeConfig`, `redactNodeConfig`, `NodeConfigError`, `nodeDefaults`, `createNodeControlPlane`, `serveNodeControlPlane`, `openNodeDatabase`, `migrateNodeDatabase`, `createNodeRealtime`, `createNodeSecrets`, `createFilesBlobs`, `createMemoryBlobs`, `createBetterAuthComponent`, `createNodeWhiteBoxAdmission`, `InProcessEventStreamHub`, `SqlPollingEventStreamHub`, `PgEventStreamHub`, `NODE_ROLES`, `parseNodeRole`, `resolveNodeRoleCapabilities`, `registerHarness`, `setDefaultHarness`, `getHarnessCatalog`) and their typed facade contracts (`NodeConfig`, `NodeComponents`, `NodeComponentOverrides`, `NodeControlPlane`, `NodeControlPlaneApp`, `NodeDatabase`, `NodePlatformStores`, `SqlClient`, etc.).
   - Re-exports white-box usage pricing, workspace quota, and admission composition helpers (`WorkspaceQuotaAdmission`, `composeSessionCreateAdmissions`, `MemoryWorkspaceUsageSource`, `SqlWorkspaceUsageSource`, `emptyWorkspaceUsageSnapshot`, plus deterministic picodollar pricing/quota parsers and evaluators, and `admitAllSessionCreates` / `admitAllSessionWork`).
   - Declares `@openma/core` in `peerDependencies` (semver range, never `workspace:`) and external runtime libraries (`hono`, `zod`, `drizzle-orm`, `effect`, etc.) in `dependencies`, with database drivers (`pg`, `postgres`, `mysql2`), S3, telemetry, and sandbox vendor SDKs as optional peers (`better-sqlite3` in `optionalDependencies`).
   - Bundles all private `@open-managed-agents/*` workspace internals into `dist/` (alongside Drizzle migration SQL directories under `dist/migrations` and `dist/migrations-sqlite`) with **zero `@open-managed-agents/*` dependencies in `package.json`** and **zero `@open-managed-agents/*` specifiers in `dist/**/*.js` or `dist/**/*.d.ts`**.

### 2. Exact Public Export Lists

#### `@openma/core` (`"."` entrypoint)

- **Domain models (type-only)**: `Agent`, `AgentModel`, `AgentEffortLevel`, `AgentSpeed`, `AgentAcpConfig`, `AgentRuntimeBinding`, `AgentMcpServerInput`, `AgentMultiagentInput`, `AgentSkillInput`, `AgentToolInput`, `AgentModelInput`, `AgentOpenMaInput`, `Session`, `SessionAgent`, `SessionStats`, `SessionUsage`, `SessionStatus`, `MonetaryAmount`, `SessionBootstrapEvent`, `SessionEvent`, `SessionEventView`, `SentSessionEvent`, `StreamSessionEvent`, `SessionResource`, `SessionResourceInput`, `RepositoryCheckout`, `RepositoryCheckoutInput`, `SessionThread`, `Environment`, `EnvironmentWork`, `Vault`, `Credential`, `Deployment`, `DeploymentRun`, `Dream`, `File`, `MemoryStore`, `MemoryDocument`, `Skill`, `Tunnel`, `UserProfile`, `Model`, `JsonValue`, `JsonObject`, and companion domain union/record types.
- **White-box usage pricing & quota types (type-only)**: `WellKnownVirtualUnit`, `VirtualUnitRounding`, `VirtualUnitPriceRule`, `VirtualUnitPricingCatalog`, `VirtualUnitCostLine`, `VirtualUnitUsageCostBreakdown`, `WhiteBoxUsageSpendInput`, `WhiteBoxSpendSummary`, `WorkspaceQuotaWindow`, `WorkspaceQuotaLimits`, `NormalizedWorkspaceQuotaLimits`, `WorkspaceQuotaDenyResponseConfig`, `WorkspaceQuotaPolicy`, `WorkspaceQuotaBreach`, `WorkspaceQuotaDenial`, `WorkspaceQuotaEvaluation`, `ListPricing`, `TokenUsage`, `BudgetAmount`, `ListCostPicoStore`, `SessionBudgetGate`, `ModelEgress`.
- **Inbound application Ports (type-only)**: `ManagedAgentsApplicationPorts` and all 23 `*ApplicationPort` interfaces (`AgentsApplicationPort`, `CredentialsApplicationPort`, `DeploymentRunsApplicationPort`, `DeploymentsApplicationPort`, `DreamsApplicationPort`, `EnvironmentsApplicationPort`, `EnvironmentWorkApplicationPort`, `FilesApplicationPort`, `MemoriesApplicationPort`, `MemoryStoresApplicationPort`, `MemoryVersionsApplicationPort`, `ModelsApplicationPort`, `SessionEventsApplicationPort`, `SessionResourcesApplicationPort`, `SessionThreadEventsApplicationPort`, `SessionThreadsApplicationPort`, `SessionsApplicationPort`, `SkillVersionsApplicationPort`, `SkillsApplicationPort`, `TunnelCertificatesApplicationPort`, `TunnelsApplicationPort`, `UserProfilesApplicationPort`, `VaultsApplicationPort`) with their command, query, page, view, and result types.
- **Outbound Ports (type-only)**: `SessionCreateAdmissionPort`, `SessionCreateAdmissionInput`, `SessionCreateAdmissionDecision`, `SessionCreateAdmissionRejection`, `SessionVaultAdmissionInput`, `SessionCreateAdmissionLogger`, `SessionWorkAdmissionPort`, `SessionWorkAdmissionInput`, `SessionWorkAdmissionDecision`, `SessionWorkKind`, `WorkspaceUsageSourcePort`, `WorkspaceUsageQuery`, `WorkspaceUsageSnapshot`, plus outbound domain source, execution, history, stream, dispatch, lifecycle, and projection persistence Ports (`SessionAgentSourcePort`, `SessionEnvironmentSourcePort`, `SessionMemoryStoreSourcePort`, `SessionResourceResolverPort`, `SessionUsageStorePort`, `SessionUsageMeter`, `SessionEventStreamPort`, `SessionEventDispatchPort`, `SessionLifecycleCommandPort`, `SessionExecutionContextSourcePort`, `SessionRuntimeHistorySourcePort`, `SessionRuntimeProjectionPersistencePort`, `CustomInvocationPersistence`, `CustomInvocation`, `CustomInvocationScope`, `ProjectionEventIdCollision`, etc.).
- **Storage Ports (type-only)**: All 19 canonical store interfaces (`AgentStore`, `CredentialStore`, `DeploymentStore`, `DeploymentRunStore`, `DreamStore`, `EnvironmentStore`, `EnvironmentWorkStore`, `FileStore`, `FileContentStore`, `MemoryStoreStore`, `MemoryDocumentStore`, `SessionStore`, `SessionEventStore`, `SessionResourceStore`, `SessionThreadStore`, `SkillStore`, `TunnelStore`, `UserProfileStore`, `VaultStore`), their record/query/result types, and the composite `ManagedPlatformStores` interface.
- **Pure contract runtime values**: `admitAllSessionCreates`, `admitAllSessionWork`, `CustomInvocationConflict`, `SessionBudgetReachedError`, `projectionEventIdCollision`, `projectionEventIdCollisionWarning`.

#### `@openma/server` (`"."` entrypoint)

- **Composition kernel**: `createApp`, `createPortToken`, `bindPort`, `providePort`, `defineAppModule`, `AppCompositionError`, `AppLifecycleError`, `clockPort`, `httpClientPort`, `idGeneratorPort`, `workspaceContextPort`, `createManagedAgentsApp`, `managedAgentsPortTokens`, `managedAgentsApplicationPortsToken`, `managedAgentsApplicationPortsModule`, `managedAgentsFeatureModules`, store and admission port tokens (`agentStorePort`, `credentialStorePort`, `deploymentStorePort`, `deploymentRunStorePort`, `dreamStorePort`, `environmentStorePort`, `environmentWorkStorePort`, `fileStorePort`, `fileContentStorePort`, `memoryStoreStorePort`, `memoryDocumentStorePort`, `sessionStorePort`, `sessionEventStorePort`, `sessionResourceStorePort`, `sessionThreadStorePort`, `sessionThreadEventStorePort`, `sessionCreateAdmissionPort`, `skillStorePort`, `tunnelStorePort`, `userProfileStorePort`, `vaultStorePort`), and their public types.
- **Node control plane facade**: `loadNodeConfig`, `redactNodeConfig`, `NodeConfigError`, `nodeDefaults`, `createNodeControlPlane`, `serveNodeControlPlane`, `openNodeDatabase`, `migrateNodeDatabase`, `createNodeRealtime`, `createNodeSecrets`, `createFilesBlobs`, `createMemoryBlobs`, `createBetterAuthComponent`, `createNodeWhiteBoxAdmission`, `InProcessEventStreamHub`, `SqlPollingEventStreamHub`, `PgEventStreamHub`, `NODE_ROLES`, `parseNodeRole`, `resolveNodeRoleCapabilities`, `registerHarness`, `setDefaultHarness`, `getHarnessCatalog`, and their public facade types (`NodeConfig`, `NodeEnvironment`, `NodeProcessMode`, `NodeRole`, `NodeRoleCapabilities`, `NodeUsageConfig`, `DatabaseConfig`, `BlobBackendConfig`, `RealtimeFanoutConfig`, `RealtimeFanoutMode`, `NodeComponents`, `NodeComponentOverrides`, `NodeControlPlane`, `NodeControlPlaneApp`, `NodeServer`, `ServeNodeControlPlaneOptions`, `NodeDatabase`, `NodeDialect`, `NodeAuth`, `NodeAuthSession`, `NodeSignInMethods`, `NodeAuthDatabase`, `NodeAuthDatabaseOptions`, `NodeBlobs`, `FilesBlobs`, `MemoryBlobs`, `S3Location`, `NodeRealtime`, `NodeSecrets`, `PurposeCipher`, `EmailSender`, `EmailMessage`, `EventStreamHub`, `EventWriter`, `EventStreamHubAttachOptions`, `NodePlatformStores`, `NodeSessionSandboxAdapter`, `NodeWhiteBoxAdmissionDeps`, `BetterAuthComponentOptions`, `OpenNodeDatabaseOptions`, `SqlClient`, `SqlTransaction`, `SqlStatement`, `SqlExecMeta`, `SqlSelectResult`, `SqlRunResult`, `BlobStore`, `BlobBody`, `BlobMetadata`, `BlobHttpMetadata`, `BlobObject`, `BlobPrecondition`, `BlobPutOptions`, `Logger`, `HarnessDescriptor`, `HarnessCatalog`, `HarnessExecutionPlacement`, `HarnessFactory`).
- **White-box usage/quota & admission helpers**: `WorkspaceQuotaAdmission`, `composeSessionCreateAdmissions`, `MemoryWorkspaceUsageSource`, `SqlWorkspaceUsageSource`, `emptyWorkspaceUsageSnapshot`, `admitAllSessionCreates`, `admitAllSessionWork`, `PICO_PER_USD`, `WELL_KNOWN_VIRTUAL_UNITS`, `EMPTY_VIRTUAL_UNIT_PRICING_CATALOG`, `parseUsdToPico`, `parseUnsignedBigInt`, `formatPicoAsUsd`, `virtualUnitCostPico`, `calculateVirtualUnitUsageCost`, `calculateWhiteBoxUsageSpend`, `parseVirtualUnitPricingCatalog`, `parseWorkspaceQuotaPolicy`, `normalizeWorkspaceQuotaLimits`, `resolveEffectiveWorkspaceQuotaLimits`, `resolveQuotaWindowBounds`, `evaluateWorkspaceQuota`, `serializeWorkspaceQuotaPolicyForDiagnostics`, plus `WorkspaceQuotaAdmissionDependencies`, `WorkspaceQuotaSourceErrorMode`, `MemoryWorkspaceUsageRecord`, `SqlWorkspaceUsageSourceOptions`.

### 3. Private-Internals Policy

- All `@open-managed-agents/*` packages remain `"private": true` and are **never published to npm**.
- Internal `@open-managed-agents/*` packages carry **no semver guarantee** and may be refactored, split, merged, or removed freely as long as `@openma/core` and `@openma/server` preserve their public contracts.
- Public packages must bundle any code they consume from private `@open-managed-agents/*` packages into `dist/`. `scripts/release-check.mjs` rejects any public package manifest that declares a `workspace:` or `@open-managed-agents/*` dependency in `dependencies`, `peerDependencies`, or `optionalDependencies`.

### 4. White-Box Usage, Budget, and Admission Boundary

- Both `@openma/core` and `@openma/server` expose only **white-box usage metering, deterministic picodollar list/virtual-unit pricing, optional per-workspace spend/unit quotas, and generic admission hooks** (`WorkspaceUsageSourcePort`, `SessionCreateAdmissionPort`, `SessionWorkAdmissionPort`).
- **Zero wallet billing, stored-value ledgers, Stripe/payment processors, or customer-charging logic** may enter `@openma/core` or `@openma/server`. Hosted billing and commercial entitlement systems plug in externally by implementing `SessionCreateAdmissionPort` and/or `WorkspaceUsageSourcePort` and passing them to `nodeDefaults(config, { sessionCreateAdmission, workspaceUsageSource })`.
- Default behavior when no quota or hook is passed remains **admit-all** (`admitAllSessionCreates`) with zero extra database reads.

### 5. Semver & Release Policy

- Both packages publish via the single repository Changesets + npm OIDC Trusted Publisher workflow (`.github/workflows/release.yml`, guarded by `scripts/release-check.mjs`).
- **`@openma/core` semver rules**:
  - **Major**: Any breaking change to a Port interface, required method/field, discriminated union tag, error class contract, or removal/narrowing of an exported type or value. (During `0.x`, breaking Port changes must still be explicitly gated and communicated, and once `1.0.0` is reached every breaking Port change is strictly a semver **major** bump requiring the `release:major` PR label.)
  - **Minor**: Backwards-compatible additive Port types, optional Port methods/fields, or new domain model variants.
  - **Patch**: Documentation/JSDoc fixes, build-artifact fixes, or internal non-breaking type fixes.
- **`@openma/server` semver rules**:
  - **Major**: Breaking changes to `createApp`, `loadNodeConfig`, `nodeDefaults`, `createNodeControlPlane`, `serveNodeControlPlane`, white-box admission helpers, or incompatible `@openma/core` peer range bumps.
  - **Minor**: Backwards-compatible new composition helpers, config options, or non-breaking default adapters.
  - **Patch**: Internal implementation bug fixes, performance/security fixes, and bundled internal `@open-managed-agents/*` updates that preserve the public contract.
- Changesets enforces PR label gates (`release:minor` / `release:major`; `patch` requires no label), manifest OIDC provenance validation, and `npm pack --dry-run --json` verification (`pnpm run release:dry-run`) on all four public packages (`@openma/cli`, `@openma/core`, `@openma/sdk`, `@openma/server`).

---

## Consequences

### Positive
- External developers can `npm install @openma/core @openma/server` and assemble a production Node control plane with custom stores, custom `WorkspaceUsageSourcePort`, or custom `SessionCreateAdmissionPort` hooks without cloning the monorepo.
- Internal monorepo refactoring stays decoupled from public semver because `@open-managed-agents/*` packages stay private and bundled.
- Type identity for Ports and domain models is shared cleanly via `@openma/core` as a peer dependency of `@openma/server`.
- Purity and release gates prevent accidental leaks of private package specifiers, runtime dependencies in `@openma/core`, or wallet billing code.

### Trade-offs & Obligations
- Both `@openma/core` and `@openma/server` must register npm OIDC Trusted Publishers for `.github/workflows/release.yml` (environment `production`) before their first publish.
- Build scripts for `packages/core` and `packages/server` must keep emitted `.d.ts` and `.js` artifacts self-contained and verified by automated purity, pack, and external-consumer tests in CI.
- `@openma/server` ships Drizzle SQL migration folders inside `dist/migrations` and `dist/migrations-sqlite` so `openNodeDatabase` / `nodeDefaults` works outside the monorepo.

---

## Alternatives considered

- **Publish all `@open-managed-agents/*` packages individually**: Rejected — exposes ~100 internal workspace packages to npm semver commitments and breaks internal refactoring velocity.
- **Re-export raw unbundled `.d.ts` files referencing `@open-managed-agents/*`**: Rejected — fails TypeScript compilation for every external npm consumer (`TS2307`) and leaks internal Drizzle/Cloudflare types.
- **Single combined package instead of `@openma/core` + `@openma/server`**: Rejected — adapter authors and polyglot/custom runtimes need a zero-dependency pure Port/types package (`@openma/core`) without pulling in Hono, Better Auth, Drizzle, or AI SDK runtime dependencies.

---

## Rollout

1. Publish ADR 0020 and add `packages/core` (`@openma/core`) and `packages/server` (`@openma/server`) with self-contained JS + `.d.ts` builds, purity/pack/consumer tests, release-gate wiring, patch changeset, and the control-plane assembly guide (#434).
2. Configure npm OIDC Trusted Publishers on npmjs.com for `@openma/core` and `@openma/server` targeting `.github/workflows/release.yml` (`production`).
3. Release initial `0.1.x` via the standard frozen `release` branch Changesets pipeline.
