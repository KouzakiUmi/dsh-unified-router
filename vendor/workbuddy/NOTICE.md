# vendor/workbuddy — WorkBuddy 登录与用量原语

来源：`@magpie-community/opencode-workbuddy-auth`。`index.mjs` 与 `README.md` 是上游基线的修改副本；本插件仅接入中国版，不意味着副本不含国际版代码。

- `index.mjs` 保留 0.2.35 基线。针对中国站聊天传输，参照 0.2.47 回移 Kimi K3.1 Pro 工具历史兼容、空 `tool_calls` 去除及短思考片段合并（`chat-deltas.mjs`）；未整体升级上游插件。
- 接入方式是**驱动插件公开 hooks**：`await WorkBuddyAuthPlugin({ client, magpie })` 得到
  OpenCode 1.x 插件对象，`auth.usage` / `auth.checkin` / `auth.methods[]` 的浏览器
  `authorize()` / `provider.models` / `auth.refresh` 是稳定公开面；`_internal` 仅作
  模型目录兜底。上游内部函数（meter/sign/current 等）未从 `_internal` 暴露，不依赖。
- 接入层在 `lib/workbuddy.js`（凭据、登录、余额、签到）与 `src/client/` 客户端
  provider 模块；WorkBuddy 的模型服务（OpenAI 兼容 /v2 与 anthropic-messages）由
  `lib/workbuddy-llm.js` 提供适配器，随账号登录与模型启停注册。

## 许可

[0.2.35 的 npm 记录](https://registry.npmjs.org/@magpie-community%2fopencode-workbuddy-auth/0.2.35) 指向[基线源码](https://github.com/magpie-community/plugins/tree/a05a0ef85c8f3a14e3db676977490796fff734f1/packages/workbuddy)；[0.2.47](https://registry.npmjs.org/@magpie-community%2fopencode-workbuddy-auth/0.2.47) 指向[回移对照源码](https://github.com/magpie-community/plugins/tree/ab94f172e15831e7f07ad175b35fe75e92655919/packages/workbuddy)。两份 npm 压缩包都在 `package.json` 声明 `"license": "MIT"`，未单独附 `LICENSE`。

两个提交的[仓库根许可证](https://github.com/magpie-community/plugins/blob/a05a0ef85c8f3a14e3db676977490796fff734f1/LICENSE)相同，原文随本目录的 [LICENSE](LICENSE) 分发：`Copyright (c) 2026 magpie-community contributors`。这是插件实现的署名，不是腾讯产品或服务的授权。
