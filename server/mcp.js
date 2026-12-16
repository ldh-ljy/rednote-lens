import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AppError } from './domain.js';

const ALLOWED = new Set(['search_feeds', 'get_feed_detail', 'check_login_status', 'get_login_qrcode']);
export function validateMcpUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new AppError('MCP 地址无效'); }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) throw new AppError('首版仅支持本机 HTTP MCP 地址，例如 http://127.0.0.1:18060/mcp');
  return url.toString();
}

export function unpackTool(result) {
  const text = (result.content ?? []).filter(x => x.type === 'text').map(x => x.text).join('\n');
  if (result.isError) throw new AppError(`MCP 工具失败：${text.slice(0, 250)}`, 502);
  if (result.structuredContent) return result.structuredContent;
  try { return JSON.parse(text); } catch { return { text }; }
}

export async function openMcp(settings, signal) {
  signal?.throwIfAborted();
  const client = new Client({ name: 'rednote-lens', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(validateMcpUrl(settings.mcpUrl)), {
    requestInit: settings.mcpToken ? { headers: { Authorization: `Bearer ${settings.mcpToken}` } } : undefined
  });
  const abort = () => { void client.close().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await client.connect(transport, { signal, timeout: 15000 });
    const tools = await client.listTools({}, { signal, timeout: 15000 });
    const names = new Set(tools.tools.map(x => x.name));
    return {
      tools: [...names].filter(x => ALLOWED.has(x)),
      async call(name, args = {}, timeout = 120000) {
        if (!ALLOWED.has(name)) throw new AppError('不允许调用此工具', 403);
        if (!names.has(name)) throw new AppError(`MCP 缺少 ${name} 工具，请检查服务版本`, 502);
        signal?.throwIfAborted();
        return client.callTool({ name, arguments: args }, undefined, { signal, timeout });
      },
      async close() { signal?.removeEventListener('abort', abort); await client.close().catch(() => {}); }
    };
  } catch (error) {
    signal?.removeEventListener('abort', abort);
    await client.close().catch(() => {});
    if (signal?.aborted) throw signal.reason;
    throw new AppError('无法连接小红书 MCP，请先启动服务并检查地址和访问令牌。' + (error.code === 401 ? '认证失败。' : ''), 502);
  }
}
