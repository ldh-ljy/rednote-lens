import { mountHousingUi, setHousingMode, housingFormConfig, restoreHousing, housingCard, housingDetail, housingWalkMeters, sortHousingNotes, pendingHousingQuestions } from './housing-ui.js';
import { mountHousingActions } from './housing-actions.js';
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const escape = value => String(value ?? '').replace(/[&<>"']/gu, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const statusNames = { queued: '准备中', running: '运行中', cancelling: '正在停止', completed: '已完成', partial: '部分完成', failed: '失败', cancelled: '已停止', interrupted: '已中断' };
let state = { csrf: '', settings: {}, tasks: [], task: null, filter: null, view: 'search', polling: false };
const emptyMarkup = $('#results').innerHTML;
const active = task => task && ['queued', 'running', 'cancelling'].includes(task.status);
let toastTimer;
let housingResultSort = 'value';
const housingPreferencesKey = 'rednote.housing-search';
function savedHousingPreferences() {
  try {
    const config = JSON.parse(localStorage.getItem(housingPreferencesKey));
    return config?.housingEnabled === true ? config : null;
  } catch { return null; }
}
function startFeedback(message = '') {
  $('#search-start-message').textContent = message;
  $('#search-start-feedback').hidden = !message;
}
function toast(message) { $('#toast').textContent = message; $('#toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').hidden = true, 5000); }
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', 'X-Workspace-Token': state.csrf, ...options.headers }, ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || '请求失败'), { data });
  return data;
}
const date = value => value ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai' }) : '时间待核实';
const metric = m => m?.value === null || !m ? '—' : `${m.approximate ? '≈' : ''}${m.raw}`;
const deepSeekSources = { input: '本次输入', web: '网页已保存', file: '本机 .env', environment: '启动环境' };
function updateSearchSummary() {
  const housing = $('#search-form').dataset.searchType === 'housing';
  $('#switch-search-type').textContent = housing ? '普通笔记检索' : '返回余杭找房';
  $('#search-heading').textContent = housing ? '余杭找房' : '小红书笔记检索';
  $('#search-intro').textContent = housing
    ? '在小红书找两室一厅整租，查看房源信息和地铁步行距离。'
    : '按关键词和筛选条件查找笔记。';
  $('#start-button').textContent = housing ? '开始找房' : '开始检索';
  const limit = $('#maxCandidates');
  const days = $('#days').selectedOptions[0].textContent;
  $('#search-run-summary').textContent = limit.validity.valid
    ? `${days} · 最多检查 ${limit.value} 条笔记`
    : '请输入 1 到 200 条的检查上限';
}
function formConfig() {
  const form = new FormData($('#search-form'));
  const data = Object.fromEntries(form);
  for (const name of ['aiEnabled', 'readComments', 'expandReplies', 'useCache']) data[name] = $(`#${name}`).checked;
  data.housingEnabled = $('#search-form').dataset.searchType === 'housing';
  data.housing = housingFormConfig();
  if (data.housingEnabled) {
    const areas = [...new Set(data.housingArea.split(/[,，\n]/u).map(area => area.trim()).filter(Boolean))];
    const prefixes = areas.length ? areas : ['余杭'];
    data.keywords = prefixes.map(area => `${area} 整租 两室一厅`);
    data.aiEnabled = true; data.sortBy = 'value';
  }
  if (!data.readComments) { data.expandReplies = false; data.commentKeywords = ''; }
  return data;
}
function restoreConfig(config) {
  for (const [name, value] of Object.entries(config)) {
    if (name === 'keywords' && config.housingEnabled) continue;
    const input = $(`#search-form [name="${name}"]`);
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = value;
    else input.value = Array.isArray(value) ? value.join('，') : value;
  }
  if (config.useCache === undefined) $('#useCache').checked = true;
  if (config.housingEnabled) $('#housingArea').value = config.housingArea ?? '';
  $('#ai-options').hidden = !config.aiEnabled;
  $('#comment-options').hidden = !config.readComments;
  $('#relevance-output').innerHTML = `${Number(config.minRelevance)}<span>分</span>`;
  restoreHousing(config);
}
function syncSettings(settings) {
  state.settings = settings;
  startFeedback();
  $('#mcpUrl').value = settings.mcpUrl; $('#model').value = settings.model;
  const keySource = deepSeekSources[settings.apiKeySource];
  $('#key-state').textContent = settings.hasApiKey ? `已配置${keySource ? ` · ${keySource}` : ''} · 留空使用当前 Key` : '尚未配置';
  $('#ai-label').textContent = settings.hasApiKey ? '已配置 · 未验证' : '未配置 Key';
  $('#ai-dot').className = `status-dot ${settings.hasApiKey ? 'bad' : ''}`;
  $('#mcpToken').placeholder = settings.hasMcpToken ? '已配置，留空保留' : '服务未设令牌可留空';
  $('#amap-key-state').textContent=settings.hasAmapKey?'已配置；留空保留':'尚未配置';
  $('#amap-label').textContent=settings.hasAmapKey?'已配置 · 未验证':'未配置 Key';
}
function openSettings() { $('#settings-dialog').showModal(); }
async function saveSettings(showToast = true) {
  const form = Object.fromEntries(new FormData($('#settings-form')));
  const settings = await api('/api/settings', { method: 'PUT', body: form });
  syncSettings(settings); $('#apiKey').value = ''; $('#mcpToken').value = ''; $('#amapKey').value='';
  $('#mcp-label').textContent = '尚未检查'; $('#mcp-dot').className = 'status-dot';
  if (showToast) toast('连接设置已保存，后续请求立即使用');
}
function feedback(id, message, good) { $(id).textContent = message; $(id).className = `connection-feedback ${good === undefined ? '' : good ? 'good' : 'bad'}`; }
async function checkConnection(type) {
  const button = $(type==='amap'?'#test-amap':type === 'ai' ? '#test-ai' : type === 'qr' ? '#login-qr' : '#test-mcp');
  const target = type==='amap'?'#amap-feedback':type === 'ai' ? '#ai-feedback' : '#mcp-feedback';
  const enteredDeepSeekKey = type === 'ai' ? $('#apiKey').value : '';
  button.disabled = true; feedback(target, '正在连接，请稍候…');
  try {
    if (type !== 'ai') await saveSettings(false);
    const result = await api(`/api/connections/${type==='amap'?'amap':type === 'ai' ? 'deepseek' : type === 'qr' ? 'qrcode' : 'mcp'}`, {
      method: 'POST', body: type === 'ai' ? { apiKey: enteredDeepSeekKey, model: $('#model').value.trim() } : {}
    });
    if(type==='amap'){feedback(target,`${result.message}\n可用工具：${result.tools.join('、')}`,true);$('#amap-label').textContent='连接已验证';}
    else if (type === 'ai') {
      syncSettings(result.settings);
      if ($('#apiKey').value === enteredDeepSeekKey) $('#apiKey').value = '';
      $('#model-list').innerHTML = result.models.map(id => `<option value="${escape(id)}"></option>`).join('');
      feedback(target, `模型 ${result.model} 调用成功，Key 来源为${deepSeekSources[result.source] ?? '当前配置'}。可用模型：${result.models.join('、')}`, true);
      $('#ai-label').textContent = '连接正常'; $('#ai-dot').className = 'status-dot good';
    } else if (type === 'qr') {
      $('#qr-container').innerHTML = result.image ? `<img src="${escape(result.image)}" alt="小红书登录二维码"><p class="hint">扫码后点击「检查连接 / 登录」确认登录状态。</p>` : '';
      $('#qr-container').hidden = !result.image; feedback(target, result.message, undefined);
      $('#mcp-label').textContent = result.image ? '已连接 · 等待扫码' : '已连接 · 请检查登录';
      $('#mcp-dot').className = 'status-dot bad';
    } else {
      const text = result.login.text || JSON.stringify(result.login);
      const logged = text.includes('已登录') || result.login.is_logged_in === true || result.login.isLoggedIn === true;
      feedback(target, `MCP 已连接 · ${result.tools.length} 个允许使用的工具\n${text}`, logged);
      $('#mcp-label').textContent = logged ? '已连接 · 已登录' : '已连接 · 未登录'; $('#mcp-dot').className = `status-dot ${logged ? 'good' : 'bad'}`;
      if (logged) $('#qr-container').hidden = true;
    }
  } catch (e) {
    if (type === 'ai') {
      if (Array.isArray(e.data?.models)) $('#model-list').innerHTML = e.data.models.map(id => `<option value="${escape(id)}"></option>`).join('');
      $('#ai-label').textContent = '验证失败';
      $('#ai-dot').className = 'status-dot bad';
    }
    const source = type === 'ai' ? deepSeekSources[e.data?.source] : null;
    feedback(target, source ? `${e.message}。本次验证使用${source}的 Key，请确认它适用于 api.deepseek.com。` : e.message, false);
  }
  finally { button.disabled = false; }
}
function changeView(view) {
  state.view = view; $('#search-view').hidden = view !== 'search'; $('#history-view').hidden = view !== 'history';
  $$('nav [data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $('#breadcrumb-title').textContent = view === 'search' ? '智能检索' : '检索记录';
  if (view === 'history') renderHistory();
}
async function startTask(event, configOverride) {
  event?.preventDefault(); const button = $('#start-button'); if (button.disabled) return;
  startFeedback();
  if (!configOverride && !$('#search-form').reportValidity()) return;
  const config = configOverride ?? formConfig();
  if (config.housingEnabled && config.keywords.length > 5) { toast('最多填写 5 个片区'); return; }
  if (config.housingEnabled) {
    try { localStorage.setItem(housingPreferencesKey, JSON.stringify(config)); } catch {}
    if (!state.settings.hasAmapKey) { startFeedback('房源距离核验需要高德 MCP Key。'); return; }
  }
  button.disabled = true;
  try {
    state.task = await api('/api/tasks', { method: 'POST', body: config });
    state.filter = null; housingResultSort = 'value'; renderTask();
    if(window.innerWidth<=900)$('.results-panel').scrollIntoView({behavior:'smooth',block:'start'});
    await refreshHistory();
  } catch (e) {
    if (e.message.startsWith('DeepSeek')) {
      startFeedback(e.message);
      $('#ai-label').textContent = '启动验证失败';
      $('#ai-dot').className = 'status-dot bad';
    } else toast(e.message);
  } finally { button.disabled = state.tasks.some(active) || !!active(state.task); }
}
function expandedCandidateLimit(task) {
  const limit = Number(task.config.maxCandidates);
  return Math.min(200, task.counts.discovered, Math.max(20, limit + 10, limit * 2));
}

function housingEmptyState(task, filter) {
  const c = task.counts;
  if (active(task)) {
    const text = filter === 'matched' ? '符合条件的房源会在核对完成后陆续出现。' : '此分类的房源正在核对。';
    return `<div class="list-empty housing-empty"><strong>${escape(task.phase)}</strong><p>${text}</p></div>`;
  }
  if (filter !== 'matched') return '<div class="list-empty housing-empty">此分类暂无房源。</div>';
  const limit = expandedCandidateLimit(task);
  const canExpand = limit > task.config.maxCandidates && task.counts.processed >= task.counts.candidates;
  const hasPending = c.pending > 0;
  const instructions = canExpand
    ? '可以沿用本次条件重新搜索，并检查更多候选。'
    : hasPending ? '可以继续查看每套房源还缺哪些信息。' : '可以到检索配置调整关键词或条件，再搜一次。';
  return `<div class="list-empty housing-empty">
    <strong>${task.status === 'failed' ? '检索未能完成' : '本次暂无符合全部条件的房源'}</strong>
    <p>${instructions}</p>
    <div class="housing-empty-actions">
      ${hasPending ? `<button type="button" class="button primary small" data-result-filter="pending">查看 ${c.pending} 条待核实结果</button>` : ''}
      ${canExpand ? `<button type="button" class="button small" data-expand-candidates${state.tasks.some(active) ? ' disabled' : ''}>扩大范围至 ${limit} 条并重搜</button>` : ''}
      ${!hasPending && !canExpand ? '<button type="button" class="button small" data-edit-search>调整检索配置</button>' : ''}
    </div>
  </div>`;
}

function resultCard(note, task, index) {
  const { status, rules } = note;
  const reasons = status === 'matched' ? rules.matched.slice(0, 3) : status === 'pending' ? (task.config.housingEnabled ? pendingHousingQuestions(note) : rules.unknowns) : rules.failures;
  const isHousing = !!task.config.housingEnabled;
  const isHousingListing = !!note.housing;
  const canReview = isHousingListing && (status !== 'rejected' || note.manualReview) && !active(task);
  const canSave = isHousingListing && status !== 'rejected';
  const canFetchComments = !active(task) && note.detailLoaded && !note.commentsRead && status !== 'rejected' && !!note.url;
  const id = escape(note.id);
  const title = note.housing?.community && note.housing.map?.reasonCode !== 'community_unconfirmed'
    ? note.housing.community : note.title;
  const noteContext = title !== note.title ? `<p class="housing-source-title">原帖 ${escape(note.title)}</p>` : '';
  const actionLinks = isHousing ? `<div class="housing-card-actions">
    <button type="button" class="button small" data-note="${id}">查看详情</button>
    ${note.url ? `<a class="button small" href="${escape(note.url)}" target="_blank" rel="noreferrer">看小红书原帖</a>` : ''}
    ${canFetchComments ? `<button type="button" class="button small" data-fetch-comments="${id}">补读评论</button>` : ''}
    ${canReview ? `<button type="button" class="button small" data-review-note="${id}">${note.manualReview ? '编辑确认信息' : '补充已确认信息'}</button>` : ''}
    ${canSave ? `<button type="button" class="button small" data-save-note="${id}" aria-pressed="false">收藏</button>` : ''}
  </div>` : '';
  return `<article class="note-card${isHousing ? ' housing-result-card' : ''}">
    ${isHousing ? '' : `<div class="note-thumb tone-${index % 4}" aria-hidden="true"><small>TEXT PREVIEW</small><strong>${escape(note.keyword.slice(0, 8))}</strong><small>${note.type === 'video' ? 'VIDEO' : 'NOTE'}</small></div>`}
    <div class="note-body">
      <div class="note-topline"><button class="note-title" data-note="${id}">${escape(title)}</button>${note.manualReview ? '<span class="pill">用户确认</span>' : note.cachedFrom ? '<span class="pill">本地缓存</span>' : note.preScreened ? '<span class="pill">列表预筛</span>' : !isHousing && note.ai ? `<span class="score">${note.ai.score} 分</span>` : ''}</div>
      ${noteContext}
      <div class="note-author">${escape(note.author)} · ${date(note.publishedAt)}</div>
      ${housingCard(note, escape)}
      ${isHousing && reasons.length && status !== 'matched' ? `<p class="housing-reason-heading">${status === 'pending' ? '还需确认' : '排除原因'}</p>` : ''}
      ${!isHousing || !isHousingListing ? `<p class="note-desc">${escape(note.ai?.reason || note.content)}</p>` : ''}
      <div class="reason-chips">${reasons.map(reason => `<span class="${status}">${escape(reason)}</span>`).join('')}</div>
      <div class="note-metrics">
        ${isHousing ? '' : `<span>♡ ${escape(metric(note.likes))}</span><span>☆ ${escape(metric(note.collects))}</span><span>☏ ${escape(metric(note.commentCount))}</span>`}
        ${note.commentsRead || task.config.readComments ? `<span>已读 ${note.rootCommentsRead} 条一级评论${note.comments.length > note.rootCommentsRead ? ` · 含回复共 ${note.comments.length} 条` : ''}</span>` : ''}
        ${!isHousing && canFetchComments ? `<button class="text-button" data-fetch-comments="${id}">补读评论</button>` : ''}
        ${isHousing ? '' : `<button class="text-button" data-note="${id}">查看详情</button>`}
      </div>
      ${actionLinks}
    </div>
  </article>`;
}

function renderTask() {
  const task = state.task;
  $('#task-progress').hidden = !task; $('#results-toolbar').hidden = !task; $('#cancel-button').hidden = !active(task);
  $('#export-button').disabled = !task?.items.length;
  $('#start-button').disabled = state.tasks.some(active) || active(task);
  if (!task) { $('#results').innerHTML = emptyMarkup; $('#result-badge').textContent = '0'; return; }
  const c = task.counts;
  const searching = active(task) && !c.candidates;
  const percent = c.candidates ? Math.min(100, Math.round(c.processed / c.candidates * 100)) : searching ? 0 : 100;
  $('#result-badge').textContent = c.matched;
  $('#task-progress').innerHTML = `<div class="task-summary">
    <div class="task-title-row"><strong>${escape(active(task) ? task.phase : statusNames[task.status])}</strong><div><span class="pill">${escape(task.config.keywords.join(' / '))}</span></div></div>
    <div class="progress-track" role="progressbar" aria-label="候选检查进度"${searching ? '' : ` aria-valuenow="${percent}"`}><div class="progress-fill${searching ? ' indeterminate' : ''}"></div></div>
    <div class="task-stats">
      <div><strong>${c.discovered}</strong><span>去重候选</span></div>
      <div><strong>${c.processed}<small> / ${c.candidates}</small></strong><span>已检查</span></div>
      <div><strong>${c.pending}</strong><span>待核实</span></div>
      <div><strong>${c.matched}</strong><span>符合条件</span></div>
    </div>
    <p class="coverage">${escape(task.stopReason || task.coverage)}${(c.preScreened || c.cached) ? `<br>本次节省请求：列表预筛跳过 ${c.preScreened ?? 0} 条，复用本地缓存 ${c.cached ?? 0} 条。` : ''}${c.failed ? `<br>${c.failed} 条读取失败，可在任务日志中查看。` : ''}</p>
  </div>`;
  $('#task-progress .progress-fill').style.width = `${percent}%`;
  const isHousing = !!task.config.housingEnabled;
  const showPending = isHousing && state.filter === null && !c.matched && c.pending > 0;
  const filter = state.filter ?? (showPending ? 'pending' : 'matched');
  $$('[data-filter]').forEach(b => { b.classList.toggle('active', b.dataset.filter === filter); b.setAttribute('aria-selected', String(b.dataset.filter === filter)); b.querySelector('span').textContent = c[b.dataset.filter]; });
  let notes = task.items.filter(n => n.status === filter);
  if (isHousing && filter === 'matched' && housingResultSort === 'value') {
    const recommended = task.recommendationIds;
    if (Array.isArray(recommended) && recommended.length) notes = notes.filter(note => recommended.includes(note.id) || note.housing?.rankingUnavailable);
    else notes = notes.slice(0, task.config.maxResults);
  }
  if (isHousing) notes = sortHousingNotes(notes, housingResultSort, filter);
  const cards = notes.map((note, index) => resultCard(note, task, index)).join('');
  const priorOpen = $('#results .task-log')?.open;
  const sortFocused = document.activeElement?.id === 'housing-result-sort';
  const distanceCount = task.items.filter(note => housingWalkMeters(note) !== null).length;
  const caption = isHousing ? `<div class="housing-result-overview">
    <p>已检查 ${c.processed}/${c.discovered} 条候选 · ${distanceCount} 套已有地铁距离 · ${c.matched} 套符合条件</p>
    ${notes.length ? `<label for="housing-result-sort">排序 <select id="housing-result-sort"><option value="value">${filter === 'matched' ? '性价比优先' : filter === 'pending' ? '已知月租和距离优先' : '默认顺序'}</option><option value="rent">月租从低到高</option><option value="walk">步行距离从近到远</option></select></label>` : ''}
  </div>` : '';
  const canExpand = !active(task) && task.counts.processed >= task.counts.candidates && expandedCandidateLimit(task) > task.config.maxCandidates;
  const pendingIntro = isHousing && filter === 'pending' && !c.matched
    ? `<div class="housing-progress-preview"><p>${active(task) ? '可以先看已检查的待核实房源。' : '本次暂未找到符合全部条件的房源，可先跟进以下候选。'}</p>${canExpand ? `<button type="button" class="button small" data-expand-candidates${state.tasks.some(active) ? ' disabled' : ''}>扩大范围至 ${expandedCandidateLimit(task)} 条并重搜</button>` : ''}</div>` : '';
  const content = notes.length ? `<div class="result-list">${pendingIntro}${cards}</div>`
    : isHousing ? housingEmptyState(task, filter) : `<div class="list-empty">${active(task) ? '正在检索与评估，请稍候…' : filter === 'matched' ? '本次尚无符合全部条件的笔记。<br>可查看待核实项、任务日志，或调整筛选条件。' : '此分类暂无笔记。'}</div>`;
  $('#results').innerHTML = `${caption}${content}<details class="task-log" ${priorOpen ? 'open' : ''}><summary>任务日志 <span>${task.events.length} 条 · ${escape(statusNames[task.status])}</span></summary><ol>${task.events.map(e => `<li class="${e.level}"><time>${new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })}</time><span>${escape(e.message)}</span></li>`).join('')}</ol></details>`;
  const sortSelect = $('#housing-result-sort');
  if (sortSelect) { sortSelect.value = housingResultSort; if (sortFocused) sortSelect.focus({ preventScroll: true }); }
}
function renderHistory() {
  $('#history-count').textContent = state.tasks.length;
  const busy = state.tasks.some(active);
  $('#history-list').innerHTML = state.tasks.length ? state.tasks.map(task => {
    const id = escape(task.id);
    return `<article class="history-row">
      <div class="history-info"><strong>${escape(task.config.keywords.join(' / '))}</strong>
      <p>${date(task.createdAt)} · 已检查 ${task.counts.processed} 条 · 本轮上限 ${escape(task.config.maxCandidates)} 条 · 符合 ${task.counts.matched} 条</p></div>
      <div class="history-actions"><span class="pill">${escape(statusNames[task.status])}</span>
      <button class="button small" data-task="${id}">查看结果</button>
      <button class="button small" data-repeat-task="${id}" ${busy ? 'disabled' : ''}>用这组条件再搜</button>
      <button class="icon-button" data-delete="${id}" aria-label="删除该检索记录" ${active(task) ? 'disabled' : ''}>×</button></div>
    </article>`;
  }).join('') : '<div class="list-empty">开始检索后，结果会保存在这里。</div>';
}
async function refreshHistory() { state.tasks = await api('/api/tasks'); renderHistory(); $('#start-button').disabled = state.tasks.some(active); }
function showNote(id) {
  const n = state.task?.items.find(x => x.id === id); if (!n) return;
  const matches = new Set(n.rules.commentMatches.map(c => c.id));
  $('#detail-content').innerHTML = `<h3 class="detail-title">${escape(n.title)}</h3><p class="detail-meta"><span>${escape(n.author)}</span><span>${date(n.publishedAt)}（北京时间）</span><span>小红书笔记</span></p><div class="note-metrics"><span>♡ 点赞 ${escape(metric(n.likes))}</span><span>☆ 收藏 ${escape(metric(n.collects))}</span><span>☏ 评论 ${escape(metric(n.commentCount))}</span></div><section class="detail-section"><h3>正文</h3><p>${escape(n.content || '正文未获取')}</p><div class="hint">${escape(n.coverage)} · 采集于 ${date(n.collectedAt)}</div></section>${n.ai ? `<section class="detail-section"><h3>✧ ${escape(n.ai.model)} · 相关性 ${n.ai.score} 分</h3><p>${escape(n.ai.reason)}</p>${n.ai.evidence.map(e => `<blockquote>${escape(e)}</blockquote>`).join('')}</section>` : ''}${[...n.rules.unknowns, ...n.rules.failures].length ? `<section class="detail-section"><h3>筛选说明</h3><p>${escape([...n.rules.unknowns, ...n.rules.failures].join('\n'))}</p></section>` : ''}<section class="detail-section"><h3>评论读取 · ${n.rootCommentsRead} 条一级评论 / ${n.comments.length} 条含回复</h3><div class="hint">${n.commentsRead || state.task.config.readComments ? '仅代表本次实际读取的样本；目标数量不保证全部达到。浅色背景表示命中评论关键词。' : '本任务未自动读取评论；可在结果卡片按需点击「补读评论」。'}</div>${n.comments.map(c => `<div class="comment-item ${c.parentId ? 'reply' : ''} ${matches.has(c.id) ? 'hit' : ''}"><strong>${c.parentId ? '↳ ' : ''}${c.isAuthor?'作者 · ':''}${escape(c.author)} · ♡ ${escape(metric(c.likes))}</strong><p>${escape(c.content)}</p></div>`).join('')}</section>${n.url ? `<a class="button primary detail-link" href="${escape(n.url)}" target="_blank" rel="noreferrer">在小红书查看原文 ↗</a>` : '<p class="hint">原文链接不可用。</p>'}`;
  if(n.housing)$('#detail-content').insertAdjacentHTML('afterbegin',housingDetail(n,escape));
  $('#detail-dialog').showModal();
}
async function poll() {
  if (state.polling) return; state.polling = true;
  try {
    if (state.task && active(state.task)) { state.task = await api(`/api/tasks/${state.task.id}`); renderTask(); await refreshHistory(); }
    else if (state.tasks.some(active)) await refreshHistory();
  } catch (e) { if (state.task && active(state.task)) toast(`更新进度失败：${e.message}`); }
  finally { state.polling = false; }
}

document.addEventListener('click', async event => {
  const b = event.target.closest('button'); if (!b || b.disabled) return;
  try {
    if (b.dataset.action === 'settings') openSettings();
    if (b.dataset.close) $(`#${b.dataset.close}`).close();
    if (b.dataset.view) changeView(b.dataset.view);
    if (b.id === 'switch-search-type') setHousingMode($('#search-form').dataset.searchType !== 'housing');
    if (b.dataset.keyword) { $('#keywords').value = b.dataset.keyword; $('#keywords').focus(); }
    if (b.id === 'test-mcp') await checkConnection('mcp');
    if (b.id === 'test-ai') await checkConnection('ai');
    if (b.id === 'test-amap') await checkConnection('amap');
    if (b.id === 'clear-amap') {syncSettings(await api('/api/settings',{method:'PUT',body:{clearAmapKey:true}}));$('#amapKey').value='';feedback('#amap-feedback','高德 Key 已从服务内存清除');}
    if (b.id === 'login-qr') await checkConnection('qr');
    if (b.id === 'clear-key') { syncSettings(await api('/api/settings', { method: 'PUT', body: { clearApiKey: true } })); $('#apiKey').value = ''; feedback('#ai-feedback', 'Key 已从服务内存中清除'); }
    if (b.id === 'cancel-button') { state.task = await api(`/api/tasks/${state.task.id}/cancel`, { method: 'POST', body: {} }); renderTask(); }
    if (b.dataset.filter) { state.filter = b.dataset.filter; renderTask(); }
    if (b.dataset.resultFilter) {
      state.filter = b.dataset.resultFilter;
      renderTask();
      $(`[data-filter="${state.filter}"]`)?.focus();
    }
    if (b.hasAttribute('data-expand-candidates') && state.task && !active(state.task)) {
      const maxCandidates = expandedCandidateLimit(state.task);
      if (maxCandidates > state.task.config.maxCandidates) await startTask(undefined, { ...state.task.config, maxCandidates });
    }
    if (b.hasAttribute('data-edit-search')) $($('#search-form').dataset.searchType === 'housing' ? '#housingArea' : '#keywords').focus();
    if (b.dataset.note) showNote(b.dataset.note);
    if (b.dataset.fetchComments && state.task && !active(state.task)) {
      b.disabled = true;
      const originalText = b.textContent;
      b.textContent = '补读中…';
      try {
        state.task = await api(`/api/tasks/${state.task.id}/fetch-comments`, { method: 'POST', body: { itemId: b.dataset.fetchComments, expandReplies: false } });
        renderTask();
        await refreshHistory();
        toast('已按需补读该帖评论并重新筛选');
      } finally {
        if (b.isConnected) { b.disabled = false; b.textContent = originalText; }
      }
    }
    if (b.dataset.task) {
      state.task = await api(`/api/tasks/${b.dataset.task}`);
      state.filter = null;
      housingResultSort = 'value';
      changeView('search');
      renderTask();
      $('.results-panel').scrollIntoView({ block: 'start' });
    }
    if (b.dataset.repeatTask) {
      const previous = state.tasks.find(task => task.id === b.dataset.repeatTask);
      if (!previous || state.tasks.some(active)) return;
      restoreConfig(previous.config);
      changeView('search');
      await startTask(undefined, previous.config);
    }
    if (b.dataset.delete) { if (!confirm('删除这条本地检索记录及结果？')) return; await api(`/api/tasks/${b.dataset.delete}`, { method: 'DELETE', body: {} }); if (state.task?.id === b.dataset.delete) { state.task = null; renderTask(); } await refreshHistory(); }
    if (b.id === 'export-button') $('#export-options').hidden = !$('#export-options').hidden;
    if (b.dataset.export && state.task) { const type = b.dataset.export; const a = document.createElement('a'); a.href = `/api/tasks/${state.task.id}/export?format=${type === 'csv' ? 'csv' : 'json'}&scope=${type === 'all' ? 'all' : 'matched'}`; a.download = ''; a.click(); $('#export-options').hidden = true; }
  } catch (e) { toast(e.message); }
});
document.addEventListener('click', event => { if (!event.target.closest('.export-menu')) $('#export-options').hidden = true; });
$('#results').addEventListener('change', event => {
  if (event.target.id !== 'housing-result-sort') return;
  housingResultSort = event.target.value;
  renderTask();
});
$('#search-form').addEventListener('submit', startTask);
$('#search-form').addEventListener('searchtypechange', () => { startFeedback(); updateSearchSummary(); });
$('#maxCandidates').addEventListener('input', updateSearchSummary);
$('#days').addEventListener('change', updateSearchSummary);
$('#search-form').addEventListener('invalid', event => {
  for (let details = event.target.closest('details'); details; details = details.parentElement.closest('details')) {
    details.open = true;
  }
}, true);
$('#settings-form').addEventListener('submit', async event => { event.preventDefault(); try { await saveSettings(); $('#settings-dialog').close(); } catch (e) { toast(e.message); } });
$('#minRelevance').addEventListener('input', event => $('#relevance-output').innerHTML = `${Number(event.target.value)}<span>分</span>`);
$('#aiEnabled').addEventListener('change', event => $('#ai-options').hidden = !event.target.checked);
$('#readComments').addEventListener('change', event => $('#comment-options').hidden = !event.target.checked);
mountHousingUi({$,api});
const savedHousing = savedHousingPreferences();
if (savedHousing) restoreConfig(savedHousing);
mountHousingActions({api, escape, getTask: () => state.task, date, toast, isActive: active, onReview(task, note) {
  state.task = task;
  state.filter = note?.status ?? state.filter;
  renderTask();
  refreshHistory().catch(e => toast(e.message));
}});
try {
  const data = await api('/api/bootstrap'); state.csrf = data.csrf; state.tasks = data.tasks; syncSettings(data.settings); renderHistory();
  const task = state.tasks.find(active) ?? state.tasks.find(task => task.config.housingEnabled) ?? state.tasks[0];
  if (task) { state.task = await api(`/api/tasks/${task.id}`); renderTask(); }
} catch (e) { toast(`初始化失败：${e.message}`); }
setInterval(poll, 1600);
