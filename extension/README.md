# Page2Models 开发与构建

0.3 共用一套文档采集、聊天 UI、模型执行和历史代码。两种构建使用不同的 manifest 和订阅模块边界。

| 命令 | 内容 |
| --- | --- |
| `npm run build:store` | 构建 API Key 版到 `extension/dist-store/` 并生成 `release/Page2Models-0.3.1-chrome.zip`。 |
| `npm run build:dev` 或 `npm run build` | 构建含实验性订阅登录的开发版到 `extension/dist/`。 |
| `npm run validate` | 类型检查、单元与集成回归、原 OAuth PoC 测试，以及两种实际构建和商店包检查。 |

安装和操作见[项目指南](../README.md)。商店包包含本地隐私页、图标、项目许可证和实际参与打包的第三方许可全文。发布条目、截图与审核步骤见[上架资料](../store/LISTING.md)。最低目标为 Chrome 120，完整平台兼容性取决于实测环境。

## 模型与授权

自定义连接只创建 Responses API 请求，Fast 不声明工具，Think 声明服务端 `web_search` 和扩展本机 `read_material`。后者只接受当前会话已有材料。旧 Chat Completions 连接为只读，旧搜索结果可以在历史查看。模型与 API 地址绑定到会话的连接版本。

发送确认按网页范围、接收服务的 origin 和托管搜索权限保存在 `chrome.storage.session`。同一浏览器会话中，确认可用于当前文档的后续提问。如果确认时已选择「记住此站点」，同源页面也可复用。Chrome 需要访问权限时从同意手势申请当前主机权限，采集前后会核对标签页、文档和导航状态。引用进入草稿后由用户决定何时发送。来源定位依实际材料、文档身份和唯一文本匹配完成。

开发版的 OAuth PoC 保存在 `poc/siwc-extension`。完整订阅实现被排除在商店包之外。开发流在浏览器内处理回环回调和令牌，官方支持边界见[开发版隐私与接入说明](PRIVACY-DEV.md)。

## 本地数据与故障恢复

浏览器会话中的 API 凭据只开放给可信扩展上下文。开发版可选择加密保存到本机。历史库使用 AES-256-GCM，每条记录带独立随机 IV，密文与记录身份绑定。不可导出的 Web Crypto 密钥位于同一扩展 origin 的 IndexedDB，更新时会主动分批转换旧记录，若后台被中断，下次打开面板会继续迁移。此模型仍依赖浏览器配置和设备访问控制。

扩展重新打开时恢复已保存的历史和草稿；中断的轮次不会自动重发。诊断导出仅含允许的阶段、时间及错误分类。旧版实测及其适用边界保存在[验证记录](VALIDATION.md)。

## 本机验证

`node scripts/review-demo.mjs` 提供一篇示例文档和回环 Responses 流服务，可从真实商店构建验证阅读、同意和历史。不需要账号或外网。`node scripts/ui-fixture.mjs --store` 可运行独立的 UI 测试页，去掉 `--store` 可测开发版，`--build-only` 只生成测试页。Fixture 替换页面桥接、权限和服务响应；真实授权及真实模型需要单独验证。

## 代码入口

| 模块 | 文件 | 职责 |
| --- | --- | --- |
| UI | `src/app.tsx`、`src/app.css` | 聊天、同页设置、会话、草稿和高级诊断 |
| Markdown | `src/ui/markdown.tsx`、`markdown.css` | 安全渲染、代码与表格、复制反馈 |
| OAuth / 协议 | `src/auth/oauth.ts`、`protocol.ts` | 授权、身份验证、模型目录、严格 SSE |
| 凭据 | `src/auth/credential-vault.ts`、`token-session.ts`、`refresh-scheduler.ts` | 会话/本机保存、恢复、轮换、撤销与有限自动重试 |
| 执行 | `src/execution/owner.ts`、`runner.ts` | 独占执行、取消、终态、超时 |
| 历史 | `src/execution/repository.ts`、`context.ts` | 事务、恢复、绑定、材料关联与上下文隔离 |
| 材料 | `src/materials/types.ts` | 文档身份、材料版本、引用/来源记录与闭合数据 schema |
| 网页 | `src/pages/bridge.ts`、`worker.ts`、`policy.ts`、`extract.ts` | 页面授权、入口与投递、隔离采集、身份复核和准确定位 |
| Worker | `src/worker.ts` | 入口与权限，不持有令牌或任务 |
