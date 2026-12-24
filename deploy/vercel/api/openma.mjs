/**
 * Vercel Serverless Function entrypoint (`/api/openma`).
 * Adapts Vercel Node.js `(req, res)` to the pure Web-standard `handleRequest`,
 * wires `@vercel/functions` `waitUntil`, and restores rewritten paths cleanly.
 */

import { waitUntil } from "@vercel/functions";
import { handleRequest } from "../src/handler.mjs";

async function readNodeBody(req) {
  if (req.method === "GET" || req.method === "HEAD") {
    return undefined;
  }
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string" || Buffer.isBuffer(req.body)) {
      return req.body;
    }
    return JSON.stringify(req.body);
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

export default async function handler(req, res) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const proto = req.headers["x-forwarded-proto"] || "https";
  const rawUrl = new URL(req.url || "/", `${proto}://${host}`);

  // Restore original path forwarded via `vercel.json` rewrites (`?__path=...`)
  const rewrittenPath = rawUrl.searchParams.get("__path");
  if (rewrittenPath) {
    rawUrl.pathname = rewrittenPath.startsWith("/") ? rewrittenPath : `/${rewrittenPath}`;
    rawUrl.searchParams.delete("__path");
  }

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (Array.isArray(v)) {
      headers.set(k, v.join(", "));
    } else if (v !== undefined) {
      headers.set(k, String(v));
    }
  }

  const body = await readNodeBody(req);
  const webRequest = new Request(rawUrl.toString(), {
    method: req.method || "GET",
    headers,
    body,
  });

  try {
    const webResponse = await handleRequest(webRequest, {
      env: process.env,
      waitUntil: (promise) => {
        try {
          waitUntil(promise);
        } catch {
          promise.catch((err) => console.error("openma-vercel background step error:", err));
        }
      },
    });

    res.statusCode = webResponse.status;
    webResponse.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    const buf = Buffer.from(await webResponse.arrayBuffer());
    res.end(buf);
  } catch (err) {
    console.error("openma-vercel unhandled error:", err);
    res.statusCode = 500;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(
      JSON.stringify({
        error: {
          code: "internal_error",
          message: String(err?.message || err),
        },
      }),
    );
  }
}
