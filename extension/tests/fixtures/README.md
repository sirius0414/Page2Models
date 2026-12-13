# 隔离浏览器 UI fixture

运行 `node scripts/ui-fixture.mjs`，打开 `http://127.0.0.1:4173`。若需更换端口，使用 `PAGE2MODELS_UI_PORT=4174 node scripts/ui-fixture.mjs`。修改产品代码后运行 `node scripts/ui-fixture.mjs --build-only` 重新编译，再刷新测试页；已有服务无需重启。

页面标题包含 **OFFLINE UI FIXTURE**；模型、页面内容和回答均为合成数据。

- 构建实际 `extension/src/app.tsx`。esbuild 将网页桥接替换为合成 A/B/C 文档，fetch 为配置的测试端点返回 Responses 事件流。
- 保留真实 CredentialVault、ExecutionOwner/Web Locks、TaskRunner、prepareContext、TurnRepository/IndexedDB 和 Responses SSE 解析器。
- 页面运行在独立 localhost origin，与实际扩展历史隔离。此 origin 的 `page2models-ui-fixture-local-v2` 与 `page2models-ui-fixture-session-v2` 两个 localStorage 项模拟扩展的 local/session 区域，只包含合成凭据。重载与关闭重开保留合成 API Key；删除 session 模拟项再重载可模拟浏览器重启（仅用于此离线 fixture，不代表真实 `chrome.storage.session` 落盘）。
- fetch 无原网络回退，HTTP CSP 禁止所有 connect 请求与图片加载。不会访问真实模型服务。产物写入系统临时目录下的 `page2models-ui-fixture`，不会修改正式构建。
- 默认响应约 5 秒，含中文、同一段落内的分批追加、标题、列表、引用、代码块、长行和表格。可以从连接设置开始测试添加模型、新建对话和打开历史。

Fixture 支持以下离线场景。

- **API Key 保存**可测试默认的会话保存，以及勾选「记住这台设备」后的加密本机保存。在连接设置中添加 Responses API，根地址填写 `https://models.fixture.test/v1`，模型 ID 和 API Key 使用合成字符串。
- **Fast** 返回合成文字流。**Think** 请为自定义连接勾选「此服务支持 Responses 托管网页搜索」。合成服务通过 Responses SSE 返回网页搜索事件、读取本会话材料的工具调用和带引用的回答。
- `window.__page2modelsPagesFixture.openPlugin('A')` 模拟在文档 A 主动打开插件，默认允许读取。首次确认单页提问后，用 `openPlugin('B')` 切换网站，同一服务和模式下的单页提问可直接发送。`usePage('B')` 只模拟切换标签页。关闭「设置 → 网页权限 → 打开插件时允许读取当前页」可验证逐页授权。
- 「取消」保留草稿，「同意并发送」后才申请缺少的主机权限、采集正文并提交给合成服务。可以检查 `window.__page2modelsFixture.requests` 和 `window.__page2modelsPagesFixture.captures`。刷新页面前请等待当前草稿事务提交。

浏览器控制台或自动化可以设置下一轮响应模式，再通过产品 UI 主动发送：

```js
window.__page2modelsFixture.nextResponse = "slow";       // 首段约 1.45 秒，完整回答约 21 秒，可切设置并停止
window.__page2modelsFixture.nextResponse = "rapid";      // 每 55 毫秒追加两个字符，验证段内淡入、跨分片 Markdown 和代码块
window.__page2modelsFixture.nextResponse = "incomplete"; // 只有 delta，没有 completed
window.__page2modelsFixture.nextResponse = "http429";    // 额度错误
window.__page2modelsFixture.nextResponse = "http401";    // 认证错误
window.__page2modelsFixture.nextResponse = "complete";   // 默认完整流
```

模式消费一次后自动回到 complete。`window.__page2modelsFixture` 还包含请求种类、模型 ID、合成请求的 input、完成/取消流计数和拒绝未知请求数；不保存凭据。可以核对实际 App 构造的合成材料上下文、设置切换没有重复请求、停止确实中止流、模型绑定没有改变。刷新页面会重置这些内存计数，历史与草稿由真实 IndexedDB 保留。

`window.__page2modelsPagesFixture` 提供 `usePage('A'|'B'|'C')`、`requestSelection(text)`、`navigate(url,title,text,options)`、`setContent(text)`、`closePage()`、`revokeBrowserPermission()`；`nextPermission='deny'` 模拟下一次拒绝，`nextCaptureError='page_document_changed'` 注入采集失败。它只验证真实 App 对桥接结果的处理，不证明 MV3 消息 sender、权限弹窗、隔离世界注入或真实 DOM 定位。实际 DOM 提取器另有独立浏览器记录，正式 Chrome 实测独立记入 VALIDATION。
