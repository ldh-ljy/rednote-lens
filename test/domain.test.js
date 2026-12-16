import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMetric, normalizeNote, evaluateRules, preScreenFeed, validateConfig, csvCell } from '../server/domain.js';
import { assessNote } from '../server/deepseek.js';
import { validateMcpUrl, unpackTool } from '../server/mcp.js';

const startedAt = '2026-11-13T04:00:00.000Z';
const config = validateConfig({ keywords: '徒步', minLikes: 1000, days: 7 });
function note(overrides = {}) {
  return normalizeNote({ id: 'id', xsecToken: 'token' }, { data: { note: { noteId: 'id', title: '徒步', desc: '公共交通到达，适合新手。', time: Date.parse(startedAt) - 86400000, type: 'normal', interactInfo: { likedCount: '1200' }, ...overrides }, comments: { list: [] } } }, '徒步', startedAt);
}
test('缩略数在阈值附近必须待核实，未知值不能被当作 0', () => {
  assert.equal(parseMetric('1.2万').value, 12000);
  assert.equal(parseMetric('1,234').value, 1234);
  assert.equal(parseMetric('赞').value, null);
  const n = note({ interactInfo: { likedCount: '1.0千' } });
  assert.equal(evaluateRules(n, config, startedAt).status, 'pending');
  assert.equal(evaluateRules(note({ interactInfo: {} }), config, startedAt).status, 'pending');
  assert.equal(evaluateRules(note(), config, startedAt).status, 'matched');
});
test('时间窗口固定在任务启动时，未来时间与过期时间均不符合', () => {
  assert.equal(evaluateRules(note({ time: Date.parse(startedAt) + 1000 }), config, startedAt).status, 'rejected');
  assert.equal(evaluateRules(note({ time: Date.parse(startedAt) - 8 * 86400000 }), config, startedAt).status, 'rejected');
  assert.equal(evaluateRules(note({ time: 0 }), config, startedAt).status, 'pending');
});
test('详情缺失不会伪造符合；排除条件优先于待核实', () => {
  const n = normalizeNote({ id: 'id', noteCard: { displayTitle: '代购徒步' } }, {}, '徒步');
  assert.equal(evaluateRules(n, config, startedAt).status, 'pending');
  assert.equal(evaluateRules(n, { ...config, exclude: ['代购'] }, startedAt).status, 'rejected');
});
test('评论关键词同时检索一级评论及回复，未命中作为待核实', () => {
  const n = note(); n.comments = [{ id: 'root', content: '不错' }, { id: 'reply', parentId: 'root', content: '求路线' }];
  const c = { ...config, commentKeywords: ['求路线'] };
  const result = evaluateRules(n, c, startedAt);
  assert.equal(result.status, 'matched'); assert.equal(result.commentMatches[0].id, 'reply');
  assert.equal(evaluateRules(n, { ...c, commentKeywords: ['求链接'] }, startedAt).status, 'pending');
});

test('租房模式默认轻读正文不强制滚评论，开启后按平台 ID 标识作者而非同名昵称',()=>{
  const c=validateConfig({keywords:'余杭',housingEnabled:true});
  assert.equal(c.readComments,false);assert.equal(c.expandReplies,false);assert.equal(c.maxCandidates,10);assert.equal(c.useCache,true);
  const cWithComments=validateConfig({keywords:'余杭',housingEnabled:true,readComments:true,expandReplies:true});
  assert.equal(cWithComments.readComments,true);assert.equal(cWithComments.expandReplies,true);
  const n=normalizeNote({id:'n'}, {data:{note:{user:{userId:'owner',nickname:'同名'}},comments:{list:[{id:'r',content:'80平吗',userInfo:{userId:'other',nickname:'同名'},subComments:[{id:'a',content:'是的',userInfo:{userId:'owner',nickname:'同名'}}]}]}}}, '余杭');
  assert.equal(n.comments[0].isAuthor,false);assert.equal(n.comments[1].isAuthor,true);assert.equal(n.comments[1].parentId,'r');
});
test('列表前置过滤仅淘汰明确不符项，不误伤有效或含否定词标题', () => {
  const normalCfg = validateConfig({ keywords: '徒步', exclude: '代购', minLikes: 100, noteType: 'normal' });
  assert.equal(preScreenFeed({ id: '1', noteCard: { displayTitle: '杭州代购推荐', type: 'normal', interactInfo: { likedCount: '500' } } }, normalCfg).rejected, true);
  assert.equal(preScreenFeed({ id: '2', noteCard: { displayTitle: '周末徒步', type: 'video', interactInfo: { likedCount: '500' } } }, normalCfg).rejected, true);
  assert.equal(preScreenFeed({ id: '3', noteCard: { displayTitle: '周末徒步', type: 'normal', interactInfo: { likedCount: '50' } } }, normalCfg).rejected, true);
  assert.equal(preScreenFeed({ id: '4', noteCard: { displayTitle: '周末徒步', type: 'normal', interactInfo: { likedCount: '1.0千' } } }, normalCfg).rejected, false);
  const houseCfg = validateConfig({ keywords: '余杭 整租 两室一厅', housingEnabled: true });
  assert.equal(preScreenFeed({ id: 'h1', noteCard: { displayTitle: '诚心求租余杭两室一厅' } }, houseCfg).rejected, true);
  assert.equal(preScreenFeed({ id: 'h2', noteCard: { displayTitle: '未来科技城主卧出租 限女生合租' } }, houseCfg).rejected, true);
  assert.equal(preScreenFeed({ id: 'h3', noteCard: { displayTitle: '余杭三室两厅整租' } }, houseCfg).rejected, true);
  assert.equal(preScreenFeed({ id: 'h4', noteCard: { displayTitle: '萧山区两室一厅整租' } }, houseCfg).rejected, true);
  assert.equal(preScreenFeed({ id: 'h5', noteCard: { displayTitle: '余杭整租两室一厅 非合租 房东直租' } }, houseCfg).rejected, false);
  assert.equal(preScreenFeed({ id: 'h6', noteCard: { displayTitle: '余杭一室两室三室整租房源合集' } }, houseCfg).rejected, false);
});
test('配置校验阻止超限采集与未开启评论的评论筛选', () => {
  assert.throws(() => validateConfig({ keywords: 'a', maxCandidates: 201 }));
  assert.throws(() => validateConfig({ keywords: 'a', commentKeywords: '求购' }));
  assert.throws(() => validateConfig({ keywords: 'a', aiEnabled: 'false' }));
  assert.throws(() => validateConfig({ keywords: [] }));
});
test('CSV 导出防止单元格公式执行', () => {
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('普通,文字'), '"普通,文字"');
});
test('MCP 地址仅限本机，工具错误与结构化结果正确解包', () => {
  assert.throws(() => validateMcpUrl('http://example.com/mcp'));
  assert.throws(() => validateMcpUrl('http://user:pass@localhost/mcp'));
  assert.equal(validateMcpUrl('http://127.0.0.1:18060/mcp'), 'http://127.0.0.1:18060/mcp');
  assert.deepEqual(unpackTool({ content: [{ type: 'text', text: '{"feeds":[]}' }] }), { feeds: [] });
  assert.throws(() => unpackTool({ isError: true, content: [{ type: 'text', text: '未登录' }] }));
});
test('AI 虚构的证据不能成为符合项，也不向模型提供凭证或作者信息', async () => {
  let sent;
  const fakeFetch = async (url, init) => { sent = JSON.parse(init.body); return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ score: 95, reason: '匹配', evidence: ['不存在的原文'] }) } }] }) }; };
  await assert.rejects(assessNote(note(), config, { apiKey: 'secret', model: 'test-model' }, undefined, fakeFetch), /缺少可核对/);
  assert.equal(JSON.stringify(sent).includes('secret'), false);
  assert.equal(JSON.stringify(sent).includes('xsec_token'), false);
  assert.equal(sent.model, 'test-model');
});
