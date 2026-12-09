import { expect, it } from 'vitest';
import { prepareEnvironmentBuildSandbox } from '../../../packages/control-plane-node/src/lib/environment-cache';
import { prepareCloudflareEnvironmentRuntime } from '../src/runtime/cloudflare-environment-cache';

const hosts = {
 node: (runtime: {exec(command:string):Promise<string>}, registry: string, piVersion?: string) => prepareEnvironmentBuildSandbox(runtime as never,
   {environment:{id:'env',config:{type:'cloud',packages:{}}},acpRegistry:registry,...(piVersion===undefined?{}:{acpPiVersion:piVersion})},'session'),
 cloudflare: (runtime: {exec(command:string):Promise<string>}, registry: string, piVersion?: string) => prepareCloudflareEnvironmentRuntime({runtime,
   setup:{environmentId:'env',packages:{},acpRegistry:registry,...(piVersion===undefined?{}:{acpPiVersion:piVersion})},sessionId:'session'}),
};
for(const [host,prepare] of Object.entries(hosts)) {
 it.each(['pi-acp@0.1.8','codex-acp@1.8.0'])(`${host} Environment prepares the shared pinned plan and inventory: %s`, async registry=>{
  const [id,version]=registry.split('@');const command=`/home/agent/.oma/installed-agent/${id}/${version}/acp-launch.sh`;const calls:string[]=[];
  const prepared=await prepare({exec:async script=>{calls.push(script);return `OMA_ACP_LAUNCHER=${command}\nOMA_ACP_INSTALL_OK`; }},registry);
  const installs=calls.filter(script=>script.includes("OMA_ACP_INSTALL_OK"));
  expect(installs).toHaveLength(1);expect(installs[0]).toContain(version);
  expect(prepared?.harness).toEqual({id,version});expect(prepared?.launch.command).toBe(command);
  expect(JSON.parse(prepared!.inventory)).toEqual([expect.objectContaining({id,version,command})]);
 });
 it.each([
  [undefined, '1.5.2'],
  ['1.3.0', '1.3.0'],
  ['1.5.2', '1.5.2'],
 ] as const)(`${host} Environment prepares pi-acp@0.1.9 with Pi %s (resolved %s) using shared peer install`, async (requested, resolved) => {
  const installVersion = `0.1.9+pi-${resolved}`;
  const command = `/home/agent/.oma/installed-agent/pi-acp/${installVersion}/acp-launch.sh`;
  const calls: string[] = [];
  const prepared = await prepare({exec:async script=>{calls.push(script);return `OMA_ACP_LAUNCHER=${command}\nOMA_ACP_INSTALL_OK`; }}, 'pi-acp@0.1.9', requested);
  const installs = calls.filter(script => script.includes("OMA_ACP_INSTALL_OK"));
  expect(installs).toHaveLength(1);
  expect(installs[0]).toContain("@openma/pi-acp@0.1.9");
  expect(installs[0]).toContain(`@earendil-works/pi-coding-agent@${resolved}`);
  expect(installs[0]).toContain("--pi-package-dir");
  expect(prepared?.harness).toEqual({ id: "pi-acp", version: installVersion });
  expect(prepared?.launch.command).toBe(command);
  expect(JSON.parse(prepared!.inventory)).toEqual([{ id: "pi-acp", version: installVersion, command }]);
 });
 it(`${host} rejects unpinned references and unsupported Pi versions before execution`,async()=>{
  let calls=0;
  await expect(prepare({exec:async()=>{calls++;return ''}},'pi-acp@latest')).rejects.toThrow();
  await expect(prepare({exec:async()=>{calls++;return ''}},'pi-acp@0.1.9','1.2.0')).rejects.toThrow(/outside the supported range/);
  await expect(prepare({exec:async()=>{calls++;return ''}},'pi-acp@0.1.9','2.0.0')).rejects.toThrow(/outside the supported range/);
  await expect(prepare({exec:async()=>{calls++;return ''}},'pi-acp@0.1.9','latest')).rejects.toThrow(/exact semver/);
  await expect(prepare({exec:async()=>{calls++;return ''}},'pi-acp@0.1.8','1.5.2')).rejects.toThrow(/bundles Pi/);
  expect(calls).toBe(0);
 });
 it.each(['','OMA_ACP_LAUNCHER=/home/agent/.oma/installed-agent/pi-acp/9.9.9/acp-launch.sh\nOMA_ACP_INSTALL_OK'])(`${host} rejects a missing install or mismatched version`,async output=>{
  await expect(prepare({exec:async()=>output},'pi-acp@0.1.8')).rejects.toThrow(/install|version/);
  await expect(prepare({exec:async()=>output},'pi-acp@0.1.9','1.3.0')).rejects.toThrow(/install|version/);
 });
}
it("Cloudflare and Node generate the exact same pi-acp@0.1.9 install script for the same Pi version", async () => {
 const command = "/home/agent/.oma/installed-agent/pi-acp/0.1.9+pi-1.3.0/acp-launch.sh";
 const captured: Record<string, string> = {};
 for (const [host, prepare] of Object.entries(hosts)) {
  await prepare({ exec: async script => { if (script.includes("OMA_ACP_INSTALL_OK")) captured[host] = script; return `OMA_ACP_LAUNCHER=${command}\nOMA_ACP_INSTALL_OK`; } }, "pi-acp@0.1.9", "1.3.0");
 }
 expect(captured.node).toBeDefined();
 expect(captured.cloudflare).toBe(captured.node);
});
