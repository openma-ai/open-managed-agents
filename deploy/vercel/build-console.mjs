#!/usr/bin/env node
/**
 * Builds `console/web` with same-origin API targeting (`VITE_OPENMA_API_URL=same-origin`)
 * and stages the static SPA bundle into `deploy/vercel/public/` for unified Vercel hosting
 * alongside `/api/openma` (zero CORS, single production URL).
 */

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const VERCEL_DIR = import.meta.dirname;
const ROOT = resolve(VERCEL_DIR, "../..");
const CONSOLE_DIR = resolve(ROOT, "console");
const CONSOLE_DIST = resolve(CONSOLE_DIR, "web/dist");
const PUBLIC_DIR = resolve(VERCEL_DIR, "public");

execFileSync("pnpm", ["--dir", CONSOLE_DIR, "--filter", "@openma/console-web", "build"], {
  cwd: ROOT,
  stdio: "inherit",
  env: {
    ...process.env,
    VITE_OPENMA_API_URL: process.env.VITE_OPENMA_API_URL || "same-origin",
  },
});

if (!existsSync(CONSOLE_DIST)) {
  throw new Error(`Console build output missing at ${CONSOLE_DIST}`);
}

rmSync(PUBLIC_DIR, { recursive: true, force: true });
mkdirSync(PUBLIC_DIR, { recursive: true });
cpSync(CONSOLE_DIST, PUBLIC_DIR, { recursive: true });

console.log(`OK staged Console Web SPA into deploy/vercel/public/ (API=same-origin).`);
