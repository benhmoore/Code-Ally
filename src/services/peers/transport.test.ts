import {it,expect,afterEach} from 'vitest';
import {mkdtemp,rm,chmod} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {PeerTransport,type PeerMessage} from './index.js';

const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{while(cleanup.length)await cleanup.pop()!()});
async function setup(){const runtimeDir=await mkdtemp('/tmp/ally-p-');cleanup.push(()=>rm(runtimeDir,{recursive:true,force:true}));
 const inbox:PeerMessage[]=[];
 async function launch(alias:string,cwd=runtimeDir){const peer=new PeerTransport({alias,cwd,runtimeDir,sessionId:alias,onMessage:m=>!!inbox.push(m)});await peer.start();cleanup.push(()=>peer.stop());return peer}
 const a=await launch('a');const message={id:'1',sender:a.self,text:'hello',timestamp:Date.now(),expiresAt:Date.now()+30000,conversationId:'c',hops:0};return {a,message,inbox,runtimeDir,launch}}

it.skipIf(process.platform==='win32')('authenticates peers, scopes discovery and deduplicates simultaneous deliveries',async()=>{
 const {a,launch,inbox,message}=await setup();const b=await launch('b');expect(await a.discover()).toEqual([b.self]);
 const results=await Promise.all([a.send(b.self,message),a.send(b.self,message),b.send(a.self,message)]);expect(results.map(r=>r.status)).toEqual(['accepted','accepted','accepted']);expect(inbox.map(m=>m.sender.alias).sort()).toEqual(['a','b']);
 expect((await a.send(b.self,{...message,expiresAt:0})).status).toBe('failed');
});
it.skipIf(process.platform==='win32')('derives project boundaries on discovery and receipt',async()=>{
 const {a,launch,inbox,message,runtimeDir}=await setup();
 const cwd=await mkdtemp(runtimeDir+'/other-');
 const other=await launch('other',cwd);
 const [target]=await a.discover();
 expect(target).toEqual({...other.self,project:cwd.split('/').pop(),crossProject:true});
 expect((await a.send(target!,message)).status).toBe('accepted');
 expect(inbox[0]?.sender).toEqual({...a.self,crossProject:true});
});
it.skipIf(process.platform==='win32')('exchanges with an independent process and never reroutes after a crash',async()=>{
 const {a,message,runtimeDir,launch}=await setup();
 const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',`import {PeerTransport} from './src/services/peers/index.ts'; const peer=new PeerTransport({runtimeDir:process.argv[1],cwd:process.argv[1],alias:'b',sessionId:'b',onMessage:m=>m.text==='hello'});await peer.start();console.log('ready')`,runtimeDir],{stdio:['ignore','pipe','inherit']});cleanup.push(async()=>{if(child.exitCode===null&&!child.signalCode)child.kill()});await once(child.stdout,'data');const [b]=await a.discover();expect(b?.alias).toBe('b');expect((await a.send(b!,message)).status).toBe('accepted');child.kill('SIGKILL');await once(child,'exit');const replacement=await launch('b');expect(await a.discover()).toEqual([replacement.self]);expect((await a.send(b!,message)).status).toBe('failed');
});
it.skipIf(process.platform==='win32')('rejects shared runtime directories',async()=>{const {runtimeDir,launch}=await setup();await chmod(runtimeDir,0o755);await expect(launch('unsafe')).rejects.toThrow('Unsafe')});
