# 验证记录

初次离线测试：2026-11-12。真实浏览器测试：2026-11-13（Asia/Shanghai）。工作范围仅为本目录，未修改主方案和需求文档。

| 验证项 | 结果 | 证据 / 限制 |
| --- | --- | --- |
| JS 语法 | PASS | `node --check` 检查界面模块与 Service Worker |
| PKCE / 回调 / JWT / SSE / 端点约束 | PASS | `node --test poc/siwc-extension/tests/core.test.mjs`：7 tests，7 pass |
| RFC 7636 PKCE 向量 | PASS | 官方标准已知输入输出，非自生成自验证 |
| 回调负向测试 | PASS | 不同标签页、端口、路径、子框架、错误 state、重复参数、超时、重放、client ID 替换 |
| ID token 负向测试 | PASS | 真正 RSA 签名验证；篡改签名、错误 nonce/audience/issuer/subject、过期、alg:none 被拒绝 |
| SSE 完整性 | PASS | 按字节拆分 UTF-8/CRLF；仅文本、failed、incomplete、error 不判成功 |
| 真正加载 MV3 扩展 | PASS | 用户完成加载；在 Ego Lite Chromium 156 的 chrome://extensions 确认扩展启用，成功打开 poc.html。尚未覆盖正式 Chrome / Edge 全平台 |
| 浏览器无监听服务回调捕获 | PASS（模拟授权参数） | 2026-11-13 09:10:05 +08:00，真实 webRequest 事件捕获自己的随机 loopback 回调；本 PoC 没有启动任何本地监听服务。模拟 code 不进入令牌交换 |
| 扩展读取官方 OIDC/JWKS | PASS | 2026-11-13 09:10:05 +08:00，在扩展页面的真实 fetch 成功读取并校验官方 discovery 和 JWKS |
| 真实账户授权与 callback | PASS | 用户在官方页面完成授权；2026-11-13 09:32:33 +08:00，扩展观察到自己的真实回调 |
| 真实授权码交换 | PASS | 09:32:34 +08:00，扩展直接调用官方 token endpoint，HTTP 200 |
| 真实 ID token 与订阅权限 | PASS | 签名、issuer、audience、expiry、nonce、identity 校验通过；获得 chatgpt.tokens.use.direct 权限 |
| 真实账户模型列表 | PASS | 官方 /v1/models 返回 8 个可显示模型 |
| 真实订阅 Responses 请求 | PASS | gpt-6.1-sol，/v1/responses，store:false、stream:true；09:33:36 HTTP 200，09:33:38 收到 response.completed；输出精确为 POC_OK |
| 远端会话撤销 | PASS | 09:33:39 +08:00，官方 revocation endpoint 返回 HTTP 200，扩展随后清空内存凭据 |
| 测试后的扩展存储检查 | PASS | chrome.storage.local 仅含 hostId、registration，registration 仅含 clientId、subject；chrome.storage.session 为空，localStorage/sessionStorage 均为空；没有导出这些标识的值 |
| 官方支持纯扩展架构 | 未获确认 | 公开文档要求 loopback listener 和 runtime 凭据存储，没有明确支持本 PoC 的替代方式 |

技术结论：本次真实账户、Ego Lite Chromium 156、当前 OpenAI 服务版本下，纯 MV3 扩展完成了回调捕获 → 授权码交换 → 身份与订阅权限校验 → 模型列表 → 一次订阅推理 → 撤销会话。整个授权和推理链路由扩展执行，没有本地监听服务、Native Messaging、Codex CLI、API Key 或远程代理参与。因此，本地 Runtime 不是这条链路能够完成的技术必需条件。

适用范围：当前只验证单账户、单次请求和当前页面生命周期。未验证标准 Chrome/Edge × macOS/Windows 全矩阵、重启后的会话恢复、刷新令牌续期或长期兼容性。首次登录等待超过 10 分钟后按设计超时；用户重新发起的新流程成功完成，没有复用过期授权码。

官方支持结论（2026-11-13 复核）：公开 SIWC 协议和公开 Responses endpoint 正式提供，但官方文档仍要求先启动 loopback listener，并把令牌放在受保护的本地或自托管 runtime 存储，明确要求令牌不进入 browser storage。本 PoC 用浏览器事件观察代替监听服务、令牌仅保留内存，未找到官方对这一具体架构的明确支持说明。端点接受请求不能当作官方支持承诺。本次没有联系官方或获得书面确认。正式方案可以将该路径列为已验证的实验选项；是否作为默认发布架构仍需解决官方支持、跨浏览器和会话管理问题。

脱敏浏览器证据：

- [端到端结果](results/browser-e2e-2026-11-13.json)：浏览器版本、扩展 ID、模型、最小测试请求、阶段日志、POC_OK 输出和存储键检查。
- [授权前检查](results/browser-preauth-2026-11-13.json)：保留前一阶段的事实快照，其中的待验证状态已被端到端结果更新。

两份记录均不含 token、state、授权码、账户身份值或完整授权 URL。测试结果页面保留供用户查看，会话已撤销。

官方依据：[注册与登录](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)、[令牌安全要求](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)、[模型与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)。
