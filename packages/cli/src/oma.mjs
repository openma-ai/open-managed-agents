#!/usr/bin/env node
/**
 * Open Managed Agents v2 — Operator & Developer CLI (`oma`).
 *
 * Commands:
 *   oma health
 *   oma auth whoami
 *   oma agents list | create --name <n> --provider <p> --model <m>
 *   oma sessions list | create --agent <id> | send <sid> <text> | trajectory <sid> [--format atif|oma]
 *   oma evals list | harbor --task <dir> --mode <oracle|agent> --env-bond-url <url> [--persist]
 *   oma migrate --from <v1.sqlite> [--to <v2.sqlite> | --emit-sql <out.sql> --dialect <postgres|mysql>] [--dry-run] [--verify]
 */

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runHarborTrial } from "../../../bonds/harbor/src/runner.mjs";
import { OpenMAClient } from "../../sdk/src/index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");

function parseFlags(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function makeClient(flags) {
  const baseUrl = String(flags.url || process.env.OPENMA_URL || "http://127.0.0.1:8787");
  const apiKey = flags["api-key"] || process.env.OPENMA_API_KEY || undefined;
  const bearerToken = flags.token || process.env.OPENMA_AUTH_TOKEN || undefined;
  const workspaceId = flags.workspace || process.env.OPENMA_WORKSPACE_ID || undefined;
  return new OpenMAClient({ baseUrl, apiKey, bearerToken, workspaceId });
}

function printHelp() {
  console.log(`oma — Open Managed Agents v2 CLI

Global flags:
  --url <http://127.0.0.1:8787>   Control plane base URL (env OPENMA_URL)
  --api-key <key>                 API key (env OPENMA_API_KEY)
  --token <jwt>                   OIDC RS256/ES256/HS256 Bearer JWT (env OPENMA_AUTH_TOKEN)
  --workspace <id>                Target workspace override

Commands:
  oma health
  oma auth whoami
  oma agents list
  oma agents create --name <name> [--provider anthropic] [--model claude-sonnet-4-6]
  oma sessions list
  oma sessions create --agent <agent_id>
  oma sessions send <session_id> <message>
  oma sessions trajectory <session_id> [--format atif|oma]
  oma evals list
  oma evals harbor --task <dir> --mode <oracle|agent> --env-bond-url <url> [--persist]
  oma tunnels list | create [--name <name>] | get <id> | archive <id> | reveal-token <id> | rotate-token <id>
  oma deployments list | create --name <n> --agent <id> --env <id> --prompt <text> [--cron <expr>] | run <id> | pause <id> | unpause <id> | archive <id> | runs [--deployment <id>]
  oma dreams list | create --memory-store <id> [--model local-demo] [--auto] | get <id> | run <id> | cancel <id> | archive <id>
  oma migrate --from <v1.sqlite> [--to <v2.sqlite>] [--emit-sql <file.sql> --dialect postgres|mysql] [--dry-run] [--verify]`);
}

async function main() {
  const { pos, flags } = parseFlags(process.argv.slice(2));
  if (pos.length === 0 || flags.help || pos[0] === "help") {
    printHelp();
    return;
  }

  const [cmd, sub, ...rest] = pos;
  if (cmd === "health") {
    console.log(JSON.stringify(await makeClient(flags).health(), null, 2));
    return;
  }
  if (cmd === "auth" && sub === "whoami") {
    console.log(JSON.stringify(await makeClient(flags).auth.session(), null, 2));
    return;
  }
  if (cmd === "agents") {
    const client = makeClient(flags);
    if (sub === "list") {
      console.log(JSON.stringify(await client.agents.list(), null, 2));
      return;
    }
    if (sub === "create") {
      const res = await client.agents.create({
        name: String(flags.name || "OMA Agent"),
        provider: String(flags.provider || "anthropic"),
        model: String(flags.model || "claude-sonnet-4-6"),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
  }
  if (cmd === "sessions") {
    const client = makeClient(flags);
    if (sub === "list") {
      console.log(JSON.stringify(await client.sessions.list(), null, 2));
      return;
    }
    if (sub === "create") {
      const res = await client.sessions.create({ agent_id: String(flags.agent || "") });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "send" && rest.length >= 2) {
      const [sid, ...msgParts] = rest;
      const res = await client.sessions.appendEvents(sid, {
        thread_id: String(flags.thread || "main"),
        events: [{ type: "user.message", payload: { text: msgParts.join(" ") } }],
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "trajectory" && rest[0]) {
      const res = await client.sessions.trajectory(rest[0], String(flags.format || "atif"));
      console.log(JSON.stringify(res, null, 2));
      return;
    }
  }
  if (cmd === "evals") {
    if (sub === "list") {
      console.log(JSON.stringify(await makeClient(flags).evals.listRuns(), null, 2));
      return;
    }
    if (sub === "harbor") {
      const res = await runHarborTrial({
        taskDir: resolve(String(flags.task || "")),
        mode: String(flags.mode || "oracle"),
        envBondUrl: String(flags["env-bond-url"] || process.env.OPENMA_ENV_BOND_URL || ""),
        hostUrl: flags.url || process.env.OPENMA_URL || null,
        apiKey: flags["api-key"] || process.env.OPENMA_API_KEY || null,
        agentProvider: String(flags.provider || "anthropic"),
        agentModel: String(flags.model || "claude-sonnet-4-6"),
        persistEvalRun: Boolean(flags.persist),
      });
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.ok ? 0 : 1);
    }
  }
  if (cmd === "tunnels") {
    const client = makeClient(flags);
    if (sub === "list") {
      console.log(
        JSON.stringify(
          await client.tunnels.list({ include_archived: Boolean(flags["include-archived"]) }),
          null,
          2,
        ),
      );
      return;
    }
    if (sub === "create") {
      const body = flags.name ? { display_name: String(flags.name) } : {};
      console.log(JSON.stringify(await client.tunnels.create(body), null, 2));
      return;
    }
    if (sub === "get" && rest[0]) {
      console.log(JSON.stringify(await client.tunnels.get(rest[0]), null, 2));
      return;
    }
    if (sub === "archive" && rest[0]) {
      console.log(JSON.stringify(await client.tunnels.archive(rest[0]), null, 2));
      return;
    }
    if (sub === "reveal-token" && rest[0]) {
      console.log(JSON.stringify(await client.tunnels.revealToken(rest[0]), null, 2));
      return;
    }
    if (sub === "rotate-token" && rest[0]) {
      const body = flags.reason ? { reason: String(flags.reason) } : {};
      console.log(JSON.stringify(await client.tunnels.rotateToken(rest[0], body), null, 2));
      return;
    }
  }
  if (cmd === "deployments") {
    const client = makeClient(flags);
    if (sub === "list") {
      console.log(
        JSON.stringify(
          await client.deployments.list({ include_archived: Boolean(flags["include-archived"]) }),
          null,
          2,
        ),
      );
      return;
    }
    if (sub === "create") {
      const body = {
        name: String(flags.name || "Matter Deployment"),
        agent: String(flags.agent || ""),
        environment_id: String(flags.env || "env_default"),
        initial_events: [
          {
            type: "user.message",
            content: [{ type: "text", text: String(flags.prompt || "Run scheduled check") }],
          },
        ],
        ...(flags.cron
          ? {
              schedule: {
                type: "cron",
                expression: String(flags.cron),
                timezone: String(flags.timezone || "UTC"),
              },
            }
          : {}),
      };
      console.log(JSON.stringify(await client.deployments.create(body), null, 2));
      return;
    }
    if (sub === "get" && rest[0]) {
      console.log(JSON.stringify(await client.deployments.get(rest[0]), null, 2));
      return;
    }
    if (sub === "run" && rest[0]) {
      console.log(JSON.stringify(await client.deployments.run(rest[0]), null, 2));
      return;
    }
    if (sub === "pause" && rest[0]) {
      console.log(JSON.stringify(await client.deployments.pause(rest[0]), null, 2));
      return;
    }
    if (sub === "unpause" && rest[0]) {
      console.log(JSON.stringify(await client.deployments.unpause(rest[0]), null, 2));
      return;
    }
    if (sub === "archive" && rest[0]) {
      console.log(JSON.stringify(await client.deployments.archive(rest[0]), null, 2));
      return;
    }
    if (sub === "runs") {
      const query = flags.deployment ? { deployment_id: String(flags.deployment) } : {};
      console.log(JSON.stringify(await client.deploymentRuns.list(query), null, 2));
      return;
    }
  }
  if (cmd === "dreams") {
    const client = makeClient(flags);
    if (sub === "list") {
      console.log(
        JSON.stringify(
          await client.dreams.list({ include_archived: Boolean(flags["include-archived"]) }),
          null,
          2,
        ),
      );
      return;
    }
    if (sub === "create") {
      const inputs = [];
      if (flags["memory-store"]) {
        inputs.push({ type: "memory_store", memory_store_id: String(flags["memory-store"]) });
      }
      if (flags.session) {
        inputs.push({ type: "sessions", session_ids: [String(flags.session)] });
      }
      const body = {
        inputs,
        model: String(flags.model || "local-demo"),
        ...(flags.instructions ? { instructions: String(flags.instructions) } : {}),
        ...(flags["update-store"]
          ? {
              output_behavior: {
                type: "update_existing",
                memory_store_id: String(flags["update-store"]),
              },
            }
          : { output_behavior: { type: "create_new" } }),
        auto_execute: Boolean(flags.auto),
      };
      console.log(JSON.stringify(await client.dreams.create(body), null, 2));
      return;
    }
    if (sub === "get" && rest[0]) {
      console.log(JSON.stringify(await client.dreams.get(rest[0]), null, 2));
      return;
    }
    if (sub === "run" && rest[0]) {
      console.log(JSON.stringify(await client.dreams.run(rest[0]), null, 2));
      return;
    }
    if (sub === "cancel" && rest[0]) {
      console.log(JSON.stringify(await client.dreams.cancel(rest[0]), null, 2));
      return;
    }
    if (sub === "archive" && rest[0]) {
      console.log(JSON.stringify(await client.dreams.archive(rest[0]), null, 2));
      return;
    }
  }
  if (cmd === "migrate") {
    const migrateScript = resolve(REPO_ROOT, "scripts/migrate-v1-to-v2.mjs");
    const r = spawnSync(process.execPath, [migrateScript, ...process.argv.slice(3)], {
      stdio: "inherit",
    });
    process.exit(r.status ?? 1);
  }

  console.error(`Unknown oma command: ${pos.join(" ")}. Run 'oma --help'.`);
  process.exit(2);
}

main().catch((err) => {
  console.error(`oma error: ${err?.message || err}`);
  process.exit(1);
});
