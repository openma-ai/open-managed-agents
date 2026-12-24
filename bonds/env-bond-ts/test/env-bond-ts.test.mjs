import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySandboxAdapter, startNodeEnvBondServer } from "../src/index.mjs";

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
