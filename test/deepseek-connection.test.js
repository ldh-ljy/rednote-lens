import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyDeepSeekModel } from '../server/deepseek.js';
import { createDeepSeekKeyReader, normalizeDeepSeekKey, saveDeepSeekSettings } from '../server/deepseek-key.js';

test('网页保存的模型和 Key 可跨重启复用，并保留高德配置', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rednote-settings-'));
  const path = join(dir, '.env');
  t.after(async () => { await unlink(path); await rmdir(dir); });
  await writeFile(path, 'AMAP_API_KEY=test-amap\r\nexport DEEPSEEK_API_KEY=old\r\n');
  const running = createDeepSeekKeyReader(path, {});
  saveDeepSeekSettings(path, { apiKey: 'test-key', model: 'test-model' });
  assert.equal(running(), 'test-key');
  assert.equal(createDeepSeekKeyReader(path, {})(), 'test-key');
  assert.match(await readFile(path, 'utf8'), /AMAP_API_KEY=test-amap\r\n/u);
  assert.match(await readFile(path, 'utf8'), /DEEPSEEK_MODEL="test-model"/u);
});

test('粘贴的新 Key 可去掉外围格式，Key 内部的不可见字符明确报错', () => {
  assert.equal(normalizeDeepSeekKey('\u200b Bearer "sk-test-value" \uFEFF'), 'sk-test-value');
  assert.throws(() => normalizeDeepSeekKey('sk-test-\u200bvalue'), /不可见字符/u);
});

test('连接验证实际调用所选模型，并区分认证和余额错误', async () => {
  const settings = { apiKey: 'test-key', model: 'selected-model' };
  await verifyDeepSeekModel(settings, undefined, async (url, request) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    const payload = JSON.parse(request.body);
    assert.equal(payload.model, 'selected-model');
    assert.equal(payload.response_format.type, 'json_object');
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }] }) };
  });
  for (const [status, message] of [[401, /认证失败.*401/u], [402, /余额不足.*402/u]]) {
    await assert.rejects(verifyDeepSeekModel(settings, undefined, async () => ({ ok: false, status })), message);
  }
});

test('同一任务的后续 DeepSeek 请求会读取网页保存或 .env 更新后的 Key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rednote-deepseek-'));
  const path = join(dir, '.env');
  t.after(async () => { await unlink(path).catch(() => {}); await rmdir(dir); });
  const settings = { apiKey: 'process-key', model: 'selected-model' };
  await writeFile(path, 'DEEPSEEK_API_KEY=file-key\n');
  const getDeepSeekKey = createDeepSeekKeyReader(path, settings);
  const runningTask = { ...settings, getDeepSeekKey };
  const keysUsed = [];
  const probe = () => verifyDeepSeekModel(runningTask, undefined, async (_url, req) => {
    keysUsed.push(req.headers.Authorization);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }] }) };
  });

  await probe();
  settings.apiKey = 'web-key';
  await writeFile(path, 'DEEPSEEK_API_KEY=file-key\nAMAP_API_KEY=updated\n');
  await probe();
  await writeFile(path, 'DEEPSEEK_API_KEY="replacement-key"\n');
  await probe();
  assert.deepEqual(keysUsed, ['Bearer file-key', 'Bearer web-key', 'Bearer replacement-key']);
  await writeFile(path, 'DEEPSEEK_API_KEY=\n');
  await assert.rejects(probe(), /DeepSeek API Key 未配置/u);
});
