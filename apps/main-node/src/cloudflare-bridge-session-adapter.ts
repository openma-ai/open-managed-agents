// SANDBOX_PROVIDER=cloudflare-bridge: Session sandboxes go through the native
// Sandbox SDK v2 Cloudflare Bridge adapter
// (`@open-managed-agents/managed-runtime-cloudflare-bridge/v2`) under the
// shared Session sandbox core. Fixed deployment image and shared checkpoint
// storage are validated here at composition time.
import type { BlobStore } from "@open-managed-agents/blob-store/ports";
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import { createCloudflareBridgeV2Adapter } from "@open-managed-agents/managed-runtime-cloudflare-bridge/v2";

/** keepAlive cadence at exec boundaries. Cloudflare Bridge has no provider
 * lease to renew, so keepAlive checks GET /running. */
export const CLOUDFLARE_BRIDGE_KEEP_ALIVE_MS = 5 * 60_000;

export function createNodeCloudflareBridgeSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
  checkpointStore: BlobStore,
): NodeSessionSandboxAdapter {
  const baseUrl = env.CLOUDFLARE_SANDBOX_BRIDGE_URL;
  const apiKey = env.CLOUDFLARE_SANDBOX_BRIDGE_KEY;
  const image = env.CLOUDFLARE_SANDBOX_BRIDGE_IMAGE;
  if (!baseUrl || !apiKey || !image) {
    throw new TypeError(
      "Cloudflare Bridge requires CLOUDFLARE_SANDBOX_BRIDGE_URL, CLOUDFLARE_SANDBOX_BRIDGE_KEY and CLOUDFLARE_SANDBOX_BRIDGE_IMAGE",
    );
  }
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new TypeError("Cloudflare Bridge URL requires HTTPS without credentials");
  }
  const requestedDefault = env.SANDBOX_IMAGE?.trim();
  if (requestedDefault !== undefined && requestedDefault !== "" && requestedDefault !== image) {
    throw new TypeError("Cloudflare Bridge cannot override its fixed deployment image");
  }
  const adapter = createCloudflareBridgeV2Adapter({
    baseUrl,
    apiKey,
    checkpointStore,
    fixedImage: image,
  });
  return {
    adapter,
    image: (catalogImage) => {
      if (catalogImage !== undefined && catalogImage.reference !== image) {
        throw new TypeError("Cloudflare Bridge cannot override its fixed deployment image");
      }
      return image;
    },
    keepAliveMs: CLOUDFLARE_BRIDGE_KEEP_ALIVE_MS,
  };
}
