// Object storage over the S3 API: control-plane output upload and sandbox
// output reads. Only fetch + WebCrypto (aws4fetch), so it runs in Workers and
// Node alike. Used by createSyncStorage deployments that publish outputs to an
// S3-compatible bucket without putting any object-store credential in the
// sandbox.

import { AwsClient } from "aws4fetch";
import type { RuntimeResourceScope } from "@open-managed-agents/runtime-resource-contract";
import type { SandboxOutputSinkPort, SandboxVendorPort } from "./ports";

export const SESSION_OUTPUTS_DIR = "/mnt/session/outputs";

/** Publishes a Session's outputs into an S3-compatible bucket under
 * `keyPrefix(scope)`, replacing the previous set (stale keys are deleted
 * after the upload). Signed in the control plane with the deployment key. */
export function createS3OutputSink(options: {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  keyPrefix(scope: RuntimeResourceScope): string;
  maxFileBytes?: number;
  fetch?: typeof fetch;
}): SandboxOutputSinkPort {
  const client = new AwsClient({
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    service: "s3",
    region: "auto",
  });
  const send = (url: string, init: RequestInit) => client.sign(url, init).then((request) => (options.fetch ?? fetch)(request));
  const base = `${options.endpoint.replace(/\/+$/u, "")}/${encodeURIComponent(options.bucket)}`;
  const objectUrl = (key: string) => `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;
  return {
    async *read(input) {
      const prefix = normalizePrefix(options.keyPrefix(input.scope));
      for (const key of await listKeys(send, base, prefix, input.signal)) {
        input.signal.throwIfAborted();
        const logicalPath = key.slice(prefix.length);
        if (logicalPath === "" || logicalPath.endsWith("/")) continue;
        assertLogicalPath(logicalPath);
        const response = await send(objectUrl(key), { method: "GET", signal: input.signal });
        if (response.status === 404) continue;
        if (!response.ok) throw new Error(`Session output read failed (${response.status}) for ${logicalPath}`);
        yield [logicalPath, new Uint8Array(await response.arrayBuffer())] as const;
      }
    },
    async publish(input) {
      const prefix = normalizePrefix(options.keyPrefix(input.scope));
      const previous = await listKeys(send, base, prefix, input.signal);
      const written = new Set<string>();
      for await (const [logicalPath, bytes] of input.files) {
        input.signal.throwIfAborted();
        assertLogicalPath(logicalPath);
        if (options.maxFileBytes !== undefined && bytes.byteLength > options.maxFileBytes) {
          throw new Error(`Session output ${logicalPath} exceeds ${options.maxFileBytes} bytes`);
        }
        const key = `${prefix}${logicalPath}`;
        const response = await send(objectUrl(key), { method: "PUT", body: new Uint8Array(bytes).buffer, signal: input.signal });
        if (!response.ok) throw new Error(`Session output upload failed (${response.status}) for ${logicalPath}`);
        written.add(key);
      }
      for (const key of previous) {
        if (written.has(key)) continue;
        input.signal.throwIfAborted();
        const response = await send(objectUrl(key), { method: "DELETE", signal: input.signal });
        if (!response.ok && response.status !== 404) {
          throw new Error(`Stale Session output delete failed (${response.status})`);
        }
      }
    },
  };
}

/** Logical paths of every regular file under /mnt/session/outputs/. An
 * absent directory lists nothing; a failing listing throws. */
export async function listSandboxOutputs<R>(
  vendor: Pick<SandboxVendorPort<R>, "exec">,
  runtime: R,
  options: { maxFiles?: number } = {},
): Promise<string[]> {
  const listed = await vendor.exec(
    runtime,
    `if [ -d ${SESSION_OUTPUTS_DIR} ]; then t=$(mktemp) || exit 1; if (cd ${SESSION_OUTPUTS_DIR} && find . -type f -print0) > "$t"; then base64 < "$t" | tr -d '\\n'; s=0; else s=1; fi; rm -f "$t"; exit $s; fi`,
    { timeoutMs: 30_000 },
  );
  if (listed.exitCode !== 0) {
    throw new Error(`Listing Session outputs failed (exit ${listed.exitCode}): ${listed.stderr.slice(0, 300)}`);
  }
  const encoded = listed.stdout.trim();
  if (encoded === "") return [];
  const paths = new TextDecoder().decode(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)))
    .split("\0").filter((item) => item.length > 0);
  if (options.maxFiles !== undefined && paths.length > options.maxFiles) {
    throw new Error(`Session output file limit exceeded (${options.maxFiles})`);
  }
  return paths.map((listedPath) => {
    if (!listedPath.startsWith("./")) throw new Error("Session output listing escaped its root");
    const logicalPath = listedPath.slice(2);
    assertLogicalPath(logicalPath);
    return logicalPath;
  });
}

/** Every regular file under /mnt/session/outputs/, as logical paths. An
 * absent directory yields nothing; a failing listing throws. */
export async function* readSandboxOutputs<R>(
  vendor: Pick<SandboxVendorPort<R>, "exec" | "readFile">,
  runtime: R,
  options: { maxFiles?: number; maxBytes?: number } = {},
): AsyncGenerator<readonly [string, Uint8Array]> {
  let total = 0;
  for (const logicalPath of await listSandboxOutputs(vendor, runtime, options)) {
    const bytes = await vendor.readFile(runtime, `${SESSION_OUTPUTS_DIR}/${logicalPath}`);
    if (bytes === null) continue;
    total += bytes.byteLength;
    if (options.maxBytes !== undefined && total > options.maxBytes) {
      throw new Error(`Session output byte limit exceeded (${options.maxBytes})`);
    }
    yield [logicalPath, bytes] as const;
  }
}

async function listKeys(
  send: (url: string, init: RequestInit) => Promise<Response>,
  base: string,
  prefix: string,
  signal: AbortSignal,
): Promise<string[]> {
  const keys: string[] = [];
  let token: string | null = null;
  do {
    const query = new URLSearchParams({ "list-type": "2", prefix });
    if (token !== null) query.set("continuation-token", token);
    const response = await send(`${base}?${query}`, { method: "GET", signal });
    if (!response.ok) throw new Error(`Session output listing failed (${response.status})`);
    const xml = await response.text();
    for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/gu)) keys.push(decodeXml(match[1]!));
    const truncated = /<IsTruncated>true<\/IsTruncated>/u.test(xml);
    token = truncated ? decodeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/u.exec(xml)?.[1] ?? "") : null;
    if (truncated && token === "") throw new Error("Session output listing was truncated without a continuation token");
  } while (token !== null);
  return keys;
}

function decodeXml(value: string): string {
  return value.replace(/&(lt|gt|quot|apos|amp);/gu, (_, entity: string) =>
    ({ lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&" })[entity]!);
}

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.replace(/^\/+/u, "");
  if (trimmed === "" || trimmed.split("/").some((part) => part === "." || part === "..")) {
    throw new TypeError(`Unsafe object-store prefix: ${JSON.stringify(prefix)}`);
  }
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

export function assertLogicalPath(path: string): void {
  if (path === "" || path.includes("\0") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`Unsafe Session output path: ${JSON.stringify(path)}`);
  }
}
