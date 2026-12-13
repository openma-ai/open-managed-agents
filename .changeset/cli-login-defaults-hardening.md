---
"@openma/cli": patch
---

Harden `oma auth login` and API base URL resolution against blank `OMA_BASE_URL` / `--base-url` inputs so login defaults reliably to `https://app.openma.ai/cli/login` while honoring explicit overrides, and document interactive `oma auth login` in the CLI README.
