const storageKey = 'rednote.saved-housing.v1';
const fields = [
  {key: 'community', label: '具体小区名', type: 'text'},
  {key: 'rentMonthly', label: '月租（元）', type: 'number', min: 1, max: 1000000, step: 'any'},
  {key: 'areaSqm', label: '面积（㎡）', type: 'number', min: 1, max: 10000, step: 'any'},
  {key: 'partition', label: '是否隔断', options: [['false', '非隔断'], ['true', '隔断']]},
  {key: 'rentalType', label: '出租方式', options: [['entire', '整租'], ['shared', '合租']]},
  {key: 'bedrooms', label: '卧室数量', type: 'number', min: 0, max: 30},
  {key: 'livingRooms', label: '客厅数量', type: 'number', min: 0, max: 20},
  {key: 'ageYears', label: '房龄（年）', type: 'number', min: 0, max: 200},
  {key: 'availability', label: '出租状态', options: [['active', '仍可租'], ['inactive', '已出租或失效']]}
];
const labels = {matched: '符合条件', pending: '待核实', rejected: '已排除'};
const keyFor = (task, note) => `${task.id}/${note.id}`;

function snapshot(task, note) {
  const h = note.housing;
  return {
    key: keyFor(task, note), taskId: task.id, itemId: note.id, title: note.title,
    community: h.map?.reasonCode === 'community_unconfirmed' ? null : h.community, rent: h.rentMonthly, area: h.areaSqm,
    walk: h.map?.walkMeters, station: h.map?.stationName, date: note.publishedAt,
    status: note.status, reason: note.rules.failures[0] ?? note.rules.unknowns[0] ?? h.rankingUnavailable ?? ''
  };
}

function loadSaved() {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    if (!Array.isArray(data)) return [];
    const rows = data.filter(row => row && typeof row.key === 'string' && !row.demo);
    if (rows.length !== data.length) {
      try { localStorage.setItem(storageKey, JSON.stringify(rows)); } catch {}
    }
    return rows.slice(0, 30);
  } catch { return []; }
}

export function mountHousingActions({api, escape, getTask, onReview, date, toast, isActive}) {
  let saved = loadSaved();
  let currentReview;
  const compareButton = document.createElement('button');
  compareButton.type = 'button';
  compareButton.className = 'button small';
  document.querySelector('.result-actions').prepend(compareButton);

  const reviewDialog = document.createElement('dialog');
  reviewDialog.className = 'housing-action-dialog';
  reviewDialog.setAttribute('aria-labelledby', 'housing-review-heading');
  reviewDialog.innerHTML = `<div class="dialog-heading"><h2 id="housing-review-heading">补充已确认信息</h2><button type="button" class="icon-button" data-close="housing-review" aria-label="关闭房源确认">×</button></div>
    <form class="housing-review-form"><p data-review-summary></p><div class="housing-review-grid"></div>
    <label for="housing-review-source">确认来源</label><input id="housing-review-source" name="source" maxlength="200" placeholder="如原帖第 2 张图、房东回复">
    <p class="hint">填写你已确认的字段。保存后会重新筛选，变更小区名称时会重新核验地铁距离。</p>
    <p class="housing-review-feedback" role="status"></p><div class="housing-dialog-actions">
    <button class="button primary" type="submit">保存并重新筛选</button><button class="button subtle" type="button" data-reset-review hidden>撤销用户确认</button></div></form>`;
  reviewDialog.id = 'housing-review';

  const compareDialog = document.createElement('dialog');
  compareDialog.id = 'housing-compare';
  compareDialog.className = 'housing-action-dialog housing-compare-dialog';
  compareDialog.setAttribute('aria-labelledby', 'housing-compare-heading');
  compareDialog.innerHTML = '<div class="dialog-heading"><h2 id="housing-compare-heading">收藏对比</h2><button type="button" class="icon-button" data-close="housing-compare" aria-label="关闭收藏对比">×</button></div><div class="housing-compare-content"></div>';
  document.body.append(reviewDialog, compareDialog);

  const form = reviewDialog.querySelector('form');
  const feedback = reviewDialog.querySelector('[role=status]');
  const submit = form.querySelector('[type=submit]');
  const reset = form.querySelector('[data-reset-review]');

  function persist(next) {
    localStorage.setItem(storageKey, JSON.stringify(next));
    saved = next;
  }

  function renderSavedButtons() {
    compareButton.textContent = `收藏对比（${saved.length}）`;
    const task = getTask();
    for (const button of document.querySelectorAll('[data-save-note]')) {
      const key = `${task?.id}/${button.dataset.saveNote}`;
      const isSaved = saved.some(row => row.key === key);
      const text = isSaved ? '已收藏' : '收藏';
      button.setAttribute('aria-pressed', String(isSaved));
      if (button.textContent !== text) button.textContent = text;
    }
  }

  function renderComparison() {
    const el = compareDialog.querySelector('.housing-compare-content');
    if (!saved.length) {
      el.innerHTML = '<p>在房源卡片上点击「收藏」，这里就会显示可比较的备选。</p>';
      return;
    }
    const value = (number, unit) => Number.isFinite(number) ? `${number} ${unit}` : '待确认';
    const rows = saved.map(row => `<tr><th scope="row">${escape(row.community || row.title)}<small>${escape(labels[row.status] ?? '')}</small></th>
      <td>${value(row.rent, '元/月')}</td><td>${value(row.area, '㎡')}</td><td>${value(row.walk, '米')}${row.station ? `<small>${escape(row.station)}</small>` : ''}</td>
      <td>${escape(date(row.date))}</td><td>${escape(row.reason || '—')}</td><td><button type="button" class="text-button" data-remove-saved="${escape(row.key)}">移除</button></td></tr>`).join('');
    el.innerHTML = `<div class="housing-compare-scroll" tabindex="0" aria-label="房源对比表"><table><thead><tr><th scope="col">房源</th><th scope="col">月租</th><th scope="col">面积</th><th scope="col">地铁步行</th><th scope="col">发帖时间</th><th scope="col">待确认事项</th><th scope="col">操作</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function openReview(task, note) {
    if (isActive(task)) { toast('任务结束后即可补充信息'); return; }
    currentReview = {taskId: task.id, itemId: note.id};
    const current = note.manualReview?.values ?? {};
    const original = note.originalHousing ?? note.housing;
    reviewDialog.querySelector('[data-review-summary]').textContent = `${note.housing.community || note.title}${note.rules.unknowns.length ? ` · ${note.rules.unknowns.join('、')}` : ''}`;
    reviewDialog.querySelector('.housing-review-grid').innerHTML = fields.map(field => {
      const id = `confirm-${field.key}`;
      const value = current[field.key] ?? '';
      const old = original[field.key];
      const originalLabel = field.options?.find(([key]) => key === String(old))?.[1] ?? old;
      const placeholder = old == null ? '未确认' : `原记录 ${originalLabel}`;
      const input = field.options
        ? `<select id="${id}" name="${field.key}"><option value="">${escape(placeholder)}</option>${field.options.map(([key, label]) => `<option value="${key}"${String(value) === key ? ' selected' : ''}>${label}</option>`).join('')}</select>`
        : `<input id="${id}" name="${field.key}" type="${field.type}" ${field.type === 'number' ? `min="${field.min}" max="${field.max}" step="${field.step ?? 1}"` : 'maxlength="100"'} placeholder="${escape(placeholder)}" value="${escape(value)}">`;
      return `<div><label for="${id}">${field.label}</label>${input}</div>`;
    }).join('');
    form.elements.source.value = note.manualReview?.source ?? '';
    reset.hidden = !note.manualReview;
    feedback.textContent = '';
    if (!reviewDialog.open) reviewDialog.showModal();
  }

  async function submitReview(clear = false) {
    if (!currentReview || submit.disabled) return;
    const data = new FormData(form), values = {};
    if (!clear) {
      for (const field of fields) {
        const entered = String(data.get(field.key) ?? '').trim();
        if (!entered) continue;
        values[field.key] = field.type === 'number' ? Number(entered) : field.key === 'partition' ? entered === 'true' : entered;
      }
      if (!Object.keys(values).length) { feedback.textContent = '请选择或填写至少一个已确认字段。'; return; }
    }
    submit.disabled = reset.disabled = true;
    feedback.textContent = '正在保存并重新核对房源…';
    try {
      const {taskId, itemId} = currentReview;
      const updated = await api(`/api/tasks/${taskId}/housing-review`, {method: 'PUT', body: {itemId, values, source: clear ? '' : data.get('source')}});
      const note = updated.items.find(item => item.id === itemId);
      if (note && saved.some(row => row.key === keyFor(updated, note))) {
        try { persist(saved.map(row => row.key === keyFor(updated, note) ? snapshot(updated, note) : row)); }
        catch { toast('房源已更新，收藏快照未能更新'); }
      }
      reviewDialog.close();
      document.querySelector('#detail-dialog')?.close();
      onReview(updated, note);
      renderSavedButtons();
      toast(clear ? '已撤销用户确认' : `已保存 · ${labels[note?.status] ?? '房源已更新'}`);
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      submit.disabled = reset.disabled = false;
    }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void submitReview(); });
  reset.addEventListener('click', () => void submitReview(true));
  reviewDialog.addEventListener('cancel', event => { if (submit.disabled) event.preventDefault(); });
  compareButton.addEventListener('click', () => { renderComparison(); compareDialog.showModal(); });
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-review-note], [data-save-note], [data-remove-saved]');
    if (!button) return;
    try {
      if (button.dataset.removeSaved) {
        persist(saved.filter(row => row.key !== button.dataset.removeSaved));
        renderComparison();
      } else {
        const task = getTask();
        const id = button.dataset.reviewNote ?? button.dataset.saveNote;
        const note = task?.items.find(item => item.id === id);
        if (!note?.housing) return;
        if (button.dataset.reviewNote) { openReview(task, note); return; }
        const key = keyFor(task, note);
        if (saved.some(row => row.key === key)) persist(saved.filter(row => row.key !== key));
        else if (saved.length >= 30) { toast('收藏已满 30 套，请先移除一套'); return; }
        else persist([snapshot(task, note), ...saved]);
      }
      renderSavedButtons();
    } catch { toast('浏览器未能保存收藏'); }
  });
  new MutationObserver(renderSavedButtons).observe(document.querySelector('#results'), {childList: true, subtree: true});
  renderSavedButtons();
}
