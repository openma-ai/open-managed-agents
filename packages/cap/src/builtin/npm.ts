// npm — npm registry.
//
// Header injection: registry.npmjs.org. Modern npm CLI sends granular
// access tokens (`npm_*`) as `Authorization: Bearer <token>`. Older
// classic tokens worked the same way; both formats are accepted.
// No OAuth device flow upstream — tokens are minted in the npmjs.com
// account UI.

import type { CapSpec } from "../types";

export const npmSpec: CapSpec = {
  cli_id: "npm",
  description: "npm registry — Bearer injection",
  endpoints: ["registry.npmjs.org"],
  inject_mode: "header",
  header: {
    strip: ["authorization"],
    set: { name: "Authorization", value: "Bearer ${token}" },
  },
  bootstrap: {
    // Classic npm convention: NPM_TOKEN is read when referenced by .npmrc
    // (`//registry.npmjs.org/:_authToken=${NPM_TOKEN}`). Sentinel rather than
    // a real value; L4 exposes the stub via NPM_CONFIG_GLOBALCONFIG so npm
    // sends the placeholder without clobbering user/project .npmrc files.
    env: { NPM_TOKEN: "__cap_managed__" },
    files: [
      {
        path: ".npmrc",
        content: "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n",
      },
    ],
  },
};
