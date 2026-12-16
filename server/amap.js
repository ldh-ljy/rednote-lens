import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from './domain.js';

export const AMAP_ENDPOINT = 'https://mcp.amap.com/mcp';
export const AMAP_TOOLS = ['maps_text_search', 'maps_search_detail', 'maps_regeocode', 'maps_around_search', 'maps_direction_walking'];
export function unpackAmap(result) {
  if (result.isError) {
    const diagnostic = (result.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    if (/\bUSERKEY_PLAT_NOMATCH\b/u.test(diagnostic)) throw new AppError('高德 Key 平台类型不匹配（USERKEY_PLAT_NOMATCH）：请在高德控制台添加“Web 服务”类型的 Key；“Web端”Key 无法用于此 MCP', 502);
    throw new AppError('高德 MCP 工具调用失败，请检查 Key 权限、额度及工具参数', 502);
  }
  let value = result.structuredContent;
  if (!value) {
    const text = (result.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    try { value = JSON.parse(text); } catch { throw new AppError('高德未返回可解析的结构化地图结果，已标记待核实', 502); }
  }
  if (value.status === '0' || value.status === 0 || value.success === false || value.error) throw new AppError('高德返回查询失败，请检查服务权限、额度或稍后重试', 502);
  return value.data ?? value;
}

export async function openAmap(settings, signal) {
  if (!settings.amapKey) throw new AppError('房源核验需要高德 MCP Key，请先在连接设置中填写');
  const endpoint = new URL(AMAP_ENDPOINT); endpoint.searchParams.set('key', settings.amapKey);
  const client = new Client({ name: 'rednote-housing', version: '0.2.0' });
  const abort = () => { void client.close().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint), { signal, timeout: 20000 });
    const definitions = new Map(); let cursor;
    do {
      const result = await client.listTools(cursor ? { cursor } : {}, { signal, timeout: 20000 });
      for (const tool of result.tools) definitions.set(tool.name, tool);
      cursor = result.nextCursor;
      if (definitions.size > 200) throw new Error('工具目录过大');
    } while (cursor);
    const missing = AMAP_TOOLS.filter(name => !definitions.has(name));
    if (missing.length) throw new AppError(`高德 MCP 缺少必要工具：${missing.join('、')}`, 502);
    for (const [name,keys] of Object.entries({maps_text_search:['keywords','city'],maps_search_detail:['id'],maps_regeocode:['location'],maps_around_search:['location','radius','keywords'],maps_direction_walking:['origin','destination']})) {
      if(keys.some(key=>!(key in (definitions.get(name).inputSchema.properties??{}))))throw new AppError(`高德 ${name} 参数定义与预期不兼容，未执行距离推断`,502);
    }
    let lastCallAt = 0;
    return {
      tools: AMAP_TOOLS,
      supports(name,key){return key in (definitions.get(name)?.inputSchema?.properties??{});},
      async call(name, input) {
        signal?.throwIfAborted();
        if (!AMAP_TOOLS.includes(name)) throw new AppError('不允许调用此高德工具', 403);
        // 参数按实际工具目录筛选，避免把上游未支持的类型/分页参数伪装成有效筛选。
        const schema = definitions.get(name).inputSchema;
        const args = Object.fromEntries(Object.entries(input).filter(([key]) => key in (schema.properties ?? {})));
        for (const key of schema.required ?? []) if (args[key] === undefined) throw new AppError(`高德 ${name} 缺少参数 ${key}`, 502);
        for (const [key, value] of Object.entries(args)) {
          const type = schema.properties[key]?.type;
          if (type === 'string' && typeof value === 'number') args[key] = String(value);
          else if (['number','integer'].includes(type) && typeof value === 'string' && /^\d+$/u.test(value)) args[key] = Number(value);
        }
        try {
          // 小区核验会连续读取多个站点详情，保守限制调用频率，避免瞬时请求堆积。
          const waitMs = Math.max(0, 1100 - (Date.now() - lastCallAt));
          if(waitMs) await delay(waitMs, undefined, { signal });
          signal?.throwIfAborted(); lastCallAt = Date.now();
          return unpackAmap(await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 45000 }));
        }
        catch (error) { if (signal?.aborted) throw signal.reason; if (error instanceof AppError) throw error; throw new AppError('高德地图查询未完成，已保留为待核实；请检查连接或额度', 502); }
      },
      async close() { signal?.removeEventListener('abort', abort); await client.close().catch(() => {}); }
    };
  } catch (error) {
    signal?.removeEventListener('abort', abort); await client.close().catch(() => {});
    if (signal?.aborted) throw signal.reason;
    if (error instanceof AppError) throw error;
    throw new AppError('高德 MCP 连接失败，请检查 Key、权限与网络；密钥不会显示在错误信息中', 502);
  }
}

export function coordinates(value) {
  if (typeof value !== 'string') return null;
  const [lng, lat, ...rest] = value.split(',').map(Number);
  return rest.length === 0 && Number.isFinite(lng) && Number.isFinite(lat) && Math.abs(lng) <= 180 && Math.abs(lat) <= 90 ? [lng,lat] : null;
}
export function airDistance(a, b) {
  const x = coordinates(a), y = coordinates(b); if (!x || !y) return Infinity;
  const rad = n => n * Math.PI/180;
  const hav = Math.sin(rad(y[1]-x[1])/2)**2 + Math.cos(rad(x[1]))*Math.cos(rad(y[1]))*Math.sin(rad(y[0]-x[0])/2)**2;
  return Math.round(6371000 * 2 * Math.asin(Math.sqrt(Math.min(1,hav))));
}
const canonical = name => String(name ?? '').replace(/[\s·]/gu,'').replace(/小区$/u,'');
const unwrapDetail = raw => raw.pois?.[0] ?? raw.poi ?? raw;
const positive = v => v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Number(v);
const localitySuffix = /(?:省|市|街道|镇|乡|片区|板块|商圈|开发区|地铁站|站口)$/u;
const residentialType = /^(?:住宅小区|居民小区|住宅公寓|公寓|商住两用|别墅|住宅楼|宿舍)$/u;
const coarseTypes = new Set(['商务住宅', '住宅区', '住宅']);
const residentialCode = '120302';

function hasResidentialType(detail, indexedPoi) {
  // 详情的细分类型比搜索筛选或上级分类更能说明实际点位的用途。
  for (const poi of [detail, indexedPoi]) {
    const parts = String(poi.type ?? '').split(/[;；,，]/u).map(part => part.trim()).filter(Boolean);
    const specific = parts.at(-1);
    if (specific && !coarseTypes.has(specific)) {
      return residentialType.test(specific) && !parts.some(part => /宾馆酒店|住宿服务|酒店宾馆|风景名胜/u.test(part));
    }
    const code = String(poi.typecode ?? poi.typeCode ?? '').trim();
    if (code) return code === residentialCode;
  }
  return false;
}

export function legacyCommunityLocationUnconfirmed(housing) {
  const map = housing?.map;
  if (!map || map.communityConfirmed !== undefined || !Number.isFinite(map.walkMeters)) return false;
  const name = String(map.community ?? housing.community ?? '').trim();
  const address = String(map.address ?? '').replace(/[\s,，]/gu, '');
  const region = [map.city, map.district, `${map.city ?? ''}${map.district ?? ''}`];
  return localitySuffix.test(name) || (!!address && region.includes(address));
}

function usableStation(p) {
  if(!/地铁站/u.test(`${p.type??''}${p.name??''}`) && String(p.typecode??'')!=='150500')return false;
  const unavailable=/在建|规划|未开通|暂停运营|停运/u;
  if(/公交/u.test(`${p.type??''}${p.name??''}`) || unavailable.test(`${p.type??''}${p.name??''}${p.business_status??''}`))return false;
  const lines=String(p.address??'').split(/[;；]/u);
  // 同一站可同时包含在建及已有线路，不能因为换乘线在建排除整站。
  return !lines.some(line=>unavailable.test(line)) || lines.some(line=>/号线|地铁.*线/u.test(line) && !unavailable.test(line));
}
function mapResultBase() { return { source: '高德官方 MCP', checkedAt: new Date().toISOString(), status: 'pending', reason: '', originDescription: '高德小区 POI 坐标，非房屋门口或小区出入口；仅步行路线', thresholdCoverageComplete: false, nearestConfirmed: false }; }

export async function verifyHousingLocation(housing, config, amap, signal) {
  const result = mapResultBase();
  const unconfirmed = reason => ({ ...result, reasonCode: 'community_unconfirmed', reason });
  const community = String(housing.community ?? '').trim();
  if (!canonical(community) || localitySuffix.test(community) || [config.city, config.district, housing.district].includes(community)) {
    return unconfirmed('需要补充具体小区名，确认后再查询地铁步行距离');
  }
  const search = await amap.call('maps_text_search', { keywords: community, city: config.city, citylimit: true, types: residentialCode });
  const pois = search.pois;
  if (!Array.isArray(pois)) return { ...result, reason: '高德未提供小区 POI 列表' };
  const exact = pois.filter(p => canonical(p.name) === canonical(community));
  if (exact.length !== 1 || !exact[0].id) return unconfirmed(exact.length > 1 ? '同名小区不唯一，需补充地址或期数' : '高德未找到同名小区，需确认具体小区名');
  const indexedPoi = exact[0];
  const detail = unwrapDetail(await amap.call('maps_search_detail', { id: indexedPoi.id }));
  const poi = { ...indexedPoi, ...detail };
  if (canonical(poi.name) !== canonical(community) || !hasResidentialType(detail, indexedPoi)) {
    return unconfirmed('高德点位尚无法确认为具体小区，需核对小区名');
  }
  if (!coordinates(poi.location)) return { ...result, reason: '高德小区坐标缺失或无效' };
  result.communityConfirmed = true;
  const reverse = await amap.call('maps_regeocode', { location: poi.location });
  const address = reverse.regeocode?.addressComponent ?? reverse.addressComponent ?? reverse;
  if (!address || typeof address.district !== 'string') return { ...result, reason: '高德未返回可核验的当前行政区划' };
  result.community = poi.name; result.poiId = poi.id; result.location = poi.location;
  result.address = typeof poi.address === 'string' ? poi.address : '';
  result.city = typeof address.city === 'string' ? address.city : ''; result.district = address.district;
  if (result.district !== config.district || !['杭州','杭州市'].includes(result.city)) return { ...result, status: 'verified', reason: '高德已确认该小区不在杭州市余杭区', walkMeters: null };
  const radius = Math.min(50000, Math.max(10000, config.metroLimitMeters * 2));
  const args={ location: poi.location, keywords: '地铁站', types: '150500', radius, sortrule: 'distance', offset: 25, page: 1 };
  const around = await amap.call('maps_around_search', args);
  if (!Array.isArray(around.pois)) return { ...result, reason: '高德未返回地铁站候选列表' };
  const total = positive(around.count ?? around.total);
  if(total!==null && total>around.pois.length && amap.supports?.('maps_around_search','page')){
    for(let page=2;page<=5 && around.pois.length<total;page++){
      signal?.throwIfAborted();
      const batch=await amap.call('maps_around_search',{...args,page});
      if(!Array.isArray(batch.pois)||!batch.pois.length)break;
      const ids=new Set(around.pois.map(p=>p.id));
      const fresh=batch.pois.filter(p=>p.id && !ids.has(p.id));
      if(!fresh.length)break;
      around.pois.push(...fresh);
      around.hasMore=batch.hasMore;around.has_more=batch.has_more;
    }
  }
  // 没有总数/完整性信号时，只能声称“已返回候选中最近”，不可据此排除“老且远”。
  const complete = total !== null && total === around.pois.length && new Set(around.pois.map(p=>p.id)).size===around.pois.length && around.pois.every(p=>p.id) && around.hasMore !== true && around.has_more !== true;
  const stations = [], seen = new Set(); let unresolved = false;
  for (const p of around.pois) {
    if (!usableStation(p)) continue;
    if (!p.id) {unresolved=true;continue;}
    if (seen.has(p.id)) continue; seen.add(p.id);
    const station = { ...p };
    if (!coordinates(station.location)) {
      if (stations.length >= 20) { unresolved = true; continue; }
      try {Object.assign(station, unwrapDetail(await amap.call('maps_search_detail', { id: station.id })));}
      catch {signal?.throwIfAborted();unresolved=true;continue;}
    }
    if(!usableStation(station))continue;
    if (!coordinates(station.location)) { unresolved = true; continue; }
    stations.push({ ...station, straightMeters: airDistance(poi.location, station.location) });
  }
  stations.sort((a,b) => a.straightMeters-b.straightMeters);
  let best = null, routeCalls = 0, routeFailed = unresolved, thresholdUnresolved = unresolved;
  const inspected = [];
  for (const station of stations) {
    signal?.throwIfAborted();
    if (best && station.straightMeters > best.walkMeters + 30) break;
    if (routeCalls >= 10) { routeFailed = true; if (station.straightMeters <= config.metroLimitMeters + 30) thresholdUnresolved = true; continue; }
    routeCalls++;
    try {
      const route = await amap.call('maps_direction_walking', { origin: poi.location, destination: station.location });
      const paths = route.route?.paths ?? route.paths;
      const available = Array.isArray(paths) ? paths.map(p => ({ walkMeters: positive(p.distance), durationSeconds: positive(p.duration) })).filter(p => p.walkMeters !== null && p.walkMeters + 100 >= station.straightMeters) : [];
      available.sort((a,b) => a.walkMeters-b.walkMeters);
      if (!available.length) throw new Error('路线缺少距离');
      const candidate = { stationName: station.name, stationId: station.id, stationLocation: station.location, straightMeters: station.straightMeters, ...available[0] };
      inspected.push(candidate); if (!best || candidate.walkMeters < best.walkMeters) best = candidate;
    } catch (error) { signal?.throwIfAborted(); routeFailed = true; if (station.straightMeters <= config.metroLimitMeters + 30) thresholdUnresolved = true; }
  }
  if (!best) return { ...result, reason: stations.length ? '地铁步行路线未能核实' : '本次搜索未找到可核实地铁站；不推断为没有地铁', searchRadius: radius, candidatesReturned: around.pois.length };
  return { ...result, ...best, status: 'verified', stationCandidates: inspected, candidatesReturned: around.pois.length, searchRadius: radius,
    nearestConfirmed: complete && !routeFailed && best.walkMeters <= radius,
    thresholdCoverageComplete: complete && !thresholdUnresolved && radius >= config.metroLimitMeters,
    reason: '位置与步行路线已查询；站点运营状态及具体小区出口仍需现场核对',
    distanceLabel: complete && !routeFailed && best.walkMeters <= radius ? '本次检索半径内最近地铁步行距离' : '已核验候选中最短步行距离（不保证全局最近）',
    mapUrl: `https://uri.amap.com/marker?position=${encodeURIComponent(poi.location)}&name=${encodeURIComponent(poi.name)}&coordinate=gaode&callnative=0`
  };
}
