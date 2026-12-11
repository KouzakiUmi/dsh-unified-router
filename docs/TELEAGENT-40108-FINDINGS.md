# TeleAgent 3.2.0 的 40108 与启动环境复核

2026-12-12 · 第四轮交接 · Windows x64 · [上轮选模与配置复核](TELEAGENT-NEWAPI-INJECTION-FINDINGS.md)

**当前状态**　接手方已修正主模型选择。四组请求均报告 `{"code":40108,"message":"invalid token"}`，没有再随机选到其他提供方。本轮回查了同一构建的错误处理、配置类型和启动器，未重发真实请求。

**结论**　客户端将 `40108` 识别为登录态相关业务码。存在明确的“从错误响应体读出 code 和 message”路径。四组同码不能单独证明四种配置实际产生了四份不同的出站请求，也不能证明存在一把只在启动时取得的独立密钥。

## 1. 谁产生了 40108

| 层次 | 复核结果 |
| --- | --- |
| Go 后端接收错误 | `infra/llmerror.Classify` 的 `*openai.RequestError` 分支在 RVA `0x10ccda1` 调用 `errors.As`。匹配后取 `HTTPStatusCode` 和 `Body`，在 `0x10cce20` 调用 `ProviderErrorFields`。 |
| 解析业务码 | `ProviderErrorFields`（`0x10cd400`）对响应体做 JSON 解码，`0x10cd4c8` 取顶层 `code`，`0x10cd503` 起取 `message`。有非空消息时可直接返回。该分支能直接读取本轮样例，无需在客户端写死 40108。 |
| 传递给界面 | `llmerror.Info` 分开保存 `StatusCode`、`ResponseBody`、`ResponseCode`。`(*Info).ToMessageError`（`0x10cd2e0`）将它们分别传给消息错误对象。 |
| 前端显示 | 渲染包函数 `e9` 读取 `responseCode`，把 `40108`、`40109` 归为一组。`Oxe` 给原消息追加 `session.loginExpiredPrompt` 对应的本地化提示。这个提示不能证明服务器判断的是令牌过期。 |

在该 Go 文件里没有搜到 ASCII `40108` 或完整的示例 JSON。渲染端主包中四处 `40108` 命中均用于分类或界面操作判断。结合上面的正向数据流，现有证据更支持客户端解析了收到的业务错误。**无法仅凭这份 JSON 定位最初生成它的服务器、网关或具体服务端函数。** 若样例来自最终界面而非原始响应，也无法仅据此确定这次经过了哪个 SDK 错误分支。

**离线验证**　单独运行安装包的 `$a`、`e9`、`Oxe`，用本地占位函数代替翻译服务。数字 `40108`、字符串 `"40108"`、数字 `40109` 放入 `responseCode` 时均命中。只提供 HTTP 状态 401、把 40108 放入 `statusCode`、只给消息文字或设 `responseCode=401` 均不命中。提示拼接断言也通过。检验只覆盖错误显示逻辑。

### 实际 URL 与请求头的证据边界

[第三轮记录](TELEAGENT-NEWAPI-INJECTION-PROMPT.md)包含启动器报告的基础地址和此前一轮自建请求的目标。它们不能代替本轮四次请求的传输记录。本轮材料没有同一次请求的最终 URL、实际请求头清单、HTTP 状态或服务端请求编号。**这几项均未确认。** 业务码 `40108` 也不能直接换算为 HTTP 401。

如要核实错误归属，可让服务方按时间及脱敏请求编号确认命中的服务、HTTP 状态和拒绝原因类别。交接只保留匿名轮次、操作类型、状态码、业务码和诊断结论，不需要令牌、密钥、请求头值或会话正文。

## 2. ProviderConfig.env 的含义

该构建 `config.ProviderConfig` 的 `env` 声明为 `[]string`，`options` 为 `map[string]interface {}`。二者是平行的可选字段。类型定义没有规定读取优先级，也没有把任何特定变量绑定到 `NewApi`。即使一个自配服务商使用环境变量，也不能据此推断另一个服务商的鉴权实现。

未确认 `NewApi` 通过 `env` 获取凭据，也没有经证实的专用变量名。官方[接入 TeleAgent 指南](https://www.teleai.com.cn/doc/efishKT14hYeEVR1FvYN/KoM0ZAIbiP6UkC0y1LHA)说明了用户自行配置开放平台 API Key 的方式，未说明桌面内置模型的独立授权契约。

## 3. additionalEnv 的实际职责

核对 `app.asar` 内 `@teleai-agent/server-mix` 的 `ServerManagerMix`。其选项注释明确说明该项用于非 Electron 启动器的运行时覆盖，示例是 Web 服务端。字段可选，构造时缺省为空对象。它的通用职责是由调用方补充运行环境，字段自身没有固定内容。

- 普通子进程分支将合并后的完整配置通过 stdin 交付，另外构造最小系统环境。
- 托管运行时分支将过滤过的环境映射传给运行时的启动方法。
- 主进程字节码中 `additionalEnv` 的 ASCII 名称出现一次。名字出现无法说明调用方是否传值、传入哪些字段或这些字段是否用于推理。选项注释也不能排除某个 Electron 调用方显式使用它。

**建议记录为“存在通用覆盖机制，桌面版是否使用及其与本次认证的关系未证实”。** 当前没有依据把 `additionalEnv`、`ProviderConfig.env` 和某个私有密钥串成一条已确认的传递链。

## 复核范围

Go 后端 SHA-256 为 `b87c02d96d0c3f3b2b9cceec13ba8aff7c085377c07450ab23ac592595ce646b`。渲染包 `main-WB1nfB0-.js` 的 SHA-256 为 `24091d9a1c2ae1668afec1d9d584ae54576a0d60ffb3f0816de6e789dc45ef6c`。本轮没有访问账号文件、读取运行中进程环境、获取私有凭据或调用云端推理。
