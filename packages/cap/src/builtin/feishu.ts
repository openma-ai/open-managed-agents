// feishu — Feishu / Lark CLI (`lark-cli`, @larksuite/cli).
//
// Header injection: Feishu (China mainland: `open.feishu.cn`) and Lark
// (international: `open.larksuite.com`) Open Platform REST APIs. OpenAPI calls
// carry `Authorization: Bearer <token>` where `<token>` is a user_access_token
// (`u-...`) or a tenant_access_token (`t-...`).
//
// `mcp.feishu.cn` / `mcp.larksuite.com` are intentionally omitted so
// `cap_cli` hostname routing never shadows Feishu/Lark `mcp_oauth`
// credentials.
//
// Bootstrap env: `lark-cli`'s `env` credential provider
// (`extension/credential/env/env.go`) requires `LARKSUITE_CLI_APP_ID` alongside
// `LARKSUITE_CLI_USER_ACCESS_TOKEN` / `LARKSUITE_CLI_TENANT_ACCESS_TOKEN` (it
// blocks with a BlockError if a token env var is set without an app ID).
// Setting both token env vars to `__cap_managed__` allows both `--as user` and
// `--as bot` invocations to dial out with per-session placeholders while the
// egress proxy injects the real Vault token on `open.feishu.cn` and
// `open.larksuite.com`. `LARKSUITE_CLI_BRAND` is left unset so `lark-cli`
// defaults to Feishu (`open.feishu.cn`) while still allowing per-command
// `LARKSUITE_CLI_BRAND=lark` overrides for `open.larksuite.com`.
//
// No OAuth device flow in CAP: Feishu's `/oauth/v1/device_authorization`
// requires confidential-client Basic auth (`app_id:app_secret`) rather than a
// public `client_id`. Tokens are supplied via Vault out-of-band.

import type { CapSpec } from "../types";

export const feishuSpec: CapSpec = {
  cli_id: "feishu",
  description: "Feishu / Lark CLI (lark-cli) — Bearer injection",
  endpoints: ["open.feishu.cn", "open.larksuite.com"],
  inject_mode: "header",
  header: {
    strip: ["authorization"],
    set: { name: "Authorization", value: "Bearer ${token}" },
  },
  bootstrap: {
    env: {
      LARKSUITE_CLI_APP_ID: "cli_cap_managed",
      LARKSUITE_CLI_USER_ACCESS_TOKEN: "__cap_managed__",
      LARKSUITE_CLI_TENANT_ACCESS_TOKEN: "__cap_managed__",
    },
  },
};
