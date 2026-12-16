import test from 'node:test';
import assert from 'node:assert/strict';
import { pendingHousingQuestions, sortHousingNotes } from '../public/housing-ui.js';

test('待核实列表先展示有月租和路线的房源，再按待确认事项数量排列', () => {
  const note = (id, rent, distance, unknowns) => ({
    id, status: 'pending', rules: { unknowns },
    housing: { rentMonthly: rent, map: { status: 'verified', walkMeters: distance } }
  });
  const partition = '是否隔断缺少明确证据';
  const missingRent = '整套每月租金缺失或不明确';
  const both = note('both', 3000, 725, [partition, '整租方式缺少明确证据']);
  const fewerQuestions = note('fewer', 3300, 1800, [partition]);
  const walk = note('walk', null, 600, [missingRent]);
  const failure = { id: 'failure', status: 'pending', rules: { unknowns: ['DeepSeek 请求失败'] } };
  assert.deepEqual(sortHousingNotes([walk, both, failure, fewerQuestions], 'value', 'pending').map(n => n.id),
    ['fewer', 'both', 'walk', 'failure']);
  assert.deepEqual(pendingHousingQuestions(walk), ['询问整套月租']);
  assert.equal(fewerQuestions.status, 'pending');
});
