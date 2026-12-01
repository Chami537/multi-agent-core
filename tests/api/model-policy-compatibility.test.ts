import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { describe,expect,it } from 'vitest';
import { negotiateVersion,sendError,sendJson } from '../../dist/api/protocol.js';

describe('A1 protocol 0.3 writes never negotiate down',()=>{
 it('A 0.2-only peer returns HTTP 400 protocol_version_unsupported for a 0.3 write',async()=>{
  const versions=['0.2'] as const;
  const server=createServer((req,res)=>{
   const version=negotiateVersion(req,req.method!=='GET',versions);
   if(!version.ok) {sendError(res,{status:400,code:'protocol_version_unsupported',message:version.message,requestId:'compat'});return;}
   sendJson(res,200,{effective:version.effective});
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address() as {port:number};
  try {
   const url=`http://127.0.0.1:${address.port}/v0/tasks`;
   const write=await fetch(url,{method:'POST',headers:{'Supervisor-Protocol':'0.3'},body:'{}'});expect(write.status).toBe(400);expect((await write.json() as any).error.code).toBe('protocol_version_unsupported');
   const read=await fetch(url,{headers:{'Supervisor-Protocol':'0.3'}});expect(read.status).toBe(200);expect(await read.json()).toEqual({effective:'0.2'});
  } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
 });
 it('current versions accept exact 0.3 writes and reject a higher write minor',()=>{
  const request=(v:string)=>({headers:{'supervisor-protocol':v}} as IncomingMessage);
  expect(negotiateVersion(request('0.3'),true)).toEqual({ok:true,effective:'0.3'});
  expect(negotiateVersion(request('0.4'),true)).toMatchObject({ok:false,reason:'unsupported'});
 });
});
