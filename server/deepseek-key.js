import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
import { AppError } from './domain.js';

export function normalizeDeepSeekKey(value) {
  if (typeof value !== 'string' || value.length > 1000) throw new AppError('DeepSeek API Key 格式无效');
  const trimmed = value.replace(/^[\s\u200b\ufeff]+|[\s\u200b\ufeff]+$/gu, '').replace(/^Bearer\s+/iu, '');
  const key = trimmed.replace(/^(["'])(.*)\1$/u, '$2');
  if (key && !/^[\x21-\x7e]+$/u.test(key)) throw new AppError('DeepSeek API Key 含空格或不可见字符，请重新复制完整 Key');
  return key;
}

export function createDeepSeekKeyReader(path, settings) {
  function readKey() {
    try {
      return parseEnv(readFileSync(path, 'utf8')).DEEPSEEK_API_KEY?.trim();
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw new AppError('DeepSeek 配置文件无法读取，请检查本机 .env', 500);
    }
  }

  let previous = readKey();
  settings.apiKeySource = previous === undefined ? 'environment' : 'file';
  if (previous !== undefined) settings.apiKey = previous;
  return function currentKey() {
    const key = readKey();
    if (key !== previous) {
      settings.apiKey = key ?? '';
      settings.apiKeySource = 'file';
      previous = key;
    }
    return settings.apiKey;
  };
}

export function saveDeepSeekSettings(path, { apiKey, model }) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    let source = '';
    try { source = readFileSync(path, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const expected = parseEnv(source);
    for (const [name, value] of [['DEEPSEEK_API_KEY', apiKey], ['DEEPSEEK_MODEL', model]]) {
      if (value === undefined) continue;
      expected[name] = value;
      const quote = ['"', "'", '`'].find(mark => !value.includes(mark)) ?? '';
      const assignment = `${name}=${quote}${value}${quote}`;
      const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[^\\r\\n]*`, 'gmu');
      source = line.test(source)
        ? source.replace(line, () => assignment)
        : `${source}${source && !source.endsWith('\n') ? '\n' : ''}${assignment}\n`;
    }
    const actual = parseEnv(source);
    if (Object.keys(actual).length !== Object.keys(expected).length ||
        Object.entries(expected).some(([name, value]) => actual[name] !== value)) {
      throw new Error('Unexpected dotenv serialization');
    }
    writeFileSync(temporary, source, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    throw new AppError('DeepSeek 设置无法写入本机 .env，请检查文件权限和格式', 500);
  } finally {
    try { rmSync(temporary, { force: true }); } catch {}
  }
}
