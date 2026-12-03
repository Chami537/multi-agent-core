import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emptyUsage } from '../dist/core/types.js';
import { ingest, cursor } from '../dist/store/ingest.js';
import { Store } from '../dist/store/database.js';
import { repairTail } from '../dist/host/logs.js';
import { bootId, tryLock } from '../dist/host/process.js';
import { applyEvent } from '../dist/core/reducer.js';
import { cleanup, makeRuntime, workspace } from './helpers/runtime.js';

function fixture() {
  const runtime=makeRuntime(), r=runtime.create({ workspace:workspace(runtime) }); r.segment=1; r.state='running'; r.reservation=true;
  runtime.store.transaction(()=>runtime.store.put(r));
  const dir=join(r.runDir,'segments','1'); mkdirSync(dir,{recursive:true}); const path=join(dir,'protocol.ndjson'); writeFileSync(path,'');
  return { runtime, store:runtime.store, r, dir, path };
}
function frame(seq:number, type:string, data:unknown={}) { return JSON.stringify({jsonrpc:'2.0',method:'event',params:{seq,ts:new Date(0).toISOString(),type,data}})+'\n'; }
const start=()=>frame(1,'session.started',{native_session_id:null,native_version:null,model:null,reasoning_effort:{}});
const finished=(usage=emptyUsage())=>({outcome:'completed',error:null,work_started:true,usage,final_message:null,model:{},reasoning_effort:{},steps:usage.steps,turns:usage.turns,resume_token:null,native_session_id:null,native_exit:null});
const usage=()=>frame(2,'usage',{...emptyUsage(),input_tokens:10,steps:1});
afterEach(cleanup);
describe('SQLite event transaction and NDJSON recovery',()=>{
  it('enables WAL and applies checksummed migrations once',()=>{
    const {runtime,store}=fixture(); expect(store.db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal'); expect(store.db.prepare('SELECT COUNT(*) n FROM schema_versions').get()?.n).toBe(1);
    const path=join(runtime.root,'state.sqlite'); runtime.close(); const reopened=new Store(path); expect(reopened.db.prepare('SELECT COUNT(*) n FROM schema_versions').get()?.n).toBe(1); reopened.close();
  });
  it('commits UTF-8 byte offset, usage, dedup and global seq together',()=>{
    const {store,r,path}=fixture(); const text=start()+usage()+frame(3,'message',{text:'中文🧪'}); writeFileSync(path,text);
    expect(ingest(store,r.id,path)).toBe(3); expect(cursor(store,r.id,1).offset).toBe(Buffer.byteLength(text)); expect(store.get(r.id).usage.input_tokens).toBe(10);
    const high=store.meta().high; expect(ingest(store,r.id,path)).toBe(0); expect(store.meta().high).toBe(high);
  });
  it('replays rolled-back lines after restart without advancing any derived facts',()=>{
    const {store,r,path}=fixture(); writeFileSync(path,start()+usage()); const high=store.meta().high;
    expect(()=>ingest(store,r.id,path,0,(run,e,now)=>{applyEvent(run,e,now);if(e.type==='usage')throw new Error('injected crash');})).toThrow('injected crash');
    expect(cursor(store,r.id,1).offset).toBe(0); expect(store.get(r.id).usage.input_tokens).toBeNull(); expect(store.meta().high).toBe(high); expect(store.db.prepare('SELECT COUNT(*) n FROM consumed').get()?.n).toBe(0);
    expect(ingest(store,r.id,path)).toBe(2); expect(store.get(r.id).usage.input_tokens).toBe(10);
  });
  it('SQLite failure rolls back instead of being swallowed as a protocol fault',()=>{
    const {store,r,path}=fixture(); writeFileSync(path,start());
    store.db.exec("CREATE TRIGGER fail_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk failure'); END");
    expect(()=>ingest(store,r.id,path)).toThrow('disk failure'); expect(cursor(store,r.id,1).offset).toBe(0); expect(store.get(r.id).protocolViolation).toBeNull();
  });
  it('budget stop, versioned event, usage and cursor roll back together and replay once',()=>{
    const {store,r,path}=fixture();r.maxSteps=0;store.transaction(()=>store.put(r));
    writeFileSync(path,start()+frame(2,'run.finished',finished({...emptyUsage(),steps:1})));const high=store.meta().high;
    store.db.exec("CREATE TRIGGER reject_stop BEFORE INSERT ON events WHEN json_extract(NEW.payload,'$.type')='run.stop_requested' BEGIN SELECT RAISE(ABORT, 'stop event failure'); END");
    expect(()=>ingest(store,r.id,path)).toThrow('stop event failure');expect(cursor(store,r.id,1).offset).toBe(0);expect(store.get(r.id).stop).toBeNull();expect(store.get(r.id).usage.steps).toBeNull();expect(store.meta().high).toBe(high);
    store.db.exec('DROP TRIGGER reject_stop');ingest(store,r.id,path);
    expect(store.get(r.id).candidate?.stopPrecedes).toBe(true);const events=store.eventsSince(0,1000).events.filter(e=>e.type==='run.stop_requested');expect(events).toHaveLength(1);expect(events[0]?.data.version).toBeTypeOf('number');
    ingest(store,r.id,path);expect(store.eventsSince(0,1000).events.filter(e=>e.type==='run.stop_requested')).toHaveLength(1);
  });
  it('deduplicates after cursor rewind even after finished, without extra usage/events',()=>{
    const {store,r,path}=fixture(); writeFileSync(path,start()+usage()+frame(3,'run.finished',finished({...emptyUsage(),input_tokens:10,steps:1})));
    ingest(store,r.id,path); const high=store.meta().high;
    store.db.prepare('UPDATE cursors SET byte_offset=0').run(); expect(ingest(store,r.id,path)).toBe(0); expect(store.meta().high).toBe(high); expect(store.get(r.id).protocolViolation).toBeNull();
  });
  it('reads only complete lines while producer is alive',()=>{
    const {store,r,path}=fixture(); writeFileSync(path,start()+usage().slice(0,-4)); expect(ingest(store,r.id,path)).toBe(1); const committed=cursor(store,r.id,1).offset;
    appendFileSync(path,usage().slice(-4)); expect(ingest(store,r.id,path)).toBe(1); expect(cursor(store,r.id,1).offset).toBeGreaterThan(committed);
  });
  it('does not rewind when disk file is shorter than committed offset',()=>{
    const {store,r,path}=fixture(); writeFileSync(path,start()+usage()); ingest(store,r.id,path); const c=cursor(store,r.id,1); truncateSync(path,0);
    expect(ingest(store,r.id,path)).toBe(0); expect(cursor(store,r.id,1)).toEqual(c); expect(store.db.prepare("SELECT kind FROM diagnostics WHERE kind='file_shorter_than_offset'").get()).toBeTruthy();
  });
  it.each(['gap','conflict','duplicate','after_finished','non_json','null_frame'] as const)('detects %s as protocol violation',kind=>{
    const {store,r,path}=fixture();
    let text=start();
    if(kind==='gap')text+=frame(3,'message',{text:'gap'});
    if(kind==='duplicate')text+=start();
    if(kind==='null_frame')text+='null\n';
    if(kind==='conflict') {writeFileSync(path,text);ingest(store,r.id,path);text+=frame(1,'message',{text:'different'});}
    if(kind==='after_finished')text+=frame(2,'run.finished',finished())+frame(3,'message',{text:'late'});
    if(kind==='non_json')text+='bad JSON\n';
    writeFileSync(path,text);ingest(store,r.id,path);expect(store.get(r.id).protocolViolation).toBeTruthy();
  });
  it.each([
    [2,'before',false], [1,'before',true], [3,'before',true], [2,'started',true], [2,'finished',true],
  ] as const)('N2: RPC error id=%s at %s has protocol violation=%s', (id,phase,violation)=>{
    const {store,r,path}=fixture();
    const reply=JSON.stringify({jsonrpc:'2.0',id,error:{code:-32003,message:'wrong session'}})+'\n';
    const end=frame(2,'run.finished',finished());
    const text=phase==='before'?reply+start()+end:start()+(phase==='finished'?end:'')+reply;
    writeFileSync(path,text);ingest(store,r.id,path);
    expect(!!store.get(r.id).protocolViolation).toBe(violation);
    if(!violation)expect(store.get(r.id).candidate?.data.outcome).toBe('completed');
  });
  it('maps well-formed JSON-RPC errors on run.start (id=3) to bridge errors without protocol_violation',()=>{
    // -32005 EFFORT_UNSUPPORTED -> invalid_request + runner_validate_gap alert
    {
      const {store,r,path}=fixture();
      const initOk=JSON.stringify({jsonrpc:'2.0',id:1,result:{protocol_version:'0.2'}})+'\n';
      const capsOk=JSON.stringify({jsonrpc:'2.0',id:2,result:{models:[]}})+'\n';
      const startErr=JSON.stringify({jsonrpc:'2.0',id:3,error:{code:-32005,message:'rejected',data:{violations:[{rule:'EFFORT_UNSUPPORTED',path:'reasoning_effort.native',message:'effort low maps to native low'}]}}})+'\n';
      writeFileSync(path,initOk+capsOk+startErr);
      ingest(store,r.id,path);
      const updated=store.get(r.id);
      expect(updated.protocolViolation).toBeNull();
      expect(store.db.prepare("SELECT * FROM diagnostics WHERE run_id=? AND kind='protocol_violation'").all(r.id)).toHaveLength(0);
      expect(updated.candidate?.data.outcome).toBe('failed');
      expect(updated.candidate?.data.work_started).toBe(false);
      expect(updated.candidate?.data.error).toMatchObject({
        code:'invalid_request',
        category:'request',
        detail:{rpc_code:-32005,violations:[{rule:'EFFORT_UNSUPPORTED'}]},
      });
      const alerts=store.eventsSince(0,1000).events.filter(e=>e.type==='alert' && e.run_id===r.id);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.data.kind).toBe('runner_validate_gap');
    }
    // -32005 MODEL_UNKNOWN -> model_unavailable
    {
      const {store,r,path}=fixture();
      const startErr=JSON.stringify({jsonrpc:'2.0',id:3,error:{code:-32005,message:'rejected',data:{violations:[{rule:'MODEL_UNKNOWN',path:'model.id',message:'unknown model'}]}}})+'\n';
      writeFileSync(path,startErr);
      ingest(store,r.id,path);
      expect(store.get(r.id).protocolViolation).toBeNull();
      expect(store.get(r.id).candidate?.data.error?.code).toBe('model_unavailable');
    }
    // -32602 invalid_params -> invalid_request + runner_validate_gap
    {
      const {store,r,path}=fixture();
      writeFileSync(path,JSON.stringify({jsonrpc:'2.0',id:3,error:{code:-32602,message:'invalid start'}})+'\n');
      ingest(store,r.id,path);
      expect(store.get(r.id).protocolViolation).toBeNull();
      expect(store.get(r.id).candidate?.data.error?.code).toBe('invalid_request');
      const alerts=store.eventsSince(0,1000).events.filter(e=>e.type==='alert' && e.run_id===r.id);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.data.kind).toBe('runner_validate_gap');
    }
    // -32006 conformance_disabled -> invalid_request + runner_validate_gap
    {
      const {store,r,path}=fixture();
      writeFileSync(path,JSON.stringify({jsonrpc:'2.0',id:3,error:{code:-32006,message:'conformance disabled'}})+'\n');
      ingest(store,r.id,path);
      expect(store.get(r.id).protocolViolation).toBeNull();
      expect(store.get(r.id).candidate?.data.error?.code).toBe('invalid_request');
      const alerts=store.eventsSince(0,1000).events.filter(e=>e.type==='alert' && e.run_id===r.id);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.data.kind).toBe('runner_validate_gap');
    }
    // -32603 internal_error -> runner_internal
    {
      const {store,r,path}=fixture();
      writeFileSync(path,JSON.stringify({jsonrpc:'2.0',id:3,error:{code:-32603,message:'bridge crash'}})+'\n');
      ingest(store,r.id,path);
      expect(store.get(r.id).protocolViolation).toBeNull();
      expect(store.get(r.id).candidate?.data.error?.code).toBe('runner_internal');
    }
    // Malformed error object on id=3 still triggers protocol_violation
    {
      const {store,r,path}=fixture();
      writeFileSync(path,JSON.stringify({jsonrpc:'2.0',id:3,error:'not-an-object'})+'\n');
      ingest(store,r.id,path);
      expect(store.get(r.id).protocolViolation).toContain('unexpected_rpc_frame');
    }
    // Internal persisted candidate preserves raw host paths and credentials (P34-01-INTERNAL)
    {
      const {store,r,path}=fixture();
      writeFileSync(path,JSON.stringify({jsonrpc:'2.0',id:3,error:{code:-32603,message:'failed in /workspace and /home/测试/项目',data:{workspace:'/home/测试/项目',token:'mact_SYNTHETIC_store_secret'}}})+'\n');
      ingest(store,r.id,path);
      const err=store.get(r.id).candidate?.data.error as {message?:string;detail?:{rpc_message?:string;data?:{workspace?:string;token?:string}}}|undefined;
      expect(err?.message).toBe('failed in /workspace and /home/测试/项目');
      expect(err?.detail?.rpc_message).toBe('failed in /workspace and /home/测试/项目');
      expect(err?.detail?.data?.workspace).toBe('/home/测试/项目');
      expect(err?.detail?.data?.token).toBe('mact_SYNTHETIC_store_secret');
    }
  });
  it('treats id=3 JSON-RPC frame carrying both result and error as protocol_violation (P34-04)',()=>{
    const {store,r,path}=fixture();
    writeFileSync(path,JSON.stringify({jsonrpc:'2.0',id:3,result:{accepted:true},error:{code:-32603,message:'internal error'}})+'\n');
    ingest(store,r.id,path);
    const updated=store.get(r.id);
    expect(updated.protocolViolation).toContain('unexpected_rpc_frame');
    expect(updated.candidate).toBeNull();
    expect(store.db.prepare("SELECT kind FROM diagnostics WHERE run_id=? AND kind='protocol_violation'").all(r.id)).toHaveLength(1);
  });
  it('repairs a partial tail only after writer lock is free AND producer/group are gone',()=>{
    const {dir,path}=fixture(); const text=start(); writeFileSync(path,text+'partial秘密');
    const producer={shim:{pid:999_999_999,start:'0',boot:bootId()},pgid:null,boot:bootId()};
    const release=tryLock(join(dir,'writer.lock'))!; expect(release).toBeTypeOf('function'); expect(repairTail(dir,producer)).toBeNull(); expect(readFileSync(path,'utf8')).toContain('partial'); release();
    const result=repairTail(dir,producer); expect(result?.removed).toBe(Buffer.byteLength('partial秘密')); expect(result?.digest).toHaveLength(64); expect(readFileSync(path,'utf8')).toBe(text);
  });
  it('global seq and complete_from_seq survive prefix deletion, VACUUM, and reopen',()=>{
    const {runtime,store}=fixture(); store.transaction(()=>{store.db.prepare('UPDATE instance_meta SET high_seq=10').run();store.emit('alert',{},null,0);});
    store.prune(8,Date.now()+15*86_400_000); expect(store.meta().complete).toBe(8); expect(store.db.prepare('SELECT MIN(seq) n FROM events').get()?.n).toBe(11);
    expect(store.eventsSince(6).reset).toBe(true); expect(store.eventsSince(7).reset).toBe(false); store.db.exec('VACUUM'); const dbpath=join(runtime.root,'state.sqlite'); runtime.close();
    const s=new Store(dbpath); const e=s.transaction(()=>s.emit('alert',{})); expect(e.seq).toBe(12); expect(s.meta().complete).toBe(8); s.close();
  });
  it('never prunes a newer event hidden behind an old out-of-order timestamp',()=>{
    const {store}=fixture(); store.transaction(()=>store.emit('alert',{},null,0)); expect(()=>store.prune(store.meta().high+1,Date.now())).toThrow('retention_not_elapsed'); expect(()=>store.prune(1,Date.now(),1)).toThrow('retention_too_short');
  });
});
