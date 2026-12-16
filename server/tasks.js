import { randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { AppError, validateConfig, normalizeNote, evaluateRules, preScreenFeed, sortedResults } from './domain.js';
import { openMcp, unpackTool } from './mcp.js';
import { assessNote } from './deepseek.js';
import { validateHousingConfig } from './housing.js';
import { HousingPipeline } from './housing-pipeline.js';
import { legacyCommunityLocationUnconfirmed } from './amap.js';
import { reevaluateHousing, refreshHousingResults, reviewHousing } from './housing-review.js';

const ACTIVE = new Set(['queued', 'running', 'cancelling']);
const RISK_CONTROL_PATTERN = /验证|验证码|风控|captcha|未登录|登录过期|login required|频率|频繁|限流|封禁|封号|异常|安全验证|403|429|blocked|risk/iu;
export class TaskManager {
  constructor(directory, deps = {}) {
    this.directory = directory; this.tasks = []; this.controllers = new Map(); this.writeQueue = Promise.resolve();
    this.openMcp = deps.openMcp ?? openMcp; this.assessNote = deps.assessNote ?? assessNote; this.delay = deps.delay ?? delay;
    this.random = deps.random ?? Math.random;
    this.cacheTtlMs = deps.cacheTtlMs ?? 48 * 3600 * 1000;
    this.paceRange = deps.paceRange ?? { keyword: [8000, 15000], detail: [8000, 15000] };
    this.maxConsecutiveMcpFailures = deps.maxConsecutiveMcpFailures ?? 2;
    this.housingDependencies = deps;
    this.reviewing = new Set();
  }
  async pace(kind, signal) {
    const [min, max] = this.paceRange[kind] ?? [8000, 15000];
    const ms = min + Math.floor(this.random() * Math.max(1, max - min + 1));
    await this.delay(ms, undefined, { signal });
  }
  findCachedNote(feed, keyword, config, startedAt, excludeTaskId) {
    if (config.useCache === false) return null;
    const nowMs = Date.parse(startedAt);
    if (!Number.isFinite(nowMs)) return null;
    for (const other of this.tasks) {
      if (other.id === excludeTaskId || !Array.isArray(other.items)) continue;
      for (const item of other.items) {
        if ((item.sourceNoteId ?? item.id) !== feed.id || item.detailLoaded !== true) continue;
        const collectedMs = Date.parse(item.collectedAt ?? '');
        if (!Number.isFinite(collectedMs) || nowMs - collectedMs > this.cacheTtlMs || nowMs - collectedMs < -60000) continue;
        const cachedReadComments = item.commentsRead ?? Boolean(other.config?.readComments || (item.rootCommentsRead ?? 0) > 0 || item.coverage?.includes('评论'));
        const cachedExpanded = item.repliesExpanded ?? Boolean(other.config?.readComments && other.config?.expandReplies);
        if (config.readComments && !cachedReadComments) continue;
        if (config.readComments && config.expandReplies && !cachedExpanded && !(item.commentsHasMore === false && (item.comments?.length ?? 0) === 0)) continue;
        const token = feed.xsecToken ?? feed.xsec_token ?? '';
        let url = item.url ?? '';
        if (token) {
          const parsed = new URL(`https://www.xiaohongshu.com/explore/${encodeURIComponent(feed.id)}`);
          parsed.searchParams.set('xsec_token', token);
          parsed.searchParams.set('xsec_source', 'pc_search');
          url = parsed.toString();
        }
        return {
          id: feed.id,
          title: item.title,
          content: item.content,
          type: item.type ?? null,
          author: item.author,
          likes: structuredClone(item.likes),
          collects: structuredClone(item.collects),
          commentCount: structuredClone(item.commentCount),
          publishedAt: item.publishedAt ?? null,
          comments: config.readComments ? structuredClone(item.comments ?? []) : [],
          rootCommentsRead: config.readComments ? (item.rootCommentsRead ?? 0) : 0,
          commentsHasMore: config.readComments ? (item.commentsHasMore ?? null) : null,
          commentsRead: Boolean(config.readComments),
          repliesExpanded: Boolean(config.readComments && config.expandReplies),
          url,
          keyword,
          collectedAt: item.collectedAt,
          cachedFrom: item.collectedAt,
          detailLoaded: true,
          coverage: config.housingEnabled
            ? (config.readComments ? '标题、正文及缓存的评论与回复（复用本地缓存）；未解析图片、视频和音频' : '仅标题与正文（复用本地缓存，未自动读取评论）；未解析图片、视频和音频')
            : (config.readComments ? '标题、正文及缓存的评论样本（复用本地缓存）；未解析图片、视频和音频' : '仅标题与正文（复用本地缓存）；未解析图片、视频和音频'),
          source: item.source ?? 'xiaohongshu-mcp'
        };
      }
    }
    return null;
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
    const task = { id: randomUUID(), config, createdAt: now, startedAt: now, updatedAt: now, status: 'queued', phase: '准备连接', counts: { discovered: 0, candidates: 0, processed: 0, matched: 0, rejected: 0, pending: 0, failed: 0, preScreened: 0, cached: 0 }, items: [], events: [], stopReason: '', coverage: config.housingEnabled?(config.readComments?'每组关键词读取 MCP 当前批次；已开启评论与回复读取，作者评论可补充同套房源。图片与视频尚未解析。':'每组关键词读取 MCP 当前批次；默认仅读取正文（已启用列表预筛与本地缓存），需要时可在结果卡片按需补读单帖评论。'):(config.readComments?'每组关键词仅获取 MCP 当前返回批次；评估标题、正文及评论样本。':'每组关键词仅获取 MCP 当前返回批次，不保证覆盖全部搜索结果；仅评估标题与正文。') };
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
  async fetchComments(id, itemId, settings, { expandReplies = false } = {}) {
    const task = this.get(id);
    if (this.controllers.has(id) || ACTIVE.has(task.status)) throw new AppError('任务结束后即可按需补读评论', 409);
    if (this.reviewing.has(id)) throw new AppError('正在更新该任务，请稍后再试', 409);
    const item = task.items.find(n => n.id === itemId);
    if (!item) throw new AppError('笔记未找到', 404);
    const feedId = item.sourceNoteId ?? item.id;
    let xsecToken = '';
    try { xsecToken = item.url ? new URL(item.url).searchParams.get('xsec_token') ?? '' : ''; } catch {}
    if (!xsecToken) throw new AppError('该笔记缺少访问令牌，无法补读评论');
    this.reviewing.add(id);
    let mcp, housing;
    try {
      const signal = AbortSignal.timeout(600000);
      mcp = await this.openMcp(settings, signal);
      const login = unpackTool(await mcp.call('check_login_status'));
      if (!String(login.text ?? '').includes('已登录') && login.is_logged_in !== true && login.isLoggedIn !== true) throw new AppError('小红书尚未登录，请到连接设置中扫码登录');
      const args = { feed_id: feedId, xsec_token: xsecToken, load_all_comments: true, limit: task.config.commentLimit ?? 50, click_more_replies: Boolean(expandReplies), reply_limit: task.config.replyLimit ?? 20, scroll_speed: 'slow' };
      const detail = unpackTool(await mcp.call('get_feed_detail', args, 600000));
      const note = normalizeNote({ id: feedId, xsecToken }, detail, item.keyword);
      if (!note.detailLoaded) throw new AppError('未能读取到有效帖子详情与评论（可能触发限流或登录异常）', 502);
      note.commentsRead = true;
      note.repliesExpanded = Boolean(expandReplies);
      note.coverage = task.config.housingEnabled
        ? '标题、正文及按需补读的评论与回复；未解析图片、视频和音频'
        : '标题、正文及按需补读的评论样本；未解析图片、视频和音频';
      const evalConfig = { ...task.config, readComments: true, expandReplies: Boolean(expandReplies) };
      const rules = evaluateRules(note, evalConfig, task.startedAt);
      note.rules = rules; note.status = rules.status;
      if (this.get(id) !== task) throw new AppError('任务已更新，请刷新后重试', 409);
      const updated = structuredClone(task);
      let replacement = [note];
      if (updated.config.housingEnabled) {
        housing = new HousingPipeline(updated, settings, signal, this.housingDependencies, this.event.bind(this), this.safeError.bind(this));
        replacement = rules.status !== 'rejected' ? await housing.process(note) : [note];
      } else if (rules.status === 'matched' && updated.config.aiEnabled) {
        try { note.ai = await this.assessNote(note, evalConfig, settings, signal); }
        catch (error) { note.status = 'pending'; note.rules.unknowns.push(this.safeError(error, settings)); }
        if (note.ai && note.ai.score < updated.config.minRelevance) { note.status = 'rejected'; note.rules.failures.push(`相关性 ${note.ai.score} 分，低于 ${updated.config.minRelevance}`); }
        note.rules.status = note.status;
      }
      for (const r of replacement) r.rules.status = r.status;
      const firstIndex = updated.items.findIndex(n => (n.sourceNoteId ?? n.id) === feedId);
      const rest = updated.items.filter(n => (n.sourceNoteId ?? n.id) !== feedId);
      rest.splice(firstIndex === -1 ? rest.length : firstIndex, 0, ...replacement);
      updated.items = rest;
      if (updated.config.housingEnabled) refreshHousingResults(updated);
      else {
        updated.counts.matched = updated.items.filter(n => n.status === 'matched').length;
        updated.counts.pending = updated.items.filter(n => n.status === 'pending').length;
        updated.counts.rejected = updated.items.filter(n => n.status === 'rejected').length;
      }
      this.event(updated, `已按需补读「${note.title.slice(0, 28)}」评论：一级 ${note.rootCommentsRead} 条，含回复共 ${note.comments.length} 条`);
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
    } catch (error) {
      if (RISK_CONTROL_PATTERN.test(String(error?.message ?? ''))) {
        throw new AppError('检测到平台风控、限流或登录异常，已停止补读评论；请人工检查小红书状态后再试', 502);
      }
      throw error;
    } finally {
      await mcp?.close();
      await housing?.close();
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
      for (let keywordIndex = 0; keywordIndex < config.keywords.length; keywordIndex++) {
        const keyword = config.keywords[keywordIndex];
        if (keywordIndex > 0) {
          task.phase = '节拍等待';
          this.event(task, '等待随机间隔后再发起下一组关键词搜索');
          await this.persist();
          await this.pace('keyword', signal);
        }
        signal.throwIfAborted(); task.phase = '搜索候选'; this.event(task, `搜索「${keyword}」`); await this.persist();
        let response;
        try {
          response = unpackTool(await mcp.call('search_feeds', { keyword, filters: { sort_by: config.sortBy === 'likes' ? '最多点赞' : '最新', note_type: { all: '不限', normal: '图文', video: '视频' }[config.noteType], publish_time: config.days === 1 ? '一天内' : config.days > 0 && config.days <= 7 ? '一周内' : '不限' } }));
        } catch (error) {
          signal.throwIfAborted();
          if (RISK_CONTROL_PATTERN.test(String(error?.message ?? ''))) {
            throw new AppError('搜索阶段检测到平台风控、限流或登录异常，已立即停止任务以保护账号，请人工检查后再试');
          }
          throw error;
        }
        const feeds = response.feeds ?? response.data?.feeds;
        if (!Array.isArray(feeds)) throw new AppError('MCP 搜索返回格式不兼容，未找到 feeds 列表', 502);
        for (const feed of feeds) if (feed.id && (!feed.modelType || feed.modelType === 'note') && !unique.has(feed.id)) unique.set(feed.id, { feed, keyword });
        this.event(task, `「${keyword}」返回 ${feeds.length} 条，累计去重后 ${unique.size} 条`);
      }
      task.counts.discovered = unique.size;
      const candidates = [...unique.values()].slice(0, config.maxCandidates);
      task.counts.candidates = candidates.length; await this.persist();
      let consecutiveMcpFailures = 0;
      for (const { feed, keyword } of candidates) {
        signal.throwIfAborted();
        const preScreen = preScreenFeed(feed, config);
        if (preScreen.rejected) {
          const skipped = normalizeNote(feed, {}, keyword, task.startedAt);
          skipped.detailLoaded = false;
          skipped.preScreened = true;
          skipped.commentsRead = false;
          skipped.repliesExpanded = false;
          skipped.coverage = '列表标题前置过滤，未打开详情页';
          skipped.status = 'rejected';
          skipped.rules = { status: 'rejected', failures: preScreen.failures, unknowns: [], matched: [], commentMatches: [] };
          task.items.push(skipped);
          task.counts.rejected++;
          task.counts.preScreened++;
          task.counts.processed++;
          this.event(task, `列表预筛跳过「${skipped.title.slice(0, 32)}」：${preScreen.failures.join('；')}`);
          await this.persist();
          continue;
        }
        const cachedNote = this.findCachedNote(feed, keyword, config, task.startedAt, task.id);
        let note = cachedNote;
        let fetchedFromMcp = false;
        if (cachedNote) {
          task.counts.cached++;
          this.event(task, `复用本地缓存「${cachedNote.title.slice(0, 32)}」，跳过小红书详情请求`);
          await this.persist();
        } else {
          task.phase = config.readComments ? '读取正文与评论' : '读取帖子详情';
          fetchedFromMcp = true;
          try {
            this.event(task, `读取第 ${task.counts.processed + 1}/${candidates.length} 条笔记`); await this.persist();
            const args = { feed_id: feed.id, xsec_token: feed.xsecToken ?? feed.xsec_token, load_all_comments: config.readComments, ...(config.readComments ? { limit: config.commentLimit, click_more_replies: config.expandReplies, reply_limit: config.replyLimit, scroll_speed: 'slow' } : {}) };
            if (!args.xsec_token) throw new AppError('搜索结果缺少 xsec_token，无法读取详情');
            const detail = unpackTool(await mcp.call('get_feed_detail', args, config.readComments ? 600000 : 120000));
            note = normalizeNote(feed, detail, keyword);
            if (!note.detailLoaded) {
              task.counts.failed++;
              consecutiveMcpFailures++;
              this.event(task, `笔记 ${feed.id} 未返回有效详情（可能触发限流或登录异常）`, 'error');
              if (RISK_CONTROL_PATTERN.test(String(detail?.text ?? ''))) {
                throw new AppError('检测到平台风控、限流或登录异常，已立即停止任务以保护账号，请人工检查后再试');
              }
              if (consecutiveMcpFailures >= this.maxConsecutiveMcpFailures) {
                throw new AppError(`连续 ${consecutiveMcpFailures} 次读取小红书详情异常，已自动停止任务以保护账号；请检查登录状态或稍后再试`);
              }
            } else {
              consecutiveMcpFailures = 0;
            }
            note.commentsRead = Boolean(config.readComments);
            note.repliesExpanded = Boolean(config.readComments && config.expandReplies);
            if (!config.readComments) { note.comments = []; note.rootCommentsRead = 0; note.commentsHasMore = null; }
            if (config.housingEnabled) {
              note.coverage = config.readComments
                ? '标题、正文及本次读取的评论与回复；未解析图片、视频和音频'
                : '仅标题与正文（未自动读取评论）；未解析图片、视频和音频';
              if (config.readComments) {
                this.event(task, `已读 ${note.rootCommentsRead} 条一级评论，含回复共 ${note.comments.length} 条，其中作者补充 ${note.comments.filter(c => c.isAuthor).length} 条${note.commentsHasMore ? '；平台仍有未读取评论' : ''}`);
              }
            }
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof AppError && error.message.includes('已立即停止任务') || error instanceof AppError && error.message.includes('已自动停止任务')) throw error;
            task.counts.failed++;
            consecutiveMcpFailures++;
            this.event(task, `笔记 ${feed.id} 读取失败：${this.safeError(error, settings)}`, 'error');
            if (RISK_CONTROL_PATTERN.test(String(error?.message ?? ''))) {
              throw new AppError('检测到平台风控、限流或登录异常，已立即停止任务以保护账号，请人工检查后再试');
            }
            if (consecutiveMcpFailures >= this.maxConsecutiveMcpFailures) {
              throw new AppError(`连续 ${consecutiveMcpFailures} 次读取小红书详情失败，已自动停止任务以保护账号；请检查登录状态或稍后再试`);
            }
            note = null;
          }
        }
        if (note) {
          const rules = evaluateRules(note, config, task.startedAt);
          note.rules = rules; note.status = rules.status;
          if (!housing && rules.status === 'matched' && config.aiEnabled) {
            task.phase = 'AI 评估相关性';
            try { note.ai = await this.assessNote(note, config, settings, signal); }
            catch (error) { signal.throwIfAborted(); note.status = 'pending'; note.rules.unknowns.push(this.safeError(error, settings)); }
            if (note.ai && note.ai.score < config.minRelevance) { note.status = 'rejected'; note.rules.failures.push(`相关性 ${note.ai.score} 分，低于 ${config.minRelevance}`); }
          }
          const results = housing && rules.status !== 'rejected' ? await housing.process(note) : [note];
          for (const result of results) { result.rules.status = result.status; task.items.push(result); task.counts[result.status]++; }
          if (housing) housing.rank();
          this.event(task, `${note.title.slice(0, 36)} · ${housing ? results.map(r => ({ matched: '符合条件', rejected: '已排除', pending: '待核实' }[r.status])).join(' / ') : ({ matched: '符合条件', rejected: '已排除', pending: '待核实' }[note.status])}`);
        }
        task.counts.processed++; await this.persist();
        if (!housing && task.counts.matched >= config.maxResults) { task.stopReason = '已达到目标结果数量；排序范围为已检查的候选'; break; }
        if (fetchedFromMcp) await this.pace('detail', signal);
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
