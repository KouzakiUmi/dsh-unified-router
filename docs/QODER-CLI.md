# Qoder 中国版：独立 CLI 模型目录

设置页优先读取已连接账号的结构化目录；未能读取时，才调用本机官方独立 CLI 的 `--list-models`。这个命令查询的是 **CLI 当前登录账号**，不代表账号池中每个账号。打开模型页时可能补拉一次，手动「刷新目录」也走这条链。安装 CLI 不是使用结构化目录或已有缓存的前提。

## 命令与安装位置

[官方模型文档](https://docs.qoder.cn/cli/models) 和[命令参考](https://docs.qoder.cn/cli/cli-reference)把无界面查询写作 `qodercn --list-models`。在已核实的 Windows 原生安装中，`qodercn` 是调度脚本，真正的可执行文件叫 `qoderclicn.exe`；在终端可直接检查：

```powershell
Get-Command qoderclicn.exe -CommandType Application
qoderclicn.exe --version
qoderclicn.exe --list-models
```

插件优先找当前系统用户的 `~/.qoder-cn/bin/qoderclicn/`，再找 PATH 中明确的绝对目录。Windows 使用原生 `qoderclicn.exe`，Linux/macOS 识别原生 `qoderclicn` 或 `qodercn`；官方 Windows、[Unix 安装脚本](https://static.qoder.com.cn/qoder-cli-cn/install.sh)的发行文件名均为 `qoderclicn`（Windows 有 `.exe` 后缀）。插件不调用 shell、npm 脚本、Windows 调度脚本或 IDE 内部 worker。PATH 须来自可信安装；仅凭文件名和原生文件格式不能认证发布者。

没有独立安装时，先看是否已有可用的完整缓存。需要安装或升级请见[官方安装与升级](https://docs.qoder.cn/cli/installation)；只有 CLI 明确提示未登录时，才需用户自行在终端运行 `qoderclicn login`。插件不安装、不更新、不代登录、不读取账户凭据文件。

## 当前发行核对（2027-01-02，UTC+8）

[官方发布清单](https://static.qoder.com.cn/qoder-cli-cn/channels/manifest.json)的 `latest` 为 **1.2.9**。本轮下载并静态核对了 Windows amd64 原生包：`client_version` / `business_version` / `Cosy-Version` 均为 `1.2.9`，`client_type=5`、`business_product=cli`、`business_type=agent`、`scene=assistant`；目录接口仍为 `/algo/api/v2/model/list`，设备码轮询、续期与账号选择端点仍存在。推理与目录请求已采用该身份，但未使用真实账号联调。

官方《Kimi-K2.8-Preview 模型下线公告》确认 `kmodel` 对常规账号自 2026-12-15 00:00、Service Account 自 2027-01-01 00:00 下线。插件已从兜底表、实时目录、CLI 合并和旧缓存恢复中过滤该 key；只含该条目的旧输出不再被当作有效完整目录。

## Windows 原生版实测（2026-12-04，UTC+8）

- [国内官方发布清单](https://static.qoder.com.cn/qoder-cli-cn/channels/manifest.json)当时的 `latest` 为 **1.1.105**，发布日期为 2026-12-03（UTC）。Windows amd64 标准包是 [Bun 原生发行包](https://static.qoder.com.cn/qoder-cli-cn/releases/1.1.105/qoderclicn-windows-x64.zip)，不是同架构的 Node SEA `legacy` 变体。
- 标准 ZIP 的 SHA-256：`4b12c0e9d53b666c3b7431fc37745aa8a6a2da7919178724f2049b72128421c2`，与发布清单相同。包内 `qoderclicn.exe` 的 SHA-256 为 `2237abdd3d80d3071c5a31f25b944f356bb6773ebba5af68c2d8ce0c85e609d6`，Windows Authenticode 显示 `Valid`，签署者为 `BRIGHT ZENITH PRIVATE LIMITED`。
- 独立目录中的二进制：`--version` 返回 `1.1.105`，`--help` 列出 `--list-models`。使用空 HOME/配置时，目录查询退出码为 1，stdout 为空，stderr 提示 `Not logged in`。当前用户原有 CLI 登录则查询成功：退出码 0、stderr 为空、stdout 182 字节。
- 成功输出是 **`MODEL` 单列**，以下是同一次输出的节选。15 行全部只有展示名，没有 key 列、括号后缀、倍率或上下文字段：

  ```text
  MODEL
  Auto
  Fast
  Qwen4-Max
  Qwen3.8-Max
  Qwen3.8-Flash
  MiniMax-M4
  Step-5
  ```

  用当时的策展映射可识别 **13/15** 行。`MiniMax-M4`、`Step-5` 没有可唯一对应的已知请求 ID，均跳过；不会把后者当成 `Step-5-Preview`。不同账号、日期、版本可能得到不同结果；这不是通用免费模型清单，也不是推理、计费或订阅权益验证。

## 展示名、调用 ID 与缓存

| CLI 证据 | 插件处理 |
| --- | --- |
| 旧格式 `显示名 (key)` | 使用当前行明确给出的 key；已知 key 保留策展能力，表外 key 不编造窗口、价格或思考档。 |
| 只有 `Auto` / `Fast` | 使用已知路由 ID `auto` / `fast`，不从路由名推算价格。 |
| 其余纯展示名 | 只在完整历史目录与策展表的**精确名称**唯一对应同一个已知请求 ID 时采用。只对当前 CLI 真正列出的行作匹配，不把整张旧表混入此次结果。 |
| 名称不明、重名或 ID 冲突 | 不猜 ID；尚有可信行则展示这部分，并提示不能确认完整清单；完全没有可信行则保留上次完整目录，没有缓存才使用策展。 |
| 表头/格式变化、空表、缺少程序、超时或未登录 | 不用错误消息充当模型。诊断区分上述情况；保留完整缓存，没有缓存才用策展。 |

**当次读取成功不等于可以剪除用户偏好。** 只要依赖历史名称映射、漏掉条目或存在重复，就不能用这份表证明某个 ID 下架。已识别的本轮子集可以展示为远端结果，但不覆盖上次完整的内存或磁盘目录，也不剪掉模型开关；随后的失败或重启仍能回到完整缓存。

CLI 只执行 `--list-models`，进程运行预算为 25 秒。超时、运行器收到中止信号（包括插件卸载）或输出超限时丢弃不完整结果。关闭设置页或取消一次界面读取，并不保证后台刷新进程立即终止。

## 上下文档位

CLI 文本不提供模型规格。200K、400K、1M 等档位只在对应模型已有证据时展示：结构化目录优先读取 `context_config`，其次是 `available_context_windows` 及其中的 `default_context_window`（也支持驼峰字段）。只有一个档位就不补造其他档位。设置页和独立后端输入栏使用同一份已确认档位，修改只影响该模型的上下文设置。

## DSH 账号鉴权与推理替换是两项验收

本机 Windows、DSH LLM `0.2.3-alpha.3`、2026-12-04（UTC+8）的结果：

| 核验层 | 实际输入和结果 | 不能由此推出 |
| --- | --- | --- |
| DSH 账号身份（在线） | 在隔离的 Cordis 宿主中加载同版本的本地凭据服务，用本插件账号池选出一个启用账号。用 DSH 自身标识请求一次 Qoder CN 用户信息：`HTTP 200`，服务端用户 ID 与所选凭据中的 ID 相同。没有续期或切换账号。 | 这证实一个既有账号的登录可用，不代表第二个账号、模型权限或推理。 |
| DSH 消息和工具协议（离线） | [可复现的宿主回放](../test/manual/qodercn-dsh-replay.cjs)在真实 `LlmRuntime` 注册工作区 `qodercn` 适配器；签名模块排除，仅以内存响应代替上游。DSH 收到带原 ID 的工具调用，下一轮带回相同 ID 和随机结果；送到编码前的系统提示原文不变。三次收尾分别为 `tool-calls`、`stop`、`aborted`，取消后底层流也收到关闭。 | 这是宿主协议测试，不是 Qoder 模型生成了回复、执行了工具或停止了计费；没有发起模型网络请求。 |
| 社区直连候选（审阅） | 已核对 `@magpie-community/opencode-qoder-auth@0.2.89` 的发行内容。工具定义、结果关联和流事件可独立处理；候选还会改写部分宿主身份文本来改变服务端的排队或拒绝结果，这不属于消息格式转换，未移植。 | 未向模型网关实测原样 DSH 身份的候选，不能断言它一定被拒，也不能用候选项目的成功记录替代 DSH 验收。 |

`qoderclicn status -o json` 的这一版只提供登录状态和展示名等信息，没有可与 DSH 账号池比对的稳定用户 ID。[SDK 的本机认证](https://docs.qoder.cn/cli/sdk/authentication)代表 CLI 当前用户；[Agent SDK](https://docs.qoder.cn/cli/sdk/overview)由 CLI 运行工具循环，不等价于按 DSH 本轮所选账号发一次模型请求。**原 OFM 推理路径未被替换**；切换条件是同一账号、保留 DSH 原始身份的候选传输实际完成指定模型回复、工具往返与取消。未满足时不改现有账号和渠道开关。

只复跑上表的**离线**一行：在本机 DSH Desktop 提供运行时环境的 PowerShell 中，从仓库根运行（不需登录）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE .\test\manual\qodercn-dsh-replay.cjs | Out-Host
```
