// gcloud — Google Cloud SDK family, via GCE metadata server emulation.
//
// gcloud / google-auth-library / every google-cloud-* SDK reads from the
// GCE metadata server when it sees the `GCE_METADATA_HOST` env var pointing
// at a reachable address (or by detecting a 169.254.169.254 host).
//
// CAP serves the OAuth access_token endpoint
// (`/computeMetadata/v1/instance/service-accounts/default/token`); the SDK
// uses the returned bearer token to talk to *.googleapis.com directly.
// The required `Metadata-Flavor: Google` header is enforced by L2 — a
// real GCE metadata server rejects requests missing it with 403.
//
// OAuth device flow: Google's `/device/code` endpoint only accepts OAuth
// clients of type "TVs and Limited Input devices" (it rejects gcloud's public
// Desktop App client with 401 `invalid_client: Invalid client type.`).
// Register your own Google device OAuth client and override `client_id`, or
// supply an access token manually.

import type { CapSpec } from "../types";

export const gcloudSpec: CapSpec = {
  cli_id: "gcloud",
  description: "Google Cloud SDK — GCE metadata server emulation, plus OAuth device flow",
  endpoints: ["metadata.google.internal", "169.254.169.254"],
  inject_mode: "metadata_ep",
  metadata: {
    protocol: "gcp_metadata_v1",
    path: "/computeMetadata/v1/instance/service-accounts/default/token",
    required_request_headers: { "Metadata-Flavor": "Google" },
  },
  bootstrap: {
    // GCE_METADATA_HOST overrides the default metadata host; L4 sets it
    // when binding outside the canonical 169.254.169.254 path.
    env: { GCE_METADATA_HOST: "metadata.google.internal" },
  },
  endpoint_binding: {
    env_var: "GCE_METADATA_HOST",
    value_template: "${cap_host}:${cap_port}",
  },
  oauth: {
    device_flow: {
      // Google's OAuth 2.0 device authorization endpoint.
      initiate_url: "https://oauth2.googleapis.com/device/code",
      token_url: "https://oauth2.googleapis.com/token",
      // Placeholder — Google rejects gcloud's Desktop App client_id on
      // /device/code (`Invalid client type.`). Register a "TVs and Limited
      // Input devices" OAuth client and override this value.
      client_id: "__cap_register_gcloud_device_oauth_client__",
      scopes: [
        "openid",
        "https://www.googleapis.com/auth/userinfo.email",
        "https://www.googleapis.com/auth/cloud-platform",
      ],
    },
  },
};
