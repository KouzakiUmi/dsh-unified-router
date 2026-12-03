# SenseNova Token Plan 第三方声明

`vendor/sensenova-token-plan/` 包含从 `dsh-connect-sensenova-token-plan` 0.8.5 带入并适配的 JavaScript 构建产物。原项目作者为 eghrhegpe，采用 MIT License；原许可证全文见本目录的 [LICENSE](./LICENSE)。

核对来源：[0.8.5 npm 发行包](https://registry.npmjs.org/dsh-connect-sensenova-token-plan/-/dsh-connect-sensenova-token-plan-0.8.5.tgz)，[发行元数据](https://registry.npmjs.org/dsh-connect-sensenova-token-plan/0.8.5) 的 `gitHead` 为 [`c3d118bb72c7048f48ae4905ea76e0b048ed9db7`](https://github.com/eghrhegpe/dsh-connect-sensenova-token-plan/tree/c3d118bb72c7048f48ae4905ea76e0b048ed9db7)。本目录 [LICENSE](./LICENSE) 与[该提交的原件](https://github.com/eghrhegpe/dsh-connect-sensenova-token-plan/blob/c3d118bb72c7048f48ae4905ea76e0b048ed9db7/LICENSE)及 npm 包中的 `package/LICENSE` 逐字节一致（Copyright (c) 2026 eghrhegpe）。

逐文件对照 Unified Router 0.8.41 与上述发布包的 `package/lib/`：`raccoon-llm-adapter.js`、`raccoon-models.js` 逐字节一致；`index.js`、`llm-adapter-core.js`、`llm-adapter.js`、`llm-models.js` 保留上游代码并有本地修改。六个 JavaScript 文件均直接随包分发；某个功能没有启用，不等于其来源代码不在包内。

本项目保留了原组件的认证、Token Plan 用量解析、缓存、额度窗口和 Pi-AI 适配器代码，并作了以下本地适配：

- 导出 Unified Router 控制器需要的认证、凭据、目录、provider publisher 和快照工厂；
- 为 configurable provider 增加可注入的 `settingsNs`，使模型设置归属 `dsh-unified-router`；
- 将凭据引用和历史迁移路径改为 Unified Router 专用命名空间，避免与原插件交换或覆盖敏感状态；改名前的引用名（`EAC_*`、`dsh-eac-router-sensenova*`）只作迁移期回退读取，被采纳到新命名空间后删除旧记录，登出或忘记 Key 时连旧记录一并清除——除这两类清除动作外不向旧名字写入；
- 额度窗口及模型消耗的缺失或无效数值保留为未知，避免误判耗尽并错误下线模型；
- 不使用原参考插件的 HTTP 路由、Raccoon、出图、联网搜索或面板生命周期；
- Unified Router 通过 `lib/sensenova.js` 对错误、额度未知状态和敏感字段做额外公开投影。

按[直接上游 0.8.5 的第三方声明 §1](https://github.com/eghrhegpe/dsh-connect-sensenova-token-plan/blob/c3d118bb72c7048f48ae4905ea76e0b048ed9db7/THIRD_PARTY_NOTICES.md#L5-L45)，认证流程是对 [sensenova-usage-dashboard](https://github.com/shaobingtongzhi/sensenova-usage-dashboard) 中 `auth_login.py` 的 TypeScript 重实现，用量层参考 `dashboard.py`。不随包分发这两份 Python 文件；“不含 .py”并不否认其作为移植原型。[可核验的 Python 快照](https://github.com/shaobingtongzhi/sensenova-usage-dashboard/tree/e6b05f156ae2da0925c34d4fd2f2a905c98e4736)未提供独立 LICENSE，直接上游未钉其参考的原提交；不把 eghrhegpe 的 MIT 扩展为该 Python 项目的授权。

运行时使用 DSH Host 提供的 `@deepseek-ai/dsh-llm-pi-ai`、`@earendil-works/pi-ai` 等 peer 依赖；它们不复制到本目录，许可证以 DSH/各自上游发行物为准。