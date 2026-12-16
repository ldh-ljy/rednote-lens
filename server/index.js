import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { AppError, csvCell, validateConfig } from './domain.js';
import { TaskManager } from './tasks.js';
import { openMcp, unpackTool, validateMcpUrl } from './mcp.js';
import { listModels, verifyDeepSeekModel } from './deepseek.js';
import { createDeepSeekKeyReader, normalizeDeepSeekKey, saveDeepSeekSettings } from './deepseek-key.js';
import { openAmap, AMAP_ENDPOINT } from './amap.js';
import { HOUSING_PROMPT } from './housing.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const port = Number(process.env.PORT || 3210);
const settings = { apiKey: process.env.DEEPSEEK_API_KEY ?? '', model: process.env.DEEPSEEK_MODEL || 'deepseek-flash', mcpUrl: validateMcpUrl(process.env.MCP_URL || 'http://127.0.0.1:18060/mcp'), mcpToken: process.env.MCP_AUTH_TOKEN ?? '', amapKey: process.env.AMAP_API_KEY ?? '' };
const envPath = join(root, '.env');
const getDeepSeekKey = createDeepSeekKeyReader(envPath, settings);
const manager = new TaskManager(join(root, 'data')); await manager.init();
const csrf = randomBytes(24).toString('hex');
const publicSettings = () => ({ model: settings.model, mcpUrl: settings.mcpUrl, hasApiKey: !!getDeepSeekKey(), apiKeySource: settings.apiKey ? settings.apiKeySource : null, hasMcpToken: !!settings.mcpToken,hasAmapKey:!!settings.amapKey,amapEndpoint:AMAP_ENDPOINT });
function validateDeepSeekModelId(model) {
  if (typeof model !== 'string' || !/^[\w.:-]{1,100}$/u.test(model)) throw new AppError('DeepSeek 模型 ID 无效');
  return model;
}
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
async function body(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new AppError('请求必须使用 application/json', 415);
  let text = ''; for await (const chunk of req) { text += chunk; if (Buffer.byteLength(text) > 32768) throw new AppError('请求内容过大', 413); }
  try { return JSON.parse(text || '{}'); } catch { throw new AppError('JSON 格式无效'); }
}
let connectionBusy = false;
async function withConnection(callback) {
  if (manager.active() || connectionBusy) throw new AppError('浏览器正在执行操作，请稍后再试', 409);
  connectionBusy = true; let mcp;
  try { mcp = await openMcp(settings); return await callback(mcp); }
  finally { await mcp?.close(); connectionBusy = false; }
}
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'self'");
  try {
    if (![ `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}` ].includes(req.headers.host)) throw new AppError('不允许的访问地址', 403);
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) throw new AppError('不允许跨站请求', 403);
    const url = new URL(req.url, `http://${req.headers.host}`), path = url.pathname;
    if (path.startsWith('/api/')) {
      if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-workspace-token'] !== csrf) throw new AppError('页面会话已失效，请刷新页面', 403);
      if (req.method === 'GET' && path === '/api/bootstrap') return json(res, 200, { settings: publicSettings(), tasks: manager.list(), csrf });
      if (req.method === 'GET' && path === '/api/housing/prompt') return json(res,200,{prompt:HOUSING_PROMPT});
      if (req.method === 'PUT' && path === '/api/settings') {
        const data = await body(req);
        getDeepSeekKey();
        const next = { ...settings };
        if (data.mcpUrl !== undefined) next.mcpUrl = validateMcpUrl(data.mcpUrl);
        if (data.model !== undefined) next.model = validateDeepSeekModelId(data.model);
        if (data.apiKey !== undefined) {
          const key = normalizeDeepSeekKey(data.apiKey);
          if (key) { next.apiKey = key; next.apiKeySource = 'web'; }
        }
        for (const [input, key] of [['mcpToken', 'mcpToken'], ['amapKey','amapKey']]) if (data[input]) {
          if (typeof data[input] !== 'string' || data[input].length > 1000 || /[\r\n]/u.test(data[input])) throw new AppError('凭证格式无效'); next[key] = data[input].trim();
        }
        if (data.clearApiKey === true) next.apiKey = '';
        if (data.clearMcpToken === true) next.mcpToken = '';
        if (data.clearAmapKey === true) next.amapKey = '';
        const changedOtherSettings = ['model', 'mcpUrl', 'mcpToken', 'amapKey'].some(key => next[key] !== settings[key]);
        if (changedOtherSettings && (manager.active() || connectionBusy)) throw new AppError('任务运行期间只能更新 DeepSeek API Key', 409);
        const apiKey = data.clearApiKey === true || next.apiKey !== settings.apiKey ? next.apiKey : undefined;
        const model = next.model !== settings.model ? next.model : undefined;
        if (apiKey !== undefined || model !== undefined) saveDeepSeekSettings(envPath, { apiKey, model });
        Object.assign(settings, next); return json(res, 200, publicSettings());
      }
      if (req.method === 'POST' && path === '/api/connections/deepseek') {
        const input = await body(req);
        const submittedKey = normalizeDeepSeekKey(input.apiKey ?? '');
        const savedKey = getDeepSeekKey(), savedModel = settings.model;
        const model = validateDeepSeekModelId(input.model ?? savedModel);
        const source = submittedKey ? 'input' : savedKey ? settings.apiKeySource : null;
        const current = { ...settings, apiKey: submittedKey || savedKey, model };
        let models;
        try {
          const signal = AbortSignal.timeout(20000);
          models = await listModels(current, signal);
          await verifyDeepSeekModel(current, signal);
          if (submittedKey || model !== savedModel) {
            if (getDeepSeekKey() !== savedKey || settings.model !== savedModel) throw new AppError('验证期间 DeepSeek 设置已更新，请重新验证', 409);
            if (model !== savedModel && (manager.active() || connectionBusy)) throw new AppError('任务运行期间只能更新 DeepSeek API Key', 409);
            saveDeepSeekSettings(envPath, { apiKey: submittedKey || undefined, model });
            if (submittedKey) {
              settings.apiKey = submittedKey;
              settings.apiKeySource = 'web';
            }
            settings.model = model;
          }
          return json(res, 200, { models, model, source, settings: publicSettings() });
        } catch (error) {
          return json(res, error.status ?? 502, { models, source, error: manager.safeError(error, current) });
        }
      }
      if (req.method === 'POST' && path === '/api/connections/amap') {
        await body(req); const amap=await openAmap(settings);
        try {
          const probe=await amap.call('maps_text_search',{keywords:'杭州西站',city:'杭州'});
          if(!Array.isArray(probe.pois) || !probe.pois.length) throw new AppError('高德连接成功，但地点查询未返回可用结果，请检查查询权限或稍后重试',502);
          return json(res,200,{tools:amap.tools,endpoint:AMAP_ENDPOINT,message:'高德 MCP 握手、必要工具发现及真实地点查询成功；具体路线查询需任务执行后核实'});
        }
        finally { await amap.close(); }
      }
      if (req.method === 'POST' && path === '/api/connections/mcp') {
        await body(req); return json(res, 200, await withConnection(async mcp => ({ tools: mcp.tools, login: unpackTool(await mcp.call('check_login_status')) })));
      }
      if (req.method === 'POST' && path === '/api/connections/qrcode') {
        await body(req); return json(res, 200, await withConnection(async mcp => {
          const result = await mcp.call('get_login_qrcode');
          if (result.isError) unpackTool(result);
          return { message: (result.content ?? []).filter(x => x.type === 'text').map(x => x.text).join('\n'), image: (result.content ?? []).filter(x => x.type === 'image' && ['image/png', 'image/jpeg'].includes(x.mimeType)).map(x => `data:${x.mimeType};base64,${x.data}`)[0] ?? null };
        }));
      }
      if (req.method === 'GET' && path === '/api/tasks') return json(res, 200, manager.list());
      if (req.method === 'POST' && path === '/api/tasks') {
        if (connectionBusy) throw new AppError('连接操作进行中，请稍后再启动任务', 409);
        if (manager.active()) throw new AppError('已有任务正在运行，请等待完成或先停止任务', 409);
        const config = validateConfig(await body(req));
        const current = { ...settings, apiKey: getDeepSeekKey() };
        if (config.aiEnabled || config.housingEnabled) await verifyDeepSeekModel(current, AbortSignal.timeout(20000));
        if (connectionBusy) throw new AppError('连接操作进行中，请稍后再启动任务', 409);
        return json(res, 201, manager.create(config, { ...current, getDeepSeekKey }));
      }
      const housingReview = path.match(/^\/api\/tasks\/([\w-]+)\/housing-review$/u);
      if (req.method === 'PUT' && housingReview) {
        const input = await body(req);
        if (typeof input?.itemId !== 'string') throw new AppError('请选择要确认的房源');
        return json(res, 200, await manager.review(housingReview[1], input.itemId, input, {...settings}));
      }
      const fetchCommentsMatch = path.match(/^\/api\/tasks\/([\w-]+)\/fetch-comments$/u);
      if (req.method === 'POST' && fetchCommentsMatch) {
        const input = await body(req);
        if (typeof input?.itemId !== 'string') throw new AppError('请选择要补读评论的笔记');
        if (manager.active() || connectionBusy) throw new AppError('浏览器正在执行操作，请稍后再试', 409);
        connectionBusy = true;
        try {
          const current = { ...settings, apiKey: getDeepSeekKey(), getDeepSeekKey };
          return json(res, 200, await manager.fetchComments(fetchCommentsMatch[1], input.itemId, current, { expandReplies: input.expandReplies === true }));
        } finally {
          connectionBusy = false;
        }
      }
      const match = path.match(/^\/api\/tasks\/([\w-]+)(?:\/(cancel|export))?$/u);
      if (match) {
        const task = manager.get(match[1]);
        if (req.method === 'GET' && match[2] === 'export') {
          const items = url.searchParams.get('scope') === 'all' ? task.items : task.items.filter(x => x.status === 'matched' && (!task.config.housingEnabled || task.recommendationIds?.includes(x.id)));
          const format = url.searchParams.get('format');
          if (format === 'csv') {
            const rows = [['模式', '状态', '标题', '作者', '链接', '点赞原始值', '收藏原始值', '发布时间', '相关性', '读取一级评论数', '命中评论', '匹配理由', '未通过原因', '采集时间','小区','月租元','面积平方米','每平方米月租','房龄年','高德核验区','地铁站','步行米','距离口径','性价比分','地图来源'], ...items.map(n => [task.config.mode, n.status, n.title, n.author, n.url, n.likes.raw, n.collects.raw, n.publishedAt, n.ai?.score, n.rootCommentsRead, n.rules.commentMatches.map(c => c.content).join('\n'), n.housing?.reason ?? n.ai?.reason, [...n.rules.failures, ...n.rules.unknowns].join('；'), n.collectedAt,n.housing?.community,n.housing?.rentMonthly,n.housing?.areaSqm,n.housing?.ranking?.unitRent,n.housing?.ageYears,n.housing?.map?.district,n.housing?.map?.stationName,n.housing?.map?.walkMeters,n.housing?.map?.distanceLabel,n.housing?.valueScore,n.housing?.map?.source])];
            res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="rednote-${task.id.slice(0, 8)}.csv"`, 'Cache-Control': 'no-store' });
            return res.end('\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n'));
          }
          res.setHeader('Content-Disposition', `attachment; filename="rednote-${task.id.slice(0, 8)}.json"`);
          return json(res, 200, { ...task, items });
        }
        if (req.method === 'GET' && !match[2]) return json(res, 200, task);
        if (req.method === 'POST' && match[2] === 'cancel') { await body(req); return json(res, 200, manager.cancel(task.id)); }
        if (req.method === 'DELETE' && !match[2]) { await body(req); await manager.delete(task.id); return json(res, 200, { ok: true }); }
      }
      throw new AppError('接口不存在', 404);
    }
    if (!['GET', 'HEAD'].includes(req.method)) throw new AppError('不支持该请求方式', 405);
    const files = {
      '/': 'index.html', '/app.js': 'app.js', '/housing-ui.js': 'housing-ui.js', '/styles.css': 'styles.css',
      '/search-experience.css': 'search-experience.css', '/results-experience.css': 'results-experience.css',
      '/housing-actions.js': 'housing-actions.js', '/housing-actions.css': 'housing-actions.css', '/favicon.svg': 'favicon.svg'
    };
    if (!files[path]) throw new AppError('页面不存在', 404);
    const content = await readFile(join(root, 'public', files[path]));
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[extname(files[path])];
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' }); res.end(req.method === 'HEAD' ? undefined : content);
  } catch (error) {
    const message = manager.safeError(error, settings);
    if (!res.headersSent) json(res, error.status ?? 500, { error: message }); else res.end();
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Rednote Lens 已启动：http://127.0.0.1:${port}`));
for (const event of ['SIGINT', 'SIGTERM']) process.on(event, () => {
  for (const controller of manager.controllers.values()) controller.abort(new Error('服务关闭'));
  server.close();
});
