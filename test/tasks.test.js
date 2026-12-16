import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { TaskManager } from '../server/tasks.js';

async function fixture(t, deps = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rednote-lens-test-'));
  t.after(async () => { if (resolve(dir).startsWith(resolve(tmpdir()) + '\\') || resolve(dir).startsWith(resolve(tmpdir()) + '/')) await rm(dir, { recursive: true, force: true }); });
  const manager = new TaskManager(dir, { delay: async () => {}, ...deps }); await manager.init(); return manager;
}
async function finished(manager, task) {
  for (let i = 0; i < 200; i++) { if (!manager.controllers.has(task.id)) { await manager.writeQueue; return; } await setTimeout(10); }
  throw Error('任务未按时结束');
}
test('拒绝旧的非真实模式，并清理已有旧任务', async t => {
  const manager = await fixture(t);
  assert.throws(() => manager.create({ mode: 'demo', keywords: '徒步' }, {}), /模式/u);
  await writeFile(join(manager.directory, 'tasks.json'), JSON.stringify([
    {id:'old-demo', config:{mode:'demo'}, items:[]},
    {id:'old-live', config:{mode:'live'}, items:[]}
  ]));
  await manager.init();
  assert.deepEqual(manager.list().map(task => task.id), ['old-live']);
  assert.doesNotMatch(await readFile(join(manager.directory, 'tasks.json'), 'utf8'), /old-demo/u);
});
test('真实编排使用去重、搜索 token 和评论工具参数，凭证不写入任务', async t => {
  const calls = [];
  const fakeMcp = {
    async call(name, args) {
      calls.push({ name, args });
      if (name === 'check_login_status') return { content: [{ type: 'text', text: '✅ 已登录' }] };
      const data = name === 'search_feeds' ? { feeds: [{ id: 'n1', xsecToken: 'token' }, { id: 'n1', xsecToken: 'token' }] } : { data: { note: { noteId: 'n1', title: '徒步路线', desc: '公共交通到达', time: Date.now() - 1000, interactInfo: { likedCount: '1234' } }, comments: { list: [{ id: 'c1', content: '求路线' }] } } };
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }, async close() {}
  };
  const manager = await fixture(t, { openMcp: async () => fakeMcp, assessNote: async () => ({ score: 90, reason: '符合', evidence: ['公共交通到达'] }) });
  const task = manager.create({ keywords: ['徒步', '路线'], readComments: true, expandReplies: true, commentKeywords: '求路线', commentLimit: 66, replyLimit: 33 }, { apiKey: 'key-never-on-disk' });
  await finished(manager, task);
  assert.equal(task.counts.candidates, 1); assert.equal(task.counts.matched, 1);
  assert.deepEqual(calls.find(c => c.name === 'get_feed_detail').args, { feed_id: 'n1', xsec_token: 'token', load_all_comments: true, limit: 66, click_more_replies: true, reply_limit: 33, scroll_speed: 'slow' });
  assert.equal((await readFile(join(manager.directory, 'tasks.json'), 'utf8')).includes('key-never-on-disk'), false);
});
test('取消任务中断等待、保留结果，禁止同时启动第二个任务', async t => {
  const manager = await fixture(t, {
    delay: (ms, value, options) => setTimeout(10000, value, options),
    openMcp: async () => ({
      async close() {},
      async call(name) {
        if (name === 'check_login_status') return { structuredContent: {isLoggedIn: true} };
        if (name === 'search_feeds') return { structuredContent: {feeds: [{id:'n1', xsecToken:'token'}]} };
        return { structuredContent: {data: {note: {title:'候选帖子', time:Date.now()-1000}}} };
      }
    })
  });
  const task = manager.create({ aiEnabled: false, keywords: 'a' }, {});
  assert.throws(() => manager.create({ aiEnabled: false, keywords: 'b' }, {}), /已有任务/);
  for (let i = 0; i < 100 && task.counts.processed === 0; i++) await setTimeout(10);
  manager.cancel(task.id); await finished(manager, task);
  assert.equal(task.status, 'cancelled'); assert.equal(task.counts.processed, 1); assert.equal(task.items.length, 1);
});
test('模型失败标记待核实，绝不伪造 AI 评分', async t => {
  const manager = await fixture(t, {
    openMcp: async () => ({ async close() {}, async call(name) { return { content: [{ type: 'text', text: name === 'check_login_status' ? '已登录' : JSON.stringify(name === 'search_feeds' ? { feeds: [{ id: 'n1', xsecToken: 'token' }] } : { data: { note: { title: 'a', time: Date.now() - 1000 } } }) }] }; } }),
    assessNote: async () => { throw Error('HTTP 429'); }
  });
  const task = manager.create({ keywords: 'a' }, { apiKey: 'x' }); await finished(manager, task);
  assert.equal(task.status, 'partial'); assert.equal(task.counts.matched, 0); assert.equal(task.counts.pending, 1); assert.equal(task.items[0].ai, undefined);
});

test('租房编排支持默认仅读正文与显式开启评论回复，且独立核验地图',async t=>{
  let detailArgs,seenNote,mapCalls=0;
  const manager=await fixture(t,{
    openMcp:async()=>({close:async()=>{},call:async(name,args)=>{
      if(name==='check_login_status')return {content:[{type:'text',text:'已登录'}]};
      if(name==='search_feeds')return {structuredContent:{feeds:[{id:'n',xsecToken:'note-token'}]}};
      detailArgs=args;
      return {structuredContent:{data:{note:{noteId:'n',title:'青禾苑整租两室一厅',desc:'出租',user:{userId:'owner'},time:0},comments:{list:[{id:'root',content:'租金面积呢？',userInfo:{userId:'reader'},subComments:[{id:'reply',content:'2800元，80平，非隔断',userInfo:{userId:'owner'}}]}]}}}};
    }}),
    extractHousing:async note=>{seenNote=note;return {listings:[{community:'青禾苑',district:null,partition:null,rentalType:'entire',bedrooms:2,livingRooms:1,offerType:'offering',rentMonthly:null,areaSqm:null,ageYears:null,extractionIndex:0}]};},
    openAmap:async()=>({close:async()=>{}}),verifyHousingLocation:async()=>{mapCalls++;return {status:'verified',city:'杭州市',district:'余杭区',walkMeters:800};}
  });
  const bodyOnly=manager.create({keywords:'余杭',housingEnabled:true,useCache:false},{apiKey:'test-key',amapKey:'test-amap'});
  await finished(manager,bodyOnly);
  assert.equal(detailArgs.load_all_comments,false);assert.equal(seenNote.comments.length,0);
  const withComments=manager.create({keywords:'余杭',housingEnabled:true,readComments:true,expandReplies:true,useCache:false},{apiKey:'test-key',amapKey:'test-amap'});
  await finished(manager,withComments);
  assert.equal(detailArgs.load_all_comments,true);assert.equal(detailArgs.click_more_replies,true);
  assert.equal(seenNote.comments.length,2);assert.equal(seenNote.comments[1].isAuthor,true);
  assert.equal(mapCalls,2);assert.equal(withComments.items[0].housing.map.walkMeters,800);
  assert.ok(withComments.items[0].rules.unknowns.includes('发布时间缺失'));
  assert.match(withComments.events.map(e=>e.message).join('\n'),/作者补充 1 条/u);
});

test('列表预筛跳过详情请求，跨任务缓存复用并按需补读单帖评论', async t => {
  const detailCalls = [];
  const delays = [];
  let returnComments = false;
  const fakeMcp = {
    async close() {},
    async call(name, args) {
      if (name === 'check_login_status') return { structuredContent: { isLoggedIn: true } };
      if (name === 'search_feeds') {
        return {
          structuredContent: {
            feeds: [
              { id: 'skip-me', xsecToken: 'tok-skip', noteCard: { displayTitle: '求租余杭两室一厅' } },
              { id: 'keep-me', xsecToken: 'tok-keep', noteCard: { displayTitle: '青禾苑整租两室一厅' } }
            ]
          }
        };
      }
      detailCalls.push(args);
      return {
        structuredContent: {
          data: {
            note: { noteId: args.feed_id, title: '青禾苑整租两室一厅', desc: '余杭区青禾苑整租两室一厅非隔断', user: { userId: 'owner' }, time: Date.now() - 1000 },
            comments: { list: returnComments ? [{ id: 'c1', content: '月租2800元，80平', userInfo: { userId: 'owner' } }] : [] }
          }
        }
      };
    }
  };
  const manager = await fixture(t, {
    delay: async ms => { delays.push(ms); },
    random: () => 0.5,
    openMcp: async () => fakeMcp,
    extractHousing: async note => ({
      listings: [{
        community: '青禾苑', district: '余杭区', partition: false, rentalType: 'entire', bedrooms: 2, livingRooms: 1, offerType: 'offering',
        rentMonthly: note.comments.length ? 2800 : null, areaSqm: note.comments.length ? 80 : null, ageYears: 8, extractionIndex: 0
      }]
    }),
    openAmap: async () => ({ close: async () => {} }),
    verifyHousingLocation: async () => ({ status: 'verified', city: '杭州市', district: '余杭区', walkMeters: 600, thresholdCoverageComplete: true })
  });

  // 任务 1：列表预筛跳过 skip-me，仅对 keep-me 调用 1 次详情
  const task1 = manager.create({ keywords: ['余杭', '未来科技城'], housingEnabled: true }, { apiKey: 'k', amapKey: 'a' });
  await finished(manager, task1);
  assert.equal(detailCalls.length, 1);
  assert.equal(detailCalls[0].feed_id, 'keep-me');
  assert.equal(task1.counts.preScreened, 1);
  assert.equal(task1.counts.cached, 0);
  // 2 组关键词之间有 1 次节拍等待，1 次详情请求后有 1 次节拍等待，预筛不等待
  assert.equal(delays.length, 2);
  assert.ok(delays.every(ms => ms >= 8000 && ms <= 15000));

  // 任务 2：相同条件再次搜索，keep-me 命中 48h 缓存，0 次 get_feed_detail 请求
  const task2 = manager.create({ keywords: '余杭', housingEnabled: true }, { apiKey: 'k', amapKey: 'a' });
  await finished(manager, task2);
  assert.equal(detailCalls.length, 1);
  assert.equal(task2.counts.preScreened, 1);
  assert.equal(task2.counts.cached, 1);

  // 任务 3：显式开启评论读取时，不能复用仅含正文的缓存，必须重新抓详情
  returnComments = true;
  const task3 = manager.create({ keywords: '余杭', housingEnabled: true, readComments: true }, { apiKey: 'k', amapKey: 'a' });
  await finished(manager, task3);
  assert.equal(detailCalls.length, 2);
  assert.equal(detailCalls[1].load_all_comments, true);

  // 手动按需补读单帖评论：对 task1 中待核实的 keep-me 补读评论后变为 matched
  const pendingItem = task1.items.find(item => item.sourceNoteId === 'keep-me');
  assert.equal(pendingItem.status, 'pending');
  const updated = await manager.fetchComments(task1.id, pendingItem.id, { apiKey: 'k', amapKey: 'a' });
  assert.equal(detailCalls.length, 3);
  assert.equal(detailCalls[2].load_all_comments, true);
  assert.equal(updated.items.find(item => item.sourceNoteId === 'keep-me').status, 'matched');
});

test('连续 2 次详情异常或命中限流关键词立即熔断保护账号', async t => {
  let calls = 0;
  const manager = await fixture(t, {
    openMcp: async () => ({
      async close() {},
      async call(name) {
        if (name === 'check_login_status') return { structuredContent: { isLoggedIn: true } };
        if (name === 'search_feeds') {
          return { structuredContent: { feeds: [{ id: 'a', xsecToken: 't' }, { id: 'b', xsecToken: 't' }, { id: 'c', xsecToken: 't' }] } };
        }
        calls++;
        return { structuredContent: { data: {} } }; // 空详情（静默限流）
      }
    })
  });
  const task = manager.create({ keywords: '测试', aiEnabled: false }, {});
  await finished(manager, task);
  assert.equal(task.status, 'failed');
  assert.equal(calls, 2); // 第 2 次空详情即熔断，不再请求第 3 条
  assert.match(task.stopReason, /自动停止任务以保护账号/u);
});
