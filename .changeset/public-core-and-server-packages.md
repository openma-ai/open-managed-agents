---
"@openma/core": patch
"@openma/server": patch
---

Introduce public `@openma/core` (pure domain models, inbound/outbound/storage Ports, white-box usage/quota types, and default no-op admission hooks with zero runtime dependencies) and `@openma/server` (server composition facade bundling private internals for `createApp`, `loadNodeConfig`, `nodeDefaults`, `createNodeControlPlane`, `serveNodeControlPlane`, and white-box quota/admission helpers).
