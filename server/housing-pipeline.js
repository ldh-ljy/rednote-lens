import { extractHousing } from './deepseek.js';
import { openAmap, verifyHousingLocation } from './amap.js';
import { screenHousing, rankHousing } from './housing.js';

export class HousingPipeline {
  constructor(task, settings, signal, dependencies, event, safeError) {
    this.task=task; this.settings=settings; this.signal=signal; this.dependencies=dependencies; this.event=event; this.safeError=safeError;
    this.maps = new Map(); this.mapCalls=0; this.connectionPromise=null; this.amap=null;
  }
  async process(note) {
    const { config } = this.task;
    this.task.phase='AI 提取与筛选房源'; this.event(this.task,`解析房源：${note.title.slice(0,32)}`);
    let extraction;
    try {
      extraction = await (this.dependencies.extractHousing ?? extractHousing)(note,config,this.settings,this.signal,this.task.startedAt);
    } catch (error) { this.signal.throwIfAborted(); return [{ ...note,status:'pending',rules:{...note.rules,status:'pending',unknowns:[...note.rules.unknowns,this.safeError(error,this.settings)]} }]; }
    if (!extraction.listings.length) return [{ ...note,status:'rejected',rules:{...note.rules,status:'rejected',failures:[...note.rules.failures,'模型未提取到可独立核对的出租房源']} }];
    if (extraction.truncated) this.event(this.task,'该帖超过 5 套房源，只提取前 5 套，未声称完整覆盖','info');
    const items=[];
    for (const housing of extraction.listings) {
      this.signal.throwIfAborted();
      const item = { ...note, id:`${note.id}:housing-${housing.extractionIndex+1}`, sourceNoteId:note.id,housing:{...housing,model:extraction.model,extractionTruncated:extraction.truncated}, rules:{...note.rules,matched:[...note.rules.matched],unknowns:[...note.rules.unknowns],failures:[...note.rules.failures]} };
      const preliminary = screenHousing(item.housing,config.housing);
      // 地图仅依赖可定位的小区，不能被缺少租金/面积/非隔断声明挡住。
      if (preliminary.status!=='rejected' && item.housing.community) {
        this.task.phase='高德核验行政区与地铁步行距离';
        const cacheKey = item.housing.community.trim();
        if (this.maps.has(cacheKey)) item.housing.map=this.maps.get(cacheKey);
        else if (this.mapCalls >= config.housing.mapBudget) item.housing.map={status:'pending',reason:'已达到本任务地图核验小区数量预算'};
        else {
          this.mapCalls++; this.task.housingMapLookups=this.mapCalls;
          try {
            this.connectionPromise ??= (this.dependencies.openAmap ?? openAmap)(this.settings,this.signal);
            this.amap=await this.connectionPromise;
            const result=await (this.dependencies.verifyHousingLocation ?? verifyHousingLocation)(item.housing,config.housing,this.amap,this.signal);
            item.housing.map=result; this.maps.set(cacheKey,result);
          } catch (error) {
            this.signal.throwIfAborted(); item.housing.map={status:'pending',reason:this.safeError(error,this.settings)};
            // 临时网络错误不能缓存为这个小区的永久结论，失败的握手 Promise 也不能复用。
            this.connectionPromise=null;
            await this.amap?.close().catch(()=>{});this.amap=null;
          }
        }
      } else {
        item.housing.map={status:'not_queried',reason:preliminary.status==='rejected'?'已命中明确排除条件，未查询地图':'缺少具体小区名，暂无法定位'};
      }
      const rules=screenHousing(item.housing,config.housing,{final:preliminary.status!=='rejected' && !!item.housing.community});
      item.rules.failures.push(...rules.failures); item.rules.unknowns.push(...rules.unknowns); item.rules.matched.push(...rules.matched);
      item.status=item.rules.failures.length?'rejected':item.rules.unknowns.length?'pending':'matched';
      item.rules.status=item.status;
      items.push(item);
    }
    return items;
  }
  rank() {
    this.task.items=rankHousing(this.task.items,this.task.config.housing);
    this.task.recommendationIds=this.task.items.filter(n=>n.status==='matched').slice(0,this.task.config.maxResults).map(n=>n.id);
    this.task.housingRankingScope='先检查候选预算内全部笔记，再对通过项排序；非全平台最低价或市场估值';
  }
  async close() { await this.amap?.close(); }
}
