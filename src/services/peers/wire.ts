import type {Socket} from 'node:net';
import {createHmac, timingSafeEqual} from 'node:crypto';

export interface PeerIdentity {readonly id:string; readonly sessionId:string; readonly project:string; readonly crossProject:boolean; readonly alias:string; readonly activity?:string}
export interface PeerMessage {id:string;sender:PeerIdentity;text:string;timestamp:number;expiresAt:number;conversationId:string;replyTo?:string;hops:number}
export interface PeerReceipt {status:'accepted'|'failed'|'unconfirmed';error?:string}
export const instance = (s:unknown):s is string => typeof s==='string' && /^[a-f0-9]{32}$/.test(s);
const label=(s:unknown):s is string=>typeof s==='string' && s.length>0 && s.length<=128 && !/\p{Cc}/u.test(s);
export function identity(value:Omit<PeerIdentity,'crossProject'>,id:string,crossProject=false):PeerIdentity {
 if(!label(value.project)||value.project.length>48||value.project.includes('/'))throw Error('Invalid project label');
 if(value.id!==id || !label(value.sessionId)||!label(value.alias)||(value.activity!==undefined&&!label(value.activity))) throw Error('Invalid peer identity');
 return Object.freeze({id,sessionId:value.sessionId,project:value.project,crossProject,alias:value.alias,activity:value.activity});
}
export function validate(value:PeerMessage,sender:PeerIdentity):PeerMessage {
 const {id,text,timestamp,expiresAt,conversationId,replyTo,hops}=value;
 const now=Date.now();
 if(!label(id)||!label(conversationId)||(replyTo!==undefined&&!label(replyTo))||!Number.isSafeInteger(hops)||hops<0||hops>32||typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>8192||/[^\P{Cc}\t\n\r]/u.test(text)||!Number.isSafeInteger(timestamp)||!Number.isSafeInteger(expiresAt)||timestamp>now+1000||expiresAt<=now||expiresAt<=timestamp||expiresAt-timestamp>60000)throw Error('Invalid or expired peer message');
 return Object.freeze({id,text,timestamp,expiresAt,conversationId,replyTo,hops,sender});
}
export function sign(key:string,...parts:unknown[]){return createHmac('sha256',key).update(JSON.stringify(parts)).digest('hex')}
export function verify(expected:string,proof:unknown){if(typeof proof!=='string'||proof.length!==64||!timingSafeEqual(Buffer.from(expected),Buffer.from(proof)))throw Error('Invalid peer proof')}

// One outstanding frame per direction. Stop reading between protocol steps.
export function channel(socket:Socket){
 const timer=setTimeout(()=>socket.destroy(),1000);socket.once('close',()=>clearTimeout(timer));socket.on('error',()=>socket.destroy());
 const chunks=socket[Symbol.asyncIterator]();let pending=Buffer.alloc(0);
 return {write(data:object){socket.write(JSON.stringify({ ...data,v:1 })+'\n')},async read(){
 for(;;){const end=pending.indexOf(10);if(end>60000||end<0&&pending.length>60000)throw Error('Oversized peer frame');
 if(end>=0){const frame=JSON.parse(pending.subarray(0,end).toString());pending=pending.subarray(end+1);if(frame?.v!==1)throw Error('Unsupported peer protocol');return frame;}
 const chunk=await chunks.next();if(chunk.done)throw Error('Peer disconnected');pending=Buffer.concat([pending,chunk.value]);}
 }};
}
