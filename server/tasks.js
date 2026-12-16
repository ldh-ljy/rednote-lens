import { randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { AppError, validateConfig, normalizeNote, evaluateRules, sortedResults } from './domain.js';
import { openMcp, unpackTool } from './mcp.js';
import { assessNote } from './deepseek.js';
import { validateHousingConfig } from './housing.js';
import { HousingPipeline } from './housing-pipeline.js';
import { legacyCommunityLocationUnconfirmed } from './amap.js';
import { reevaluateHousing, refreshHousingResults, reviewHousing } from './housing-review.js';

const ACTIVE = new Set(['queued', 'running', 'cancelling']);
export class TaskManager {
  constructor(directory, deps = {}) {
    this.directory = directory; this.tasks = []; this.controllers = new Map(); this.writeQueue = Promise.resolve();
    this.openMcp = deps.openMcp ?? openMcp; this.assessNote = deps.assessNote ?? assessNote; this.delay = deps.delay ?? delay;
    this.housingDependencies = deps;
    this.reviewing = new Set();
  }
  async init() {
    await mkdir(this.directory, { recursive: true });
    try { this.tasks = JSON.parse(await readFile(join(this.directory, 'tasks.json'), 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw new Error('任务存储无法读取，请备份并检查 data/tasks.json'); }
    this.tasks = this.tasks.filter(task => task.config?.mode !== 'demo' && !task.items?.some(item => item.source === 'demo'));
    for (const task of this.tasks) if (ACTIVE.has(task.status)) { task.status = 'interrupted'; task.stopReason = '服务重启，任务已中断；已完成的结果仍然保留'; task.finishedAt = new Date().toISOString(); }
    for(const task of this.tasks)for(const item of task.items)if(item.rules)item.rules.status=item.status;
    for (const task of this.tasks) {
      if (!task.config?.housingEnabled || !task.config.housing) continue;
      let changed = false;
      task.items = task.items.map(item => {
        if (!item.housing) return item;
        if (legacyCommunityLocationUnconfirmed(item.housing)) {
          changed = true;
          return reevaluateHousing({...item, housing: {...item.housing, map: {
            status: 'pending', reasonCode: 'community_unconfirmed', reason: '需确认具体小区名，补充后可重新测距'
          }}}, task);
        }
        if (item.status === 'pending' && item.rules.unknowns?.some(reason => reason.startsWith('面积缺失'))) {
          changed = true;
          return reevaluateHousing(item, task);
        }
        return item;
      });
      if (changed) refreshHousingResults(task);
    }
    await this.persist();
  }
  persist() {
    const snapshot = JSON.stringify(this.tasks.slice(0, 30), null, 2);
    this.writeQueue = this.writeQueue.catch(() => {}).then(async () => {
      const target = join(this.directory, 'tasks.json');
      await writeFile(`${target}.tmp`, snapshot, { mode: 0o600 }); await rename(`${target}.tmp`, target);
    });
    return this.writeQueue;
  }
  active() { return this.tasks.find(t => ACTIVE.has(t.status)); }
  list() { return this.tasks.map(({ items, events, ...t }) => ({ ...t, resultCount: items.filter(i => i.status === 'matched').length })); }
  get(id) { const task = this.tasks.find(t => t.id === id); if (!task) throw new AppError('任务不存在', 404); return task; }
  event(task, message, level = 'info') { task.events.push({ at: new Date().toISOString(), message, level }); task.events = task.events.slice(-150); task.updatedAt = new Date().toISOString(); }
  create(input, settings) {
    if (this.active()) throw new AppError('已有任务正在运行，请等待完成或先停止任务', 409);
    const config = validateConfig(input);
    if (config.housingEnabled) { config.housing=validateHousingConfig(config.housing); config.aiEnabled=true; config.sortBy='value'; }
    if (config.aiEnabled && !settings.apiKey) throw new AppError('请先填写 DeepSeek API Key，或关闭 AI 语义评估');
    if (config.housingEnabled && !settings.amapKey) throw new AppError('房源核验需要高德 MCP Key，请先在连接设置中填写');
    const now = new Date().toISOString();
    const task = { id: randomUUID(), config, createdAt: now, startedAt: now, updatedAt: now, status: 'queued', phase: '准备连接', counts: { discovered: 0, candidates: 0, processed: 0, matched: 0, rejected: 0, pending: 0, failed: 0 }, items: [], events: [], stopReason: '', coverage: config.housingEnabled?'每组关键词读取 MCP 当前批次；租房筛选包含正文、评论与回复样本，作者评论可补充同套房源。图片与视频尚未解析，不保证覆盖全部评论。':'每组关键词仅获取 MCP 当前返回批次，不保证覆盖全部搜索结果；仅评估标题与正文。评论读取为有限样本。' };
    this.tasks.unshift(task); this.tasks = this.tasks.slice(0, 30);
    const controller = new AbortController(); this.controllers.set(task.id, controller);
    void this.run(task, { ...settings }, controller).catch(() => {});
    return task;
  }
  cancel(id) {
    const task = this.get(id);
    if (!ACTIVE.has(task.status)) return task;
    task.status = 'cancelling'; this.event(task, '正在停止任务，已完成结果会保留');
    this.controllers.get(id)?.abort(new Error('用户停止任务'));
    return task;
  }
  async delete(id) {
    const task = this.get(id); if (ACTIVE.has(task.status)) throw new AppError('请先停止任务再删除', 409);
    if (this.reviewing.has(id)) throw new AppError('正在保存房源确认，请稍后再试', 409);
    this.tasks = this.tasks.filter(t => t.id !== id); await this.persist();
  }
  async review(id, itemId, input, settings) {
    const task = this.get(id);
    if (this.controllers.has(id) || ACTIVE.has(task.status)) throw new AppError('任务结束后即可补充信息', 409);
    if (this.reviewing.has(id)) throw new AppError('正在保存房源确认，请稍后再试', 409);
    const item = task.items.find(n => n.id === itemId);
    if (!item?.housing) throw new AppError('房源未找到', 404);
    if (item.status === 'rejected' && !item.manualReview) throw new AppError('已排除的房源暂不可补充', 409);
    this.reviewing.add(id);
    try {
      const reviewed = await reviewHousing(item, task, input, settings, this.housingDependencies, this.safeError.bind(this));
      if (this.get(id) !== task) throw new AppError('任务已更新，请刷新后重试', 409);
      const updated = structuredClone(task);
      updated.items = updated.items.map(n => n.id === itemId ? reviewed : n);
      refreshHousingResults(updated);
      this.event(updated, reviewed.manualReview ? '已保存用户确认并重新筛选房源' : '已撤销用户确认并重新筛选房源');
      const index = this.tasks.indexOf(task);
      this.tasks[index] = updated;
      try {
        await this.persist();
      } catch (error) {
        const currentIndex = this.tasks.indexOf(updated);
        if (currentIndex !== -1) this.tasks[currentIndex] = task;
        throw error;
      }
      return updated;
    } finally {
      this.reviewing.delete(id);
    }
  }
  safeError(error, settings) {
    let message = String(error?.message ?? '未知错误');
    for (const secret of [settings.apiKey, settings.mcpToken, settings.amapKey]) if (secret) { message = message.replaceAll(secret, '[已隐藏]').replaceAll(encodeURIComponent(secret), '[已隐藏]'); }
    return message.replace(/([?&](?:key|xsec_token)=)[^\s&]+/giu, '$1[已隐藏]').slice(0, 300);
  }
  async run(task, settings, controller) {
    const config = task.config, signal = controller.signal;
    let mcp;
    const housing = config.housingEnabled ? new HousingPipeline(task,settings,signal,this.housingDependencies,this.event.bind(this),this.safeError.bind(this)) : null;
    const timeout = setTimeout(() => controller.abort(new Error('达到 20 分钟任务时间上限')), 20 * 60000); timeout.unref();
    try {
      task.status = 'running'; this.event(task, '连接小红书 MCP，只允许搜索、详情读取及登录查询'); await this.persist();
      mcp = await this.openMcp(settings, signal);
      const login = unpackTool(await mcp.call('check_login_status'));
      if (!String(login.text ?? '').includes('已登录') && login.is_logged_in !== true && login.isLoggedIn !== true) throw new AppError('小红书尚未登录，请到连接设置中扫码登录');
      this.event(task, '小红书登录状态正常');
      task.phase = '搜索候选';
      const unique = new Map();
      for (const keyword of config.keywords) {
        signal.throwIfAborted(); this.event(task, `搜索「${keyword}」`); await this.persist();
        const response = unpackTool(await mcp.call('search_feeds', { keyword, filters: { sort_by: config.sortBy === 'likes' ? '最多点赞' : '最新', note_type: { all: '不限', normal: '图文', video: '视频' }[config.noteType], publish_time: config.days === 1 ? '一天内' : config.days > 0 && config.days <= 7 ? '一周内' : '不限' } }));
        const feeds = response.feeds ?? response.data?.feeds;
        if (!Array.isArray(feeds)) throw new AppError('MCP 搜索返回格式不兼容，未找到 feeds 列表', 502);
        for (const feed of feeds) if (feed.id && (!feed.modelType || feed.modelType === 'note') && !unique.has(feed.id)) unique.set(feed.id, { feed, keyword });
        this.event(task, `「${keyword}」返回 ${feeds.length} 条，累计去重后 ${unique.size} 条`);
      }
      task.counts.discovered = unique.size;
      const candidates = [...unique.values()].slice(0, config.maxCandidates);
      task.counts.candidates = candidates.length; await this.persist();
      for (const { feed, keyword } of candidates) {
        signal.throwIfAborted();
        task.phase = config.readComments ? '读取正文与评论' : '读取帖子详情';
        let note;
        try {
          this.event(task, `读取第 ${task.counts.processed + 1}/${candidates.length} 条笔记`); await this.persist();
          const args = { feed_id: feed.id, xsec_token: feed.xsecToken ?? feed.xsec_token, load_all_comments: config.readComments, ...(config.readComments ? { limit: config.commentLimit, click_more_replies: config.expandReplies, reply_limit: config.replyLimit, scroll_speed: 'slow' } : {}) };
          if (!args.xsec_token) throw new AppError('搜索结果缺少 xsec_token，无法读取详情');
          const detail = unpackTool(await mcp.call('get_feed_detail', args, config.readComments ? 600000 : 120000));
          note = normalizeNote(feed, detail, keyword);
          if (!config.readComments) { note.comments = []; note.rootCommentsRead = 0; }
          if(config.housingEnabled){
            note.coverage='标题、正文及本次读取的评论与回复；未解析图片、视频和音频';
            this.event(task,`已读 ${note.rootCommentsRead} 条一级评论，含回复共 ${note.comments.length} 条，其中作者补充 ${note.comments.filter(c=>c.isAuthor).length} 条${note.commentsHasMore?'；平台仍有未读取评论':''}`);
          }
          const rules = evaluateRules(note, config, task.startedAt);
          note.rules = rules; note.status = rules.status;
          if (!housing && rules.status === 'matched' && config.aiEnabled) {
            task.phase = 'AI 评估相关性';
            try { note.ai = await this.assessNote(note, config, settings, signal); }
            catch (error) { signal.throwIfAborted(); note.status = 'pending'; note.rules.unknowns.push(this.safeError(error, settings)); }
            if (note.ai && note.ai.score < config.minRelevance) { note.status = 'rejected'; note.rules.failures.push(`相关性 ${note.ai.score} 分，低于 ${config.minRelevance}`); }
          }
          const results = housing && rules.status !== 'rejected' ? await housing.process(note) : [note];
          for (const result of results) { result.rules.status=result.status;task.items.push(result); task.counts[result.status]++; }
          if (housing) housing.rank();
          this.event(task, `${note.title.slice(0, 36)} · ${housing?results.map(r=>({matched:'符合条件',rejected:'已排除',pending:'待核实'}[r.status])).join(' / '):({ matched: '符合条件', rejected: '已排除', pending: '待核实' }[note.status])}`);
        } catch (error) {
          signal.throwIfAborted(); task.counts.failed++;
          this.event(task, `笔记 ${feed.id} 读取失败：${this.safeError(error, settings)}`, 'error');
          if (/验证|验证码|风控|captcha|未登录|登录过期|login required/iu.test(error.message)) throw new AppError('平台要求登录或验证，已停止任务；请在小红书正常完成验证后重试');
        }
        task.counts.processed++; await this.persist();
        if (!housing && task.counts.matched >= config.maxResults) { task.stopReason = '已达到目标结果数量；排序范围为已检查的候选'; break; }
        await this.delay(1000, undefined, { signal });
      }
      signal.throwIfAborted();
      task.status = task.counts.failed || task.counts.pending ? 'partial' : 'completed';
      task.stopReason ||= unique.size > config.maxCandidates ? '已达到候选检查上限，未继续读取剩余候选' : '已检查 MCP 本次返回的候选批次';
      task.phase = '任务结束'; this.event(task, task.stopReason);
    } catch (error) {
      task.status = signal.aborted ? 'cancelled' : 'failed'; task.phase = signal.aborted ? '任务已停止' : '任务失败';
      task.stopReason = this.safeError(signal.aborted ? signal.reason : error, settings); this.event(task, task.stopReason, signal.aborted ? 'info' : 'error');
    } finally {
      clearTimeout(timeout); await mcp?.close(); await housing?.close(); task.finishedAt = new Date().toISOString(); this.controllers.delete(task.id);
      if (housing) housing.rank(); else task.items = sortedResults(task.items, config.sortBy);
      try { await this.persist(); } catch { task.status = 'failed'; task.stopReason = '任务存储失败，请检查磁盘空间和 data 目录权限'; }
    }
  }
}
