import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { E2B_NATIVE_DRAIN_PYTHON, e2bNativeDrainCommand } from "../src/native-drain";
// Actual shipped Python + real Unix HTTP server; Linux mount/proc identity is
// the only substituted local boundary. No cloud/FUSE installation required.
it("awaits actual queue/in-flight acknowledgements and expedites once",()=>{
 const result=spawnSync("python3",["-c",E2B_NATIVE_DRAIN_PYTHON+String.raw`
import tempfile, threading, socketserver, http.server
with tempfile.TemporaryDirectory() as directory:
    calls=[]; count=[0]
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self,*args): pass
        def do_POST(self):
            data=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            calls.append((self.path,data))
            if self.path=='/vfs/stats':
                count[0]+=1
                value={'fs':':s3:b/p','diskCache':{'uploadsQueued':int(count[0]<3),'uploadsInProgress':int(count[0]==3),'erroredFiles':0,'outOfSpace':False}}
            elif self.path=='/vfs/queue': value={'queue':[{'id':7,'uploading':count[0]==3}] if count[0]<4 else []}
            else: value={}
            raw=json.dumps(value).encode();self.send_response(200);self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)
    with socketserver.UnixStreamServer(directory+'/rc.sock',Handler) as server:
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        check=lambda m:'pid:start';time.sleep=lambda n:None
        main([{'target':'/mnt/session/outputs','remote':':s3:b/p','socket':directory+'/rc.sock'}])
        assert count[0]>=5
        assert [v for p,v in calls if p=='/vfs/queue-set-expiry']==[{'id':7,'expiry':-1000000000}]
        server.shutdown();thread.join()
`],{encoding:"utf8"});
 expect(result.status,result.stderr).toBe(0);expect(JSON.parse(result.stdout)).toEqual({type:"drained",version:1});
});
it.each(["missing","errors","queue","space","timeout","changed"])("refuses %s instead of acknowledging drain",kind=>{
 const result=spawnSync("python3",["-c",E2B_NATIVE_DRAIN_PYTHON+`\nkind=${JSON.stringify(kind)}\n`+String.raw`
check=lambda m:'identity'
def fake_rc(m,path,args):
    if path=='vfs/queue': return {'queue':None if kind=='queue' else []}
    if path=='vfs/queue-set-expiry': return {}
    cache={'uploadsQueued':int(kind=='timeout'),'uploadsInProgress':0,'erroredFiles':int(kind=='errors'),'outOfSpace':kind=='space'}
    if kind=='missing': del cache['uploadsQueued']
    return {'fs':m['remote'],'diskCache':cache}
rc=fake_rc;time.sleep=lambda n:None
if kind=='timeout':
    ticks=iter([0,99]);time.monotonic=lambda:next(ticks)
if kind=='changed':
    checks=iter(['old','new']);check=lambda m:next(checks)
main([{'remote':'test'}])
`],{encoding:"utf8"});
 expect(result.status).not.toBe(0);expect(result.stdout).not.toContain('"drained"');
});
it("executes fail-closed capability probe against absent root-owned endpoint",()=>{
 const result=spawnSync("python3",["-c",E2B_NATIVE_DRAIN_PYTHON+"\nmain([{'target':'/mnt/session/outputs','remote':'test','socket':'/absent/rc.sock'}])"],{encoding:"utf8"});
 expect(result.status).not.toBe(0);expect(result.stdout).toBe("");
 expect(()=>e2bNativeDrainCommand([{target:"/mnt/memory/../outputs",remote:"x",endpoint:"https://example.test"}])).toThrow();
});
it("accepts only rclone's hashed config suffix, not a different backend or prefix",()=>{
 const result=spawnSync("python3",["-c",E2B_NATIVE_DRAIN_PYTHON+String.raw`
assert same_remote(':s3{abc_12}:bucket/prefix', ':s3:bucket/prefix')
assert not same_remote(':s3{abc_12}:bucket/other', ':s3:bucket/prefix')
assert not same_remote(':local:bucket/prefix', ':s3:bucket/prefix')
assert same_remote(':oma{abc_12}:memory/store', ':oma:memory/store')
assert same_remote(':oma:memory/store', ':oma:memory/store')
assert not same_remote(':oma{abc_12}:memory/other', ':oma:memory/store')
assert not same_remote(':s3{abc_12}:memory/store', ':oma:memory/store')
assert not same_remote(':oma{abc_12}:memory/store', ':s3:memory/store')
assert not same_remote(':local:memory/store', ':oma:memory/store')
`],{encoding:"utf8"});expect(result.status,result.stderr).toBe(0);
});

it("drains :oma: mounts over the Unix RC socket and carries gateway endpoint and sessionId",()=>{
 const cmd = e2bNativeDrainCommand([{ target: "/mnt/memory/notes", remote: ":oma:memory/store_rw", endpoint: "https://control.example", sessionId: "sess_1" }]);
 expect(cmd).toContain('":oma:memory/store_rw"');
 expect(cmd).toContain('"endpoint":"https://control.example"');
 expect(cmd).toContain('"sessionId":"sess_1"');
 expect(cmd).not.toContain(":s3:");
 const result=spawnSync("python3",["-c",E2B_NATIVE_DRAIN_PYTHON+String.raw`
import tempfile, threading, socketserver, http.server
with tempfile.TemporaryDirectory() as directory:
    count=[0]
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self,*args): pass
        def do_POST(self):
            self.rfile.read(int(self.headers['Content-Length']))
            if self.path=='/vfs/stats':
                count[0]+=1
                value={'fs':':oma{cfg_1}:memory/store_rw','diskCache':{'uploadsQueued':int(count[0]<2),'uploadsInProgress':0,'erroredFiles':0,'outOfSpace':False}}
            elif self.path=='/vfs/queue': value={'queue':[{'id':1,'uploading':False}] if count[0]<2 else []}
            else: value={}
            raw=json.dumps(value).encode();self.send_response(200);self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)
    with socketserver.UnixStreamServer(directory+'/rc.sock',Handler) as server:
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        check=lambda m:'pid:start';time.sleep=lambda n:None
        main([{'target':'/mnt/memory/notes','remote':':oma:memory/store_rw','endpoint':'https://control.example','sessionId':'sess_1','socket':directory+'/rc.sock'}])
        server.shutdown();thread.join()
`],{encoding:"utf8"});
 expect(result.status,result.stderr).toBe(0);
 expect(JSON.parse(result.stdout)).toEqual({type:"drained",version:1});
});

it("rejects :oma: mount daemons carrying S3/AWS credentials or mismatched sessionId",()=>{
 const runCheck = (envPayload: string, bin = "/usr/local/bin/rclone-oma") => spawnSync("python3",["-c",E2B_NATIVE_DRAIN_PYTHON+`
import builtins, io, types
real_open = builtins.open
real_lstat = os.lstat
real_stat = os.stat
real_listdir = os.listdir
class FakeStat:
    def __init__(self, mode, uid=0): self.st_mode = mode; self.st_uid = uid
os.lstat = lambda p: FakeStat(stat.S_IFSOCK | 0o600 if p.endswith('.sock') else stat.S_IFDIR | 0o700, 0)
os.stat = lambda p: FakeStat(stat.S_IFDIR | 0o700, 0)
os.listdir = lambda p: ['999'] if p == '/proc' else []
def fake_open(p, mode='r', *a, **kw):
    if p == '/proc/self/mountinfo':
        return io.StringIO('1 2 0:1 / /mnt/memory/notes rw - fuse.rclone :oma:memory/store_rw rw\\n')
    if p == '/proc/999/cmdline':
        return io.BytesIO(b${JSON.stringify(bin)} + b'\\x00mount\\x00:oma:memory/store_rw\\x00/mnt/memory/notes\\x00--rc-addr=unix:///run/oma-rclone/memory_notes/rc.sock\\x00')
    if p == '/proc/999/environ':
        return io.BytesIO(${JSON.stringify(envPayload)}.encode())
    if p == '/proc/999/stat':
        return io.StringIO('999 (rclone-oma) S ' + ' '.join(['0']*25))
    return real_open(p, mode, *a, **kw)
builtins.open = fake_open
print(check({'target':'/mnt/memory/notes','remote':':oma:memory/store_rw','endpoint':'https://control.example','sessionId':'sess_1','socket':'/run/oma-rclone/memory_notes/rc.sock'}))
`],{encoding:"utf8"});
 const ok = runCheck("OMA_GATEWAY_ENDPOINT=https://control.example\0OMA_SESSION_ID=sess_1\0OPENMA_SANDBOX_TOKEN=oma_sbx_x\0");
 expect(ok.status, ok.stderr).toBe(0);
 expect(ok.stdout.trim()).toBe("999:0");
 const leakedRcloneS3 = runCheck("OMA_GATEWAY_ENDPOINT=https://control.example\0OMA_SESSION_ID=sess_1\0RCLONE_S3_ACCESS_KEY_ID=leak\0");
 expect(leakedRcloneS3.status).not.toBe(0);
 expect(leakedRcloneS3.stderr).toContain("unexpected S3 credential");
 const leakedAws = runCheck("OMA_GATEWAY_ENDPOINT=https://control.example\0OMA_SESSION_ID=sess_1\0AWS_SECRET_ACCESS_KEY=leak\0");
 expect(leakedAws.status).not.toBe(0);
 expect(leakedAws.stderr).toContain("unexpected S3 credential");
 const wrongSession = runCheck("OMA_GATEWAY_ENDPOINT=https://control.example\0OMA_SESSION_ID=other\0OPENMA_SANDBOX_TOKEN=oma_sbx_x\0");
 expect(wrongSession.status).not.toBe(0);
 expect(wrongSession.stderr).toContain("rclone session mismatch");
 const wrongBin = runCheck("OMA_GATEWAY_ENDPOINT=https://control.example\0OMA_SESSION_ID=sess_1\0OPENMA_SANDBOX_TOKEN=oma_sbx_x\0", "/usr/local/bin/rclone");
 expect(wrongBin.status).not.toBe(0);
 expect(wrongBin.stderr).toContain("bound rclone daemon missing");
});
