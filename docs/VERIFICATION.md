# 首版验证记录

日期：2026-11-13（北京时间）

## 自动验证

- `npm run check`：服务入口与前端 JavaScript 语法检查通过。
- `npm test`：13 项测试通过。覆盖指标缩略值、固定时间窗口、缺失字段、评论回复匹配、配置边界、CSV 公式保护、AI 原文证据、任务去重与取消、持久化、模型失败，以及真实 Streamable HTTP 协议下的 MCP 握手与工具白名单。
- `npm audit --omit=dev --audit-level=high`：0 个已知漏洞。
- HTTP 检查：缺少页面写入令牌的请求返回 403；跨站 Origin 返回 403；CSV 导出返回 200。

## 浏览器验证

- 桌面页面与 390px 手机宽度布局可用。
- 评论关键词命中展示正确，一级评论与二级回复均显示，示例笔记实际读取 6 条一级评论、总计 7 条含回复。
- 结果分类、笔记详情、导出菜单和刷新恢复已验证。

## 真实 MCP 验证

- 官方 v2.7.4 程序已下载，SHA256 与官方 Release 一致。
- 实测官方程序在本机遇到 leakless.exe 安全软件拦截，以及内置浏览器 side-by-side 启动错误。
- 本地 Windows 兼容版本已编译，`go test ./browser` 通过，已切换为本机安装的 Edge、独立临时浏览器配置与直接启动路径。
- 未修改系统安全软件设置；兼容版不启用专用指纹参数、JS 伪装或 `--no-sandbox`。
- 真实连接完成工具发现：`check_login_status`、`get_feed_detail`、`get_login_qrcode`、`search_feeds`。
- `check_login_status` 正常返回未登录；网页成功显示真实登录二维码。
- 当前兼容二进制 SHA256：`2e6d809872f098ce09e30441715bebaea3f80c4bf27405be7a4f27b112ae1ea3`。

## 尚需用户配置后验证

未替用户扫码登录，也未获得 DeepSeek API Key。因此尚未验证真实账号的搜索、评论滚动覆盖和实际 DeepSeek 相关性评分；相应调用流程已通过本地协议与任务测试。原型不保证全平台搜索覆盖或完整评论获取。
