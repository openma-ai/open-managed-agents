import assert from "node:assert/strict";
import test from "node:test";
import {
  DaytonaSandboxAdapter,
  E2BSandboxAdapter,
  InMemorySandboxAdapter,
  MaboxSandboxAdapter,
  startNodeEnvBondServer,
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
