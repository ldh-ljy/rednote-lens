import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { validateHousingConfig, validateExtraction, screenHousing, rankHousing } from '../server/housing.js';
import { verifyHousingLocation, unpackAmap } from '../server/amap.js';
import { extractHousing } from '../server/deepseek.js';
import { fixtureExtraction, fixtureDetail, housingTestDependencies, housingTestSettings } from './fixtures/housing.js';
import { normalizeNote, validateConfig } from '../server/domain.js';
import { TaskManager } from '../server/tasks.js';
import { HousingPipeline } from '../server/housing-pipeline.js';

const startedAt='2026-11-19T04:00:00.000Z';
const housingConfig=validateHousingConfig();
test('高德平台类型错误给出明确操作提示，未知上游错误不回显凭证',()=>{
  assert.throws(()=>unpackAmap({isError:true,content:[{type:'text',text:'API 调用失败：USERKEY_PLAT_NOMATCH'}]}),/Web 服务.*Web端/u);
  assert.throws(()=>unpackAmap({isError:true,content:[{type:'text',text:'upstream url contains a private credential'}]}),e=>!e.message.includes('private credential'));
});
function fixtureHousing(overrides={}) {
  return {community:'青禾苑',district:'余杭区',rentalType:'entire',partition:false,bedrooms:2,livingRooms:1,rentMonthly:2800,areaSqm:80,ageYears:8,offerType:'offering',availability:null,map:{status:'verified',city:'杭州市',district:'余杭区',walkMeters:800,thresholdCoverageComplete:true},...overrides};
}
test('15 年且 3 公里采用 AND，边界恰好相等不排除',()=>{
  assert.equal(screenHousing(fixtureHousing({ageYears:22}),housingConfig,{final:true}).status,'matched');
  assert.equal(screenHousing(fixtureHousing({ageYears:8,map:{status:'verified',city:'杭州市',district:'余杭区',walkMeters:4000,thresholdCoverageComplete:true}}),housingConfig,{final:true}).status,'matched');
  for(const [age,walk,status] of [[16,3001,'rejected'],[15,4000,'matched'],[16,3000,'matched']]){
    const h=fixtureHousing({ageYears:age});h.map.walkMeters=walk;
    assert.equal(screenHousing(h,housingConfig,{final:true}).status,status);
  }
});
test('未知房龄仅在距离已确认近时通过，远且未知或地图覆盖不足均待核实',()=>{
  const h=fixtureHousing({ageYears:null});
  assert.equal(screenHousing(h,housingConfig,{final:true}).status,'matched');
  h.map.walkMeters=4000;assert.equal(screenHousing(h,housingConfig,{final:true}).status,'pending');
  h.ageYears=20;h.map.thresholdCoverageComplete=false;
  assert.equal(screenHousing(h,housingConfig,{final:true}).status,'pending');
});
test('非余杭、隔断、合租、两室两厅、求租和已出租必须排除',()=>{
  for(const overrides of [{district:'临平区'},{partition:true},{rentalType:'shared'},{livingRooms:2},{bedrooms:1},{offerType:'seeking'},{availability:'inactive'}]){
    assert.equal(screenHousing(fixtureHousing({...overrides,map:null}),housingConfig).status,'rejected');
  }
  const h=fixtureHousing();h.map.district='临平区';
  assert.equal(screenHousing(h,housingConfig,{final:true}).status,'rejected');
  assert.equal(screenHousing(fixtureHousing({partition:null}),housingConfig).status,'pending');
});
test('原文证据逐字段验证，房龄来自竣工年，伪造房租证据降为未知',()=>{
  const feed={id:'fixture-1',fixtureIndex:0};
  const note=normalizeNote(feed,fixtureDetail(feed,{},startedAt),'余杭',startedAt);
  const raw=fixtureExtraction(note,startedAt);
  let output=validateExtraction(raw,note,startedAt);
  assert.equal(output.listings[0].ageYears,8);
  raw.listings[0].rentMonthly.evidence='根本不存在的低价';
  output=validateExtraction(raw,note,startedAt);
  assert.equal(output.listings[0].rentMonthly,null);
  assert.equal(screenHousing(output.listings[0],housingConfig).status,'pending');
});
test('性价比先过滤再排名，未知房龄中性计分，权重可配置',()=>{
  const a={id:'a',status:'matched',housing:fixtureHousing({rentMonthly:2200})};
  const b={id:'b',status:'matched',housing:fixtureHousing({rentMonthly:3500,ageYears:null})};
  const c={id:'c',status:'rejected',housing:fixtureHousing({rentMonthly:100})};
  const result=rankHousing([b,c,a],housingConfig);
  assert.equal(result[0].id,'a');assert.equal(b.housing.ranking.ageUnknownNeutral,true);
  assert.equal(a.housing.ranking.sampleSize,2);assert.equal(c.housing.valueScore,undefined);
  assert.throws(()=>validateHousingConfig({weights:{unitRent:50,rent:50,metro:50,age:0}}));
});
test('证据数值不能靠子串匹配把 3200 元降为 200 元，否定户型不误通过',()=>{
  const feed={id:'fixture-1',fixtureIndex:0};const note=normalizeNote(feed,fixtureDetail(feed,{},startedAt),'余杭',startedAt);
  const raw=fixtureExtraction(note,startedAt);raw.listings[0].rentMonthly.value=200;
  assert.equal(validateExtraction(raw,note,startedAt).listings[0].rentMonthly,null);
  note.content+='不是两室一厅，不是整租。';raw.listings[0].bedrooms.evidence='不是两室一厅';raw.listings[0].livingRooms.evidence='不是两室一厅';raw.listings[0].rentalType.evidence='不是整租';
  const housing=validateExtraction(raw,note,startedAt).listings[0];
  assert.equal(housing.bedrooms,null);assert.equal(housing.livingRooms,null);assert.equal(housing.rentalType,null);
});

function fakeMap({district='余杭区',stations,paths,complete=true,ambiguous=false}){
  const calls=[];
  return {calls,async call(name,args){
    calls.push({name,args});
    if(name==='maps_text_search')return {pois:ambiguous?[{id:'one',name:'青禾苑'},{id:'two',name:'青禾苑'}]:[{id:'one',name:'青禾苑'}]};
    if(name==='maps_search_detail')return {id:'one',name:'青禾苑',location:'120,30',address:'示例地址',type:'商务住宅;住宅区;住宅小区'};
    if(name==='maps_regeocode')return {addressComponent:{city:'杭州市',district}};
    if(name==='maps_around_search')return {pois:stations,...(complete?{count:String(stations.length)}:{})};
    if(name==='maps_direction_walking')return {route:{paths:[{distance:String(paths[args.destination]),duration:'900'}]}};
    throw Error('未知工具');
  }};
}
test('高德先核验当前行政区，不在余杭区时不浪费地铁调用',async()=>{
  const map=fakeMap({district:'临平区'});
  const result=await verifyHousingLocation(fixtureHousing(),housingConfig,map);
  assert.equal(result.district,'临平区');assert.equal(map.calls.some(c=>c.name==='maps_around_search'),false);
});
test('兼容高德官方 MCP 扁平的逆地理编码结果',async()=>{
  const map=fakeMap({district:'临平区'}),originalCall=map.call.bind(map);
  map.call=async(name,args)=>name==='maps_regeocode'?{country:'中国',province:'浙江省',city:'杭州市',district:'临平区'}:originalCall(name,args);
  const result=await verifyHousingLocation(fixtureHousing(),housingConfig,map);
  assert.equal(result.status,'verified');assert.equal(result.district,'临平区');
  assert.equal(map.calls.some(c=>c.name==='maps_around_search'),false);
});
test('同名小区歧义不选第一个；地图失败不伪造距离',async()=>{
  const map=fakeMap({ambiguous:true});
  const result=await verifyHousingLocation(fixtureHousing(),housingConfig,map);
  assert.equal(result.status,'pending');assert.equal(result.walkMeters,undefined);
  assert.throws(()=>unpackAmap({isError:true,content:[]}),/调用失败/);
  assert.throws(()=>unpackAmap({content:[{type:'text',text:'这是自然语言而非结构化地图'}]}),/结构化/);
});
test('最近直线站不一定最近步行站；路线必须取真实路径距离',async()=>{
  const stations=[{id:'s1',name:'甲地铁站',location:'120.005,30',type:'地铁站'},{id:'s2',name:'乙地铁站',location:'120.01,30',type:'地铁站'}];
  const map=fakeMap({stations,paths:{'120.005,30':1900,'120.01,30':1200}});
  const result=await verifyHousingLocation(fixtureHousing(),housingConfig,map);
  assert.equal(result.walkMeters,1200);assert.equal(result.stationName,'乙地铁站');
  assert.equal(result.nearestConfirmed,true);assert.equal(result.thresholdCoverageComplete,true);
});
test('地图没有完整性信号时，不声称全局最近，也不能用老且远排除',async()=>{
  const map=fakeMap({complete:false,stations:[{id:'s1',name:'甲地铁站',location:'120.03,30',type:'地铁站'}],paths:{'120.03,30':4000}});
  const result=await verifyHousingLocation(fixtureHousing(),housingConfig,map);
  assert.equal(result.nearestConfirmed,false);assert.equal(result.thresholdCoverageComplete,false);
  assert.equal(screenHousing(fixtureHousing({ageYears:20,map:result}),housingConfig,{final:true}).status,'pending');
});
test('房源模型提示词保留 AND 与逐套证据约束，未向模型发送高德 Key',async()=>{
  const note={title:'房源',content:'非隔断房，整租，两室一厅。',comments:[{id:'c1',content:'面积80平方米',isAuthor:true,author:'不发送昵称'}]};let request;
  const fetchImpl=async(url,init)=>{request=JSON.parse(init.body);return {ok:true,json:async()=>({choices:[{message:{content:'{"truncated":false,"listings":[]}'}}]})};};
  const config=validateConfig({keywords:'余杭租房',housingEnabled:true});config.housing=housingConfig;
  await extractHousing(note,config,{apiKey:'secret-key',amapKey:'map-secret',model:'test-model'},undefined,startedAt,fetchImpl);
  assert.match(request.messages[0].content,/AND/);assert.match(request.messages[0].content,/不同房源/);
  assert.equal(JSON.stringify(request).includes('secret-key'),false);assert.equal(JSON.stringify(request).includes('map-secret'),false);
  assert.equal(JSON.stringify(request).includes('不发送昵称'),false);
  const sent=JSON.parse(request.messages[1].content);
  assert.equal(sent.sources.find(s=>s.id==='comment:c1').kind,'author-comment');
  assert.match(sent.sources.find(s=>s.id==='comment:c1').text,/面积80平方米/u);
});

test('作者评论补齐房租面积和非隔断，读者猜测与错误来源均不能作为字段证据',()=>{
  const feed={id:'fixture-1',fixtureIndex:0};const note=normalizeNote(feed,fixtureDetail(feed,{},startedAt),'余杭',startedAt);
  const raw=fixtureExtraction(note,startedAt);
  note.comments=[{id:'question',content:'有隔断吗？',isAuthor:false},{id:'answer',parentId:'question',content:'没有',isAuthor:true},{id:'owner',content:'整套月租2800元，面积80平方米',isAuthor:true},{id:'reader',content:'月租1000元吧？',isAuthor:false}];
  raw.listings[0].rentMonthly={value:2800,evidence:'整套月租2800元',sourceId:'comment:owner'};
  raw.listings[0].areaSqm={value:80,evidence:'面积80平方米',sourceId:'comment:owner'};
  raw.listings[0].partition={value:false,evidence:'没有',sourceId:'comment:answer'};
  let h=validateExtraction(raw,note,startedAt).listings[0];
  assert.equal(h.rentMonthly,2800);assert.equal(h.areaSqm,80);assert.equal(h.partition,false);
  assert.equal(h.evidenceSources.rentMonthly.commentId,'owner');assert.equal(h.evidenceSources.partition.context,'有隔断吗？');
  raw.listings[0].rentMonthly={value:1000,evidence:'月租1000元',sourceId:'comment:reader'};
  assert.equal(validateExtraction(raw,note,startedAt).listings[0].rentMonthly,null);
  raw.listings[0].rentMonthly={value:2800,evidence:'整套月租2800元',sourceId:'comment:missing'};
  assert.equal(validateExtraction(raw,note,startedAt).listings[0].rentMonthly,null);
  raw.listings[0].rentMonthly={value:2800,evidence:'整套月租2800元',sourceId:'post'};
  assert.equal(validateExtraction(raw,note,startedAt).listings[0].rentMonthly,null);
});

test('租金面积或非隔断证据缺失仍查询地图，明确排除项不查询，同小区复用结果',async()=>{
  const task={config:{mode:'live',housing:housingConfig,maxResults:20},items:[],startedAt};
  const dependencies={extractHousing:async()=>({listings:[fixtureHousing({rentMonthly:null,areaSqm:null,partition:null,extractionIndex:0,map:null})]}),openAmap:async()=>({close:async()=>{}}),verifyHousingLocation:async()=>{calls++;return {status:'verified',city:'杭州市',district:'余杭区',walkMeters:800,stationName:'示例地铁站'};}};
  let calls=0;
  const pipeline=new HousingPipeline(task,{},new AbortController().signal,dependencies,()=>{},e=>e.message);
  const note={id:'n1',title:'房源',content:'',rules:{unknowns:[],matched:[],failures:[]}};
  const [result]=await pipeline.process(note);const [cached]=await pipeline.process({...note,id:'n2'});
  assert.equal(result.status,'pending');assert.equal(result.housing.map.walkMeters,800);assert.equal(cached.housing.map.walkMeters,800);assert.equal(calls,1);
  dependencies.extractHousing=async()=>({listings:[fixtureHousing({partition:true,extractionIndex:0,map:null})]});
  const [excluded]=await pipeline.process({...note,id:'n3'});
  assert.equal(excluded.status,'rejected');assert.equal(excluded.housing.map.status,'not_queried');assert.equal(calls,1);
  await pipeline.close();
});
test('房源检索全流程不提前凑够就停止，最终先核验再取性价比 Top N',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'rednote-housing-test-'));
  t.after(async()=>{const target=resolve(dir);if(target.startsWith(resolve(tmpdir())+'\\')||target.startsWith(resolve(tmpdir())+'/'))await rm(target,{recursive:true,force:true});});
  const manager=new TaskManager(dir,housingTestDependencies());await manager.init();
  const task=manager.create({keywords:'余杭租房',housingEnabled:true,minLikes:0,maxResults:1}, housingTestSettings);
  for(let i=0;i<300&&manager.controllers.has(task.id);i++)await setTimeout(10);
  assert.equal(task.status,'partial');assert.equal(task.counts.processed,8);
  assert.equal(task.counts.matched,2);assert.equal(task.counts.rejected,5);assert.equal(task.counts.pending,1);
  assert.equal(task.recommendationIds.length,1);assert.equal(task.housingMapLookups,4);
  assert.equal(task.items.filter(n=>n.status==='matched').every(n=>Number.isFinite(n.housing.valueScore)),true);
});
