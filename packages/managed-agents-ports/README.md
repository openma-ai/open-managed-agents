# `@open-managed-agents/managed-agents-ports`

Pure Port and contract definitions for Open Managed Agents.

This private workspace package owns the inbound and outbound Port interfaces,
command/query/view DTOs, domain type bridges, shared contract error types, and
default admit-all/no-op admission hooks separated from
`@open-managed-agents/managed-agents-application` use-case implementations.

See [`../managed-agents-application/PORT_BOUNDARIES.md`](../managed-agents-application/PORT_BOUNDARIES.md)
for the enforced port boundary rules.

## Rules

- Zero business logic and zero use-case service implementations.
- Zero HTTP frameworks, ORMs, SQL drivers, runtime hosts, or dependencies on
  `@open-managed-agents/managed-agents-application`.
- External workspace imports are type-only (`import type` / `export type`).
