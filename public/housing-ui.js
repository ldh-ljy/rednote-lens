export function mountHousingUi({ $, api }) {
  const section=document.createElement('section'); section.className='form-section housing-config';
  section.innerHTML=`<div id="housing-options"><div class="housing-rules"><strong>余杭区 · 整租 · 两室一厅 · 非隔断</strong><p id="housing-rule-summary">房龄超过 15 年且地铁步行超过 3000 米时排除。</p></div>
    <label for="maxRent">月租上限</label><div class="input-suffix"><input id="maxRent" type="number" min="0" max="1000000" placeholder="不限" aria-describedby="max-rent-hint"><span>元 / 月</span></div><small id="max-rent-hint">留空或填 0 表示不限</small>
    <details class="housing-advanced"><summary>房龄、地铁和评分设置</summary><div class="form-grid"><div><label for="oldAgeYears">房龄超过（年）</label><input id="oldAgeYears" type="number" min="1" max="100" value="15" required></div><div><label for="metroLimitMeters">并且地铁超过（米）</label><input id="metroLimitMeters" type="number" min="100" max="20000" value="3000" required></div><div><label for="mapBudget">最多核验小区数</label><input id="mapBudget" type="number" min="1" max="100" value="30" required></div></div>
    <details class="housing-weights"><summary>性价比权重与评分口径</summary><p>本次通过项内比较，权重合计须为 100%。缺失房龄以中性分计算并标明。</p><div class="form-grid"><div><label for="weight-unitRent">每平方米月租 %</label><input id="weight-unitRent" type="number" value="45" min="0" max="100"></div><div><label for="weight-rent">整套月租 %</label><input id="weight-rent" type="number" value="25" min="0" max="100"></div><div><label for="weight-metro">地铁步行距离 %</label><input id="weight-metro" type="number" value="20" min="0" max="100"></div><div><label for="weight-age">房龄 %</label><input id="weight-age" type="number" value="10" min="0" max="100"></div></div><p>先检查候选预算内全部笔记，再排序展示目标数量。未计入物业费、中介费、装修、采光等未核实因素，不代表市场估值。</p></details>
    <details id="housing-prompt-panel"><summary>查看实际使用的筛选提示词</summary><pre id="housing-prompt">展开后加载提示词。</pre></details></details></div>`;
  $('#housing-area-field').after(section);
  $('#advanced-search').append(section.querySelector('.housing-advanced'));
  const settings=document.createElement('section'); settings.className='settings-section';
  settings.innerHTML=`<h3><span class="service-mark amap-mark">高</span> 高德地图 MCP</h3><p class="hint">连接高德官方服务，核验当前区划与地铁步行路线。Key 的服务平台请选择“Web 服务”。</p><label for="amapKey">高德 MCP Key <span id="amap-key-state" class="tiny">尚未配置</span></label><input id="amapKey" name="amapKey" type="password" autocomplete="off" placeholder="填写“Web 服务”类型的 Key"><div class="settings-actions"><button type="button" class="button small" id="test-amap">验证高德 MCP</button><button type="button" class="text-button" id="clear-amap">清除高德 Key</button></div><div id="amap-feedback" class="connection-feedback" role="status"></div><a class="housing-doc-link" href="https://lbs.amap.com/api/mcp-server/create-project-and-key" target="_blank" rel="noreferrer">高德官方 Key 申请说明</a>`;
  $('#settings-form .privacy-note').before(settings);
  const service=document.createElement('div'); service.className='amap-service';
  service.innerHTML='<span class="service-mark amap-mark">高</span><span>高德 MCP</span><small id="amap-label">未配置 Key</small>';
  $('.connection-strip>.text-button').before(service);
  for(const id of ['oldAgeYears','metroLimitMeters']) $(`#${id}`).addEventListener('input',updateHousingRuleSummary);
  $('#housing-prompt-panel').addEventListener('toggle',async e=>{
    if(!e.target.open || e.target.dataset.loaded) return;
    try {const result=await api('/api/housing/prompt');$('#housing-prompt').textContent=result.prompt;e.target.dataset.loaded='true';}
    catch(e){$('#housing-prompt').textContent=e.message;}
  });
  setHousingMode(true);
}

function updateHousingRuleSummary() {
  const age = document.getElementById('oldAgeYears');
  const distance = document.getElementById('metroLimitMeters');
  document.getElementById('housing-rule-summary').textContent = age.validity.valid && distance.validity.valid
    ? `房龄超过 ${age.value} 年且地铁步行超过 ${distance.value} 米时排除。`
    : '请检查房龄和地铁步行距离设置。';
}

export function setHousingMode(enabled) {
  document.getElementById('housing-area-field').hidden = !enabled;
  document.getElementById('housingArea').disabled = !enabled;
  document.getElementById('note-keyword-field').hidden = enabled;
  document.getElementById('keywords').disabled = enabled;
  document.querySelector('#housing-options').hidden=!enabled;
  document.querySelector('.housing-config').hidden = !enabled;
  document.querySelector('.housing-advanced').hidden = !enabled;
  for (const input of document.querySelectorAll('#housing-options input, .housing-advanced input')) input.disabled = !enabled;
  const ai=document.querySelector('#aiEnabled');ai.disabled=enabled;
  const sort=document.querySelector('#sortBy');
  if(!sort.querySelector('[value="value"]')) {const option=document.createElement('option');option.value='value';option.textContent='房源性价比';sort.prepend(option);}
  sort.querySelector('[value="value"]').disabled=!enabled;sort.querySelector('[value="value"]').hidden=!enabled;
  sort.disabled=enabled;
  if(enabled){ai.checked=true;sort.value='value';document.querySelector('#ai-options').hidden=false;}
  else if(sort.value==='value')sort.value='relevance';
  for(const id of ['readComments','expandReplies']){
    const input=document.getElementById(id);input.disabled=enabled;if(enabled)input.checked=true;
  }
  document.querySelector('#comment-options').hidden=!document.querySelector('#readComments').checked;
  document.querySelector('.comments-section .toggle-heading p').textContent=enabled?'租房必读评论与回复，作者补充参与字段提取':'滚动读取评论，发现更具体的讨论';
  document.querySelector('.comments-section .tag').textContent=enabled?'房源必读':'可选';
  document.querySelector('.range-row').hidden=enabled;
  document.querySelector('#requirement').placeholder=enabled?'可补充小区名称或地址线索':'描述你想找的内容，例如：适合新手，写明公共交通和路线难度';
  document.querySelector('#keywords').placeholder = enabled ? '例如：余杭 整租 两室一厅，闲林 两房整租' : '例如：杭州徒步，周末露营';
  document.querySelector('#max-results-label').textContent = enabled ? '最多展示符合项' : '目标结果数量';
  const form = document.querySelector('#search-form');
  form.dataset.searchType = enabled ? 'housing' : 'notes';
  const guide=document.querySelector('.how-it-works');
  if(enabled)guide.innerHTML='<div><span class="small-spark">✧</span><strong>正文与评论共同补全房源</strong></div><div class="steps"><span>读取正文与回复</span><span>AI 逐套提取</span><span>小区独立测距</span><span>性价比排序</span></div><p>有小区名且未明确排除即可核验地图，无需等租金面积齐全；作者评论补充字段保留来源。高德覆盖不足时标记待核实。</p>';
  else guide.innerHTML='<div><span class="small-spark">✧</span><strong>你的检索助手，这样工作</strong></div><div class="steps"><span>关键词检索</span><span>指标过滤</span><span>AI 语义评估</span><span>精选结果</span></div><p>指标以采集时为准。搜索覆盖 MCP 返回批次，图片及视频内容暂不解析。</p>';
  form.dispatchEvent(new Event('searchtypechange'));
}

export function housingFormConfig() {
  const val=id=>Number(document.querySelector(`#${id}`).value);
  return {oldAgeYears:val('oldAgeYears'),metroLimitMeters:val('metroLimitMeters'),maxRent:val('maxRent'),mapBudget:val('mapBudget'),weights:Object.fromEntries(['unitRent','rent','metro','age'].map(k=>[k,val(`weight-${k}`)]))};
}
export function restoreHousing(config) {
  const enabled=!!config.housingEnabled;
  for(const [k,v] of Object.entries(config.housing ?? {})){
    const field=document.getElementById(k);if(field && field.tagName==='INPUT')field.value=v;
  }
  for(const [k,v] of Object.entries(config.housing?.weights ?? {})){const f=document.getElementById(`weight-${k}`);if(f)f.value=v;}
  setHousingMode(enabled);
  updateHousingRuleSummary();
}
export function housingWalkMeters(note) {
  const map = note.housing?.map;
  return map?.status === 'verified' && Number.isFinite(map.walkMeters) ? map.walkMeters : null;
}

export function pendingHousingQuestions(note) {
  return [...new Set(note.rules.unknowns.map(reason => {
    if (reason.startsWith('是否隔断缺少')) return '确认是否为隔断房';
    if (reason.startsWith('整套每月租金缺失')) return '询问整套月租';
    if (reason.startsWith('整租方式缺少')) return '确认是否整租';
    if (reason.startsWith('两室一厅缺少')) return '确认是否两室一厅';
    if (reason.includes('具体小区名') || reason.startsWith('同名小区')) return '确认具体小区或组团名称';
    return reason;
  }))];
}

export function sortHousingNotes(notes, sort, filter) {
  if (sort === 'value') {
    if (filter !== 'pending') return notes;
    const known = note => Number(Number.isFinite(note.housing?.rentMonthly)) + Number(housingWalkMeters(note) !== null);
    return [...notes].sort((a, b) => Number(!!b.housing) - Number(!!a.housing)
      || known(b) - known(a) || pendingHousingQuestions(a).length - pendingHousingQuestions(b).length);
  }
  const getValue = sort === 'rent' ? note => note.housing?.rentMonthly : housingWalkMeters;
  const sortable = note => {
    const value = getValue(note);
    return Number.isFinite(value) ? value : Infinity;
  };
  return [...notes].sort((a, b) => sortable(a) - sortable(b));
}

export function housingCard(note, escape) {
  const housing = note.housing;
  if (!housing) return '';
  const { map, valueScore, rentMonthly, areaSqm, ageYears, ranking } = housing;
  const walkMeters = housingWalkMeters(note);
  const mapState = walkMeters === null
    ? map?.reason || (housing.community ? '本次未核验小区位置' : '需确认小区名')
    : `${map.stationName} · 步行 ${walkMeters.toLocaleString('zh-CN')} 米`;
  const mapScope = '高德步行路线 · 小区地图点位到地铁站点位';
  const mapConfidence = walkMeters !== null && !map.nearestConfirmed ? ' · 已核验候选中最短' : '';
  const rankingLabel = Number.isFinite(valueScore)
    ? `性价比 ${valueScore} 分`
    : housing.rankingUnavailable || (note.status === 'matched' ? '暂无性价比评分' : '确认条件后参与性价比排序');
  const supplements = Object.values(housing.evidenceSources ?? {}).filter(source => source.commentId).length;

  return `<div class="housing-summary">
    <div class="housing-summary-top">
      <strong>${Number.isFinite(rentMonthly) ? `¥${escape(rentMonthly.toLocaleString('zh-CN'))}<small> / 月</small>` : '租金待核实'}</strong>
      <span${Number.isFinite(valueScore) ? '' : ' class="housing-ranking-unavailable"'}>${escape(rankingLabel)}</span>
    </div>
    <div class="housing-facts">
      <span>${escape(map?.reasonCode === 'community_unconfirmed' ? '小区待核实' : housing.community || '小区待核实')}</span>
      <span>${Number.isFinite(areaSqm) ? `${escape(areaSqm)}㎡` : '面积待核实'}</span>
      <span>${Number.isFinite(ageYears) ? `${escape(ageYears)} 年房龄` : '房龄未知'}</span>
      ${ranking ? `<span>${escape(ranking.unitRent)} 元/㎡·月</span>` : ''}
    </div>
    <p class="housing-map-state${walkMeters === null ? ' housing-map-pending' : ''}">${escape(mapState)}</p>
    ${walkMeters === null ? '' : `<small>${escape(mapScope + mapConfidence)}</small>`}
    ${supplements ? `<small>作者评论补充了 ${supplements} 个字段</small>` : ''}
  </div>`;
}
export function housingDetail(note,escape) {
  const h=note.housing;if(!h)return '';
  const map=h.map,labels={community:'小区',district:'帖子地区',rentalType:'出租方式',partition:'是否隔断',bedrooms:'卧室',livingRooms:'客厅',rentMonthly:'月租',areaSqm:'面积',buildYear:'竣工年份',buildingAgeYears:'原文房龄',ageYears:'房龄',offerType:'信息性质',availability:'出租状态'};
  const fields=Object.entries(h.evidence??{}).filter(([,e])=>e).map(([k,e])=>{const source=h.evidenceSources?.[k];return `<div class="housing-evidence"><strong>${escape(labels[k]||k)}：${escape(h[k]===false?'非隔断':h[k]===true?'隔断':h[k])}</strong><small>${escape(source?.label||'标题与正文')}${source?.commentId?` · 评论 ${escape(source.commentId)}`:''}</small>${source?.context?`<p class="hint">上文：${escape(source.context)}</p>`:''}<blockquote>${escape(e)}</blockquote></div>`;}).join('');
  const parts=h.ranking?Object.entries(h.ranking.components).map(([k,v])=>`<li>${escape({unitRent:'每平方米月租',rent:'整套月租',metro:'步行距离',age:'房龄'}[k])}：${Number(v).toFixed(1)} 分 × ${escape(h.ranking.weights[k])}%</li>`).join(''):'';
  return `<section class="detail-section"><h3>房源核验与性价比</h3>${housingCard(note,escape)}<p>${escape(h.reason)}</p><p>${escape((h.issues||[]).map(issue=>issue.replace(/^[a-zA-Z]+/u,field=>labels[field]||field)).join('；'))}</p>${map?`<p>地图来源：${escape(map.source||'尚未成功查询')}<br>区划：${escape(map.city||'未知')}${escape(map.district||'未知')}<br>${escape(map.originDescription||'')}<br>${escape(map.reason||'')}<br>查询时间：${escape(map.checkedAt||'未完成')}</p>${map.mapUrl?`<a class="button small" href="${escape(map.mapUrl)}" target="_blank" rel="noreferrer">在高德查看小区点位</a>`:''}`:''}${h.ranking?`<h3>评分拆解 · 本次 ${escape(h.ranking.sampleSize)} 个符合项</h3><ul class="ranking-breakdown">${parts}</ul><p>租金比较基准为本次样本中位数：整套 ${escape(h.ranking.medianRent)} 元/月，每平方米 ${Number(h.ranking.medianUnit).toFixed(2)} 元/月。${h.ranking.ageUnknownNeutral?'房龄缺失，使用中性 50 分。':''}${escape(h.ranking.basis)}</p>`:''}<details class="housing-evidence-list"><summary>查看每个字段的原文证据</summary>${fields}</details></section>`;
}
