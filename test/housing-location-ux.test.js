import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyCommunityLocationUnconfirmed, verifyHousingLocation } from '../server/amap.js';
import { validateHousingConfig } from '../server/housing.js';

const config = validateHousingConfig();

function mapFixture(indexedPoi, detail) {
  const calls = [];
  return {
    calls,
    async call(name, args) {
      calls.push(name);
      if (name === 'maps_text_search') return { pois: [indexedPoi] };
      if (name === 'maps_search_detail') return { poi: detail };
      if (name === 'maps_regeocode') return { city: '杭州市', district: '余杭区' };
      if (name === 'maps_around_search') {
        assert.equal(args.location, detail.location);
        return { pois: [{ id: 'station', name: '全丰(地铁站)', location: '120.01,30' }], count: 1 };
      }
      if (name === 'maps_direction_walking') {
        assert.equal(args.origin, detail.location);
        return { paths: [{ distance: 1126, duration: 850 }] };
      }
      throw new Error(`不支持的工具 ${name}`);
    }
  };
}

test('仅有片区点位或无可核实类型时停在小区名待核实，跳过距离查询', async () => {
  const point = { id: 'region', name: '闲林', address: '余杭区', location: '120,30' };
  const examples = [
    mapFixture(point, point),
    mapFixture({ ...point, typecode: '120302' }, { ...point, type: '地名地址信息;普通地名;乡镇级地名' })
  ];
  for (const amap of examples) {
    const result = await verifyHousingLocation({ community: '闲林' }, config, amap);
    assert.equal(result.status, 'pending');
    assert.equal(result.reasonCode, 'community_unconfirmed');
    assert.equal(result.walkMeters, undefined);
    assert.equal(result.mapUrl, undefined);
    assert.deepEqual(amap.calls, ['maps_text_search', 'maps_search_detail']);
  }
});

test('高德住宅分类支持小区详情类型和索引住宅类型码，输出正式步行路线', async () => {
  const point = { id: 'building', name: '闲林山水', address: '云凤路与丰雅路交叉口西140米', location: '120,30' };
  const examples = [
    mapFixture(point, { ...point, type: '商务住宅;住宅区;住宅小区' }),
    mapFixture({ ...point, typecode: '120302' }, point)
  ];
  for (const amap of examples) {
    const result = await verifyHousingLocation({ community: '闲林山水' }, config, amap);
    assert.equal(result.status, 'verified');
    assert.equal(result.communityConfirmed, true);
    assert.equal(result.community, '闲林山水');
    assert.equal(result.walkMeters, 1126);
  }
});

test('历史片区距离可识别，带具体地址及新确认小区的距离可保留', () => {
  const map = { community: '闲林', address: '余杭区', city: '杭州市', district: '余杭区', walkMeters: 4548 };
  assert.equal(legacyCommunityLocationUnconfirmed({ community: '闲林', map }), true);
  assert.equal(legacyCommunityLocationUnconfirmed({ community: '闲林', map: { ...map, communityConfirmed: true } }), false);
  const residentialMap = { ...map, community: '闲林山水', address: '云凤路与丰雅路交叉口西140米', walkMeters: 1126 };
  assert.equal(legacyCommunityLocationUnconfirmed({ community: '闲林山水', map: residentialMap }), false);
});
