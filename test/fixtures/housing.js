import { validateExtraction } from '../../server/housing.js';

// 房源、地图距离和评分输入全部为测试数据，不对应真实出租信息。
export function fixtureDetail(feed, config, startedAt) {
  const i = feed.fixtureIndex;
  const community = ['示例青禾苑','示例梧桐里','示例旧时光苑','示例云杉公寓','示例合住里','示例双厅苑','示例湖畔苑','示例远山里'][i];
  const year = new Date(startedAt).getUTCFullYear();
  const rent = [3200,2600,2200,1800,1500,3000,2800,2400][i], area = [80,78,75,68,30,90,82,85][i];
  const age = [8,22,22,6,5,9,7,null][i];
  const district = i === 6 ? '上城区' : '余杭区';
  const desc = `测试出租房源。杭州市${district}，${community}。${i === 4 ? '合租' : '整租'}，${i === 5 ? '两室两厅' : '两室一厅'}，${i === 3 ? '隔断房' : '非隔断房'}。整套月租${rent}元，面积${area}平方米。${age === null ? '建成年份未提供。' : `${year-age}年竣工。`}目前可租。`;
  return { data: { note: { noteId: feed.id, title: `${community}｜${rent}元/月出租（测试）`, desc, time: Date.parse(startedAt) - 86400000, type:'normal', user:{nickname:'测试发布者'}, interactInfo:{likedCount:'12',collectedCount:'5',commentCount:'0'} }, comments:{list:[]} } };
}
export function fixtureExtraction(note, startedAt) {
  const content = note.content, index = Number(note.id.split('-').at(-1))-1;
  const field = (value, evidence) => ({ value, evidence });
  const community = content.match(/，(示例[^。]+)。/u)[1];
  const district = index === 6 ? '上城区' : '余杭区';
  const rent = Number(content.match(/整套月租(\d+)元/u)[1]), area = Number(content.match(/面积(\d+)平方米/u)[1]);
  const year = content.match(/(\d{4})年竣工/u);
  return { truncated: false, listings: [{ community:field(community,community),district:field(district,district), rentalType:field(index===4?'shared':'entire',index===4?'合租':'整租'), partition:field(index===3,index===3?'隔断房':'非隔断房'), bedrooms:field(2,index===5?'两室两厅':'两室一厅'), livingRooms:field(index===5?2:1,index===5?'两室两厅':'两室一厅'), rentMonthly:field(rent,`整套月租${rent}元`), areaSqm:field(area,`面积${area}平方米`), buildYear:field(year?Number(year[1]):null,year?year[0]:''), buildingAgeYears:field(null,''), offerType:field('offering','出租房源'), availability:field('active','目前可租'), reason:'测试提取' }] };
}
export function fixtureMap(housing) {
  const far = ['示例旧时光苑','示例远山里'].includes(housing.community);
  return { source:'测试地图',status:'verified',city:'杭州市',district:'余杭区',community:housing.community,walkMeters:far?3800:housing.community==='示例梧桐里'?800:600,durationSeconds:far?3000:600,stationName:'测试地铁站',thresholdCoverageComplete:true,nearestConfirmed:true,checkedAt:new Date().toISOString(),originDescription:'测试小区点位',distanceLabel:'测试步行距离',mapUrl:null };
}

export const housingTestSettings = { apiKey: 'test-deepseek', amapKey: 'test-amap' };

export function housingTestDependencies() {
  const feeds = Array.from({length: 8}, (_, fixtureIndex) => ({
    id: `fixture-${fixtureIndex + 1}`, xsecToken: 'fixture-token', fixtureIndex
  }));
  return {
    delay: async () => {},
    openMcp: async () => ({
      async close() {},
      async call(name, args) {
        if (name === 'check_login_status') return { structuredContent: {isLoggedIn: true} };
        if (name === 'search_feeds') return { structuredContent: {feeds} };
        return { structuredContent: fixtureDetail(feeds.find(feed => feed.id === args.feed_id), {}, new Date().toISOString()) };
      }
    }),
    extractHousing: async (note, _config, _settings, _signal, startedAt) =>
      validateExtraction(fixtureExtraction(note, startedAt), note, startedAt),
    openAmap: async () => ({async close() {}}),
    verifyHousingLocation: async housing => fixtureMap(housing)
  };
}
