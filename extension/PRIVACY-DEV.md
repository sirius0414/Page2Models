## 开发版的 ChatGPT 订阅连接

从源码加载的开发版还提供实验性 ChatGPT 订阅连接。选择登录时，浏览器连接 OpenAI 的授权服务。扩展用本机安装标识及用户授权的注册信息完成登录，将问题、上下文和材料发送到 OpenAI 的 Responses API。Think 可以请求 OpenAI 托管网页搜索。订阅套餐的资格、额度和数据处理规则由 OpenAI 决定。

开发版默认把登录令牌和模型密钥保存在浏览器会话。选择「记住这台设备」后，加密保存的凭据可在重启后恢复。取消该选项会移除磁盘上的凭据副本。退出登录会清除保存的订阅令牌并尝试远端撤销。若远端撤销未确认，可在 ChatGPT 设置中断开该应用。

此开发流程通过浏览器观察本机回环回调，令牌在扩展内处理。OpenAI 的公开流程指定本机 HTTP 监听器和受保护的运行时凭据存储，并要求令牌避开浏览器存储。浏览器内方案的官方支持尚未确认。[官方登录流程](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) · [凭据要求](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions#credential-security)
