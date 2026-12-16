import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { openMcp, unpackTool } from '../server/mcp.js';

test('通过真实 Streamable HTTP 协议完成 MCP 握手、工具发现和读取，阻止写入工具', async t => {
  const received = [];
  const listener = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    if (req.headers.authorization !== 'Bearer test-token') { res.writeHead(401).end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const server = new Server({ name: 'test-xhs', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ['search_feeds', 'get_feed_detail', 'check_login_status', 'post_comment_to_feed'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
      received.push(request.params);
      return { content: [{ type: 'text', text: JSON.stringify({ feeds: [{ id: 'test-note', xsecToken: 'test-xsec' }] }) }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    res.on('close', () => { void transport.close(); void server.close(); });
    await transport.handleRequest(req, res, JSON.parse(raw));
  });
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  t.after(() => new Promise(resolve => { listener.closeAllConnections(); listener.close(resolve); }));
  const mcp = await openMcp({ mcpUrl: `http://127.0.0.1:${listener.address().port}/mcp`, mcpToken: 'test-token' });
  t.after(() => mcp.close());
  assert.equal(mcp.tools.includes('post_comment_to_feed'), false);
  const data = unpackTool(await mcp.call('search_feeds', { keyword: '徒步' }));
  assert.equal(data.feeds[0].id, 'test-note');
  assert.equal(received[0].arguments.keyword, '徒步');
  await assert.rejects(mcp.call('post_comment_to_feed', {}), /不允许/);
});
