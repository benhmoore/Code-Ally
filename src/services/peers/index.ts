import {randomBytes} from 'node:crypto';
import {createServer, Socket} from 'node:net';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {Registry} from './registry.js';
import {channel,identity,sign,validate,verify,type PeerIdentity,type PeerMessage,type PeerReceipt} from './wire.js';
export type {PeerIdentity,PeerMessage} from './wire.js';

interface Options {sessionId:string;cwd:string;alias:string;activity?:(crossProject:boolean)=>string;runtimeDir?:string;onMessage:(message:PeerMessage)=>boolean}
const nonce=()=>randomBytes(16).toString('hex');
export class PeerTransport {
 private readonly id=nonce();
 private readonly registry=new Registry(this.id);
 private readonly connections=new Set<Socket>();
 private readonly accepted=new Map<string,number>();
 private readonly server=createServer(socket=>{this.connections.add(socket);void this.receive(socket).catch(()=>socket.destroy()).finally(()=>this.connections.delete(socket));});
 private active=false;
 private started=false;
 private alias:string;
 constructor(private readonly options:Options){this.alias=options.alias;this.server.maxConnections=32}
 get self():PeerIdentity{return this.describe(false)}
 private describe(crossProject:boolean):PeerIdentity{return identity({id:this.id,alias:this.alias,project:this.registry.project,sessionId:this.options.sessionId,activity:this.options.activity?.(crossProject)},this.id)}
 setAlias(alias:string){identity({...this.self,alias},this.id);this.alias=alias}
 async start(){
 if(this.started)throw Error('Peer launch already used');this.started=true;
 await this.registry.init(this.options.cwd,this.options.runtimeDir);
 this.server.listen(this.registry.socket(this.self.id));await once(this.server,'listening');
 try{await this.registry.publish();this.active=true}catch(e){await this.stop();throw e}
 }
 async stop(){this.active=false;for(const socket of this.connections)socket.destroy();if(this.server.listening)await new Promise<void>(resolve=>this.server.close(()=>resolve()));await this.registry.remove()}
 private admit(message:PeerMessage){
 const now=Date.now();const sender=message.sender.id;let count=0;
 for(const [key,end] of this.accepted){if(end<=now)this.accepted.delete(key);else if(key.startsWith(sender+':'))count++}
 const key=sender+':'+message.id;if(this.accepted.has(key))return true;
 if(count>=60||this.accepted.size>=1024||!this.options.onMessage(message))return false;
 this.accepted.set(key,now+62000);return true;
 }
 private async receive(socket:Socket){
 const io=channel(socket);const hello=await io.read();const from=hello.from;
 if(!this.active||from===this.id)throw Error('Unavailable');
 const {key,crossProject}=await this.registry.lookup(from);const challenge=nonce();const self=this.describe(crossProject);
 const context=[from,this.id,hello.nonce,challenge];
 io.write({challenge,self,proof:sign(this.registry.key,'server',context,self)});
 const request=await io.read();verify(sign(key,'client',context,request.self,request.message),request.proof);
 const peer=identity(request.self,from,crossProject);if(!this.active)throw Error('Unavailable');
 const accepted=!request.message||this.admit(validate(request.message,peer));
 io.write({accepted});socket.end();
 }
 private async exchange(id:string,delivery?:{peer:PeerIdentity;message:PeerMessage;sent:boolean}){
 if(id===this.id||!this.active)throw Error('Unavailable');const {key,crossProject}=await this.registry.lookup(id);
 if(!this.active||this.connections.size>=64)throw Error('Unavailable');
 const socket=new Socket();this.connections.add(socket);const io=channel(socket);
 try{socket.connect(this.registry.socket(id));const token=nonce();io.write({from:this.id,nonce:token});
 const response=await io.read();const context=[this.id,id,token,response.challenge];
 verify(sign(key,'server',context,response.self),response.proof);const peer=identity(response.self,id,crossProject);
 if(delivery&&peer.crossProject!==delivery.peer.crossProject)throw Error('Peer scope changed');
 if(!this.active||delivery&&peer.sessionId!==delivery.peer.sessionId)throw Error('Session changed');
 const self=this.describe(crossProject);const message=delivery?validate(delivery.message,self):undefined;
 const proof=sign(this.registry.key,'client',context,self,message);
 if(delivery)delivery.sent=true;io.write({self,message,proof});const ack=await io.read();if(typeof ack.accepted!=='boolean')throw Error('Invalid receipt');return {peer,accepted:ack.accepted as boolean};
 }finally{socket.destroy();this.connections.delete(socket)}
 }
 async discover():Promise<PeerIdentity[]>{if(!this.active)return [];const ids=await this.registry.ids();const peers:PeerIdentity[]=[];
 await Promise.all(Array.from({length:8},async()=>{while(this.active){const id=ids.pop();if(!id)return;try{const result=await this.exchange(id);if(result.accepted)peers.push(result.peer)}catch{/* stale or busy */}}}));return peers}
 async send(peer:PeerIdentity,message:PeerMessage):Promise<PeerReceipt>{
 const delivery={peer:{...peer},message:{...message},sent:false};
 for(const delay of [0,80,240]){if(delay)await sleep(delay);if(!this.active||Date.now()>=message.expiresAt)break;
 try{const {accepted}=await this.exchange(delivery.peer.id,delivery);return accepted?{status:'accepted'}:{status:'failed',error:'Peer inbox rejected message'}}catch{/* Retry the original launch only. */}}
 return delivery.sent?{status:'unconfirmed',error:'No peer acknowledgement'}:{status:'failed',error:'Peer unavailable or message expired'};
 }
}
