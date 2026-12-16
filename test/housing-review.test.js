import { housingTestDependencies, housingTestSettings } from './fixtures/housing.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';
import {setTimeout} from 'node:timers/promises';
import {TaskManager} from '../server/tasks.js';
import {rankHousing, screenHousing, validateHousingConfig} from '../server/housing.js';

test('缺面积的合格房源仍可展示，且不参与单位租金基准', () => {
  const config = validateHousingConfig();
  const fields = {community: '示例小区', district: '余杭区', rentalType: 'entire', partition: false, bedrooms: 2, livingRooms: 1, rentMonthly: 2500, areaSqm: null, ageYears: 8, offerType: 'offering', map: {status: 'verified', city: '杭州市', district: '余杭区', walkMeters: 500}};
  const incomplete = {status: screenHousing(fields, config, {final: true}).status, housing: fields};
  const complete = {status: 'matched', housing: {...fields, rentMonthly: 3000, areaSqm: 80}};
  const ranked = rankHousing([incomplete, complete], config);
  assert.equal(incomplete.status, 'matched');
  assert.match(incomplete.housing.rankingUnavailable, /缺少面积/u);
  assert.equal(ranked[0], complete);
  assert.equal(complete.housing.ranking.medianRent, 3000);
});

test('人工确认有来源、影响筛选及排名、重启可读并可撤销', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rednote-review-test-'));
  t.after(async () => { if (resolve(dir).startsWith(resolve(tmpdir()) + sep)) await rm(dir, {recursive: true, force: true}); });
  const manager = new TaskManager(dir, housingTestDependencies());
  await manager.init();
  const task = manager.create({keywords: '余杭', housingEnabled: true}, housingTestSettings);
  for (let i = 0; i < 100 && manager.controllers.has(task.id); i++) await setTimeout(10);
  await manager.writeQueue;
  const item = task.items.find(note => note.status === 'pending');
  await assert.rejects(manager.review(task.id, item.id, {values: {ageYears: 10}, source: ''}, {}), /请注明信息来源/u);
  const updated = await manager.review(task.id, item.id, {values: {ageYears: 10}, source: '楼栋档案'}, {});
  const reviewed = updated.items.find(note => note.id === item.id);
  assert.equal(reviewed.status, 'matched');
  assert.equal(reviewed.housing.evidenceSources.ageYears.label, '用户确认');
  assert.equal(updated.counts.matched, task.counts.matched + 1);
  const reloaded = new TaskManager(dir);
  await reloaded.init();
  assert.equal(reloaded.get(task.id).items.find(note => note.id === item.id).manualReview.source, '楼栋档案');
  const reset = await reloaded.review(task.id, item.id, {values: {}, source: ''}, {});
  assert.equal(reset.items.find(note => note.id === item.id).status, 'pending');
  assert.equal(reset.counts.matched, task.counts.matched);
});
