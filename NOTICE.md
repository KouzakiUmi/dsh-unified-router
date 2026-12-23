# 第三方来源与许可

本项目自身代码使用根 [MIT 许可证](LICENSE)。下列声明区分复制、改编、生成数据和只用于对照的项目。根许可证不替第三方权利人授权；能从公开仓库下载、与上游字节相同，都不等于取得了再分发许可。两类不适用本项目 MIT 的材料在下方单独列示，保留其来源与上游条款说明。

## 随包代码与资产

| 分发内容 | 固定来源与使用范围 | 随包许可或未决事项 |
| --- | --- | --- |
| channel-pack 及由其生成的后端 | [dsh-our-free-model 2.8.0 内的 channel-pack](https://github.com/Ebony-Vinyl/dsh-our-free-model/tree/999e9f784ea3ea7a11cae383b142697b1ff2c42f/vendor/channel-pack)，为 Jet 渠道包的再构建；本仓保留、裁剪并修改其中的源码。千问办公的 `qwenwork-cosy.js`、`qwenwork-request.js` 也移植了本仓的 Qoder JS/TS 实现。 | [Jet MIT](vendor/channel-pack/LICENSE)、[OFM MIT](vendor/channel-pack/LICENSE.OFM)；其余来源及适用范围见 [channel-pack 声明](vendor/channel-pack/NOTICE.md)。这两份 MIT 不替其他上游授权。COSY 的直接 JS 对照有 MIT 许可，但更早来源的条款有冲突，不能据此断言整段移植均为 MIT。 |
| SenseNova Token Plan | [dsh-connect-sensenova-token-plan 0.8.5](https://github.com/eghrhegpe/dsh-connect-sensenova-token-plan/tree/c3d118bb72c7048f48ae4905ea76e0b048ed9db7) 的 JS 构建产物；部分原样复制，部分经本地适配。 | [eghrhegpe MIT](vendor/sensenova-token-plan/LICENSE)；文件对应关系见 [SenseNova 声明](vendor/sensenova-token-plan/THIRD_PARTY_NOTICES.md)。 |
| WorkBuddy | [`@magpie-community/opencode-workbuddy-auth` 0.2.35](https://github.com/magpie-community/plugins/tree/a05a0ef85c8f3a14e3db676977490796fff734f1/packages/workbuddy) 基线，另自 [0.2.47](https://github.com/magpie-community/plugins/tree/ab94f172e15831e7f07ad175b35fe75e92655919/packages/workbuddy) 回移部分聊天兼容逻辑；非整个 Magpie 网关。 | [magpie-community contributors MIT](vendor/workbuddy/LICENSE) 与 [WorkBuddy 声明](vendor/workbuddy/NOTICE.md)。 |
| Pi-AI 模型规格数据 | `lib/pi-ai-catalog.js` 的模型索引由宿主目录数据筛选生成，并非把 Pi-AI 运行时打进插件。能用 `@earendil-works/pi-ai` 1.3.0 目录复现同一份索引；不据此推定原始宿主版本。 | MIT 原文与生成数据核对方法见[随包许可索引](lib/third-party-licenses/README.md)。 |
| TRAE CN Agent 任务协议适配 | `vendor/channel-pack/src/trae-agent-task.ts`（随后端存在 `lib/backend.js`）按 [magpie-community/opencode-trae-auth 0.2.90](https://registry.npmjs.org/@magpie-community/opencode-trae-auth/-/opencode-trae-auth-0.2.90.tgz) 的 2026-12 实测协议参考原生重写：密封请求体格式、任务请求体字段与 `run_mcp` 解包规则；未引入其网关或其他渠道实现。 | [magpie-community contributors MIT](lib/third-party-licenses/magpie-community-LICENSE)；协议对照说明见[随包许可索引](lib/third-party-licenses/README.md)。 |
| 思维链循环保护 | `lib/cot-loop-guard/` 为本项目维护者提供的实现。 | 随本插件发布的这部分代码沿用[本项目 MIT 许可证](LICENSE)。 |
| 上下文分段控件 | `src/client/context-pill.js` 与 `src/client/styles.js`（随 `lib/client.js` 发布）的来源为 [CoRouter 0.3.4](https://github.com/KouzakiUmi/dsh-opendesign-corouter/tree/c16fc9a13b837ac75d059abee7bb751f4c54df02)，输入栏样式溯源至 `dsh-kxyai-provider` 0.6.3。 | [CoRouter MIT](lib/third-party-licenses/opendesign-corouter-LICENSE)、[KXY MIT](lib/third-party-licenses/kxyai-provider-LICENSE)。 |
| 图片结果卡的下载、缩放和平移等交互 | `src/client/image-tool-view.js` 适配了 dsh-grok-kit / dsh-codex-connect 的相关代码；改动随 `lib/client.js` 分发。固定版本及对应片段见[随包许可索引](lib/third-party-licenses/README.md)。 | Apache-2.0；保留 [Grok Kit 的许可](lib/third-party-licenses/grok-kit-LICENSE)与[署名](lib/third-party-licenses/grok-kit-NOTICE)、[Codex Connect 的许可](lib/third-party-licenses/codex-connect-LICENSE)与[署名](lib/third-party-licenses/codex-connect-NOTICE)。 |

## 不适用本项目 MIT 的第三方材料

以下两项单独列示，**不受本项目 MIT 许可证覆盖**。相关版权归各自上游权利人所有；本项目仅调用或按固定来源引用，不声称对其拥有权利，也不以本项目 MIT 重新许可。各按其上游来源与条款使用。

### 云知声医疗文书分类提示词

- 随包文件：`lib/unisound-tools-prompts/medical-classify.txt`。
- 固定来源：[`u1-ocr-med-pro` 1.0.0 官方包](https://skill.unisound.com/api/v1/skills/global/u1-ocr-med-pro/versions/1.0.0/download) 的 `references/task_prompt/文书分类.txt`，内容仅差四个空格。
- 本项目 MIT 不覆盖该提示词；[Unisound/unisound.github.io](https://github.com/Unisound/unisound.github.io) 的 MIT 仅覆盖该文档站仓库，不覆盖本 SkillHub 资产。

### 云知声通用 OCR 提示词

- 随包位置：`lib/unisound-tools.js` 内的分类指令与 schema 抽取固定前缀。
- 固定来源：[`u1-ocr-extract-pro` 1.0.4 官方包](https://skill.unisound.com/api/v1/skills/global/u1-ocr-extract-pro/versions/1.0.4/download) 的 `scripts/extract_image_info.py`；未分发整个 Python 脚本。[逐项比对](lib/third-party-licenses/README.md)。
- 本项目 MIT 不覆盖该提示词；Unisound 文档站仓库的 MIT 同样不覆盖本 SkillHub 资产。

## 非分发依赖与协议对照

- `lib/backend.js` 由 esbuild 从 `src/backend.ts` 及可达源码构建。旧版说明所列的 undici、ws 和 llhttp 已不在本版后端构建输入中，不按随包组件列示。运行环境提供的 `fetch` 不等同于将其实现复制进插件。
- DSH、Cordis、Schemastery、Pi-AI 等运行时代码由宿主提供，见 `package.json` 的 `peerDependencies`；不因本插件调用它们就把整个库列为 vendored 源码。
- MiniMax Code 渠道按[官方 `@minimax-ai/code` 0.8.2](https://unpkg.com/@minimax-ai/code@0.8.2/package.json) 的公开协议形态自行实现登录、推理与签到。本包不分发该 CLI 的代码，也不包含 Magpie 的 MiniMax 网关。MiniMax Code 是所接产品的名称，不表示 MiniMax 官方支持本插件。
- 对照 OpenCode、Magpie 的网关和其他 DSH 原生适配器的协议、测试行为，不等于复制其实现。上述 WorkBuddy 等明确移植的文件单独归属，不归入“只作参考”。
