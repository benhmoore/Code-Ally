import {constants, promises as fs} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {basename,join,resolve} from 'node:path';
import {instance} from './wire.js';

export class Registry {
 readonly key=randomBytes(32).toString('hex');
 private scope='';
 project='root';
 private dir='';
 constructor(private id:string){}
 async init(cwd:string,root?:string){
 if(!process.getuid||process.platform==='win32')throw Error('Local peers require Unix user isolation');
 const workspace=await fs.realpath(cwd);
 this.scope=createHash('sha256').update(workspace).digest('hex');
 this.project=basename(workspace).replace(/[\p{Cc}\p{Cf}]/gu,'').trim().slice(0,48)||'root';
 const dir=resolve(root??`/tmp/ally-peers-${process.getuid()}`);
 await fs.mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e});
 const info=await fs.lstat(dir);if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o077))throw Error('Unsafe peer directory');
 this.dir=await fs.realpath(dir);
 if(Buffer.byteLength(this.socket(this.id))>=103)throw Error('Peer runtime path too long');
 }
 socket(id:string){if(!instance(id))throw Error('Invalid peer address');return join(this.dir,id+'.sock')}
 private record(id:string){return join(this.dir,id+'.json')}
 async publish(){const dest=this.record(this.id);const tmp=dest+'.tmp';await fs.writeFile(tmp,JSON.stringify({scope:this.scope,key:this.key,pid:process.pid}),{flag:'wx',mode:0o600});await fs.rename(tmp,dest)}
 async remove(){if(this.dir)await fs.rm(this.record(this.id),{force:true})}
 async ids(){return (await fs.readdir(this.dir)).filter(x=>x.endsWith('.json')).map(x=>x.slice(0,-5)).filter(id=>id!==this.id&&instance(id))}
 async lookup(id:string):Promise<{key:string;crossProject:boolean}>{
 const path=this.socket(id);const file=this.record(id);
 const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{const info=await handle.stat();if(!info.isFile()||info.uid!==process.getuid!()||(info.mode&0o077)||info.size>512)throw Error('Unsafe peer record');
 const {scope,key,pid}=JSON.parse(await handle.readFile('utf8'));if(typeof scope!=='string'||!/^[a-f0-9]{64}$/.test(scope)||typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key)||!Number.isSafeInteger(pid)||pid<=0)throw Error('Invalid peer record');
 const sock=await fs.lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e;return undefined});if(sock&&(!sock.isSocket()||sock.uid!==info.uid))throw Error('Unsafe peer socket');
 try{process.kill(pid,0)}catch(e){if((e as NodeJS.ErrnoException).code==='ESRCH'){await fs.rm(file,{force:true});if(sock)await fs.unlink(path)}throw e}
 if(!sock)throw Error('Missing peer socket');return {key,crossProject:scope!==this.scope};
 }finally{await handle.close()}
 }
}
