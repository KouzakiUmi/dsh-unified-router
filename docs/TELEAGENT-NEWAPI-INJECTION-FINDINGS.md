# TeleAgent 3.2.0 主模型选择、配置加载与 401 复核

2026-12-12 · Windows x64 · 回应[本轮五个问题](TELEAGENT-NEWAPI-INJECTION-PROMPT.md) · 接续[第二轮复核](TELEAGENT-NEWAPI-CONFIG-FINDINGS.md)

**优先排查主模型有没有选定。** 第三节样例只声明了 `provider` 和 `small_model`，缺少顶层 `model`，也没有附各轮的提示请求体。前者配置可用服务商，后者配置辅助模型。两者都不能保证主对话选中某个服务商。后端有一条取首个可用模型的路径，它能解释为什么出现 Ollama、Ark、OpenAI 等不同结果。哪几次真正走了这条路径，仍需同轮日志确认。

**401 单独追踪。** 现有错误字符串能确定有客户端 SDK 格式化的痕迹，无法证明发出的认证头或凭据类型。刷新登录态成功也不能证明推理授权成立。不要把“选中了哪个模型”和“目标接受了什么凭据”放在一组变更里验证。

## 一、先按三种日志给试验分类

在自建实例已有日志中按同一次任务关联下列原文。先确认实例和任务归属，避免把桌面客户端的成功记录、历史请求、标题生成与本轮主对话混在一起。

| 日志片段 | 对应分支 | 可以据此判断什么 |
| --- | --- | --- |
| `resolveModel, return direct model:` | 两个 ID 都非空 | 本轮解析器采用直接传入的值。来源可能是请求，也可能是补入的 Agent 设置。不能据此推断 provider 已正确注册或认证。 |
| `resolveModel, return config model:` | 读取有效配置的 `model` | 取到能按首个 `/` 分成两个非空部分的主模型。仍应区分全局配置、启动配置和环境覆盖。 |
| `resolveModel, return first model from provider:` | 枚举注册表 | 本轮没有采用直接模型或有效的配置模型，取首个有模型的 provider 的第一项。**即使 provider 配置正常加载，也能进入这里。** |

若没有任何一条，先记为未知。日志级别、异步处理、绑定失败和其他处理路径都可能导致缺失。若主对话稳定打印同一个 direct/config 目标，却仍报其他提供方的错，先找是哪项操作失败；此时仅靠 map 顺序无法解释。

### 关键差异：同名的 model 有两种形状

以下只展示本地测试用的选模字段，均为虚构名称，省略消息内容。两种写法适用于不同对象。

| 对象 | 字段片段 | 含义 |
| --- | --- | --- |
| 启动配置 `config.Info` | `"model": "fixture-b/two"` | 默认主模型 |
| 启动配置 `config.Info` | `"small_model": "fixture-b/tiny"` | 辅助模型，有独立解析器 |
| 本地 HTTP 提示请求 `hertzserver.promptBody` | `"model": {"providerID":"fixture-b","modelID":"two"}` | 本轮主模型。两个字段都在 `model` 对象内。 |

`promptBody` 顶层没有 `providerID`、`modelID`。若之前复用了其他协议的扁平结构，这两个字段就不会按上面的嵌套结构绑定。把启动配置的字符串直接放进请求的 `model` 也不符合类型。原文没有实际请求体，因此这是待核对项。

**容易忽略的半填情况。** `preparePromptTurn` 在两个输入 ID 均为空且合并后的 Agent 有模型引用时，才把 Agent 的两个 ID 一起补入。只填一个 ID 既不触发这次补全，也不满足 direct 分支。进入 `resolveModel` 后仍可采用配置模型或首项回退。

### 为什么反复运行会变

- `parsePromptSubmission`（RVA `0x1429ca0`）调用 Hertz `BindJSON`。`0x1429ed3` 读取嵌套模型对象，缺席时将两组字符串置空。`preparePromptTurn` 在 `0x1135700` 合并 Agent 配置，`0x1135783` 起检查两个 ID，再于 `0x1135818` 调用 `resolveModel`。
- `resolveModel`（`0x1139de0`）先检查直接值，再读 `config.Info.Model`（偏移 `+0x10`）。剩余路径对 `defaultRegistry` 做 `All() []provider.ChatProvider` 接口断言，`0x113a1d9` 取列表，跳过模型列表为空的 provider，选中首个非空项。
- 本构建的 `einoprovider.(*Registry).All`（`0xd9c700`）在读锁下经 `runtime.mapIterStart / mapIterNext` 遍历 map 并构造切片，未见排序。[Go 规范](https://go.dev/ref/spec#For_range)明确说明 map 的遍历顺序没有保证，同一进程连续遍历也可能变化。该解释要求本轮实际使用此注册表并进入首项回退。它不能证明历史运行都满足这两个条件。

### 离线对照结果

用 Go 1.27.4 建了最小模拟，采用标准库 JSON 绑定、三个虚构 provider、相同的 map 和独立的 `small_model`。不设置 Agent 覆盖。每行 1,000 次，无网络。这里复现的是分支行为，**没有运行 TeleAgent 后端**。

| 测试条件 | 此次结果 |
| --- | --- |
| 主模型缺省，请求无模型 | 首项 A / B / C 分别 723 / 143 / 134 次 |
| 主模型缺省，请求把两个 ID 放在顶层 | 首项 A / B / C 分别 767 / 110 / 123 次 |
| 请求使用嵌套模型对象 | 1,000 次 direct，全部为 B |
| 请求把 model 写成字符串 | 1,000 次标准库类型绑定失败，实际 Hertz 的错误响应未测 |
| 请求无模型，配置有主模型 | 1,000 次 config，全部为 B |

这些计数只说明首项可变，不能当作概率或负载均衡规则。最有判别力的对照是固定自建测试配置和请求内容，只变更模型选择字段，使用本地模拟服务商，不引入真实账号或远端请求。

## 二、启动顺序与配置结构

**这里有两个名字相近的加载器。** `bootstrap.Initialize` 的 `0x13649ab` 先调用 `env.loadEnvFromStdin`，`0x13649e0` 再调用 `shared/config.Load`。读取 `TELEAGENT_CONFIG_CONTENT` 的模型配置代码位于另一处 `infra/config.(*Repository).Load`（`0x117fc00`）。不能仅凭前两个调用的先后来断言全部模型注册已完成。

| 读取阶段 | 这个版本的行为 |
| --- | --- |
| 基础配置 | 先调用 `loadGlobalConfig` 并合并，随后读取启动 JSON。 |
| 解析 | `parseConfigJSON`（`0x1183880`）先识别 UTF-8 BOM，再用 `encoding/json.Unmarshal` 解入嵌有 `config.Info` 的临时结构。若整体解码失败，记录 `[config] json unmarshal failed:` 并返回空指针。调用方跳过该层，仍保留之前的配置。 |
| 服务商合并 | 成功后合并配置，另行提取、合并、解码 provider 子树。`[config] provider %q marshal failed:` 与 `[config] provider %q parse failed:` 属于这个阶段，和整层解码错误分开看。 |
| 最后覆盖 | `applyEnvOverrides`（`0x1186600`）读取非空的 `TELEAGENT_MODEL`、`TELEAGENT_SMALL_MODEL`、`TELEAGENT_LOG_LEVEL`、`TELEAGENT_DEFAULT_AGENT`，分别对应 `model`、`small_model`、`logLevel`、`default_agent`。核对是否存在覆盖即可，无需导出环境。 |

**关于空对象。** `agent: {}` 符合临时结构的 `map[string]json.RawMessage`。`mcp`、`keybinds`、`formatter`、`watcher` 不在这个 `config.Info` 类型内，标准 [Go JSON 解码](https://pkg.go.dev/encoding/json#Unmarshal)默认忽略未知字段。它们可能另有消费者。`lsp: false` 也有专门的 `LSPConfigMap.UnmarshalJSON` 支持。未见仅因空 `agent` 或 `mcp` 就丢弃整个对象的依据。字段类型错误或无效 JSON 则不同。

已确认以上同步调用顺序。现有证据尚不能排除其他异步任务，但也没有证明存在“先请求、后加载”的竞态。第三节同时改变了地址、头和值，且没有同一输入的重试分组，无法把结果归因于某一个变量。

## 三、401 文本能证明什么

提问中的内层文案与二进制内 `error, status code: %d, status: %s, message: %s` 格式串一致。两个函数都引用了同一串，分别是 go-openai v0.1.2 的 `(*APIError).Error`（引用点 `0xd5a419`）和 Eino OpenAI 组件 v0.1.13 的同名方法（`0xd80139`）。同一文件中未找到完整的 ASCII 字面量 `Invalid API Key`。这与 SDK 将错误消息填入模板的行为相符，无法唯一确定调用点、外层 `internal_error` 的生成方或原始上游响应体。

[HTTP 401](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5.2)只能证明目标资源没有接受该次认证。日志里打印的是启动器持有的地址，二进制里字符串的出现次数无法证明实际出站头。**“Bearer 认证已确认”“一定要换取另一把 Key”“旧地址直接导致本地回退”均应保留为未证实。** 当前没有确认的独立推理授权契约。刷新令牌也不应当作只读健康检查。本轮没有尝试复用内置密钥、转换登录令牌或探测私有换票接口。

## 四、模型名称与标题任务

- **按 ID 找名称时，当前目录优先。** 渲染包的 `KH` 先查当前目录，再查本地 `E3`。`c8e` 在目录非空时直接采用目录列表，空目录才取本地表。反向按名称查 ID 的 `a8e` 则合并两边的候选。用原函数和合成目录验证，`chat-pro` 有目录时显示「智能」，无目录时显示「旗舰」；反查「旗舰」同时得到 `chat-flagship` 与 `chat-pro`。应保存 ID，不能用展示名唯一反推。
- **内部模型另走预置规则。** `chat-lite` 等三个内部条目在组装内部注册表时优先保留，详见[第二轮离线验证](TELEAGENT-NEWAPI-CONFIG-FINDINGS.md)。列表回退、显示名解析和内部注册表是三项不同操作。
- **标题确实会用小模型解析器。** `app/session.(*Processor).ensureTitle` 在 `0x112e67a` 调用 `resolveSmallModel`，后者读 `config.Info.SmallModel`（`+0x18`）。另一条 `turnadapter/title.Adapter.generateTitle` 在 `0x10f8a24` 调用 `modelregistry.ResolveSmallModel`。这证明了辅助用途；具体某次是否生成标题、最终是否用上 `chat-lite`，仍取决于有效配置和实际执行路径。

## 五、下一次交接只需这几项

每次试验一行，保留匿名轮次、主对话或标题等任务类型、请求 `model` 的类型和两个 ID 是否齐全、是否有配置错误、三类选模日志中的哪一类、最终 provider/model 与状态码。没有记录的列填未知。不要转发原始请求、令牌、账号、响应正文或用户会话。

- 若出现 **first**，先解决主模型选择问题，不要用该轮错误判断另一家服务商的认证。
- 若出现 **config** 但选择值意外，检查基础配置和最后的环境覆盖。
- 若出现 **direct** 且目标与预期一致，后续同轮主请求仍返回 401，就把它独立记录为授权未验证。此时继续修改 `agent`、`mcp` 或等待启动不会提供新的认证证据。

## 附录：Go 模型配置字段表

本机 `super-agent-code/bin/TeleAgent.exe` 的 SHA-256 为 `b87c02d96d0c3f3b2b9cceec13ba8aff7c085377c07450ab23ac592595ce646b`。以下按该构建的 Go 类型元数据提取，从 `config.Info` 递归到 19 个结构、116 个字段。左侧为 JSON 名称，右侧为 Go 类型。`*` 表示指针，`[]` 表示数组或切片。类型表无法确定业务层全部必填条件，`omitempty` 是编码选项。开放的 `options`、原始 JSON 和自定义解码器不能据此穷举。`LSPConfigMap` 另支持布尔值或按名称索引的 `LSPServerConfig` 对象。

<details>
<summary>展开完整字段表</summary>

```text
config.Info {
  $schema                   *string
  logLevel                  *string
  model                     *string
  small_model               *string
  default_agent             *string
  username                  *string
  plugin                    []string
  instructions              []string
  disabled_providers        []string
  enabled_providers         []string
  command                   map[string]interface {}
  agent                     map[string]config.AgentConfig
  provider                  map[string]config.ProviderConfig
  permission                json.RawMessage
  server                    *config.ServerConfig
  compaction                *config.CompactionConfig
  experimental              *config.ExperimentalConfig
  share                     *string
  autoupdate                interface {}
  lsp                       config.LSPConfigMap
}

config.AgentConfig {
  name                      string
  description               *string
  mode                      string
  hidden                    bool
  temperature               *float64
  topP                      *float64
  prompt                    *string
  model                     *string
  options                   map[string]interface {}
  steps                     *int
  disable                   bool
  skills                    []skill.Source
  permission                json.RawMessage
}

skill.Source {
  dataPath                  string
  metaPath                  string
}

config.ProviderConfig {
  name                      string
  npm                       string
  api                       string
  env                       []string
  options                   map[string]interface {}
  models                    map[string]config.ModelConfig
  blacklist                 []string
  whitelist                 []string
}

config.ModelConfig {
  id                        string
  name                      string
  family                    *string
  status                    string
  release_date              string
  capabilities              config.CapabilitiesConfig
  limit                     config.LimitConfig
  cost                      config.CostConfig
  options                   map[string]interface {}
  headers                   map[string]string
  reasoning                 *bool
  temperature               *bool
  tool_call                 *bool
  attachment                *bool
  modalities                *config.ModalitiesFlatConfig
  interleaved               interface {}
  provider                  *config.ModelProviderOverride
  variants                  map[string]interface {}
  context_over_200k         *config.ExperimentalOver200KConfig
}

config.CapabilitiesConfig {
  temperature               bool
  reasoning                 bool
  attachment                bool
  toolcall                  bool
  tool_call                 bool
  input                     config.ModalitiesConfig
  output                    config.ModalitiesConfig
  interleaved               interface {}
}

config.ModalitiesConfig {
  text                      bool
  audio                     bool
  image                     bool
  video                     bool
  pdf                       bool
}

config.LimitConfig {
  context                   int
  input                     *int
  output                    int
}

config.CostConfig {
  input                     float64
  output                    float64
  cache                     config.CacheConfig
  cache_read                float64
  cache_write               float64
  context_over_200k         *config.ExperimentalOver200KConfig
}

config.CacheConfig {
  read                      float64
  write                     float64
}

config.ExperimentalOver200KConfig {
  input                     float64
  output                    float64
  cache                     config.CacheConfig
  cache_read                float64
  cache_write               float64
}

config.ModalitiesFlatConfig {
  input                     []string
  output                    []string
}

config.ModelProviderOverride {
  api                       string
  npm                       string
}

config.ServerConfig {
  port                      *int
  host                      *string
}

config.CompactionConfig {
  auto                      *bool
  prune                     *bool
  reserved                  *int
}

config.ExperimentalConfig {
  disable_paste_summary     *bool
  batch_tool                *bool
  openTelemetry             *bool
  primary_tools             []string
  continue_loop_on_deny     *bool
  mcp_timeout               *int
  prompt_engine             *string
  shell_engine              *string
  policy                    *config.PolicyConfig
}

config.PolicyConfig {
  tool_repetition           *config.ToolRepetitionPolicyConfig
}

config.ToolRepetitionPolicyConfig {
  enabled                   *bool
  max_warnings_per_run      *int
}

config.LSPServerConfig {
  command                   []string
  extensions                []string
  initialization            map[string]interface {}
  disabled                  bool
}
```

</details>
