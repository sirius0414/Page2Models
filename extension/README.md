# Page2Models 开发与构建

本地加载和商店分发使用同一份扩展。连接模型需要用户配置 Responses API、模型 ID 和 API Key。

| 命令 | 内容 |
| --- | --- |
| `npm run build` | 构建到 `extension/dist/`，并将相同内容打包为 `release/Page2Models-0.3.1-chrome.zip`。 |
| `npm run validate` | 运行类型检查、单元与集成回归，然后构建扩展和 ZIP。 |

旧命令 `npm run build:dev` 和 `npm run build:store` 仍可使用。构建会同步更新已有的 `extension/dist-store/` 目录，`build:store` 也可以重新生成该目录，供原路径上的安装重载。

安装和操作见[项目指南](../README.md)。商店包包含本地隐私页、图标、项目许可证和实际参与打包的第三方许可全文。发布条目、截图与审核步骤见[上架资料](../store/LISTING.md)。最低目标为 Chrome 120，完整平台兼容性取决于实测环境。

## 模型与授权

在连接表单中点击「获取模型列表」时，扩展向配置的服务发送 `GET /models`。对话使用 Responses API，Fast 不声明工具，Think 声明服务端 `web_search` 和扩展本机 `read_material`。后者只接受当前会话已有材料。旧账号连接和 Chat Completions 连接均为只读，旧搜索结果可以在历史查看。模型与 API 地址绑定到会话的连接版本。

默认使用 `activeTab` 允许读取用户主动打开插件的文档，`chrome.storage.local.autoReadOnOpen` 设为 `false` 可恢复逐页确认。发送确认按网页范围、接收服务的 origin 和托管搜索权限保存在 `chrome.storage.session`。确认清单明确告知后，主动打开插件的单个活动页可跨站复用确认。多页提问仍逐页检查文档或站点授权。Chrome 缺少访问权限时从同意手势申请对应主机权限，采集前后会核对标签页、文档和导航状态。引用进入草稿后由用户决定何时发送。来源定位依实际材料、文档身份和唯一文本匹配完成。

## 本地数据与故障恢复

浏览器会话中的 API 凭据只开放给可信扩展上下文。用户勾选「记住这台设备」后，所有模型 API Key 会加密保存到本机。历史库使用 AES-256-GCM，每条记录带独立随机 IV，密文与记录身份绑定。不可导出的 Web Crypto 密钥位于同一扩展 origin 的 IndexedDB，更新时会主动分批转换旧记录，若后台被中断，下次打开面板会继续迁移。此模型仍依赖浏览器配置和设备访问控制。

扩展重新打开时恢复已保存的历史和草稿；中断的轮次不会自动重发。诊断导出仅含允许的阶段、时间及错误分类。旧版实测及其适用边界保存在[验证记录](VALIDATION.md)。

## 本机验证

`node scripts/review-demo.mjs` 提供一篇示例文档和回环 Responses 流服务，可在本地加载扩展后验证阅读、同意和历史。不需要账号或外网。`node scripts/ui-fixture.mjs` 可运行独立的 UI 测试页，加 `--build-only` 只生成测试页。Fixture 替换页面桥接、权限和服务响应；浏览器权限提示和真实模型服务需要单独验证。

## 代码入口

| 模块 | 文件 | 职责 |
| --- | --- | --- |
| UI | `src/app.tsx`、`src/app.css` | 聊天、同页设置、会话、草稿和高级诊断 |
| Markdown | `src/ui/markdown.tsx`、`markdown.css` | 安全渲染、代码与表格、复制反馈 |
| Responses API | `src/providers/adapter.ts`、`connections.ts` | API 地址、连接版本、流式响应与历史记录校验 |
| 凭据 | `src/auth/credential-vault.ts` | API Key 的会话保存、加密本机保存与升级清理 |
| 执行 | `src/execution/owner.ts`、`runner.ts` | 独占执行、取消、终态、超时 |
| 历史 | `src/execution/repository.ts`、`context.ts` | 事务、恢复、绑定、材料关联与上下文隔离 |
| 材料 | `src/materials/types.ts` | 文档身份、材料版本、引用/来源记录与闭合数据 schema |
| 网页 | `src/pages/bridge.ts`、`worker.ts`、`policy.ts`、`extract.ts` | 页面授权、入口与投递、隔离采集、身份复核和准确定位 |
| Worker | `src/worker.ts` | 侧栏入口、权限与本地存储迁移 |
