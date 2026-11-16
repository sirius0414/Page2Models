# 纯扩展 SIWC PoC

目的：验证普通 MV3 扩展能否通过观察自己发起的 OAuth 回调，在**没有本地 HTTP 服务、Native Messaging、Codex CLI 或远程代理**的条件下，完成 SIWC 授权码交换和一次 ChatGPT 套餐请求。

这是实验实现。**技术跑通不等于官方支持**；现有公开文档没有明确支持这种浏览器扩展架构。这里的“订阅请求”指 SIWC 授予的 ChatGPT plan usage，经公开 Responses API 使用；不是复用 Codex 内置 client ID、读取 Codex 登录文件或调用 ChatGPT 私有后端。

**2026-11-13 实测：端到端通过。** Ego Lite Chromium 156 中，真实回调、令牌交换、ID token 校验、订阅权限、模型列表、gpt-6.1-sol 单次推理和会话撤销均成功；输出 `POC_OK`，收到 `response.completed`。未安装本地 Runtime。详见 [验证记录](VALIDATION.md)。这次结果只覆盖当前账户与浏览器，官方支持仍未获确认。

## 加载与运行

1. Chrome / Edge 打开 `chrome://extensions` / `edge://extensions`，开启开发者模式。
2. 点击“加载已解压的扩展程序”，选择本 README 所在的 `poc/siwc-extension` 目录。
3. 点击扩展图标，或在扩展“详情”中打开“扩展程序选项”。保持 PoC 页面打开。
4. 点击“验证回调捕获（模拟参数）”。预期 `simulated_callback | PASS`。这一步使用模拟 code，**不会**调用令牌端点。
5. 点击“检查官方端点连通性”。预期 OIDC 和 JWKS 两项 PASS。它只证明浏览器能读取公开元数据。
6. 点击 `Continue with ChatGPT`，在 OpenAI 页面自行完成登录和授权。
7. 返回 PoC 页面，依次检查 `oauth_callback`、`token_exchange`、`id_token`、`subscription_scope`、`models`。只有实际令牌交换成功才会出现 `token_exchange | PASS`。
8. 选择账号可用模型，点击“请求回复 POC_OK”。请求会消耗获授权的套餐额度；只有收到 `response.completed` 才记录 `subscription_inference | PASS`。
9. 默认自动撤销 renewable session。确认 `revocation | PASS` 后再关闭页面。也可手动点击撤销。
10. “下载脱敏测试记录”只导出阶段、状态、时间和错误类别。

扩展本身没有构建步骤、npm 依赖或本地 Runtime。开发者可用已有 Node 运行逻辑测试：

```sh
node --test poc/siwc-extension/tests/core.test.mjs
```

## 实现边界

- 使用完整扩展页面承载授权状态。关闭/刷新页面会丢失内存令牌，避免 MV3 Service Worker 休眠造成隐式状态持久化需求。
- 请求 `webRequest`、`storage`，主机仅限 `127.0.0.1`、`auth.openai.com` 和 `api.openai.com`。无内容脚本、无 nativeMessaging、无外部消息入口。
- 在打开登录标签页前注册 `onBeforeRequest`。只处理当前流程自己的标签页、顶层导航，以及精确匹配的端口和回调路径。
- 随机高位端口仅组成 redirect URI；扩展不绑定、不打开该端口。没有监听服务时，若浏览器先展示连接失败页，也不单独等于 OAuth 失败，以阶段日志为准。
- 校验 state、重复参数、回调期限和注册 client ID，单次消费授权码；使用 PKCE S256。
- 动态注册自己的 `Page2Models SIWC PoC` 客户端，使用回调签发的 client ID 交换，绝不把 `dynamic_agent_client` 用于令牌交换。
- ID token 用官方 JWKS 验证 RS256 签名、issuer、audience、时间、nonce 和账号身份。PoC 只接受 RS256，其他算法会明确失败，不跳过校验。
- 本地扩展存储只含非秘密 host ID 和已验证的 client ID / subject 映射。access/refresh/ID token、PKCE verifier、授权码只在页面内存中，不写入 local/session storage、文件或日志。
- 模型来自账号实际返回的 `/v1/models`，不硬编码模型。请求 `/v1/responses` 设置 `store:false`、`stream:true`。
- SSE 成功条件是终止事件 `response.completed`，不是 HTTP 200 或收到文本。失败、未完成、断流分别失败。
- 默认在单次请求结束后撤销刷新会话并丢弃内存凭据。撤销失败会明确提示去 ChatGPT Settings 断开该应用。直接关页会失去撤销凭据，不能声称远端会话已撤销。
- PoC 不做跨重启会话恢复、刷新令牌续期、多账号管理或生产发布。

## 官方支持结论（2026-11-13 复核）

| 问题 | 公开证据与结论 |
| --- | --- |
| 扩展可否观察回调请求？ | Chrome 文档规定 `onBeforeRequest` 在 TCP 连接前触发；本 PoC 已在真实浏览器验证模拟回调和正式 OAuth 回调。 |
| SIWC 是否正式提供订阅请求协议？ | 是。公开文档提供动态注册、PKCE、令牌交换及公开 Responses API；不需要客户端密钥或 API Key。 |
| 本 PoC 是否就是官方推荐部署方式？ | 否。文档要求启动 loopback listener，并把凭据放入受保护的本地或自托管 runtime 存储；未找到纯扩展替代流程的明确支持说明。 |
| 只放浏览器内存能否算获官方认可？ | 不能从文档推断。避开浏览器持久存储，只是本实验的处理方式，不构成官方认可。 |
| 这次所有实测阶段成功说明什么？ | 当前账户、浏览器版本和服务版本下，Runtime 不是完成该授权及推理链路的技术必需条件；不能据此承诺长期兼容、商店审核或商业发布资格。 |

尚未获得 OpenAI 对该特定架构的书面确认，也没有以用户身份联系官方。需确认的问题是：是否允许第三方 MV3 扩展以 `webRequest` 观察自身 loopback OAuth 导航代替 HTTP listener，并仅在扩展内存处理令牌、直接调用公开 Responses API。

来源：

- [Chrome webRequest](https://developer.chrome.com/docs/extensions/reference/api/webRequest)
- [SIWC 注册与登录](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [SIWC 账户与令牌安全](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)
- [SIWC 模型与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
- [SIWC 适用范围](https://developers.openai.com/siwc/token-sharing-open-source)
- [OIDC discovery](https://auth.openai.com/.well-known/openid-configuration)

## 文件

- `manifest.json`、`worker.js`：扩展入口和权限。
- `poc.html`、`poc.css`、`poc.mjs`：实验界面与真实浏览器授权链路。
- `core.mjs`：PKCE、回调匹配、ID token 校验与 SSE 处理。
- `tests/core.test.mjs`：无需网络/账户的逻辑和负向测试。
- `VALIDATION.md`：本次验证事实与未完成阶段，不能用模拟测试替代真实授权结果。
