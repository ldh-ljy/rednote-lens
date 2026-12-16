import { housingTestDependencies, housingTestSettings } from './fixtures/housing.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout} from 'node:timers/promises';
import {TaskManager} from '../server/tasks.js';
import {validateExtraction,validateHousingConfig} from '../server/housing.js';
import {HousingPipeline} from '../server/housing-pipeline.js';
import {verifyHousingLocation} from '../server/amap.js';

const startedAt='2026-11-20T01:25:00Z',config=validateHousingConfig();
function listing(extra={}){return {community:'青禾苑',district:'余杭区',rentalType:'entire',partition:false,bedrooms:2,livingRooms:1,rentMonthly:2800,areaSqm:80,ageYears:8,offerType:'offering',availability:null,extractionIndex:0,...extra};}
function note(id='note'){return {id,title:'房源',content:'',rules:{status:'matched',unknowns:[],failures:[],matched:[]}};}
const mapResult={status:'verified',city:'杭州市',district:'余杭区',walkMeters:800};

test('历史记录和新任务的规则状态始终与最终结果状态一致',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'rednote-audit-'));
  t.after(async()=>{if(resolve(dir).startsWith(resolve(tmpdir())+'\\')||resolve(dir).startsWith(resolve(tmpdir())+'/'))await rm(dir,{recursive:true,force:true});});
  await writeFile(join(dir,'tasks.json'),JSON.stringify([{id:'old',status:'partial',items:[{status:'rejected',rules:{status:'matched',failures:['隔断房']}}]}]));
  const manager=new TaskManager(dir,housingTestDependencies());await manager.init();
  assert.equal(manager.get('old').items[0].rules.status,'rejected');
  const task=manager.create({keywords:'余杭',housingEnabled:true}, housingTestSettings);
  for(let i=0;i<200&&manager.controllers.has(task.id);i++)await setTimeout(10);
  assert.equal(manager.controllers.has(task.id),false);
  assert.ok(task.items.every(n=>n.rules.status===n.status));
});

test('否定的非隔断问题及截掉否定词的证据不能被当成非隔断或整租',()=>{
  let raw={truncated:false,listings:[{partition:{value:false,evidence:'不是',sourceId:'comment:a'}}]};
  const n={title:'出租',content:'不是整租，非隔断房。',comments:[{id:'q',content:'这套是非隔断吗？',isAuthor:false},{id:'a',parentId:'q',content:'不是',isAuthor:true}]};
  assert.equal(validateExtraction(raw,n,startedAt).listings[0].partition,null);
  raw={truncated:false,listings:[{rentalType:{value:'entire',evidence:'整租'}}]};
  assert.equal(validateExtraction(raw,n,startedAt).listings[0].rentalType,null);
  raw={truncated:false,listings:[{partition:{value:true,evidence:'隔断房'}}]};
  assert.equal(validateExtraction(raw,n,startedAt).listings[0].partition,null);
});

test('一次高德握手失败不会污染后续小区或同一小区重试',async()=>{
  let attempts=0;
  const task={config:{mode:'live',housing:config,maxResults:3},startedAt,items:[]};
  const pipeline=new HousingPipeline(task,{},new AbortController().signal,{
    extractHousing:async()=>({listings:[listing()]}),
    openAmap:async()=>{if(++attempts===1)throw Error('临时连接失败');return {close:async()=>{}};},
    verifyHousingLocation:async()=>mapResult
  },()=>{},e=>e.message);
  const [first]=await pipeline.process(note('first'));
  const [second]=await pipeline.process(note('second'));
  assert.equal(first.status,'pending');assert.equal(first.rules.status,'pending');
  assert.equal(second.status,'matched');assert.equal(second.rules.status,'matched');assert.equal(attempts,2);
  await pipeline.close();
});

test('模型写错卧室或客厅数量时降为未知，不把真实两室一厅误排除',()=>{
  const n={title:'两室一厅整租',content:'三室两厅是另外一套，不混用。'};
  const raw={truncated:false,listings:[{bedrooms:{value:3,evidence:'两室一厅'},livingRooms:{value:2,evidence:'两室一厅'}}]};
  let h=validateExtraction(raw,n,startedAt).listings[0];
  assert.equal(h.bedrooms,null);assert.equal(h.livingRooms,null);
  raw.listings[0]={bedrooms:{value:3,evidence:'三室两厅'},livingRooms:{value:2,evidence:'三室两厅'}};
  h=validateExtraction(raw,n,startedAt).listings[0];
  assert.equal(h.bedrooms,3);assert.equal(h.livingRooms,2);
});

function amapFixture(stations,detail={}){
  return {async call(name,args){
    if(name==='maps_text_search')return {pois:[{id:'community',name:'青禾苑'}]};
    if(name==='maps_search_detail'){
      if(args.id==='community')return {id:'community',name:'青禾苑',location:'120,30',type:'商务住宅;住宅区;住宅小区'};
      const value=detail[args.id];if(value instanceof Error)throw value;return value;
    }
    if(name==='maps_regeocode')return {city:'杭州市',district:'余杭区'};
    if(name==='maps_around_search')return {pois:stations,count:String(stations.length)};
    if(name==='maps_direction_walking')return {paths:[{distance:800,duration:600}]};
    throw Error('未知工具');
  }};
}
test('单个站点详情失败仍保留其他站点的真实路线，覆盖状态保持未知',async()=>{
  const a=amapFixture([{id:'broken',name:'甲地铁站'},{id:'good',name:'乙地铁站',location:'120.005,30'}],{broken:Error('临时详情失败')});
  const result=await verifyHousingLocation(listing(),config,a);
  assert.equal(result.walkMeters,800);assert.equal(result.stationName,'乙地铁站');
  assert.equal(result.nearestConfirmed,false);assert.equal(result.thresholdCoverageComplete,false);
});
test('仅在建线路不参与地铁测距，同站有运营线路仍可作为候选',async()=>{
  const a=amapFixture([{id:'planned',name:'新城(地铁站)',address:'(在建)12号线',location:'120.001,30'},{id:'mixed',name:'换乘(地铁站)',address:'(在建)12号线;3号线',location:'120.005,30'}]);
  const result=await verifyHousingLocation(listing(),config,a);
  assert.equal(result.stationId,'mixed');assert.equal(result.walkMeters,800);
});
