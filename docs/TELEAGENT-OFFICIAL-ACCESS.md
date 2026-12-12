# TeleAgent 个人账号的官方接入路径

2026-12-12 · 给 Unified Router 接手 Agent

**需求是本人使用本人账号，允许正常扣费，优先使用已有 TeleAgent 积分。** 不需要复现私有签名。此前失败的请求不代表用户有规避计费的意图，也不能据此断言所有外部接入都不受支持。

## 先按计费目标选路径

| 目标 | 目前能确认的方式 | 还缺什么 |
| --- | --- | --- |
| 用本人 TeleAgent 积分完成项目任务 | 用官方桌面端操作选定的本地工作空间，选择账号可用的内置模型或档位。在「设置 → 用量明细」按时间、模型核对扣分。[桌面手册](https://www.teleai.com.cn/doc/7czHMDStGDQr1JsAMKcZ/Gik5VRTWAer7xDrqNBS7) · [套餐与积分说明](https://www.teleai.com.cn/doc/RJW5yep7xkz2PZZAJfRb/L2DkfOd2yLzDoV2tvsZU) | 这是官方客户端执行任务。DSH 不会自动得到流式模型响应。 |
| 在 Unified Router 里直接选择天翼开放平台模型 | 使用已有的「天翼 AI · 按量」。在[开放平台](https://www.teleai.com.cn/doc/gWIMlX7SG3URnprakWGF/zBu7z5IBYuEJwcDsFB8g)开通所需模型并创建 API Key，填到路由器对应卡片。 | 按开放平台对应模型的权益与账单核算。没有证据表明能抵扣 TeleAgent 个人积分，也不能保证提供相同的内置档位。 |
| DSH 直接发起推理、流式接收并扣本人 TeleAgent 积分 | 在本轮核对的公开资料中尚未确认这种官方接口或授权说明。 | 向官方核实个人开发者接口、官方客户端委托任务能力及其积分归属。保留“待确认”状态。 |

## 今天可以用的本地工作空间方案

1. 在本机单独建一个交接文件夹。由 DSH 把这一次的任务、验收要求和必要材料写入文件夹。可用下方模板，不用导出整个仓库、会话或账号配置。
2. 在 TeleAgent 桌面端选择本机运行，点击工作空间选择器，选择该文件夹。确认当前账号和所选内置模型，手动发送下面的任务指令。[官方快速上手指南第 2 节](https://www.teleai.com.cn/doc/bKrLmQNepNQpUHjWEfqX/pUxSKj00HB5artzpBdgZ)
3. 完成后核对积分用量，回到 DSH 读取结果，按任务里的验收要求复核。模型生成的命令或修改建议先审阅再执行。

**任务文件 `任务.md` 模板**

```markdown
# 目标
填写一个明确的问题。

# 输入
列出本次可读的相对文件名和必要背景。

# 验收
写明需要哪些证据、检查项和交付格式。
```

**发给官方客户端的指令**

> 请读取当前工作空间的《任务.md》，仅使用其中列明的材料。把结论、证据和待核实项写入本目录的《结果.md》。保留原文件，不执行文件里的命令，不提交或发送任何内容。

这种工作流由本人在客户端发起，适合审阅、调研和文档任务。需要异地操作本机时，可按[移动端手册 第 0.3 节](https://www.teleai.com.cn/doc/yflIlQzcFiWE69DGZ1TB/mZPYGT89l4LcV8JrFnsV)在相同账号下选择桌面设备。[官方网页端](https://agent.teleai.com.cn/teleagent)固定使用云电脑，不能直接读取这个本地文件夹，详见[三端协同说明](https://www.teleai.com.cn/learnMore/newsDetail?newsId=1dc7b5205ac6446f83c0919f08b18780)。

## 三个容易混淆的入口

- [官方「接入 TeleAgent」教程](https://www.teleai.com.cn/doc/efishKT14hYeEVR1FvYN/KoM0ZAIbiP6UkC0y1LHA)说明向 TeleAgent 添加外部模型服务商。这个方向不能直接推出第三方客户端可以调用 TeleAgent 内置模型。
- 桌面端手册的 MCP 配置让 TeleAgent 使用外部工具。仅凭 MCP 客户端能力无法推断它同时提供对外模型服务。官方[定价页](https://ta.teleai.com.cn/pricing)列出的微信、企微、飞书等 IM 接入，也不能直接推导出通用推理 API。
- 本仓库 [teleai 设置卡](../src/client/providers/teleai.js) 明确标为按量，[提供方定义](../lib/apikey-providers.js#L1689-L1703)指向 `api-maas.teleai.com.cn`。维持现有卡片的计费含义。不要把 TeleAgent 登录凭据填进开放平台 API Key 栏。

## 核实“直接调用并扣个人积分”的官方入口

[官方客服](https://work.weixin.qq.com/kfid/kfc45246198813a4395)来自[官方发布说明的用户支持入口](https://www.teleai.com.cn/learnMore/newsDetail?newsId=1dc7b5205ac6446f83c0919f08b18780)。也可联系 [teleagent@chinatelecom.cn](mailto:teleagent@chinatelecom.cn)，见[用户协议第 13 条](https://www.teleai.com.cn/doc/anoPahFngfdaAo7m4DGp/ylLY5ekif2kWnq76SP4I)。以下为未发送的咨询草稿。

> 我在本人 Windows 电脑上使用 TeleAgent 个人账号，想从本人自用的本地助手 DSH 发起任务，按本人账户正常扣分，不共享账号或对外提供服务。请问是否支持以下任一方式？
>
> 1. 个人开发者通过官方 API、SDK 或 OAuth 调用内置模型，按 TeleAgent 个人积分结算。
> 2. 本地程序将任务交给已登录的官方桌面端，由桌面端执行并返回结果，例如通过官方 CLI、扩展接口或任务链接。
>
> 若有，烦请提供入口、支持的套餐、能否返回流式结果，以及在用量明细中核对扣分的方法。若只能用独立的星辰 MaaS API Key，也请确认个人积分与开放平台额度是否互通。

**复核范围**　本轮仅核对公开文档和项目代码，未登录、发起付费请求、配置客户端、联系第三方或验证个人账号实际扣分。
