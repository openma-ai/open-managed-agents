import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { prepareEnvironmentAcp } from "../src/environment-setup";
import { resolvePinnedAcpRegistryAgent } from "../src/acp-registry-pins";
const exec = promisify(execFile);

// Real shell/npm extraction/launcher through the shared Environment entry.
// The tarball is a tiny local fixture, not upstream ACP certification.
it.each(["pi-acp@0.1.8", "codex-acp@1.8.0"])("installs the exact Environment plan with real npm: %s", async registry => {
  const root = await mkdtemp(join(tmpdir(), "oma-acp-install-"));
  const pin = resolvePinnedAcpRegistryAgent(registry);
  const split = pin.package.lastIndexOf("@");
  const name = pin.package.slice(0, split), version = pin.package.slice(split + 1);
  const pkg = join(root, "package"); await mkdir(pkg);
  const manifest = { name, version, bin: { "fixture-agent": "cli.cjs" } };
  await writeFile(join(pkg, "package.json"), JSON.stringify(manifest));
  await writeFile(join(pkg, "cli.cjs"), '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({version:require("./package.json").version,args:process.argv.slice(2)}));\n', { mode: 0o755 });
  const archive = join(root, "package.tgz");
  await exec("tar", ["-czf", archive, "-C", root, "package"]);
  const bytes = await readFile(archive);
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  let corrupt = false, downloads = 0;
  const server = createServer((req, res) => {
    if (req.url === "/package.tgz") { downloads++; res.end(corrupt ? Buffer.from("broken tarball") : bytes); return; }
    if (decodeURIComponent(req.url ?? "").slice(1) !== name) { res.writeHead(404); res.end(); return; }
    const base = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name, "dist-tags": { latest: version }, versions: { [version]: { ...manifest, dist: { tarball: base + "/package.tgz", integrity } } } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const runtime = (home: string) => ({ exec: async (command: string) => {
    const result = await exec("/bin/bash", ["-c", command], { timeout: 30_000, env: {
      PATH: process.env.PATH, HOME: home, npm_config_registry: base,
      npm_config_cache: join(home,"cache"), npm_config_audit: "false", npm_config_fund: "false",
      npm_config_update_notifier: "false", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "5000",
    } }); return result.stdout;
  } });
  try {
    const home = join(root,"good"); await mkdir(home);
    const prepared = await prepareEnvironmentAcp({sessionId:"fixture",agent:{registry},runtime:runtime(home)});
    expect(prepared!.harness).toEqual({id:pin.id,version:pin.version});
    expect(JSON.parse(prepared!.inventory)).toEqual([{id:pin.id,version:pin.version,command:prepared!.launch.command}]);
    const result = await runtime(home).exec(`'${prepared!.launch.command}' continued`);
    expect(JSON.parse(result)).toEqual({version,args:[...pin.args,"continued"]});
    expect(downloads).toBeGreaterThan(0);
    corrupt = true;
    const bad = join(root,"bad"); await mkdir(bad);
    await expect(prepareEnvironmentAcp({sessionId:"fixture",agent:{registry},runtime:runtime(bad)})).rejects.toThrow(/integrity|prefetch|install/i);
    await expect(access(join(bad,".oma","installed-agent",pin.id,pin.version,"acp-launch.sh"))).rejects.toThrow();
  } finally {
    await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    await rm(root,{recursive:true,force:true});
  }
},60_000);

// Real local npm registry installing @openma/pi-acp@0.1.9 alongside two distinct
// @earendil-works/pi-coding-agent versions (with sibling @earendil-works/pi-codemode),
// verifying `npm ls` tree consistency, launcher --pi-package-dir binding, offline
// reuse, and fail-closed on missing versions or mixed sibling families.
it("installs pi-acp@0.1.9 with distinct Pi versions via real npm, verifies single @earendil-works family, and fails closed on unknown or mixed versions", async () => {
  const root = await mkdtemp(join(tmpdir(), "oma-pi-peer-install-"));
  const pack = async (name: string, version: string, manifest: Record<string, unknown>, files: Record<string, { content: string; mode?: number }>) => {
    const stage = join(root, "stage-" + name.replace(/[^a-z0-9]/gi, "_") + "-" + version);
    const pkgDir = join(stage, "package");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name, version, ...manifest }));
    for (const [rel, file] of Object.entries(files)) {
      await writeFile(join(pkgDir, rel), file.content, file.mode ? { mode: file.mode } : undefined);
    }
    const tgz = join(stage, "pkg.tgz");
    await exec("tar", ["-czf", tgz, "-C", stage, "package"]);
    const bytes = await readFile(tgz);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    return { name, version, manifest: { name, version, ...manifest }, bytes, integrity };
  };

  const adapterPkg = await pack(
    "@openma/pi-acp",
    "0.1.9",
    {
      bin: { "openma-pi-acp": "bin.cjs" },
      peerDependencies: { "@earendil-works/pi-coding-agent": ">=1.3.0 <2" },
    },
    {
      "bin.cjs": {
        mode: 0o755,
        content: [
          "#!/usr/bin/env node",
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const idx = process.argv.indexOf('--pi-package-dir');",
          "const dir = idx >= 0 ? process.argv[idx + 1] : process.env.PI_ACP_PI_PACKAGE_DIR;",
          "const piPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));",
          "process.stdout.write(JSON.stringify({ adapter: '0.1.9', piVersion: piPkg.version, dir, envDir: process.env.PI_ACP_PI_PACKAGE_DIR, extra: process.argv.slice(idx + 2) }));",
        ].join("\n") + "\n",
      },
    },
  );
  const codemode130 = await pack("@earendil-works/pi-codemode", "1.3.0", {}, { "index.js": { content: "module.exports = '1.3.0';\n" } });
  const codemode152 = await pack("@earendil-works/pi-codemode", "1.5.2", {}, { "index.js": { content: "module.exports = '1.5.2';\n" } });
  const pi130 = await pack("@earendil-works/pi-coding-agent", "1.3.0", { dependencies: { "@earendil-works/pi-codemode": "1.3.0" } }, { "index.js": { content: "module.exports = '1.3.0';\n" } });
  const pi152 = await pack("@earendil-works/pi-coding-agent", "1.5.2", { dependencies: { "@earendil-works/pi-codemode": "1.5.2" } }, { "index.js": { content: "module.exports = '1.5.2';\n" } });
  // Simulate a broken mixed-family release where pi-coding-agent@1.3.1 resolves pi-codemode@1.5.2.
  const piMixed = await pack("@earendil-works/pi-coding-agent", "1.3.1", { dependencies: { "@earendil-works/pi-codemode": "1.5.2" } }, { "index.js": { content: "module.exports = '1.3.1';\n" } });

  const catalog = new Map<string, Array<Awaited<ReturnType<typeof pack>>>>([
    ["@openma/pi-acp", [adapterPkg]],
    ["@earendil-works/pi-codemode", [codemode130, codemode152]],
    ["@earendil-works/pi-coding-agent", [pi130, pi152, piMixed]],
  ]);
  const tarballs = new Map<string, Buffer>();
  for (const entries of catalog.values()) {
    for (const entry of entries) tarballs.set(`/${encodeURIComponent(entry.name)}-${entry.version}.tgz`, entry.bytes);
  }

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    const tgz = tarballs.get(url);
    if (tgz) { res.end(tgz); return; }
    const pkgName = decodeURIComponent(url.slice(1));
    const entries = catalog.get(pkgName);
    if (!entries) { res.writeHead(404); res.end(); return; }
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      name: pkgName,
      "dist-tags": { latest: entries.at(-1)!.version },
      versions: Object.fromEntries(entries.map((entry) => [
        entry.version,
        { ...entry.manifest, dist: { tarball: `${base}/${encodeURIComponent(entry.name)}-${entry.version}.tgz`, integrity: entry.integrity } },
      ])),
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const runtime = (home: string, registryUrl = base) => ({
    exec: async (command: string) => {
      const result = await exec("/bin/bash", ["-c", command], {
        timeout: 45_000,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          npm_config_registry: registryUrl,
          npm_config_cache: join(home, "cache"),
          npm_config_audit: "false",
          npm_config_fund: "false",
          npm_config_update_notifier: "false",
          npm_config_fetch_retries: "0",
          npm_config_fetch_timeout: "5000",
        },
      });
      return result.stdout;
    },
  });

  try {
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    for (const piVersion of ["1.3.0", "1.5.2"]) {
      const prepared = await prepareEnvironmentAcp({
        sessionId: `pi-${piVersion}`,
        agent: { registry: "pi-acp@0.1.9", pi_version: piVersion },
        runtime: runtime(home),
      });
      expect(prepared!.harness).toEqual({ id: "pi-acp", version: `0.1.9+pi-${piVersion}` });
      expect(JSON.parse(prepared!.inventory)).toEqual([
        { id: "pi-acp", version: `0.1.9+pi-${piVersion}`, command: prepared!.launch.command },
      ]);
      // Real `npm ls` shows one consistent @earendil-works/* family.
      const pkgRoot = join(home, ".oma", "installed-agent", "pi-acp", `0.1.9+pi-${piVersion}`, "pkg");
      const lsOut = (await exec("npm", ["ls", "--prefix", pkgRoot, "--json", "@earendil-works/pi-coding-agent", "@earendil-works/pi-codemode"])).stdout;
      const tree = JSON.parse(lsOut) as { dependencies?: Record<string, { version?: string; dependencies?: Record<string, { version?: string }> }> };
      expect(tree.dependencies?.["@earendil-works/pi-coding-agent"]?.version).toBe(piVersion);
      expect(tree.dependencies?.["@earendil-works/pi-coding-agent"]?.dependencies?.["@earendil-works/pi-codemode"]?.version).toBe(piVersion);

      const launched = JSON.parse(await runtime(home).exec(`'${prepared!.launch.command}' --extra`));
      expect(launched).toEqual({
        adapter: "0.1.9",
        piVersion,
        dir: join(pkgRoot, "node_modules", "@earendil-works", "pi-coding-agent"),
        envDir: join(pkgRoot, "node_modules", "@earendil-works", "pi-coding-agent"),
        extra: ["--extra"],
      });
    }

    // Unknown Pi version (valid range, absent on registry) fails loudly without writing a launcher.
    await expect(prepareEnvironmentAcp({
      sessionId: "pi-missing",
      agent: { registry: "pi-acp@0.1.9", pi_version: "1.99.99" },
      runtime: runtime(home),
    })).rejects.toThrow(/npm failed to install|ETARGET|notarget|install failed/i);
    await expect(access(join(home, ".oma", "installed-agent", "pi-acp", "0.1.9+pi-1.99.99", "acp-launch.sh"))).rejects.toThrow();

    // Mixed @earendil-works/pi-* family fails loudly without writing a launcher.
    await expect(prepareEnvironmentAcp({
      sessionId: "pi-mixed",
      agent: { registry: "pi-acp@0.1.9", pi_version: "1.3.1" },
      runtime: runtime(home),
    })).rejects.toThrow(/mixed @earendil-works Pi family|verification failed/i);
    await expect(access(join(home, ".oma", "installed-agent", "pi-acp", "0.1.9+pi-1.3.1", "acp-launch.sh"))).rejects.toThrow();

    // Snapshot-restore offline reuse: even with an unreachable registry, already-installed tree succeeds.
    const reused = await prepareEnvironmentAcp({
      sessionId: "pi-reused",
      agent: { registry: "pi-acp@0.1.9", pi_version: "1.3.0" },
      runtime: runtime(home, "http://127.0.0.1:1"),
    });
    expect(reused!.harness).toEqual({ id: "pi-acp", version: "0.1.9+pi-1.3.0" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
