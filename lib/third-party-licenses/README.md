# 随包第三方许可与来源

核对基线：[Unified Router 0.8.41 源码](https://github.com/KouzakiUmi/dsh-unified-router/tree/214a87ec1a8a1f31f0d870008fdcb942fdec3594) / [npm 发布包](https://registry.npmjs.org/dsh-unified-router/-/dsh-unified-router-0.8.41.tgz)。此处保存的是**相应片段或数据来源**的原始文本，不是对整包重新授权，也不代表把上游的其他功能、依赖或服务一起打包。SenseNova 另见其[随包声明](../../vendor/sensenova-token-plan/THIRD_PARTY_NOTICES.md)。

## 上下文切换控件（MIT）

- [OpenDesign CoRouter 0.3.4 的上下文控件](https://github.com/KouzakiUmi/dsh-opendesign-corouter/blob/c16fc9a13b837ac75d059abee7bb751f4c54df02/src/client-context-quick.ts#L33-L47)：本项目 `src/client/context-pill.js`、`src/client/styles.js` 沿用并调整了控件外观及交互，发布到 `lib/client.js`；不是复制整份 CoRouter 客户端。原文：[CoRouter LICENSE](opendesign-corouter-LICENSE)（Copyright (c) 2026 KouzakiUmi），与[该提交的 LICENSE](https://github.com/KouzakiUmi/dsh-opendesign-corouter/blob/c16fc9a13b837ac75d059abee7bb751f4c54df02/LICENSE)及 [0.3.4 发行包](https://registry.npmjs.org/dsh-opendesign-corouter/-/dsh-opendesign-corouter-0.3.4.tgz)一致。
- CoRouter 自述其胶囊样式改编自 `dsh-kxyai-provider` 0.6.3 的 `KxyaiContextTierPicker`；[固定版本的上游来源说明及署名](https://github.com/KouzakiUmi/dsh-opendesign-corouter/blob/c16fc9a13b837ac75d059abee7bb751f4c54df02/THIRD_PARTY_NOTICES.md#L3-L5)。[KXY LICENSE](kxyai-provider-LICENSE) 原样取自 `dsh-kxyai-provider-0.6.3.tgz` 中的 `package/LICENSE`（Copyright (c) 2026 dsh-kxyai-provider contributors；实核归档 SHA-256 `133d840c21ef4deb5331ce48404a9863b4849caf95ccfc0b60c5dbf3104918ff`）。该归档未声明公开仓库；不虚构 KXY 直链或提交。

## 图片工具卡片（Apache-2.0）

`src/client/image-tool-view.js`（随包拼接在 `lib/client.js`）不仅参照两种卡片的布局，也有可逐段对照的实现：字节数格式化、触发下载、缩放/拖动时保存指针与滚动起点、按位移更新视口。Unified Router 重新接入自己的工具及会话参数，改写了组件、提示文案、对话框和样式。未整文件复制这两个插件；两份对照版本有共同片段，不据此断言每一行的首创者或当时使用的确切工作副本。

- `dsh-grok-kit` 0.2.13：[图片结果视图（含其自身来源说明）](https://github.com/MaRi23333/dsh-grok-kit/blob/cfd2b56cc67f675145e99f2c6e6b37a2fcf8bca9/src/client/imagine-view.tsx)、[版本归档](https://registry.npmjs.org/dsh-grok-kit/-/dsh-grok-kit-0.2.13.tgz)。随包原文：[LICENSE](grok-kit-LICENSE) / [NOTICE](grok-kit-NOTICE)。
- `dsh-codex-connect` 0.2.0-alpha.16：[图片工具视图](https://github.com/franksong2702/dsh-codex-connect/blob/ada191aa960b80a1c26472d37a64438c66173e07/src/client/CodexImageToolView.tsx)、[图库拖动与缩放](https://github.com/franksong2702/dsh-codex-connect/blob/ada191aa960b80a1c26472d37a64438c66173e07/src/client/CodexImageGallery.tsx#L95-L123)、[版本归档](https://registry.npmjs.org/dsh-codex-connect/-/dsh-codex-connect-0.2.0-alpha.16.tgz)。随包原文：[LICENSE](codex-connect-LICENSE) / [NOTICE](codex-connect-NOTICE)。

两份 NOTICE 保留各自上游原文，其中对 OAuth、CLI、搜索等其他功能的描述不是 Unified Router 分发这些功能或其依赖的声明。

## Pi-AI 模型规格索引（派生数据，不是内联运行时代码）

`lib/pi-ai-catalog.js` 随包分发。用[本仓库生成脚本](https://github.com/KouzakiUmi/dsh-unified-router/blob/214a87ec1a8a1f31f0d870008fdcb942fdec3594/scripts/gen-pi-ai-catalog.cjs)读取 [@earendil-works/pi-ai 1.3.0 发行包](https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-1.3.0.tgz) 的 `dist/providers/data/*.json`，生成的 38 行 `DATA` 与该版路由器完全相同。它们是筛选、映射后的 ID、名称、上下文窗口、输出上限和图片能力，并非直接复制整份 JSON 或库代码。1.3.0 是可复现基线，不能据此断言原构建机只有这一个可能版本。上游[包元数据](https://github.com/earendil-works/pi/blob/71023aec1546d6d677a65669c5665c0927ce0dd0/packages/ai/package.json) / [目录生成逻辑](https://github.com/earendil-works/pi/blob/71023aec1546d6d677a65669c5665c0927ce0dd0/packages/ai/scripts/generate-models.ts) / [原始 MIT 许可证](https://github.com/earendil-works/pi/blob/71023aec1546d6d677a65669c5665c0927ce0dd0/LICENSE)（[随包副本](pi-ai-LICENSE)，Copyright (c) 2025 Mario Zechner）。该仓库的许可证不是对第三方模型、服务或商标的授权。

## TRAE CN Agent 任务协议（协议参考）

`vendor/channel-pack/src/trae-agent-task.ts`（随包编译进 `lib/backend.js`）按
[`@magpie-community/opencode-trae-auth` 0.2.90](https://registry.npmjs.org/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.90.tgz)
的实测协议与公开客户端行为原生实现：`create_agent_task` 端点、AES-256-GCM 密封请求体
格式（`X-Request-Pin` / `X-Requested-At`）、任务请求体字段、`run_mcp` 工具调用解包与
工具提示文本。只适配 TRAE 通道，不分发 Magpie 网关、其他渠道或依赖。上游许可：
[magpie-community contributors MIT](magpie-community-LICENSE)。

## 已识别但未取得相应分发授权的材料

- **云知声医疗分类提示词。** [官方 SkillHub：u1-ocr-med-pro 1.0.0（版本 10460）](https://skill.unisound.com/api/v1/skills/global/u1-ocr-med-pro/versions/1.0.0) / [版本 ZIP](https://skill.unisound.com/api/v1/skills/global/u1-ocr-med-pro/versions/1.0.0/download) 中 `references/task_prompt/文书分类.txt` 为 7,813 字节（SHA-256 `96c85548c7c6f87e74899fad8b38ecc42d2c96714024b861d8fc25e87a76e45d`）；0.8.41 的 `lib/unisound-tools-prompts/medical-classify.txt` 为 7,809 字节（`771ffa6b6d86940a5da7fcc5a9046794949ab4713f6027182242b4027496e156`），仅少四个 ASCII 空格。它是实际随包的第三方文本，不只是 API 协议参考。该 ZIP 无 LICENSE / NOTICE，SKILL.md 与版本清单未给出再分发许可；公开下载不等于授权。应取得覆盖再分发的许可或移除/替换后再分发。
- **云知声通用 OCR 提示词。** [u1-ocr-extract-pro 1.0.4](https://skill.unisound.com/api/v1/skills/global/u1-ocr-extract-pro/versions/1.0.4) 的[版本 ZIP](https://skill.unisound.com/api/v1/skills/global/u1-ocr-extract-pro/versions/1.0.4/download) 中 `scripts/extract_image_info.py` 第 25 行的分类指令（54 个字符，UTF-8 共 160 字节）与 [`lib/unisound-tools.js` 中的分类文本](https://github.com/KouzakiUmi/dsh-unified-router/blob/214a87ec1a8a1f31f0d870008fdcb942fdec3594/lib/unisound-tools.js#L273-L282)字节一致；第 174 行的 schema 抽取模板也保留相同的固定前缀。此包同样未附 LICENSE / NOTICE，SKILL.md 与版本元数据亦未发现适用许可。六套 Skill 的接口被移植为 Host 工具，未分发整套 Python 脚本；这不排除医疗及通用提示词的实际复制。若无授权，发布前应一并独立替换或移除这些文本。

## 本项目代码

随包的 `lib/cot-loop-guard/`（思维链循环保护）由本项目维护者提供，按[本项目 MIT 许可证](../../LICENSE)分发，不属于上述第三方材料。
