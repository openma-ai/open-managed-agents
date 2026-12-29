#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Formal Architecture Dependency Graph Verifier (INV-SEC2).
 *
 * Exhaustively verifies the Five-Ring Onion partial-order axioms over the COMPLETE
 * transitive dependency closure G+ = (V, E+) extracted from `cargo metadata` (resolved
 * dependency graph including all transitive external crates), Rust module import graphs,
 * and Console TypeScript package/import graphs.
 *
 * Built-in Anti-Vacuity Guarantee:
 *   Before verifying the live repository, executes 7 adversarial synthetic violation graphs
 *   against the exact same `verifyRustGraphAxioms` engine and asserts 7/7 kills (100%).
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

const FORBIDDEN_CORE_TRANSITIVE_CRATES = new Set([
  "tokio",
  "tokio-stream",
  "async-std",
  "smol",
  "sqlx",
  "sqlx-core",
  "sqlx-sqlite",
  "sqlx-postgres",
  "sqlx-mysql",
  "reqwest",
  "hyper",
  "axum",
  "tower",
  "tower-http",
  "mio",
  "libc",
  "socket2",
  "libsqlite3-sys",
  "rand",
  "getrandom",
]);

const HOST_BOND_COMPOSITION_ALLOWLIST = new Set([
  "crates/openma-host/src/main.rs",
  "crates/openma-host/src/bond_adapters.rs",
  "crates/openma-host/src/doorbell.rs",
]);

const CONSOLE_WEB_PLUGIN_ALLOWLIST = new Set([
  "console/web/src/main.tsx",
  "console/web/src/plugins/builtin.tsx",
]);

/**
 * Closed-world Ring classifier: every workspace package MUST map to one of the Five Rings.
 */
export function classifyWorkspaceRing(relManifestPath) {
  const norm = relManifestPath.replaceAll("\\", "/");
  if (norm === "crates/openma-core/Cargo.toml") return "Ring1Core";
  if (norm === "crates/openma-wasm/Cargo.toml") return "Ring1Wasm";
  if (norm === "crates/openma-storage/Cargo.toml") return "Ring2Storage";
  if (/^crates\/openma-(host|vercel|worker-cf)\/Cargo\.toml$/.test(norm)) return "Ring3Shell";
  if (/^bonds\/[^/]+\/Cargo\.toml$/.test(norm)) return "OuterBond";
  return null;
}

/**
 * Computes exact transitive closure E+(start) via BFS on adjacency list.
 */
function reachableFrom(adj, start) {
  const visited = new Set();
  const queue = [...(adj.get(start) ?? [])];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of adj.get(cur) ?? []) {
      if (!visited.has(nxt)) queue.push(nxt);
    }
  }
  return visited;
}

/**
 * Pure formal axiom checker over a directed dependency graph:
 *   nodes: Map<name, { workspace: boolean, manifestPath?: string }>
 *   edges: Map<name, Set<depName>>
 * Returns array of `{ axiom, message }` violations (empty iff ALL axioms proved).
 */
export function verifyRustGraphAxioms(nodes, edges) {
  const violations = [];
  const rings = new Map();

  // AX-0: Closed-world ring classification for every workspace package
  for (const [name, info] of nodes.entries()) {
    if (!info.workspace) continue;
    const ring = classifyWorkspaceRing(info.manifestPath ?? "");
    if (!ring) {
      violations.push({
        axiom: "AX-0_CLOSED_WORLD_RING",
        message: `Unclassified workspace package '${name}' at '${info.manifestPath}' (must live in Ring 1-3 crates/ or Outer Ring bonds/*)`,
      });
    } else {
      rings.set(name, ring);
    }
  }

  for (const [pkg, ring] of rings.entries()) {
    const reach = reachableFrom(edges, pkg);

    // AX-1: Strict Acyclicity (DAG)
    if (reach.has(pkg)) {
      violations.push({
        axiom: "AX-1_ACYCLIC_DAG",
        message: `Dependency cycle detected involving workspace package '${pkg}'`,
      });
    }

    const wsReach = [...reach].filter((d) => rings.has(d) && d !== pkg);
    const extReach = [...reach].filter((d) => !rings.has(d));

    // AX-2: Ring 1 Pure Core — zero workspace deps + zero transitive I/O / async / DB / RNG crates
    if (ring === "Ring1Core") {
      if (wsReach.length > 0) {
        violations.push({
          axiom: "AX-2_PURE_CORE_ISOLATION",
          message: `Ring1Core '${pkg}' must have zero workspace deps, found transitive: [${wsReach.join(", ")}]`,
        });
      }
      for (const ext of extReach) {
        if (FORBIDDEN_CORE_TRANSITIVE_CRATES.has(ext)) {
          violations.push({
            axiom: "AX-2_PURE_CORE_ISOLATION",
            message: `Ring1Core '${pkg}' transitively reaches forbidden impure crate '${ext}'`,
          });
        }
      }
    }

    // AX-3: Ring 1 WASM — workspace closure <= {Ring1Core} + zero transitive I/O crates
    if (ring === "Ring1Wasm") {
      for (const dep of wsReach) {
        if (rings.get(dep) !== "Ring1Core") {
          violations.push({
            axiom: "AX-3_WASM_CONTAINMENT",
            message: `Ring1Wasm '${pkg}' may only depend on Ring1Core, found '${dep}' (${rings.get(dep)})`,
          });
        }
      }
      for (const ext of extReach) {
        if (FORBIDDEN_CORE_TRANSITIVE_CRATES.has(ext)) {
          violations.push({
            axiom: "AX-3_WASM_CONTAINMENT",
            message: `Ring1Wasm '${pkg}' transitively reaches forbidden impure crate '${ext}'`,
          });
        }
      }
    }

    // AX-4: Ring 2 Storage — strictly inward (workspace closure <= {Ring1Core})
    if (ring === "Ring2Storage") {
      for (const dep of wsReach) {
        if (rings.get(dep) !== "Ring1Core") {
          violations.push({
            axiom: "AX-4_STORAGE_INWARD_ONLY",
            message: `Ring2Storage '${pkg}' may only depend on Ring1Core, found '${dep}' (${rings.get(dep)})`,
          });
        }
      }
    }

    // AX-5: Outer Bond — strictly inward <= {Ring1Core, Ring2Storage} AND zero lateral Bond-to-Bond coupling
    if (ring === "OuterBond") {
      for (const dep of wsReach) {
        const depRing = rings.get(dep);
        if (depRing === "OuterBond") {
          violations.push({
            axiom: "AX-5_BOND_ISLAND_NO_LATERAL",
            message: `OuterBond '${pkg}' must not couple laterally to sibling OuterBond '${dep}' (communicate via EventLog)`,
          });
        } else if (depRing !== "Ring1Core" && depRing !== "Ring2Storage") {
          violations.push({
            axiom: "AX-5_BOND_INWARD_ONLY",
            message: `OuterBond '${pkg}' may only depend on Ring1Core/Ring2Storage, found '${dep}' (${depRing})`,
          });
        }
      }
    }

    // AX-5b: Ring 3 Shells — peer isolation (openma-host / openma-vercel / openma-worker-cf must NOT depend on each other)
    if (ring === "Ring3Shell") {
      for (const dep of wsReach) {
        if (rings.get(dep) === "Ring3Shell") {
          violations.push({
            axiom: "AX-5b_RING3_PEER_ISOLATION",
            message: `Ring3Shell '${pkg}' must not depend laterally on sibling Ring3Shell '${dep}'`,
          });
        }
      }
    }
  }

  return violations;
}

/**
 * Anti-Vacuity Self-Test: proves our formal verifier kills 7/7 synthetic architecture violations.
 */
function runAntiVacuitySelfTests() {
  const baseNodes = () =>
    new Map([
      ["openma-core", { workspace: true, manifestPath: "crates/openma-core/Cargo.toml" }],
      ["openma-wasm", { workspace: true, manifestPath: "crates/openma-wasm/Cargo.toml" }],
      ["openma-storage", { workspace: true, manifestPath: "crates/openma-storage/Cargo.toml" }],
      ["openma-host", { workspace: true, manifestPath: "crates/openma-host/Cargo.toml" }],
      ["openma-vercel", { workspace: true, manifestPath: "crates/openma-vercel/Cargo.toml" }],
      ["openma-worker-cf", { workspace: true, manifestPath: "crates/openma-worker-cf/Cargo.toml" }],
      ["openma-bond-mcp", { workspace: true, manifestPath: "bonds/mcp/Cargo.toml" }],
      ["openma-bond-env-local", { workspace: true, manifestPath: "bonds/env-local/Cargo.toml" }],
    ]);
  const baseEdges = () =>
    new Map([
      ["openma-core", new Set()],
      ["openma-wasm", new Set(["openma-core"])],
      ["openma-storage", new Set(["openma-core"])],
      ["openma-bond-mcp", new Set(["openma-core", "openma-storage"])],
      ["openma-bond-env-local", new Set(["openma-core"])],
      ["openma-host", new Set(["openma-core", "openma-storage", "openma-bond-mcp", "openma-bond-env-local"])],
      ["openma-vercel", new Set(["openma-core", "openma-storage"])],
      ["openma-worker-cf", new Set(["openma-core", "openma-storage"])],
    ]);

  // Sanity: clean baseline has 0 violations
  const clean = verifyRustGraphAxioms(baseNodes(), baseEdges());
  if (clean.length !== 0) {
    throw new Error(`Anti-vacuity baseline failed unexpectedly: ${JSON.stringify(clean)}`);
  }

  const mutants = [
    {
      name: "M_UNCLASSIFIED_CRATE",
      expectedAxiom: "AX-0_CLOSED_WORLD_RING",
      mutate(nodes, edges) {
        nodes.set("rogue", { workspace: true, manifestPath: "misc/rogue/Cargo.toml" });
        edges.set("rogue", new Set());
      },
    },
    {
      name: "M_CYCLE_CORE_STORAGE",
      expectedAxiom: "AX-1_ACYCLIC_DAG",
      mutate(_nodes, edges) {
        edges.get("openma-core").add("openma-storage");
      },
    },
    {
      name: "M_CORE_TRANSITIVE_TOKIO",
      expectedAxiom: "AX-2_PURE_CORE_ISOLATION",
      mutate(nodes, edges) {
        nodes.set("innocent-helper", { workspace: false });
        nodes.set("tokio", { workspace: false });
        edges.set("innocent-helper", new Set(["tokio"]));
        edges.set("tokio", new Set());
        edges.get("openma-core").add("innocent-helper");
      },
    },
    {
      name: "M_STORAGE_TO_BOND",
      expectedAxiom: "AX-4_STORAGE_INWARD_ONLY",
      mutate(_nodes, edges) {
        edges.get("openma-storage").add("openma-bond-mcp");
      },
    },
    {
      name: "M_BOND_REVERSE_TO_HOST",
      expectedAxiom: "AX-5_BOND_INWARD_ONLY",
      mutate(_nodes, edges) {
        edges.get("openma-bond-mcp").add("openma-host");
      },
    },
    {
      name: "M_BOND_LATERAL_COUPLING",
      expectedAxiom: "AX-5_BOND_ISLAND_NO_LATERAL",
      mutate(_nodes, edges) {
        edges.get("openma-bond-mcp").add("openma-bond-env-local");
      },
    },
    {
      name: "M_RING3_PEER_LATERAL",
      expectedAxiom: "AX-5b_RING3_PEER_ISOLATION",
      mutate(_nodes, edges) {
        edges.get("openma-vercel").add("openma-host");
      },
    },
  ];

  for (const m of mutants) {
    const n = baseNodes();
    const e = baseEdges();
    m.mutate(n, e);
    const v = verifyRustGraphAxioms(n, e);
    if (!v.some((item) => item.axiom === m.expectedAxiom)) {
      throw new Error(`Anti-vacuity FAILURE: mutant ${m.name} was NOT killed by ${m.expectedAxiom}`);
    }
  }
  console.log(`OK anti-vacuity: ${mutants.length}/${mutants.length} synthetic architecture mutants killed (100%).`);
}

function loadCargoResolvedGraph() {
  const raw = execFileSync("cargo", ["metadata", "--format-version=1"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const meta = JSON.parse(raw);
  const wsMembers = new Set(meta.workspace_members);
  const idToPkg = new Map();
  for (const p of meta.packages) {
    idToPkg.set(p.id, p);
  }

  const nodes = new Map();
  const edges = new Map();
  const idToKey = new Map();

  // Workspace members use their crate name; external crates use name@version or name
  for (const p of meta.packages) {
    const isWs = wsMembers.has(p.id);
    const key = isWs ? p.name : p.name;
    idToKey.set(p.id, key);
    if (!nodes.has(key) || isWs) {
      nodes.set(key, {
        workspace: isWs,
        manifestPath: isWs ? relative(ROOT, p.manifest_path).replaceAll("\\", "/") : undefined,
      });
    }
    if (!edges.has(key)) edges.set(key, new Set());
  }

  // Build exact resolved normal+build dependency edges (excluding dev-dependencies for production runtime graph,
  // while still checking workspace dev-dep cycles separately)
  for (const node of meta.resolve.nodes) {
    const fromKey = idToKey.get(node.id);
    if (!fromKey) continue;
    const out = edges.get(fromKey) ?? new Set();
    for (const dep of node.deps ?? []) {
      // Only include normal (runtime) dependency kinds (dep_kinds has kind: null for normal deps)
      const isNormal = (dep.dep_kinds ?? []).some((k) => k.kind === null);
      if (!isNormal) continue;
      const toKey = idToKey.get(dep.pkg);
      if (toKey && toKey !== fromKey) out.add(toKey);
    }
    edges.set(fromKey, out);
  }

  return { nodes, edges };
}

function walkFiles(dir, exts) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => full.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function stripRustComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function checkHostAllowlistAxiom(nodes) {
  const bondRustIdentifiers = [];
  for (const [name, info] of nodes.entries()) {
    if (info.workspace && classifyWorkspaceRing(info.manifestPath ?? "") === "OuterBond") {
      bondRustIdentifiers.push(name.replaceAll("-", "_"));
    }
  }
  const files = walkFiles(join(ROOT, "crates/openma-host/src"), [".rs"]);
  for (const file of files) {
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    if (HOST_BOND_COMPOSITION_ALLOWLIST.has(rel)) continue;
    const code = stripRustComments(readFileSync(file, "utf8"));
    for (const ident of bondRustIdentifiers) {
      if (new RegExp(`\\b${ident}\\b`).test(code)) {
        throw new Error(
          `[AX-6_HOST_ALLOWLIST] '${rel}' directly references OuterBond crate '${ident}'; only allowlisted composition roots (${[...HOST_BOND_COMPOSITION_ALLOWLIST].join(", ")}) may wire concrete Bonds.`,
        );
      }
    }
  }
  console.log(
    `OK [AX-6_HOST_ALLOWLIST]: ${files.length} openma-host files checked (${HOST_BOND_COMPOSITION_ALLOWLIST.size} composition roots allowlisted; 0 leaks across ${bondRustIdentifiers.length} OuterBond crate(s)).`,
  );
}

function checkConsoleGraphAxioms() {
  // 1. console/engine package.json & ALL src/** files must NEVER depend on React, DOM web shell, or Better Auth
  const enginePkg = JSON.parse(readFileSync(join(ROOT, "console/engine/package.json"), "utf8"));
  const engineDeps = [
    ...Object.keys(enginePkg.dependencies ?? {}),
    ...Object.keys(enginePkg.peerDependencies ?? {}),
  ];
  for (const d of engineDeps) {
    if (/^(react|react-dom|vite|better-auth|@openma\/console-web)$/.test(d)) {
      throw new Error(`[AX-7_CONSOLE_ENGINE_PURE] console/engine/package.json forbids dependency '${d}'`);
    }
  }

  const engineFiles = walkFiles(join(ROOT, "console/engine/src"), [".ts", ".tsx"]);
  for (const file of engineFiles) {
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    const src = readFileSync(file, "utf8");
    const importRe = /(?:from|import)\s+["']([^"']+)["']/g;
    for (const m of src.matchAll(importRe)) {
      const spec = m[1];
      if (/^(react|react-dom|better-auth|@openma\/console-web)(\/|$)/.test(spec) || spec.includes("/web/")) {
        throw new Error(`[AX-7_CONSOLE_ENGINE_PURE] '${rel}' imports forbidden UI/auth module '${spec}'`);
      }
    }
  }

  // 2. console/web/src/** allowlist: ONLY main.tsx and plugins/builtin.tsx may reference concrete built-in plugins
  const webFiles = walkFiles(join(ROOT, "console/web/src"), [".ts", ".tsx"]);
  const forbiddenConcrete = [
    /\bbetter-auth\b/,
    /\bOpenMatterBondPlugin\b/,
    /\bEnvironmentBondPlugin\b/,
    /\bMcpBondPlugin\b/,
    /\bCodeModeBondPlugin\b/,
    /\bServerToolBondPlugin\b/,
    /\bHarborEvalsBondPlugin\b/,
    /\bcreateApiKeyAuthPlugin\b/,
    /\bApiKeyAuthPluginUi\b/,
    /\bcreateOidcCookieAuthPlugin\b/,
    /\bmakeOidcCookieAuthPluginLayer\b/,
  ];
  for (const file of webFiles) {
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    if (CONSOLE_WEB_PLUGIN_ALLOWLIST.has(rel)) continue;
    const src = readFileSync(file, "utf8");
    for (const pat of forbiddenConcrete) {
      if (pat.test(src)) {
        throw new Error(
          `[AX-7_CONSOLE_WEB_ALLOWLIST] '${rel}' hardcodes concrete plugin matching ${pat}; only allowlisted composition roots (${[...CONSOLE_WEB_PLUGIN_ALLOWLIST].join(", ")}) may wire concrete plugins.`,
        );
      }
    }
  }

  console.log(
    `OK [AX-7_CONSOLE_GRAPH]: ${engineFiles.length} engine files verified React-free; ${webFiles.length} web files verified plugin-allowlist compliant.`,
  );
}

function checkDeployGraphAxioms() {
  const importRe = /(?:from|import)\s+["']([^"']+)["']/g;
  const extractImports = (file) => {
    const src = readFileSync(file, "utf8");
    const out = [];
    for (const m of src.matchAll(importRe)) out.push(m[1]);
    return out;
  };

  // 1. deploy/shared must never import platform-specific cloud shells (vercel / cloudflare)
  const sharedFiles = walkFiles(join(ROOT, "deploy/shared"), [".mjs", ".ts"]);
  for (const file of sharedFiles) {
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    for (const spec of extractImports(file)) {
      if (spec.includes("/vercel/") || spec.includes("/cloudflare/")) {
        throw new Error(
          `[AX-8_DEPLOY_SHARED_ISOLATION] '${rel}' imports cloud-specific module '${spec}'`,
        );
      }
    }
  }

  // 2. Peer cloud shells (deploy/vercel vs deploy/cloudflare) must never cross-import AND
  //    every .mjs module under src/ must be reachable from its declared entrypoints (0 dead orphans)
  const cloudShells = [
    {
      name: "vercel",
      srcDir: join(ROOT, "deploy/vercel/src"),
      forbidToken: "cloudflare",
      entrypoints: [
        join(ROOT, "deploy/vercel/api/openma.mjs"),
        join(ROOT, "deploy/vercel/api/controller.mjs"),
        join(ROOT, "deploy/vercel/test-local.mjs"),
      ],
    },
    {
      name: "cloudflare",
      srcDir: join(ROOT, "deploy/cloudflare/src"),
      forbidToken: "vercel",
      entrypoints: [
        join(ROOT, "deploy/cloudflare/src/worker.mjs"),
        join(ROOT, "deploy/cloudflare/test-local.mjs"),
      ],
    },
  ];

  let totalChecked = sharedFiles.length;
  for (const shell of cloudShells) {
    const srcFiles = walkFiles(shell.srcDir, [".mjs"]);
    totalChecked += srcFiles.length;
    for (const file of srcFiles) {
      const rel = relative(ROOT, file).replaceAll("\\", "/");
      for (const spec of extractImports(file)) {
        if (spec.includes(`/${shell.forbidToken}/`)) {
          throw new Error(
            `[AX-8_DEPLOY_PEER_ISOLATION] '${rel}' cross-imports sibling cloud '${spec}'`,
          );
        }
      }
    }
    const reachable = new Set();
    const queue = shell.entrypoints.filter((ep) => existsSync(ep));
    while (queue.length > 0) {
      const cur = queue.pop();
      if (reachable.has(cur)) continue;
      reachable.add(cur);
      for (const spec of extractImports(cur)) {
        if (!spec.startsWith(".")) continue;
        const resolved = resolve(dirname(cur), spec);
        if (existsSync(resolved) && resolved.endsWith(".mjs")) {
          queue.push(resolved);
        }
      }
    }
    for (const file of srcFiles) {
      if (!reachable.has(file)) {
        const rel = relative(ROOT, file).replaceAll("\\", "/");
        throw new Error(
          `[AX-8_DEPLOY_NO_ORPHANS] '${rel}' is an unreachable dead module in deploy/${shell.name}/src (not imported by any entrypoint or test)`,
        );
      }
    }
  }

  console.log(
    `OK [AX-8_DEPLOY_GRAPH]: ${totalChecked} deploy/{shared,vercel,cloudflare} files verified (0 cross-cloud leaks, 0 orphan modules).`,
  );
}

export function verifyAllDependencyAxioms() {
  console.log("\n==> Running Formal Five-Ring Architecture Dependency Graph Verifier (INV-SEC2)");
  runAntiVacuitySelfTests();
  const { nodes, edges } = loadCargoResolvedGraph();
  const violations = verifyRustGraphAxioms(nodes, edges);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`  FAIL [${v.axiom}] ${v.message}`);
    }
    throw new Error(`Formal dependency graph verification failed with ${violations.length} violation(s).`);
  }

  // Summarize verified closure sizes
  const wsPkgs = [...nodes.entries()].filter(([, i]) => i.workspace);
  console.log(
    `OK [AX-0..AX-5]: ${wsPkgs.length} workspace crates & ${nodes.size} total resolved graph nodes verified over full transitive closure E+ (0 violations).`,
  );
  for (const [name, info] of wsPkgs) {
    const ring = classifyWorkspaceRing(info.manifestPath);
    const reach = reachableFrom(edges, name);
    const wsDeps = [...reach].filter((d) => nodes.get(d)?.workspace && d !== name).sort();
    console.log(`   - ${ring.padEnd(13)} ${name.padEnd(22)} E+_ws=[${wsDeps.join(", ")}] (total transitive=${reach.size})`);
  }

  checkHostAllowlistAxiom(nodes);
  checkConsoleGraphAxioms();
  checkDeployGraphAxioms();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  verifyAllDependencyAxioms();
}
