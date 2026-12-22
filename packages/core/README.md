# @openma/core

Pure TypeScript domain models, inbound/outbound application Ports, storage
Ports, white-box usage pricing & workspace quota contracts, and minimal
zero-dependency default admission hooks and error types for Open Managed Agents.

- **Zero runtime external dependencies**
- **Zero business logic implementations or I/O**
- **Zero wallet billing or customer-charging code**
- **Self-contained ESM + `.d.ts` declarations** (compatible with `NodeNext`,
  `Node16`, and `Bundler` TypeScript module resolution)

## Install

```bash
npm install @openma/core
```

For assembling and running a Node control plane, install `@openma/server`
alongside `@openma/core`:

```bash
npm install @openma/core @openma/server
```

## Example: Implementing a custom admission hook

```ts
import type {
  SessionCreateAdmissionDecision,
  SessionCreateAdmissionInput,
  SessionCreateAdmissionPort,
} from "@openma/core";

export const policyAdmission: SessionCreateAdmissionPort = {
  async admit(
    input: SessionCreateAdmissionInput,
  ): Promise<SessionCreateAdmissionDecision> {
    if (input.workspaceId === "blocked-workspace") {
      return {
        type: "admission_denied",
        status: 403,
        code: "workspace_blocked",
        message: "Workspace is not permitted to start new sessions",
        body: {
          type: "error",
          error: {
            type: "permission_error",
            code: "workspace_blocked",
            message: "Workspace is not permitted to start new sessions",
          },
        },
      };
    }
    return { type: "admitted" };
  },
};
```

## What's included

- **Domain models**: `Agent`, `Session`, `Environment`, `EnvironmentWork`,
  `Vault`, `Credential`, `Deployment`, `DeploymentRun`, `Dream`, `File`,
  `MemoryStore`, `MemoryDocument`, `Skill`, `Tunnel`, `UserProfile`, `Model`,
  and session event/resource/thread models.
- **Inbound application Ports**: `ManagedAgentsApplicationPorts` and all 23
  `*ApplicationPort` interfaces (`AgentsApplicationPort`,
  `SessionsApplicationPort`, `EnvironmentsApplicationPort`, etc.).
- **Outbound & storage Ports**: all 19 canonical `*Store` interfaces
  (`AgentStore`, `SessionStore`, `EnvironmentStore`, `VaultStore`, etc.),
  `ManagedPlatformStores`, `WorkspaceUsageSourcePort`,
  `SessionCreateAdmissionPort`, and `SessionWorkAdmissionPort`.
- **White-box usage pricing & quota types**: `VirtualUnitPricingCatalog`,
  `WorkspaceQuotaPolicy`, `WorkspaceQuotaLimits`, `WorkspaceQuotaEvaluation`,
  `WhiteBoxSpendSummary`, `ListPricing`, `TokenUsage`.
- **Pure contract helpers & errors**: `admitAllSessionCreates`,
  `admitAllSessionWork`, `CustomInvocationConflict`,
  `SessionBudgetReachedError`, `projectionEventIdCollision`,
  `projectionEventIdCollisionWarning`.

## Semver policy

See [ADR 0020](https://github.com/openma-ai/open-managed-agents/blob/main/docs/adr/0020-public-core-and-server-packages.md):
breaking changes to exported Ports in `@openma/core` are semver **major**.
