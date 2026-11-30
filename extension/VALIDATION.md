# Page2Models 0.3.1 验证记录

## 自动化回归

运行 `npm run validate` 可执行 TypeScript 检查、离线测试并构建两个版本。开发版输出到 `extension/dist`，商店版输出到 `extension/dist-store` 并生成 `release/Page2Models-0.3.1-chrome.zip`。

- Responses 请求测试核对配置的服务地址、API Key 请求头、Fast 文本流、Think 的托管搜索和本机材料工具续传。历史恢复测试核对引用、连接绑定和中断后不重发。
- 升级测试覆盖旧账号连接的只读历史、旧 Chat Completions 记录，以及在会话和本机存储中清除停用凭据后恢复 API Key。商店版只保留会话密钥，开发版可选择「记住这台设备」以加密保存密钥。
- manifest 测试检查项目主页、可选主机权限与回环地址策略。两个构建都会扫描打包后的 UI 和 worker，检查已停用的传输代码。

## 浏览器验证

2026 年 11 月 20 日，在 macOS 的隔离 Chrome for Testing 149.0.7827.55 配置中加载商店扩展，从浏览器工具栏打开实际侧栏，使用本机演示文档和流式 Responses 服务。取消后草稿保留、材料数为零；同意后 Fast 完成。Think 显示托管搜索活动与 MDN 引用，重开侧栏后两轮历史和引用均能恢复。测试仅授权本机示例站点。本次 API Key 重构使用离线回归。手动测试可使用同一套示例文档和本机流式服务。[审核人员测试步骤](../store/LISTING.md)

更早版本的浏览器观测与截图按日期保存在 [results 目录](results/)。
