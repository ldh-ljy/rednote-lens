import { readFile } from 'node:fs/promises';
import { AppError } from './domain.js';
import { housingSources } from './housing-sources.js';

export const HOUSING_PROMPT = await readFile(new URL('../prompts/housing-screening.md', import.meta.url), 'utf8');
const fields = ['community', 'district', 'rentalType', 'partition', 'bedrooms', 'livingRooms', 'rentMonthly', 'areaSqm', 'buildYear', 'buildingAgeYears', 'offerType', 'availability'];
const numericBounds = { bedrooms: [0, 30], livingRooms: [0, 20], rentMonthly: [1, 1000000], areaSqm: [1, 10000], buildYear: [1850, 2200], buildingAgeYears: [0, 200] };
function evidenceContexts(source,quote) {
  const body=source.body ?? source.text, contexts=[];
  for(let index=body.indexOf(quote);index>=0;index=body.indexOf(quote,index+Math.max(1,quote.length))){
    const before=body.slice(Math.max(0,index-12),index).split(/[，,。；;\n？！!?]/u).at(-1);
    const after=body.slice(index+quote.length,index+quote.length+12).split(/[，,。；;\n？！!?]/u)[0];
    contexts.push(before+quote+after);
  }
  return contexts;
}
function roomCountSupported(quote,value,units) {
  const digits={零:0,一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
  const toNumber=text=>{
    if(/^\d+$/u.test(text))return Number(text);
    if(text in digits)return digits[text];
    const parts=text.split('十');
    return parts.length===2?(parts[0]?digits[parts[0]]:1)*10+(parts[1]?digits[parts[1]]:0):NaN;
  };
  const pattern=new RegExp(`([零一二两三四五六七八九十\\d]+)\\s*(?:${units})`,'gu');
  return [...quote.matchAll(pattern)].some(m=>toNumber(m[1])===value);
}
export function validateHousingConfig(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new AppError('房源配置无效');
  const num = (key, fallback, min, max) => {
    const v = input[key] === undefined || input[key] === '' ? fallback : Number(input[key]);
    if (!Number.isInteger(v) || v < min || v > max) throw new AppError(`房源 ${key} 必须为 ${min}–${max} 的整数`);
    return v;
  };
  const weights = input.weights ?? { unitRent: 45, rent: 25, metro: 20, age: 10 };
  if (typeof weights !== 'object' || weights === null || ['unitRent','rent','metro','age'].some(k => !Number.isInteger(weights[k]) || weights[k] < 0 || weights[k] > 100) || Object.values(weights).reduce((a,b) => a + b, 0) !== 100 || Object.keys(weights).length !== 4) throw new AppError('性价比四项权重必须为非负整数且合计 100');
  return { city: '杭州市', district: '余杭区', oldAgeYears: num('oldAgeYears', 15, 1, 100), metroLimitMeters: num('metroLimitMeters', 3000, 100, 20000), maxRent: num('maxRent', 0, 0, 1000000), mapBudget: num('mapBudget', 30, 1, 100), weights: { ...weights } };
}

export function validateExtraction(raw, note, startedAt) {
  if (!raw || !Array.isArray(raw.listings) || raw.listings.length > 5 || typeof raw.truncated !== 'boolean') throw new AppError('房源提取格式不正确，未将其视为符合');
  const sources=new Map(housingSources(note).map(source=>[source.id,source]));
  const year = Number(new Intl.DateTimeFormat('en',{year:'numeric',timeZone:'Asia/Shanghai'}).format(new Date(startedAt)));
  return { truncated: raw.truncated, listings: raw.listings.map((item, index) => {
    if (!item || typeof item !== 'object') throw new AppError('房源提取条目无效');
    const values = {}, evidence = {}, evidenceSources={}, issues = [];
    for (const field of fields) {
      const data = item[field];
      let value = data?.value ?? null;
      const quote = typeof data?.evidence === 'string' ? data.evidence.trim() : '';
      const source=sources.get(data?.sourceId ?? 'post');
      if (value !== null && (!source || source.kind==='reader-comment' || quote.length < 1 || quote.length > 1000 || !source.text.includes(quote) || (source.kind==='author-comment' && !source.body.includes(quote)))) { issues.push(`${field} 缺少有效正文或作者评论证据`); value = null; }
      if (value !== null && field in numericBounds) {
        const [min, max] = numericBounds[field];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (['bedrooms','livingRooms','buildYear'].includes(field) && !Number.isInteger(value))) { value = null; issues.push(`${field} 数值无效`); }
      }
      if (value !== null && field === 'partition' && typeof value !== 'boolean') value = null;
      if (value !== null && ['community','district'].includes(field) && (typeof value !== 'string' || value.length > 100 || !value.trim())) value = null;
      const enums = { rentalType: ['entire','shared','unknown'], offerType: ['offering','seeking','unknown'], availability: ['active','inactive','unknown'] };
      if (value !== null && enums[field] && !enums[field].includes(value)) value = null;
      if (value === 'unknown') value = null;
      if (value !== null) {
        const digits=quote.replaceAll(',','');
        const contexts=evidenceContexts(source,quote);
        let consistent=true;
        if (['community','district'].includes(field)) consistent=quote.includes(value);
        if (field==='rentalType' && value==='entire') consistent=/整租|整套(?:出租|转租)/u.test(quote) && contexts.some(c=>!/(?:不是|并非|非|不属于)\s*(?:整租|整套(?:出租|转租))/u.test(c));
        if (field==='rentalType' && value==='shared') consistent=/合租|单间/u.test(quote) && contexts.some(c=>!/(?:不是|并非|非|不属于|拒绝|不要)\s*(?:合租|单间)/u.test(c));
        if (field==='partition' && value===false) consistent=(/非隔断|无隔断|不是隔断|不属于隔断|没有隔断|原始户型|原装户型|正规户型/u.test(quote) && contexts.some(c=>!/(?:不是|并非|不属于)\s*非隔断/u.test(c))) || (source.kind==='author-comment' && /隔断/u.test(source.context) && !/非隔断|无隔断|不是隔断|没有隔断|不隔断/u.test(source.context) && /^(?:没有|不是|不是的|无|不隔断)[。！!\s]*$/u.test(quote));
        if (field==='partition' && value===true) consistent=/隔断/u.test(quote) && contexts.some(c=>!/(?:非|无|不是|并非|不属于|没有|拒绝|不要)\s*隔断/u.test(c));
        if (field==='bedrooms') consistent=roomCountSupported(quote,value,'室|房|卧|居') && contexts.some(c=>!/(?:不是|并非|非|不属于)\s*[零一二两三四五六七八九十\d]+\s*(?:室|房|卧|居)/u.test(c));
        if (field==='livingRooms') consistent=roomCountSupported(quote,value,'厅') && contexts.some(c=>!/(?:不是|并非|非|不属于)\s*(?:[零一二两三四五六七八九十\d]+室)?[零一二两三四五六七八九十\d]+厅/u.test(c));
        if (['rentMonthly','areaSqm','buildYear','buildingAgeYears'].includes(field)) consistent=[...digits.matchAll(/(\d+(?:\.\d+)?)(万|千|[kKwW])?/gu)].some(m=>Number(m[1])*({万:10000,千:1000,k:1000,w:10000}[m[2]?.toLowerCase()]??1)===value);
        if (field==='buildYear') consistent=consistent && /竣工|建成|建于|交付/u.test(quote);
        if (!consistent) {issues.push(`${field} 的字段值与原文证据不能相互印证`);value=null;}
      }
      values[field] = value; evidence[field] = value === null ? '' : quote;
      if(value!==null)evidenceSources[field]={sourceId:source.id,label:source.label,commentId:source.commentId??null,parentId:source.parentId??null,context:source.context??''};
    }
    let ageYears = values.buildingAgeYears;
    if (values.buildYear !== null) {
      if (values.buildYear > year) { issues.push('建成年份晚于任务年份'); values.buildYear = null; }
      else {
        const fromYear = year - values.buildYear;
        if (ageYears !== null && Math.abs(fromYear - ageYears) > 1) { issues.push('建成年份与房龄冲突'); ageYears = null; values.buildYear = null; values.buildingAgeYears = null; }
        else ageYears = fromYear;
      }
    }
    return { ...values, ageYears, evidence, evidenceSources, issues, extractionIndex: index, reason: typeof item.reason === 'string' ? item.reason.slice(0, 1000) : '', map: null, valueScore: null };
  }) };
}

export function screenHousing(housing, config, { final = false } = {}) {
  const failures = [], unknowns = [], matched = [];
  if (housing.offerType === 'seeking') failures.push('这是求租信息，不是出租房源');
  else if (housing.offerType !== 'offering') unknowns.push('未确认是出租房源');
  if (housing.availability === 'inactive') failures.push('帖子明确已出租或已失效');
  if (housing.district && housing.district !== config.district && housing.map?.status!=='verified') failures.push(`帖子标注地区为${housing.district}，非余杭区`);
  if (housing.rentalType === 'shared') failures.push('非整租房源');
  else if (housing.rentalType !== 'entire') unknowns.push('整租方式缺少明确证据');
  if (housing.partition === true) failures.push('隔断房');
  else if (housing.partition !== false) unknowns.push('是否隔断缺少明确证据');
  if ((housing.bedrooms !== null && housing.bedrooms !== 2) || (housing.livingRooms !== null && housing.livingRooms !== 1)) failures.push('户型不是两室一厅');
  else if (housing.bedrooms === null || housing.livingRooms === null) unknowns.push('两室一厅缺少明确证据');
  if (!housing.community) unknowns.push('缺少具体小区名');
  if (housing.rentMonthly === null) unknowns.push('整套每月租金缺失或不明确');
  if (config.maxRent && housing.rentMonthly > config.maxRent) failures.push(`月租超出 ${config.maxRent} 元预算`);
  if (final) {
    const map = housing.map;
    if (!map || map.status !== 'verified') unknowns.push(map?.reason || '高德位置与地铁距离尚未核实');
    else {
      if (map.district !== config.district || !['杭州市','杭州'].includes(map.city)) failures.push(`高德核验地址为${map.city}${map.district}，不在杭州市余杭区`);
      else matched.push('高德核实：杭州市余杭区');
      if (!Number.isFinite(map.walkMeters)) unknowns.push('地铁步行距离未核实');
      else if (map.walkMeters <= config.metroLimitMeters) matched.push(`已核验地铁步行 ${map.walkMeters} 米，不触发老且远排除`);
      else if (housing.ageYears !== null && housing.ageYears <= config.oldAgeYears) matched.push(`房龄 ${housing.ageYears} 年，未超过 ${config.oldAgeYears} 年`);
      else if (housing.ageYears === null) unknowns.push('地铁超过距离阈值，但房龄未知，不能判定老且远');
      else if (map.thresholdCoverageComplete) failures.push(`房龄 ${housing.ageYears} 年 > ${config.oldAgeYears} 年，且最近地铁步行 ${map.walkMeters} 米 > ${config.metroLimitMeters} 米`);
      else unknowns.push('小区较老，但地铁检索覆盖不足，不能据候选站距离断言超过阈值');
    }
  }
  if (!failures.length && !unknowns.length) matched.push('已确认非隔断、整租、两室一厅');
  return { status: failures.length ? 'rejected' : unknowns.length ? 'pending' : 'matched', failures, unknowns, matched };
}

const clamp = n => Math.min(100, Math.max(0, n));
function median(values) { const list = [...values].sort((a,b) => a-b); const n = list.length; return n % 2 ? list[(n-1)/2] : (list[n/2-1]+list[n/2])/2; }
export function rankHousing(items, config) {
  const valid = [];
  for (const note of items) {
    const h = note.housing;
    if (!h) continue;
    delete h.ranking;
    delete h.rankingUnavailable;
    if (h.valueScore != null) h.valueScore = null;
    if (note.status !== 'matched') continue;
    if (!Number.isFinite(h.areaSqm) || h.areaSqm <= 0) {
      h.rankingUnavailable = '缺少面积，暂不能计算性价比';
    } else if (Number.isFinite(h.rentMonthly) && Number.isFinite(h.map?.walkMeters)) {
      valid.push(note);
    }
  }
  if (!valid.length) return items;
  const medianRent = median(valid.map(n => n.housing.rentMonthly));
  const medianUnit = median(valid.map(n => n.housing.rentMonthly / n.housing.areaSqm));
  for (const note of valid) {
    const h = note.housing, unit = h.rentMonthly / h.areaSqm;
    const components = { unitRent: clamp(50 * medianUnit / unit), rent: clamp(50 * medianRent / h.rentMonthly), metro: clamp(100 * (1 - h.map.walkMeters / (config.metroLimitMeters * 2))), age: h.ageYears === null ? 50 : clamp(100 * (1 - h.ageYears / (config.oldAgeYears * 2))) };
    h.valueScore = Math.round(Object.entries(config.weights).reduce((total,[k,w]) => total + components[k]*w/100, 0) * 10) / 10;
    h.ranking = { unitRent: Math.round(unit * 100) / 100, components, weights: config.weights, medianRent, medianUnit, sampleSize: valid.length, ageUnknownNeutral: h.ageYears === null, basis: '仅比较本次信息齐全且符合条件的房源。评分依据月租、单位租金、地铁距离和房龄。' };
  }
  return [...items].sort((a,b) => (b.housing?.valueScore ?? -1) - (a.housing?.valueScore ?? -1) || (a.housing?.rentMonthly ?? Infinity) - (b.housing?.rentMonthly ?? Infinity));
}
