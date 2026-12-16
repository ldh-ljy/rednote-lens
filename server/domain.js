export class AppError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const words = value => (Array.isArray(value) ? value : String(value ?? '').split(/[,，\n]/u)).map(x => String(x).trim()).filter(Boolean);
export function validateConfig(input = {}) {
  const number = (key, fallback, min, max) => {
    const value = input[key] === undefined || input[key] === '' ? fallback : Number(input[key]);
    if (!Number.isInteger(value) || value < min || value > max) throw new AppError(`${key} 必须是 ${min}–${max} 的整数`);
    return value;
  };
  const boolean = (key, fallback = false) => {
    if (input[key] === undefined) return fallback;
    if (typeof input[key] !== 'boolean') throw new AppError(`${key} 必须是布尔值`);
    return input[key];
  };
  const config = {
    keywords: words(input.keywords), mustInclude: words(input.mustInclude), exclude: words(input.exclude),
    commentKeywords: words(input.commentKeywords), requirement: String(input.requirement ?? '').trim(),
    minLikes: number('minLikes', 0, 0, 100000000), minCollects: number('minCollects', 0, 0, 100000000),
    days: number('days', 30, 0, 3650), minRelevance: number('minRelevance', 75, 0, 100),
    maxCandidates: number('maxCandidates', 10, 1, 200), maxResults: number('maxResults', 20, 1, 100),
    commentLimit: number('commentLimit', 50, 1, 300), replyLimit: number('replyLimit', 20, 1, 300),
    readComments: boolean('readComments'), expandReplies: boolean('expandReplies'), aiEnabled: boolean('aiEnabled', true),
    useCache: boolean('useCache', true),
    housingEnabled: boolean('housingEnabled'), housingArea: String(input.housingArea ?? '').trim(), housing: input.housing ?? {},
    mode: input.mode ?? 'live', noteType: input.noteType ?? 'all', sortBy: input.sortBy ?? 'relevance'
  };
  if (!config.keywords.length || config.keywords.length > 5 || config.keywords.some(x => x.length > 100)) throw new AppError('请输入 1–5 组关键词，每组不超过 100 字');
  if (config.mode !== 'live' || !['all', 'normal', 'video'].includes(config.noteType) || !['relevance', 'likes', 'newest', 'value'].includes(config.sortBy)) throw new AppError('模式、类型或排序无效');
  if (!config.readComments) config.expandReplies = false;
  if (config.requirement.length > 2000 || ['mustInclude', 'exclude', 'commentKeywords'].some(k => config[k].length > 20 || config[k].some(x => x.length > 100))) throw new AppError('筛选文本过长');
  if (config.commentKeywords.length && !config.readComments) throw new AppError('筛选评论关键词时，请开启评论读取');
  return config;
}

// 缩略互动数可能经过平台四舍五入。范围表示其可能值，不能直接当精确值。
export function parseMetric(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return { value: null, raw: '', approximate: false };
  const text = String(raw).trim().replaceAll(',', '');
  const match = text.match(/^(\d+(?:\.\d+)?)(万|千|亿|[kKwW])?(\+)?$/u);
  if (!match) return { value: null, raw: String(raw), approximate: false };
  const factor = ({ 万: 10000, 千: 1000, 亿: 100000000, k: 1000, w: 10000 })[(match[2] ?? '').toLowerCase()] ?? 1;
  const value = Number(match[1]) * factor;
  const approximate = !!match[2] || !!match[3];
  const precision = 10 ** -(match[1].split('.')[1]?.length ?? 0) * factor;
  return { value, raw: String(raw), approximate, lower: match[3] ? value : Math.max(0, value - (approximate ? precision / 2 : 0)), upper: match[3] ? null : value + (approximate ? precision / 2 : 0) };
}

function timestamp(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === 0) return null;
  const number = Number(raw);
  const value = Number.isFinite(number) ? (number < 1e12 ? number * 1000 : number) : Date.parse(raw);
  return Number.isFinite(value) && value > 0 && !Number.isNaN(new Date(value).getTime()) ? new Date(value).toISOString() : null;
}

export function normalizeNote(feed, detail, keyword, now = new Date().toISOString()) {
  const data = detail?.data ?? detail;
  const note = data?.note ?? feed.noteCard ?? feed.note_card ?? {};
  const metrics = note.interactInfo ?? note.interact_info ?? {};
  const user = note.user ?? {};
  const authorId=String(user.userId ?? user.user_id ?? '');
  const id = String(note.noteId ?? note.note_id ?? feed.id ?? '');
  const rawComments = data?.comments?.list ?? [];
  const seen = new Set();
  const flatten = (items, parentId = null) => items.flatMap((c, i) => {
    const content = String(c.content ?? '');
    const commentId = String(c.id ?? `${parentId ?? 'root'}:${i}:${content}`);
    if (seen.has(commentId)) return [];
    seen.add(commentId);
    const commenter=c.userInfo ?? c.user_info ?? {}, commenterId=String(commenter.userId ?? commenter.user_id ?? '');
    const isAuthor=!!authorId && !!commenterId && authorId===commenterId;
    return [{ id: commentId, parentId, content, isAuthor, author: String(commenter.nickname ?? commenter.nickName ?? '匿名用户'), likes: parseMetric(c.likeCount ?? c.like_count), publishedAt: timestamp(c.createTime ?? c.create_time) }, ...flatten(c.subComments ?? c.sub_comments ?? [], commentId)];
  });
  const token = feed.xsecToken ?? feed.xsec_token ?? note.xsecToken ?? '';
  const url = new URL(`https://www.xiaohongshu.com/explore/${encodeURIComponent(id)}`);
  if (token) { url.searchParams.set('xsec_token', token); url.searchParams.set('xsec_source', 'pc_search'); }
  return {
    id, title: String(note.title ?? note.displayTitle ?? note.display_title ?? '无标题笔记'),
    content: String(note.desc ?? ''), type: note.type ?? null, author: String(user.nickname ?? user.nickName ?? '未知作者'),
    likes: parseMetric(metrics.likedCount ?? metrics.liked_count), collects: parseMetric(metrics.collectedCount ?? metrics.collected_count),
    commentCount: parseMetric(metrics.commentCount ?? metrics.comment_count), publishedAt: timestamp(note.time),
    comments: flatten(rawComments), rootCommentsRead: rawComments.length,
    commentsHasMore: data?.comments?.hasMore ?? data?.comments?.has_more ?? null,
    url: url.toString(), keyword, collectedAt: now, detailLoaded: !!data?.note,
    coverage: '仅标题与正文；未解析图片、视频和音频', source: 'xiaohongshu-mcp'
  };
}

export function preScreenFeed(feed, config) {
  const card = feed?.noteCard ?? feed?.note_card ?? {};
  const title = String(card.displayTitle ?? card.display_title ?? card.title ?? '').trim();
  const lower = title.toLowerCase();
  const type = card.type ?? feed?.type ?? null;
  const metrics = card.interactInfo ?? card.interact_info ?? {};
  const likes = parseMetric(metrics.likedCount ?? metrics.liked_count);
  const collects = parseMetric(metrics.collectedCount ?? metrics.collected_count);
  const failures = [];
  if (title) {
    for (const word of config.exclude ?? []) {
      if (lower.includes(word.toLowerCase())) failures.push(`列表标题命中排除词「${word}」`);
    }
  }
  if (config.noteType && config.noteType !== 'all' && type && type !== config.noteType) {
    failures.push('列表笔记类型不符');
  }
  for (const [metric, min, label] of [[likes, config.minLikes ?? 0, '点赞'], [collects, config.minCollects ?? 0, '收藏']]) {
    if (min > 0 && metric.value !== null && (metric.upper ?? Infinity) < min) {
      failures.push(`列表${label}不足 ${min}`);
    }
  }
  if (config.housingEnabled && title) {
    if (/(?:求租|求合租)/u.test(title) && !/(?:非求租|不是求租)/u.test(title)) {
      failures.push('列表标题为求租信息，未打开详情页');
    }
    if (/(?:已租|已出租|已转出|已定出|已下架)/u.test(title) && !/(?:未租|还没租|没租出)/u.test(title)) {
      failures.push('列表标题显示已出租或已失效，未打开详情页');
    }
    if (!/整租|整套/u.test(title) && /(?:合租|找室友|招室友|限女生|限男生|主卧出租|次卧出租|单间出租|出租单间|转租单间|单间转租|独立单间)/u.test(title) && !/(?:非合租|不合租|不是合租)/u.test(title)) {
      failures.push('列表标题为合租或单间，未打开详情页');
    }
    const hasTwoOne = /(?:两室一厅|2室1厅|二室一厅|两房一厅|2房1厅|二房一厅)/u.test(title);
    const hasTwoRoom = /(?:两室|2室|两房|2房|二室|二房)/u.test(title);
    if (!hasTwoOne && (/(?:两室两厅|2室2厅|二室二厅)/u.test(title) || (!hasTwoRoom && /(?:一室|1室|一房|1房|单身公寓|三室|3室|三房|3房|四室|4室|四房|4房|五室|5室)/u.test(title)))) {
      failures.push('列表标题显示非两室一厅户型，未打开详情页');
    }
    const targetDistrict = config.housing?.district ?? '余杭区';
    if (targetDistrict === '余杭区' && !/余杭|未来科技城|闲林|良渚|仓前|五常|中泰|瓶窑|仁和|径山/u.test(title)) {
      const otherDistrict = title.match(/(?:上城区|拱墅区|西湖区|滨江区|萧山区|临平区|钱塘区|富阳区|临安区)/u);
      if (otherDistrict) failures.push(`列表标题标注${otherDistrict[0]}（非余杭区），未打开详情页`);
    }
  }
  return { rejected: failures.length > 0, failures };
}

export function evaluateRules(note, config, startedAt) {
  const failures = [], unknowns = [], matched = [];
  const text = `${note.title}\n${note.content}`.toLowerCase();
  for (const word of config.mustInclude) if (!text.includes(word.toLowerCase())) failures.push(`未包含「${word}」`);
  for (const word of config.exclude) if (text.includes(word.toLowerCase())) failures.push(`命中排除词「${word}」`);
  for (const [field, min, label] of [['likes', config.minLikes, '点赞'], ['collects', config.minCollects, '收藏']]) {
    if (min <= 0) continue;
    const metric = note[field];
    if (metric.value === null) unknowns.push(`${label}数缺失`);
    else if ((metric.upper ?? Infinity) < min) failures.push(`${label}不足 ${min}`);
    else if (metric.lower < min) unknowns.push(`${label}为缩略值，无法确认达到 ${min}`);
    else matched.push(`${label}达到 ${min}`);
  }
  if (config.days) {
    if (!note.publishedAt) unknowns.push('发布时间缺失');
    else {
      const published = Date.parse(note.publishedAt), end = Date.parse(startedAt);
      if (published < end - config.days * 86400000 || published > end) failures.push(`不在任务启动前 ${config.days} 天内`);
      else matched.push(`最近 ${config.days} 天`);
    }
  }
  if (config.noteType !== 'all') {
    if (!note.type) unknowns.push('笔记类型缺失');
    else if (note.type !== config.noteType) failures.push('笔记类型不符');
  }
  const commentMatches = note.comments.filter(c => config.commentKeywords.some(word => c.content.toLowerCase().includes(word.toLowerCase())));
  if (config.commentKeywords.length) {
    if (!commentMatches.length) unknowns.push('已读取评论中未发现关键词，不能代表全部评论');
    else matched.push(`读取范围内 ${commentMatches.length} 条评论命中关键词`);
  }
  if (!note.detailLoaded) unknowns.push('详情尚未成功读取');
  return { status: failures.length ? 'rejected' : unknowns.length ? 'pending' : 'matched', failures, unknowns, matched, commentMatches };
}

export function sortedResults(items, sortBy) {
  return [...items].sort((a, b) => sortBy === 'likes' ? (b.likes.value ?? -1) - (a.likes.value ?? -1) : sortBy === 'newest' ? (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0) : (b.ai?.score ?? -1) - (a.ai?.score ?? -1));
}

export function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\s]*[=+@\-]/u.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
