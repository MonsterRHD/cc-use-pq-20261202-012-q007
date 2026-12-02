import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Center } from './center.js';
import { Outbox } from './ingest/outbox.js';
import { createServer, listen, send } from './ingest/transport.js';
import { envelope } from './ingest/wire.js';
import { digest } from './contract.js';
import { ZERO } from './persistence/journal.js';

export class Fixture {
  constructor(folder, start = 3000000) {
    this.folder = folder;
    this.at = start;
    this.key = randomBytes(32).toString('hex');
    this.path = join(folder,'center.sqlite');
    this.open(true);
    this.apply('add-plot',{plot:'north',label:'合成观测区'});
    this.keys = {};
    this.add('station');
  }

  open(create = false) {
    this.center = new Center(this.path,this.key,() => this.at,create);
  }

  restart() {
    this.center.close();
    this.open();
  }

  apply(action,body) { return this.center.operate(action,body); }

  add(source,plot='north') {
    this.keys[source] = randomBytes(32).toString('hex');
    return this.apply('add-source',{source,plot,label:source,material:this.keys[source]});
  }

  assignment(code='morning',source='station',expected=3,change={}) {
    return this.apply('open-assignment',{assignment:code,source,starts:this.at,ends:this.at+60,
      channels:['air-index','soil-index'],expected,...change});
  }

  frame(seq,previous=ZERO,change={}) {
    const source=change.source ?? 'station';
    const value={format:1,source,epoch:1,assignment:'morning',seq,previous,
      stamp:this.at,readings:[{channel:'air-index',value:200+seq,quality:'ok'},
        {channel:'soil-index',value:400+seq,quality:'ok'}],...change};
    return envelope(this.keys[source],value);
  }

  scope(starts=3000000,ends=3000060,plot='north') {
    return {plot,starts,ends};
  }

  outbox(folder='outbox',source='station',assignment='morning',epoch=1) {
    return new Outbox(join(this.folder,folder),{source,assignment,epoch,
      material:this.keys[source],receiptMaterial:this.apply('receipt-key').publicKey});
  }
}

function ensure(value,message) {
  if (!value) throw new Error(message);
}

export async function demo() {
  const folder=mkdtempSync(join(tmpdir(),'fieldwatch-'));
  const fixture=new Fixture(folder);
  const server=createServer(fixture.center);
  try {
    const port=await listen(server);
    fixture.assignment();
    const first=fixture.frame(1);
    const second=fixture.frame(2,digest(first));
    const third=fixture.frame(3,digest(second));
    const lost=await send(port,third);
    ensure(lost.value.state==='waiting','乱序未等待');
    const before=fixture.apply('preview',fixture.scope());
    ensure(before.summary.state==='incomplete','缺包没有阻止报告');
    await send(port,first);
    await send(port,second);
    const repeated=await send(port,third);
    ensure(repeated.value.duplicate && repeated.value.high===3,'恢复后没有补齐');
    fixture.at+=181;
    fixture.apply('sweep',{});
    const ready=fixture.apply('preview',fixture.scope());
    ensure(ready.summary.state==='complete','完整证据未就绪');
    const published=fixture.apply('publish-report',{...fixture.scope(),expectChecksum:ready.checksum});
    const proof=fixture.apply('report-proof',{report:published.number});
    ensure(fixture.apply('verify-report',proof).valid,'报告签章不能核对');
    const stage=await stageFlow(fixture,port);
    const audit=fixture.apply('inspect');
    ensure(audit.ok,'账本无法独立核查');
    return { high:repeated.value.high, report:published.number, complete:true, ...stage, audit:audit.counts };
  } finally {
    await new Promise(resolve=>server.close(resolve));
    fixture.center.close();
    rmSync(folder,{recursive:true,force:true});
  }
}

async function stageFlow(fixture,port) {
  fixture.at=3000200;
  fixture.add('remote');
  fixture.assignment('day-main','station',2);
  fixture.assignment('day-remote','remote',2);
  const mainOne=fixture.frame(1,ZERO,{assignment:'day-main'});
  const mainTwo=fixture.frame(2,digest(mainOne),{assignment:'day-main'});
  const remoteOne=fixture.frame(1,ZERO,{assignment:'day-remote',source:'remote'});
  const remoteTwo=fixture.frame(2,digest(remoteOne),{assignment:'day-remote',source:'remote'});
  for (const frame of [mainOne,mainTwo,remoteOne]) await send(port,frame);
  fixture.at=3000261;
  const scope={plot:'north',starts:3000200,ends:3000260};
  const preview=fixture.apply('preview-interim',scope);
  ensure(preview.summary.waiting.length===1,'阶段报告未标出部分收件');
  ensure(preview.summary.waiting[0].waitsUntil===3000380,'停止等待时刻不符');
  const interim=fixture.apply('publish-interim',{...scope,expectChecksum:preview.checksum});
  ensure(interim.confirmed.includes('day-main'),'完整来源未当场确权');
  ensure(fixture.apply('lane',{assignment:'day-main'}).status==='sealed','确权时段未封存');
  fixture.apply('grant-extension',{assignment:'day-remote',until:3000320,note:'值班组审批 12-02-01'});
  const extended=fixture.apply('preview-interim',scope);
  ensure(extended.summary.waiting[0].waitsUntil===3000320,'已批补收期限未生效');
  fixture.at=3000280;
  const madeUp=await send(port,remoteTwo);
  ensure(madeUp.value.state==='accepted'&&madeUp.value.high===2,'补收帧未被接收');
  fixture.at=3000381;
  fixture.apply('sweep',{});
  const final=fixture.apply('preview-settlement',scope);
  const settlement=fixture.apply('settle-scope',{...scope,expectChecksum:final.checksum,interims:[interim.number]});
  ensure(settlement.kind==='complete','补收齐后未能办结');
  const view=fixture.apply('settlement',{settlement:settlement.number});
  const remote=view.resolution.assignments.find(one=>one.assignment==='day-remote');
  ensure(remote.staged==='waiting'&&remote.final==='confirmed','结算未说明补收变化');
  ensure(remote.grant.until===3000320&&remote.permitUntil===3000380,'结算未载明期限');
  const settleProof=fixture.apply('settlement-proof',{settlement:settlement.number});
  ensure(fixture.apply('verify-settlement',settleProof).valid,'结算签章不能核对');
  const interimProof=fixture.apply('interim-proof',{interim:interim.number});
  ensure(fixture.apply('verify-interim',interimProof).valid,'阶段报告签章不能核对');
  return { interim:interim.number, settlement:settlement.number, kind:settlement.kind };
}
