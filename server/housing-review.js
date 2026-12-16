import { AppError, evaluateRules } from './domain.js';
import { rankHousing, screenHousing } from './housing.js';
import { openAmap, verifyHousingLocation } from './amap.js';

const numericFields = {
  rentMonthly: ['月租', 1, 1000000],
  areaSqm: ['面积', 1, 10000],
  bedrooms: ['卧室数量', 0, 30, true],
  livingRooms: ['客厅数量', 0, 20, true],
  ageYears: ['房龄', 0, 200, true]
};

function validateReview(input) {
  const review = input?.values;
  if (!review || typeof review !== 'object' || Array.isArray(review)) throw new AppError('请提交确认的房源字段');
  const values = {};
  for (const [field, value] of Object.entries(review)) {
    if (Object.hasOwn(numericFields, field)) {
      const [label, min, max, integer] = numericFields[field];
      if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
        throw new AppError(`${label}应为 ${min}–${max} 之间的${integer ? '整数' : '数值'}`);
      }
      values[field] = value;
    } else if (field === 'community' && typeof value === 'string' && value.trim() && value.trim().length <= 100) {
      values.community = value.trim();
    } else if (field === 'partition' && typeof value === 'boolean') {
      values.partition = value;
    } else if (field === 'rentalType' && ['entire', 'shared'].includes(value)) {
      values.rentalType = value;
    } else if (field === 'availability' && ['active', 'inactive'].includes(value)) {
      values.availability = value;
    } else {
      throw new AppError('有房源字段的格式无效');
    }
  }
  const source = input.source;
  if (typeof source !== 'string' || source.trim().length > 200) throw new AppError('确认来源最多 200 个字符');
  if (Object.keys(values).length && !source.trim()) throw new AppError('请注明信息来源，例如原帖图片或房东回复');
  return {values, source: source.trim()};
}

export function reevaluateHousing(item, task) {
  const housing = item.housing;
  const base = evaluateRules(item, task.config, task.startedAt);
  const rules = screenHousing(housing, task.config.housing, {final: !!housing.community && housing.map?.status !== 'not_queried'});
  const failures = [...base.failures, ...rules.failures];
  const unknowns = [...base.unknowns, ...rules.unknowns];
  if (housing.community && housing.map?.status === 'not_queried' && !failures.length) {
    unknowns.push(housing.map.reason || '尚未核验地铁步行距离');
  }
  const status = failures.length ? 'rejected' : unknowns.length ? 'pending' : 'matched';
  return {...item, status, rules: {...base, status, failures, unknowns, matched: [...base.matched, ...rules.matched]}};
}

export function refreshHousingResults(task) {
  for (const status of ['matched', 'pending', 'rejected']) {
    task.counts[status] = task.items.filter(n => n.status === status).length;
  }
  task.items = rankHousing(task.items, task.config.housing);
  task.recommendationIds = task.items.filter(n => n.status === 'matched').slice(0, task.config.maxResults).map(n => n.id);
  if (['completed', 'partial'].includes(task.status)) {
    task.status = task.counts.pending || task.counts.failed ? 'partial' : 'completed';
  }
}

export async function reviewHousing(item, task, input, settings, dependencies, safeError) {
  const {values, source} = validateReview(input);
  const original = item.originalHousing ?? item.housing;
  if (!Object.keys(values).length) {
    const {originalHousing, manualReview, ...rest} = item;
    return reevaluateHousing({...rest, housing: structuredClone(original)}, task);
  }

  const housing = {...structuredClone(original), ...values};
  housing.evidence ??= {};
  housing.evidenceSources ??= {};
  for (const field of Object.keys(values)) {
    housing.evidence[field] = source;
    housing.evidenceSources[field] = {sourceId: 'manual', label: '用户确认'};
  }
  if (Object.hasOwn(values, 'ageYears')) {
    housing.buildYear = null;
    housing.buildingAgeYears = null;
    for (const field of ['buildYear', 'buildingAgeYears']) {
      delete housing.evidence[field];
      delete housing.evidenceSources[field];
    }
  }

  if (housing.community && (values.community !== undefined || housing.map?.status === 'not_queried')) {
    const previous = item.housing;
    if (previous.community === housing.community && previous.map?.status === 'verified') {
      housing.map = previous.map;
    } else {
      let connection;
      try {
        const signal = AbortSignal.timeout(90000);
        connection = await (dependencies.openAmap ?? openAmap)(settings, signal);
        housing.map = await (dependencies.verifyHousingLocation ?? verifyHousingLocation)(housing, task.config.housing, connection, signal);
      } catch (error) {
        housing.map = {status: 'pending', reason: safeError(error, settings)};
      } finally {
        if (connection) await connection.close().catch(() => {});
      }
    }
  }

  const manualReview = {values, source, updatedAt: new Date().toISOString()};
  return reevaluateHousing({...item, originalHousing: original, manualReview, housing}, task);
}
