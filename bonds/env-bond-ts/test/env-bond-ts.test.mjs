import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import {
  DaytonaSandboxAdapter,
  DockerSandboxAdapter,
  E2BSandboxAdapter,
  InMemorySandboxAdapter,
  MaboxHttpClient,
  MaboxSandboxAdapter,
  startNodeEnvBondServer,
  transpileDockerfileToMaboxTemplate,
} from "../src/index.mjs";

async function postOp(baseUrl, op) {
  const res = await fetch(`${baseUrl}/v1/env-bond`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(op),
  });
  return { status: res.status, body: await res.json() };
}

test("env-bond-ts enforces CRI/CSI lifecycle, epoch fencing, Ambiguous timeout, and absorbing tombstone", async () => {
  const srv = await startNodeEnvBondServer({ adapter: new InMemorySandboxAdapter("e2b-compat-sim") });
  try {
    // 1. Health check
    const health = await fetch(`${srv.url}/healthz`).then((r) => r.json());
    assert.equal(health.status, "ok");
    assert.equal(health.bond, "env-bond-ts");

    // 2. Provision
    const prov = await postOp(srv.url, {
      op: "provision",
      template_id: "node-22",
      workspace_id: "ws_ts",
      session_id: "sess_ts_1",
      mount_memory_stores: ["mem_1"],
    });
    assert.equal(prov.status, 200);
    assert.equal(prov.body.status, "ok");
    const instanceId = prov.body.instance_id;
    assert.equal(prov.body.epoch, 0);

    // 3. Exec before claim_lease MUST reject
    const unleased = await postOp(srv.url, {
      op: "exec_command",
      instance_id: instanceId,
      lease_epoch: 0,
      command: "echo hi",
      timeout_ms: 1000,
    });
    assert.equal(unleased.status, 409);
    assert.equal(unleased.body.code, "STALE_LEASE_EPOCH");

    // 4. Claim lease epoch 0 -> 1
    const claim1 = await postOp(srv.url, {
      op: "claim_lease",
      instance_id: instanceId,
      expected_epoch: 0,
      owner_id: "controller-1",
      ttl_ms: 30_000,
    });
    assert.equal(claim1.status, 200);
    assert.equal(claim1.body.epoch, 1);

    // 5. Write + Read + Exec + Snapshot under epoch 1
    const wr = await postOp(srv.url, {
      op: "write_file",
      instance_id: instanceId,
      lease_epoch: 1,
      path: "notes/hello.txt",
      content_base64: Buffer.from("hello from TS bridge", "utf8").toString("base64"),
    });
    assert.equal(wr.status, 200);
    assert.equal(wr.body.payload.ok, true);

    const rd = await postOp(srv.url, {
      op: "read_file",
      instance_id: instanceId,
      lease_epoch: 1,
      path: "notes/hello.txt",
    });
    assert.equal(rd.status, 200);
    assert.equal(rd.body.payload.content, "hello from TS bridge");

    const ex = await postOp(srv.url, {
      op: "exec_command",
      instance_id: instanceId,
      lease_epoch: 1,
      command: "cat notes/hello.txt",
      timeout_ms: 1000,
    });
    assert.equal(ex.status, 200);
    assert.equal(ex.body.payload.stdout, "hello from TS bridge");

    // 6. Command timeout returns fail-closed status="ambiguous" (504)
    const amb = await postOp(srv.url, {
      op: "exec_command",
      instance_id: instanceId,
      lease_epoch: 1,
      command: "__timeout__",
      timeout_ms: 50,
    });
    assert.equal(amb.status, 504);
    assert.equal(amb.body.status, "ambiguous");

    // 7. Reclaim epoch 1 -> 2 fences out old epoch 1 with ZERO grace period
    const claim2 = await postOp(srv.url, {
      op: "claim_lease",
      instance_id: instanceId,
      expected_epoch: 1,
      owner_id: "controller-2",
      ttl_ms: 30_000,
    });
    assert.equal(claim2.body.epoch, 2);

    const staleExec = await postOp(srv.url, {
      op: "exec_command",
      instance_id: instanceId,
      lease_epoch: 1,
      command: "echo zombie",
      timeout_ms: 1000,
    });
    assert.equal(staleExec.status, 409);
    assert.equal(staleExec.body.code, "STALE_LEASE_EPOCH");

    const snap = await postOp(srv.url, {
      op: "snapshot",
      instance_id: instanceId,
      lease_epoch: 2,
    });
    assert.equal(snap.status, 200);
    assert.match(snap.body.payload.snapshot_id, /^snap_/);

    // 8. Tombstone is permanently absorbing (zero resurrection!)
    const tomb = await postOp(srv.url, { op: "tombstone", instance_id: instanceId });
    assert.equal(tomb.status, 200);
    assert.equal(tomb.body.payload.instance_state, "tombstoned");

    const resurrect = await postOp(srv.url, {
      op: "claim_lease",
      instance_id: instanceId,
      expected_epoch: 2,
      owner_id: "controller-3",
      ttl_ms: 30_000,
    });
    assert.equal(resurrect.status, 409);
    assert.equal(resurrect.body.code, "INSTANCE_TOMBSTONED");
  } finally {
    await srv.close();
  }
});

test("env-bond-ts runs ILVM BuildKit-first Single-Flight cache, GitHub overlay, Snapshot fallback, TTL expiry, and Hibernate/Hydrate", async () => {
  let fakeNow = 1_000_000;
  const adapter = new InMemorySandboxAdapter("buildkit-sim", { buildkitAvailable: true });
  // Make layer builds slightly async so concurrent Single-Flight callers truly overlap!
  const origBuild = adapter.buildLayer.bind(adapter);
  adapter.buildLayer = async (args) => {
    await new Promise((r) => setTimeout(r, 40));
    return origBuild(args);
  };
  const srv = await startNodeEnvBondServer({ adapter, nowMs: () => fakeNow });

  const layerPlan = {
    strategy: "build_kit_first",
    buildkit_available: true,
    layers: [
      { kind: "base_image", layer_key: "l0_base", parent_layer_key: null, descriptor: { image: "ubuntu:24.04" } },
      { kind: "env_packages", layer_key: "l1_pkgs", parent_layer_key: "l0_base", descriptor: { packages: { apt: ["git"] } } },
      {
        kind: "github_repo_overlay",
        layer_key: "l2_gh_sha1",
        parent_layer_key: "l1_pkgs",
        descriptor: {
          url: "https://github.com/openma-ai/open-managed-agents",
          resolved_commit_sha: "29ce6992",
          mount_path: "repo",
        },
      },
    ],
  };

  try {
    // 1. 4 concurrent provisions share ONE Single-Flight BuildKit build (3 layer builds total, NOT 12!)
    const boots = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        postOp(srv.url, {
          op: "provision",
          template_id: "node-22",
          workspace_id: "ws_bk",
          session_id: `sess_${i}`,
          mount_memory_stores: [],
          prep_strategy: "build_kit_first",
          layer_plan: layerPlan,
        }),
      ),
    );
    for (const b of boots) {
      assert.equal(b.status, 200);
      assert.equal(b.body.payload.prep_backend, "build_kit");
      assert.equal(b.body.payload.resolved_artifact_ref, "build_kit://l2_gh_sha1");
    }
    assert.equal(adapter.layerBuilds, 3, "Single-Flight must build each layer exactly once");

    // 2. Claim -> Verify stacked GitHub overlay file -> Renew -> TTL expiry revokes with zero grace!
    const id = boots[0].body.instance_id;
    const c1 = await postOp(srv.url, {
      op: "claim_lease",
      instance_id: id,
      expected_epoch: 0,
      owner_id: "ctl-1",
      ttl_ms: 5_000,
    });
    assert.equal(c1.status, 200);
    assert.equal(c1.body.epoch, 1);

    const ghFile = await postOp(srv.url, {
      op: "read_file",
      instance_id: id,
      lease_epoch: 1,
      path: "repo/.openma_repo_overlay.json",
    });
    assert.equal(ghFile.status, 200);
    assert.match(ghFile.body.payload.content, /"resolved_commit_sha":"29ce6992"/);

    // Renew extends TTL
    fakeNow += 3_000;
    const ren = await postOp(srv.url, {
      op: "renew_lease",
      instance_id: id,
      lease_epoch: 1,
      owner_id: "ctl-1",
      ttl_ms: 5_000,
    });
    assert.equal(ren.status, 200);

    // Advance past renewed TTL -> zero-grace expiry rejects immediately!
    fakeNow += 6_000;
    const expiredRead = await postOp(srv.url, {
      op: "read_file",
      instance_id: id,
      lease_epoch: 1,
      path: "repo/.openma_repo_overlay.json",
    });
    assert.equal(expiredRead.status, 409);
    assert.equal(expiredRead.body.code, "STALE_LEASE_EPOCH");

    // 3. Cold Hibernation (`hibernate` -> `Hibernated` -> `hydrate` -> `Ready` -> `claim_lease` epoch 2)
    const hib = await postOp(srv.url, { op: "hibernate", instance_id: id });
    assert.equal(hib.status, 200);
    assert.equal(hib.body.payload.instance_state, "hibernated");

    const hyd = await postOp(srv.url, { op: "hydrate", instance_id: id });
    assert.equal(hyd.status, 200);
    assert.equal(hyd.body.payload.instance_state, "ready");

    const c2 = await postOp(srv.url, {
      op: "claim_lease",
      instance_id: id,
      expected_epoch: 1,
      owner_id: "ctl-2",
      ttl_ms: 10_000,
    });
    assert.equal(c2.status, 200);
    assert.equal(c2.body.epoch, 2);
  } finally {
    await srv.close();
  }

  // 4. Snapshot fallback when BuildKit is unavailable!
  const snapAdapter = new InMemorySandboxAdapter("e2b-no-buildkit", { buildkitAvailable: false });
  const snapSrv = await startNodeEnvBondServer({ adapter: snapAdapter });
  try {
    const prov = await postOp(snapSrv.url, {
      op: "provision",
      template_id: "node-22",
      workspace_id: "ws_snap",
      session_id: "sess_snap_1",
      mount_memory_stores: [],
      prep_strategy: "build_kit_first",
      layer_plan: layerPlan,
    });
    assert.equal(prov.status, 200);
    assert.equal(prov.body.payload.prep_backend, "snapshot");
    assert.equal(prov.body.payload.resolved_artifact_ref, "snapshot://l2_gh_sha1");
  } finally {
    await snapSrv.close();
  }
});

test("Sandbox-Native Image Baking (E2B Template.build + Daytona snapshot.create + Mabox disk fork) needs ZERO external OCI registry", async () => {
  const layerPlan = {
    strategy: "sandbox_native_first",
    sandbox_native_available: true,
    buildkit_available: false,
    top_layer_key: "l2_gh_31694de2",
    layers: [
      {
        kind: "base_image",
        layer_key: "l0_node24",
        parent_layer_key: null,
        descriptor: { image: "node:24-bookworm-slim" },
      },
      {
        kind: "env_packages",
        layer_key: "l1_pkgs_py",
        parent_layer_key: "l0_node24",
        descriptor: { packages: { apt: ["ripgrep"], pip: ["pytest"] } },
      },
      {
        kind: "github_repo_overlay",
        layer_key: "l2_gh_31694de2",
        parent_layer_key: "l1_pkgs_py",
        descriptor: {
          url: "https://github.com/openma-ai/open-managed-agents",
          resolved_commit_sha: "31694de2",
          mount_path: "repo",
        },
      },
    ],
  };

  // 1. E2B native Template.build() baker (zero external OCI registry!)
  const e2bBuilds = [];
  const e2bBootedTemplates = [];
  function FakeTemplate() {
    const ops = [];
    const chain = {
      ops,
      fromImage(img) { ops.push(["fromImage", img]); return chain; },
      fromTemplate(id) { ops.push(["fromTemplate", id]); return chain; },
      aptInstall(pkgs) { ops.push(["aptInstall", pkgs]); return chain; },
      pipInstall(pkgs) { ops.push(["pipInstall", pkgs]); return chain; },
      npmInstall(pkgs) { ops.push(["npmInstall", pkgs]); return chain; },
      runCmd(cmd) { ops.push(["runCmd", cmd]); return chain; },
    };
    return chain;
  }
  FakeTemplate.build = async (tpl, alias) => {
    e2bBuilds.push({ alias, ops: tpl.ops });
    return { templateId: `tpl_${alias}` };
  };
  const e2bSdk = {
    Template: FakeTemplate,
    Sandbox: {
      create: async (templateId) => {
        e2bBootedTemplates.push(templateId);
        return {
          sandboxId: `e2b_sb_${e2bBootedTemplates.length}`,
          commands: { run: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }) },
          files: { read: async () => "", write: async () => {} },
          createSnapshot: async () => ({ snapshotId: "e2b_snap_1" }),
          kill: async () => {},
        };
      },
    },
  };
  const e2bSrv = await startNodeEnvBondServer({
    adapter: new E2BSandboxAdapter({ sdk: e2bSdk, apiKey: "e2b_test" }),
  });
  try {
    const health = await fetch(`${e2bSrv.url}/healthz`).then((r) => r.json());
    assert.equal(health.sandbox_native_available, true);
    assert.equal(health.buildkit_available, false);

    // Concurrent boots share Single-Flight E2B Template.build() (3 builds, not 6!)
    const [b1, b2] = await Promise.all([
      postOp(e2bSrv.url, {
        op: "provision",
        template_id: "default",
        workspace_id: "ws_e2b",
        session_id: "s1",
        mount_memory_stores: [],
        prep_strategy: "sandbox_native_first",
        layer_plan: layerPlan,
      }),
      postOp(e2bSrv.url, {
        op: "provision",
        template_id: "default",
        workspace_id: "ws_e2b",
        session_id: "s2",
        mount_memory_stores: [],
        prep_strategy: "build_kit_first", // falls back cleanly to sandbox_native when no BuildKit!
        layer_plan: { ...layerPlan, strategy: "build_kit_first" },
      }),
    ]);
    assert.equal(b1.status, 200);
    assert.equal(b2.status, 200);
    assert.equal(b1.body.payload.prep_backend, "sandbox_native");
    assert.equal(b2.body.payload.prep_backend, "sandbox_native");
    assert.match(b1.body.payload.resolved_artifact_ref, /^e2b-template:\/\/tpl_oma-l2_gh_31694de2/);
    assert.equal(e2bBuilds.length, 3, "Single-Flight must bake each E2B template layer once");
    assert.ok(e2bBuilds[1].ops.some(([op]) => op === "fromTemplate"));
    assert.ok(e2bBuilds[1].ops.some(([op]) => op === "aptInstall"));
    assert.ok(e2bBuilds[2].ops.some(([op, cmd]) => op === "runCmd" && cmd.includes("rm -f ~/.git-credentials")));
    assert.equal(e2bBootedTemplates.length, 2);
  } finally {
    await e2bSrv.close();
  }

  // 2. Daytona native Dockerfile snapshot baker (`daytona.snapshot.create({ image: Image.fromDockerfile(...) })`)
  const daytonaSnaps = [];
  const daytonaCreates = [];
  const daytonaSrv = await startNodeEnvBondServer({
    adapter: new DaytonaSandboxAdapter({
      Image: { fromDockerfile: (df) => ({ kind: "dockerfile", df }) },
      client: {
        snapshot: {
          create: async ({ name, image }) => {
            daytonaSnaps.push({ name, image });
            return { name };
          },
        },
        create: async (opts) => {
          daytonaCreates.push(opts);
          return {
            id: "dt_1",
            process: { executeCommand: async () => ({ exitCode: 0, result: "ok" }) },
            fs: { downloadFile: async () => "", uploadFile: async () => {} },
            delete: async () => {},
          };
        },
      },
    }),
  });
  try {
    const prov = await postOp(daytonaSrv.url, {
      op: "provision",
      template_id: "default",
      workspace_id: "ws_dt",
      session_id: "s_dt",
      mount_memory_stores: [],
      prep_strategy: "sandbox_native_first",
      layer_plan: layerPlan,
    });
    assert.equal(prov.status, 200);
    assert.equal(prov.body.payload.prep_backend, "sandbox_native");
    assert.match(prov.body.payload.resolved_artifact_ref, /^daytona-snapshot:\/\/oma-l2_gh_31694de2/);
    assert.equal(daytonaSnaps.length, 3);
    assert.equal(daytonaSnaps[2].image.kind, "dockerfile");
    assert.match(daytonaSnaps[2].image.df, /^# syntax=docker\/dockerfile:1\.7/);
    assert.equal(daytonaCreates[0].snapshot, "oma-l2_gh_31694de2");
  } finally {
    await daytonaSrv.close();
  }

  // 3. Mabox native disk checkpoint + CoW fork (`snapshot` backend, zero OCI registry!)
  const maboxOps = [];
  let maboxSeq = 0;
  const maboxSrv = await startNodeEnvBondServer({
    adapter: new MaboxSandboxAdapter({
      tenant: "t_demo",
      client: {
        create: async (opts) => { maboxSeq += 1; maboxOps.push(["create", opts]); return { sandboxId: `mb_${maboxSeq}` }; },
        fork: async (opts) => { maboxSeq += 1; maboxOps.push(["fork", opts]); return { sandboxId: `mb_${maboxSeq}` }; },
        checkpoint: async (id) => { maboxOps.push(["checkpoint", id]); return { checkpointId: `cp_${id}` }; },
        exec: async (id, cmd) => { maboxOps.push(["exec", id, cmd]); return { exitCode: 0, stdout: "", stderr: "" }; },
        readFile: async () => "",
        writeFile: async () => {},
        destroy: async (id) => { maboxOps.push(["destroy", id]); },
      },
    }),
  });
  try {
    const prov = await postOp(maboxSrv.url, {
      op: "provision",
      template_id: "default",
      workspace_id: "ws_mb",
      session_id: "s_mb",
      mount_memory_stores: [],
      prep_strategy: "sandbox_native_first", // falls back cleanly to Mabox native disk snapshot!
      layer_plan: layerPlan,
    });
    assert.equal(prov.status, 200);
    assert.equal(prov.body.payload.prep_backend, "snapshot");
    assert.match(prov.body.payload.resolved_artifact_ref, /^mabox-checkpoint:\/\/t_demo:/);
    // Final instance MUST instant-fork from the top checkpoint!
    const forks = maboxOps.filter(([op]) => op === "fork");
    assert.ok(forks.length >= 3, "child layers & session instance must disk-fork from parent checkpoint");
    assert.equal(forks[forks.length - 1][1].restore_mode, "disk");
  } finally {
    await maboxSrv.close();
  }
});

test("DockerSandboxAdapter enforces --network none for offline, isolated --internal network for limited (fail-closed on bare bridge), native bake, and docker commit snapshots", async () => {
  // Rejects insecure bridge/host as isolatedNetwork loudly!
  assert.throws(() => new DockerSandboxAdapter({ isolatedNetwork: "bridge" }));
  assert.throws(() => new DockerSandboxAdapter({ isolatedNetwork: "host" }));

  // Without isolatedNetwork, DockerSandboxAdapter MUST fail closed on limited networking!
  const bareAdapter = new DockerSandboxAdapter({
    runner: async () => ({ stdout: "cid_never", stderr: "" }),
  });
  assert.equal(bareAdapter.egressCapabilities.enforcement, "unsupported");
  assert.equal(bareAdapter.egressCapabilities.supports_airgapped, true);
  assert.throws(
    () =>
      bareAdapter.buildRunArgs({
        containerName: "oma-sb-fail",
        image: "ubuntu:24.04",
        networkPolicy: { type: "limited", allowed_hosts: ["api.github.com"] },
      }),
    /limited_egress_unsupported/,
  );

  const calls = [];
  const adapter = new DockerSandboxAdapter({
    dockerBin: "docker",
    defaultImage: "ubuntu:24.04",
    repoPrefix: "openma-test",
    useBuildx: true,
    isolatedNetwork: "openma-isolated",
    runner: async (bin, args) => {
      calls.push([bin, args]);
      if (args[0] === "run") return { stdout: "cid_abc123\n", stderr: "" };
      if (args[0] === "exec" && args.includes("cat")) return { stdout: "from-docker-file", stderr: "" };
      if (args[0] === "exec") return { stdout: "docker-ok\n", stderr: "" };
      return { stdout: "", stderr: "" };
    },
  });

  const srv = await startNodeEnvBondServer({ adapter });
  try {
    // 1. /healthz exposes sandbox_native_bake + buildkit capabilities cleanly
    const health = await fetch(`${srv.url}/healthz`).then((r) => r.json());
    assert.equal(health.provider, "docker");
    assert.equal(health.capabilities.sandbox_native_bake, true);
    assert.equal(health.capabilities.buildkit, true);

    // 2. Provision with Limited network_policy + host loopback egress_env -> rewrites 127.0.0.1 to host.docker.internal
    const limitedProv = await postOp(srv.url, {
      op: "provision",
      template_id: "node:24-slim",
      workspace_id: "ws_doc",
      session_id: "s_limited",
      mount_memory_stores: [],
      network_policy: {
        type: "limited",
        allowed_hosts: ["api.github.com"],
        allow_mcp_servers: true,
        allow_package_managers: false,
      },
      egress_env: {
        HTTP_PROXY: "http://127.0.0.1:49999",
        OPENMA_EGRESS_GATEWAY_URL: "http://127.0.0.1:49999/_openma_egress/forward",
        OPENMA_EGRESS_TOKEN: "oma_egress_demo",
      },
    });
    assert.equal(limitedProv.status, 200);
    const runLimited = calls.find(([, a]) => a[0] === "run");
    assert.ok(runLimited, "docker run must be invoked");
    const limNetIdx = runLimited[1].indexOf("--network");
    assert.ok(limNetIdx >= 0 && runLimited[1][limNetIdx + 1] === "openma-isolated");
    assert.ok(runLimited[1].includes("--add-host"));
    assert.ok(runLimited[1].includes("host.docker.internal:host-gateway"));
    assert.ok(runLimited[1].includes("HTTP_PROXY=http://host.docker.internal:49999"));
    assert.ok(
      runLimited[1].includes(
        "OPENMA_EGRESS_GATEWAY_URL=http://host.docker.internal:49999/_openma_egress/forward",
      ),
    );

    // Claim + writeFile + readFile + exec + snapshot + destroy
    const instId = limitedProv.body.instance_id;
    const c1 = await postOp(srv.url, {
      op: "claim_lease",
      instance_id: instId,
      expected_epoch: 0,
      owner_id: "ctl",
      ttl_ms: 30_000,
    });
    assert.equal(c1.status, 200);
    const wr = await postOp(srv.url, {
      op: "write_file",
      instance_id: instId,
      lease_epoch: 1,
      path: "src/app.txt",
      content_base64: Buffer.from("hello-docker", "utf8").toString("base64"),
    });
    assert.equal(wr.status, 200);
    const rd = await postOp(srv.url, {
      op: "read_file",
      instance_id: instId,
      lease_epoch: 1,
      path: "src/app.txt",
    });
    assert.equal(rd.body.payload.content, "from-docker-file");
    const ex = await postOp(srv.url, {
      op: "exec_command",
      instance_id: instId,
      lease_epoch: 1,
      command: "uname -a",
      timeout_ms: 5000,
    });
    assert.equal(ex.body.payload.stdout, "docker-ok\n");
    const snap = await postOp(srv.url, { op: "snapshot", instance_id: instId, lease_epoch: 1 });
    assert.match(snap.body.payload.snapshot_id, /^docker:\/\/openma-test:/);

    // 3. Provision with Offline network_policy -> enforces `--network none` with ZERO egress env vars!
    calls.length = 0;
    const offlineProv = await postOp(srv.url, {
      op: "provision",
      template_id: "ubuntu:24.04",
      workspace_id: "ws_doc",
      session_id: "s_offline",
      mount_memory_stores: [],
      network_policy: { type: "offline" },
      egress_env: { HTTP_PROXY: "http://127.0.0.1:49999" },
    });
    assert.equal(offlineProv.status, 200);
    const runOffline = calls.find(([, a]) => a[0] === "run");
    const netIdx = runOffline[1].indexOf("--network");
    assert.ok(netIdx >= 0 && runOffline[1][netIdx + 1] === "none");
    assert.ok(!runOffline[1].includes("--add-host"));
    assert.ok(!runOffline[1].some((arg) => arg.startsWith("HTTP_PROXY=")));

    // 4. ResolveLayerStack drives native `docker buildx build --load`!
    calls.length = 0;
    const mat = await postOp(srv.url, {
      op: "resolve_layer_stack",
      workspace_id: "ws_doc",
      strategy: "sandbox_native_first",
      plan: {
        strategy: "sandbox_native_first",
        sandbox_native_available: true,
        buildkit_available: true,
        top_layer_key: "l0_base",
        layers: [
          {
            kind: "base_image",
            layer_key: "l0_base",
            parent_layer_key: null,
            descriptor: { image: "ubuntu:24.04" },
          },
        ],
      },
    });
    assert.equal(mat.status, 200);
    assert.equal(mat.body.payload.backend_used, "sandbox_native");
    assert.match(mat.body.payload.artifact_ref, /^docker:\/\/openma-test:oma-l0_base/);
    assert.ok(calls.some(([, a]) => a[0] === "buildx" && a.includes("--load")));

    // 5. Snapshot backend uses `docker commit` + cleans up builder container
    calls.length = 0;
    const snapLayer = await adapter.buildLayer({
      layer: { kind: "env_packages", layer_key: "l1_git", descriptor: { packages: { apt: ["git"] } } },
      parentArtifactRef: "docker://openma-test:oma-l0_base",
      backend: "snapshot",
    });
    assert.equal(snapLayer.backend, "snapshot");
    assert.match(snapLayer.artifactRef, /^docker:\/\/openma-test:snap-l1_git/);
    assert.ok(calls.some(([, a]) => a[0] === "commit"));
    assert.ok(calls.some(([, a]) => a[0] === "rm" && a[1] === "-f"));
  } finally {
    await srv.close();
  }
});

test("MaboxHttpClient speaks real Mabox Control Plane API (/v1/command, /v1/templates, /v1/exec, /v1/sandboxes/:id/fs)", async () => {
  const requests = [];
  const sandboxes = new Map();
  const templates = new Map();
  const client = new MaboxHttpClient({
    baseUrl: "https://mabox.internal/",
    apiKey: "mb_live_key",
    tenant: "t_prod",
    pool: "default",
    fetchImpl: async (url, init) => {
      const parsedUrl = new URL(url);
      const isJson = (init.headers?.["content-type"] || "").includes("application/json");
      const body = init.body && isJson ? JSON.parse(init.body) : undefined;
      requests.push({
        path: parsedUrl.pathname + parsedUrl.search,
        method: init.method,
        auth: init.headers.authorization,
        body,
      });

      if (parsedUrl.pathname === "/v1/nodes") {
        return new Response(
          JSON.stringify({
            nodes: [{ id: "node-1", pool: "default", schedulable: true, last_heartbeat_unix_ms: Date.now() }],
          }),
          { status: 200 },
        );
      }
      if (parsedUrl.pathname === "/v1/templates" && init.method === "POST") {
        templates.set(body.template_id, { template_id: body.template_id, status: "ready", spec: body.spec });
        return new Response(JSON.stringify(templates.get(body.template_id)), { status: 200 });
      }
      if (parsedUrl.pathname.startsWith("/v1/templates/") && init.method === "GET") {
        const tid = decodeURIComponent(parsedUrl.pathname.slice("/v1/templates/".length));
        const rec = templates.get(tid);
        return rec
          ? new Response(JSON.stringify(rec), { status: 200 })
          : new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }
      if (parsedUrl.pathname === "/v1/command") {
        const id = body.sandbox;
        if (body.op === "create" || body.op === "fork") {
          const rec = { tenant: body.tenant, sandbox: id, revision: 1, observed: "Creating" };
          sandboxes.set(id, rec);
          return new Response(JSON.stringify({ operation_id: `op_${body.op}`, sandbox: rec }), { status: 200 });
        }
        if (body.op === "assign") {
          const rec = sandboxes.get(id);
          rec.revision += 1;
          rec.observed = "Running";
          return new Response(JSON.stringify({ operation_id: "op_assign", sandbox: rec }), { status: 200 });
        }
        if (body.op === "pause") {
          const rec = sandboxes.get(id);
          rec.revision += 1;
          rec.observed = "Paused";
          return new Response(JSON.stringify({ operation_id: "op_pause", sandbox: rec }), { status: 200 });
        }
        if (body.op === "resume") {
          const rec = sandboxes.get(id);
          rec.revision += 1;
          rec.observed = "Running";
          return new Response(JSON.stringify({ operation_id: "op_resume", sandbox: rec }), { status: 200 });
        }
        if (body.op === "destroy") {
          const rec = sandboxes.get(id);
          rec.revision += 1;
          rec.observed = "Stopped";
          return new Response(JSON.stringify({ operation_id: "op_destroy", sandbox: rec }), { status: 200 });
        }
        if (body.op === "get") {
          const rec = sandboxes.get(id);
          return rec
            ? new Response(JSON.stringify(rec), { status: 200 })
            : new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        }
      }
      if (parsedUrl.pathname.startsWith("/v1/operation/")) {
        return new Response(JSON.stringify({ operation: { phase: "Succeeded" } }), { status: 200 });
      }
      if (parsedUrl.pathname === "/v1/exec") {
        const rec = sandboxes.get(body.sandbox);
        return new Response(
          JSON.stringify({
            operation_id: "op_exec_1",
            phase: "Succeeded",
            sandbox: rec,
            result: {
              exit_code: 0,
              stdout: [...Buffer.from("ok")],
              stderr: [],
            },
          }),
          { status: 200 },
        );
      }
      if (parsedUrl.pathname.endsWith("/fs") && init.method === "PUT") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (parsedUrl.pathname.endsWith("/fs") && init.method === "GET") {
        return new Response(Buffer.from("file-body"), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const tpl = await client.buildTemplate({
    templateId: "tpl-py",
    baseImage: "python:3.12-slim",
    steps: [{ kind: "workdir", path: "/app" }],
  });
  assert.equal(tpl.status, "ready");

  const sb = await client.create({ sandboxId: "sb_1", template: "tpl-py" });
  assert.equal(sb.sandboxId, "sb_1");
  const cp = await client.checkpoint("sb_1", { name: "cp_1" });
  assert.equal(cp.checkpointId, "cp_1");
  const forked = await client.fork({
    sandboxId: "sb_2",
    sourceSandboxId: "sb_1",
    checkpointId: "cp_1",
    restore_mode: "disk",
  });
  assert.equal(forked.sandboxId, "sb_2");
  const execRes = await client.exec("sb_2", "echo hi", 5000);
  assert.equal(execRes.stdout, "ok");
  assert.equal(execRes.exitCode, 0);
  await client.writeFile("sb_2", "/app/hello.txt", "world");
  const content = await client.readFile("sb_2", "/app/hello.txt");
  assert.equal(content, "file-body");
  await client.destroy("sb_2");

  for (const r of requests) {
    assert.equal(r.auth, "Bearer mb_live_key");
  }
  assert.ok(requests.some((r) => r.path.startsWith("/v1/templates") && r.method === "POST"));
  assert.ok(requests.some((r) => r.path === "/v1/command" && r.body?.op === "create" && r.body?.tenant === "t_prod"));
  assert.ok(requests.some((r) => r.path === "/v1/command" && r.body?.op === "fork" && r.body?.restore_mode === "disk"));
  assert.ok(requests.some((r) => r.path === "/v1/exec" && r.body?.program === "/bin/sh"));
  assert.ok(requests.some((r) => r.path.startsWith("/v1/sandboxes/sb_2/fs") && r.method === "PUT"));
  assert.ok(requests.some((r) => r.path === "/v1/command" && r.body?.op === "destroy"));
});

test("transpileDockerfileToMaboxTemplate parses FROM/ENV/WORKDIR/RUN/COPY deterministically", () => {
  const df = [
    "FROM python:3.12-slim",
    "ARG APP_VER=1.0",
    "ENV DEBIAN_FRONTEND=noninteractive VER=${APP_VER}",
    "WORKDIR /app",
    "RUN apt-get update && \\",
    "    apt-get install -y curl",
  ].join("\n");
  const t1 = transpileDockerfileToMaboxTemplate(df, null, { taskId: "demo-task" });
  const t2 = transpileDockerfileToMaboxTemplate(df, null, { taskId: "demo-task" });
  assert.equal(t1.templateId, t2.templateId);
  assert.equal(t1.baseImage, "python:3.12-slim");
  assert.equal(t1.workdir, "/app");
  assert.equal(t1.env.VER, "1.0");
  assert.equal(t1.steps.length, 3);
  assert.equal(t1.steps[0].kind, "env");
  assert.equal(t1.steps[1].kind, "workdir");
  assert.equal(t1.steps[2].kind, "run");
  assert.match(t1.steps[2].cmd, /apt-get install -y curl/);
});

test("env-bond-ts enforces Vault-backed HMAC-SHA256 worker auth, dual-key rotation, replay guard, and native IP whitelist across Mabox/E2B/Daytona", async () => {
  // 1. Vault HMAC-SHA256 worker auth + replay + dual-key rotation
  const keyV1 = "ts_worker_vault_hmac_secret_v1_0001";
  const keyV2 = "ts_worker_vault_hmac_secret_v2_0002";
  let activeKey = { signingKey: keyV1, previousSigningKey: undefined };
  const srv = await startNodeEnvBondServer({
    adapter: new InMemorySandboxAdapter("vault-auth-sim"),
    workerAuth: { resolveKey: async () => activeKey },
  });
  const signPost = (bodyObj, secret, nonce, ts = Date.now()) => {
    const raw = JSON.stringify(bodyObj);
    const bodyHash = createHash("sha256").update(Buffer.from(raw, "utf8")).digest("hex");
    const payload = `${ts}\n${nonce}\nPOST\n/v1/env-bond\n${bodyHash}`;
    const sig = createHmac("sha256", Buffer.from(secret, "utf8"))
      .update(Buffer.from(payload, "utf8"))
      .digest("hex");
    return {
      raw,
      headers: {
        "content-type": "application/json",
        "x-openma-worker-auth": "v1",
        "x-openma-worker-timestamp": String(ts),
        "x-openma-worker-nonce": nonce,
        "x-openma-worker-signature": sig,
      },
    };
  };
  try {
    const health = await fetch(`${srv.url}/healthz`).then((r) => r.json());
    assert.equal(health.worker_vault_auth, true);
    assert.equal(health.egress_capabilities.enforcement, "unsupported");

    const op = { op: "provision", template_id: "default", workspace_id: "ws_1", session_id: "s_1", mount_memory_stores: [] };
    // Unauthenticated rejected 401
    const unauth = await postOp(srv.url, op);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.code, "WORKER_AUTH_INVALID");

    // Signed v1 succeeds
    const signed1 = signPost(op, keyV1, "ts_nonce_0123456789abcdef");
    const ok1 = await fetch(`${srv.url}/v1/env-bond`, {
      method: "POST",
      headers: signed1.headers,
      body: signed1.raw,
    });
    assert.equal(ok1.status, 200);

    // Exact replay rejected 401 WORKER_AUTH_REPLAY
    const replay = await fetch(`${srv.url}/v1/env-bond`, {
      method: "POST",
      headers: signed1.headers,
      body: signed1.raw,
    });
    assert.equal(replay.status, 401);
    assert.equal((await replay.json()).code, "WORKER_AUTH_REPLAY");

    // Dual-key rotation accepts both grace v1 and active v2
    activeKey = { signingKey: keyV2, previousSigningKey: keyV1 };
    const grace = signPost(op, keyV1, "ts_nonce_grace_0123456789");
    assert.equal(
      (await fetch(`${srv.url}/v1/env-bond`, { method: "POST", headers: grace.headers, body: grace.raw })).status,
      200,
    );
    const active = signPost(op, keyV2, "ts_nonce_active_012345678");
    assert.equal(
      (await fetch(`${srv.url}/v1/env-bond`, { method: "POST", headers: active.headers, body: active.raw })).status,
      200,
    );
  } finally {
    await srv.close();
  }

  // 2. Native IP whitelist & fail-closed offline on Mabox, E2B, Daytona
  const maboxNetCalls = [];
  const maboxAdapter = new MaboxSandboxAdapter({
    client: {
      create: async (opts) => { maboxNetCalls.push(opts.network); return { sandboxId: "mb_ip_1" }; },
      fork: async () => ({ sandboxId: "mb_f" }),
      checkpoint: async () => ({ checkpointId: "cp" }),
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      destroy: async () => {},
    },
  });
  assert.equal(maboxAdapter.egressCapabilities.supports_ip_whitelist, true);
  await maboxAdapter.createInstance({
    instanceId: "i_off",
    networkPolicy: { type: "offline" },
  });
  assert.equal(maboxNetCalls[0].default_egress, "Deny", "Mabox offline MUST send default_egress=Deny");
  assert.equal(maboxNetCalls[0].mode, "airgapped");

  await maboxAdapter.createInstance({
    instanceId: "i_ip",
    compiledFirewall: {
      policy_type: "limited",
      airgapped: false,
      allowed_hosts: ["api.github.com"],
      allowed_cidrs: ["203.0.113.0/24"],
      use_ip_whitelist: true,
    },
  });
  assert.equal(maboxNetCalls[1].default_egress, "Deny");
  assert.deepEqual(maboxNetCalls[1].allowed_hosts, ["api.github.com"]);
  assert.deepEqual(maboxNetCalls[1].rules, [
    { direction: "Egress", action: "Allow", cidr: "203.0.113.0/24" },
  ]);

  const e2bCalls = [];
  const e2bAdapter = new E2BSandboxAdapter({
    sdk: {
      Sandbox: {
        create: async (_tpl, opts) => { e2bCalls.push(opts); return { sandboxId: "e2b_ip_1", kill: async () => {} }; },
      },
    },
  });
  assert.equal(e2bAdapter.egressCapabilities.supports_ip_whitelist, true);
  await e2bAdapter.createInstance({
    instanceId: "e_ip",
    compiledFirewall: {
      policy_type: "limited",
      airgapped: false,
      allowed_hosts: [],
      allowed_cidrs: ["203.0.113.0/24"],
      use_ip_whitelist: true,
    },
    egressEnv: { HTTP_PROXY: "http://openma:tok@127.0.0.1:9999" },
  });
  assert.deepEqual(e2bCalls[0].network, { allowOut: ["203.0.113.0/24"], denyOut: ["0.0.0.0/0"] });
  assert.equal(e2bCalls[0].envs.HTTP_PROXY, "http://openma:tok@127.0.0.1:9999");

  const daytonaCalls = [];
  const daytonaAdapter = new DaytonaSandboxAdapter({
    client: {
      create: async (opts) => { daytonaCalls.push(opts); return { id: "dt_ip_1", delete: async () => {} }; },
    },
  });
  assert.equal(daytonaAdapter.egressCapabilities.supports_ip_whitelist, true);
  await daytonaAdapter.createInstance({
    instanceId: "d_ip",
    compiledFirewall: {
      policy_type: "limited",
      airgapped: false,
      allowed_hosts: [],
      allowed_cidrs: ["203.0.113.10/32", "198.51.100.0/24"],
      use_ip_whitelist: true,
    },
  });
  assert.equal(daytonaCalls[0].networkAllowList, "203.0.113.10/32,198.51.100.0/24");
});
