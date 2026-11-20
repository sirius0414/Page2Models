# 隔离浏览器 UI fixture

运行 `node scripts/ui-fixture.mjs`，打开 `http://127.0.0.1:4173`。若需更换端口，使用 `PAGE2MODELS_UI_PORT=4174 node scripts/ui-fixture.mjs`。修改产品代码后运行 `node scripts/ui-fixture.mjs --build-only` 重新编译，再刷新测试页；已有服务无需重启。

页面标题包含 **OFFLINE UI FIXTURE**；其授权、账号、模型和回答全为合成数据。这只能验证界面与本机业务整合，不能作为真实 SIWC、推理、续期或扩展权限验收。

- 构建实际 `extension/src/app.tsx`。esbuild 将 OAuthClient 替换为模拟授权类、网页桥接替换为合成 A/B/C 文档；fetch 仅返回固定模型目录、SSE、撤销与续期响应。
- 保留真实 TokenSession、RefreshScheduler、ExecutionOwner/Web Locks、TaskRunner、prepareContext、TurnRepository/IndexedDB 和 Responses SSE 解析器。
- 页面运行在独立 localhost origin，与实际扩展历史隔离。此 origin 的 `page2models-ui-fixture-local-v2` 与 `page2models-ui-fixture-session-v2` 两个 localStorage 项模拟扩展的 local/session 区域，只包含合成凭据。重载与关闭重开保留合成登录；删除 session 模拟项再重载可模拟浏览器重启（仅用于此离线 fixture，不代表真实 `chrome.storage.session` 落盘）。
- fetch 无原网络回退，HTTP CSP 禁止所有 connect 请求与图片加载。不会访问真实模型或授权服务。产物只写入 `/tmp/page2models-ui-fixture`，不会修改正式构建。
- 默认响应约 4 秒，含中文、标题、列表、引用、代码块、长行和表格。可从设置中的真实登录/模型/新建/历史操作开始测试。

双模式 fixture 支持以下离线场景。

- **订阅 Think** 使用合成账号登录后即可发送，无需 Brave Key。首个合成 Responses 返回 `web_search_call` 和本地 `read_material`。续轮收到搜索项及材料结果后，返回带 `url_citation` 的回答，链接指向 React use 文档。可以刷新页面验证引用恢复。
- **自定义 API Think** 添加 `https://models.fixture.test/v1` 的 Responses 或 Chat Completions 连接，模型填写 `fixture-api`，key 用合成字符串并勾选工具能力。在搜索设置中填写合成 Brave Key，启用公开资料读取后再发送。合成模型调用本地搜索取得 sourceId，再调用 `read_source` 读取模拟正文。
- **Fast** 直接返回文本。所有模型与外部读取请求都由 fixture 在本地响应。

`window.__page2modelsFixture.toolDelayMs = 10000` 可观察工具活动和停止；`externalPermission = false` 模拟外部工具权限撤销。请求列表包含 `search` / `read` 与实际声明的 `tools`。刷新后 key、登录、草稿模式及已提交历史保留；重置模拟 session 区域后，只有勾选「记住这台设备」的凭据继续恢复。重载恢复测试应先等待 IndexedDB 草稿事务提交，不把 DOM 输入更新当成落盘确认。

浏览器控制台或自动化可以设置下一轮响应模式，再通过产品 UI 主动发送：

```js
window.__page2modelsFixture.nextResponse = "slow";       // 约 18 秒，可切设置并停止
window.__page2modelsFixture.nextResponse = "incomplete"; // 只有 delta，没有 completed
window.__page2modelsFixture.nextResponse = "http429";    // 额度错误
window.__page2modelsFixture.nextResponse = "http401";    // 认证错误
window.__page2modelsFixture.nextResponse = "complete";   // 默认完整流
```

模式消费一次后自动回到 complete。`window.__page2modelsFixture` 还包含请求种类、模型 ID、合成请求的 input、完成/取消流计数和拒绝未知请求数；不保存凭据。可以核对实际 App 构造的合成材料上下文、设置切换没有重复请求、停止确实中止流、模型绑定没有改变。刷新页面会重置这些内存计数，历史与草稿由真实 IndexedDB 保留。

`window.__page2modelsPagesFixture` 提供 `usePage('A'|'B'|'C')`、`requestSelection(text)`、`navigate(url,title,text,options)`、`setContent(text)`、`closePage()`、`revokeBrowserPermission()`；`nextPermission='deny'` 模拟下一次拒绝，`nextCaptureError='page_document_changed'` 注入采集失败。它只验证真实 App 对桥接结果的处理，不证明 MV3 消息 sender、权限弹窗、隔离世界注入或真实 DOM 定位。实际 DOM 提取器另有独立浏览器记录，正式 Chrome 实测独立记入 VALIDATION。
