import { afterEach, expect } from "vitest";
import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { loadNodeConfig } from "../src/config.js";
import { nodeDefaults } from "../src/components.js";
import { createNodeRuntime } from "../../../packages/control-plane-node/src/modules/node-runtime.js";
import { mountNodeHttp } from "../../../packages/control-plane-node/src/modules/node-http.js";
import { Disposables } from "../../../packages/control-plane-node/src/lifecycle.js";
import { SqlEnvironmentWorkStore } from "../../../packages/environment-work-store-sql/src/index.js";
import { SqlSessionSource, SqlSessionEnvironmentSource } from "@open-managed-agents/managed-agents-adapters-sql";
import { environmentWorkSandboxTokenRef } from "../../../packages/sandbox-gateway-sql/src/index.js";
import { sandboxTokenSha256 } from "../../../packages/sandbox-gateway/src/index.js";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
export async function coldFixture(withMemory = false, launch = true) {
 const stagePath = process.env.OMA_TEST_STAGE_LOG;
 const probeId = `${process.pid}:${performance.now()}`;
 const delay = stagePath ? monitorEventLoopDelay({ resolution: 20 }) : undefined;
 delay?.enable();
 const mark = (stage: string) => { if (stagePath) appendFileSync(stagePath, JSON.stringify({ probeId, stage, wall: Date.now(), monotonic: performance.now(), eventLoopMaxMs: (delay?.max ?? 0) / 1e6 }) + "\n"); };
 const stage = async <T>(name: string, run: () => Promise<T>): Promise<T> => { mark(name + ":start"); try { const value = await run(); mark(name + ":end"); return value; } catch (error) { mark(name + ":error"); throw error; } };
 const timer = stagePath ? setInterval(() => mark("pending"), 1000) : undefined;
 timer?.unref();
 cleanup.push(async () => { if (timer) clearInterval(timer); mark("cleanup"); delay?.disable(); });
 mark("fixture:start");
 await mkdir(join(process.cwd(),".test-artifacts"),{recursive:true});
 const root=await mkdtemp(join(process.cwd(),".test-artifacts/finalization-host-"));cleanup.push(()=>rm(root,{recursive:true,force:true}));
 const config=loadNodeConfig({NODE_ENV:"test",LOG_LEVEL:"silent",AUTH_DISABLED:"1",PLATFORM_ROOT_SECRET:"test-finalization-root-secret-32-characters",OPENMA_TEST_SANDBOX_PROVIDER:"local-subprocess",DATABASE_PATH:join(root,"db.sqlite"),AUTH_DATABASE_PATH:join(root,"auth.sqlite"),MEMORY_BLOB_DIR:join(root,"memory"),FILES_BLOB_DIR:join(root,"files"),SESSION_OUTPUTS_DIR:join(root,"outputs"),SANDBOX_WORKDIR:join(root,"sandbox"),MEMORY_QUEUE:"disabled"});
 const components=await stage("nodeDefaults", () => nodeDefaults(config));
 // This fixture intentionally exercises a provider without portable snapshots
 // (checkpoint returns kind: "self"). The positive provider-native snapshot path
 // is covered by the E2B fixture; degrading checkpoint here proves Node does not
 // invent an archive fallback when no portable snapshot capability is present.
 const baseSessionAdapter = components.sessionSandboxAdapter!;
 components.sessionSandboxAdapter = {
  ...baseSessionAdapter,
  adapter: {
   ...baseSessionAdapter.adapter,
   lifecycle: {
    ...baseSessionAdapter.adapter.lifecycle,
    checkpoint: async ({ handle }) => ({ provider: handle.provider, ref: handle.runtimeId, kind: "self" }),
   },
  },
 };
 const disposables=new Disposables();cleanup.push(()=>disposables.dispose());
 const runtime=await stage("createNodeRuntime", () => createNodeRuntime(components,disposables,{current:null}));
 expect(runtime.workFinalizationHost, "production runtime must inject a physical Work host").toBeDefined();
 const app=await stage("mountNodeHttp", () => mountNodeHttp(runtime,disposables,runtime.workFinalizationHost));
 const server=serve({fetch:app.fetch,hostname:"127.0.0.1",port:0});cleanup.push(()=>new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve())));
 if(!server.listening)await new Promise<void>(resolve=>server.once("listening",resolve));
 const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
 const post=(path:string,body:unknown,token?:string)=>fetch(base+path,{method:"POST",headers:{"content-type":"application/json",...(token?{authorization:"Bearer "+token}:{})},body:JSON.stringify(body)});
 const create=async(path:string,body:unknown)=>{const r=await stage("create:" + path, () => post(path,body));expect(r.status,await r.clone().text()).toBeLessThan(300);return r.json() as Promise<any>;};
 const env=await create("/v1/environments",{name:"finalization",config:{type:"cloud",networking:{type:"unrestricted"}}});
 const agent=await create("/v1/agents",{name:"finalization",model:"test",_oma:{harness:"acp-sandbox",acp:{agent:{registry:"claude-acp@0.94.0"}}}});
 const memoryStore=withMemory ? await create("/v1/memory_stores",{name:"notes"}) : null;
 const s=await create("/v1/sessions",{...(memoryStore?{resources:[{type:"memory_store",memory_store_id:memoryStore.id,access:"read_write"}]}:{}),agent:agent.id,environment_id:env.id,initial_events:[{type:"user.message",content:[{type:"text",text:"report"}]}]});
 const sql=runtime.sql;const now=new Date().toISOString();const cipher=components.secrets!.cipherFor("managed.environment-work.secret");const tokenCipher=components.secrets!.cipherFor("managed.environment-work.session-token");
 const claim={workspaceId:"default",environmentId:env.id,sessionId:s.id,workId:"host-work",generation:1,holder:"host-worker"};
 const token="sk-ant-req-v1."+await tokenCipher.encrypt(JSON.stringify({version:1,...claim,issuedAt:now,expiresAt:new Date(Date.now()+120000).toISOString(),claimedAt:now,skills:[],files:[],memoryStores:[]}));
 await sql.prepare("DELETE FROM managed_environment_work WHERE session_id=?").bind(s.id).run();
 const store=new SqlEnvironmentWorkStore(sql,{seal:async({plaintext})=>({ciphertext:await cipher.encrypt(plaintext)}),open:async({ciphertext})=>({plaintext:await cipher.decrypt(ciphertext)})});
 await store.insert({workspaceId:"default",record:{work:{id:claim.workId,environmentId:env.id,data:{type:"session",id:s.id},state:"active",createdAt:now,acknowledgedAt:now,latestHeartbeatAt:now,startedAt:now,metadata:{},stopRequestedAt:null,stoppedAt:null},secret:{sessionsToken:token},claim:{generation:1,workerId:claim.holder,claimedAt:now},heartbeatTtlSeconds:120}});
 let live=true;let holderHash:string|undefined;
 const session=(await new SqlSessionSource(sql).find(claim))!;const environment=(await new SqlSessionEnvironmentSource(sql).find(claim))!;
 const sandbox=runtime.sessionSandboxes.build({workspaceId:claim.workspaceId,session,environment,workAuthority:{attempt:environmentWorkSandboxTokenRef(claim),holderHash:()=>holderHash,isCurrent:async()=>live,token:physical=>runtime.managedAcpCapabilities.issueWork(claim,session.agent.openma?.harness,physical)}});
 cleanup.push(async()=>{live=false;await sandbox.destroy();});await stage("sandbox.open", () => sandbox.open());holderHash=(await sandboxTokenSha256(await stage("sandbox.workToken", () => sandbox.workToken())))!;
 if(launch){const management=await stage("startManagedProcess", () => sandbox.startManagedProcess({command:"/bin/sleep",args:["120"],env:{}}));cleanup.push(()=>management.kill("SIGKILL"));}
 const path="/v1/oma/sessions/"+s.id;const rows=await (await stage("inputs-read", () => post(path+"/inputs-read",{cursor:null,limit:10},token))).json() as any;const row=rows.rows[0];const turnId=row.event.id;
 expect((await stage("inputs-consume", () => post(path+"/inputs-consume",{inputId:turnId,turnId,expectedDocument:row.document,boundary:"before_dispatch"},token))).status).toBe(200);
 const revision=Number((await sql.prepare("SELECT revision FROM managed_sessions WHERE id=?").bind(s.id).first<{revision:number}>())!.revision);
 const request=(action:string,body:object={})=>stage("work-" + action, () => post(path+"/work-"+action,{turnId,revision,...body},token));
 const checkpoint=()=>sql.prepare("SELECT candidate_json FROM managed_session_workspace_checkpoints WHERE workspace_id='default' AND session_id=?").bind(s.id).first<{candidate_json:string}>();
 mark("fixture:ready");
 return {config,components,disposables,base,memoryStore,runtime,sql,sandbox,claim,session,environment,request,checkpoint,turnId,revision,post,path,token,root,lose:()=>{live=false;}};
}
