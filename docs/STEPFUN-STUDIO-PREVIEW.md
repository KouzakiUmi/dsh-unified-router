# 阶跃 AI Studio 原生验证版

在验证分支构建的 Unified Router 中，打开 **Agent → 阶跃 AI Studio（验证版）→ 渠道**，手动输入本人已登录 Studio 的 `Oasis-Token` 值。凭据写入 DSH 宿主凭据库。重新输入会替换同一验证槽；失效后需重新输入。仅对该账号的 Playground 目录开放模型，无离线目录；显式开启提供方及一个模型后再测试。

每一轮在 Studio 新建会话，并把本轮 DSH 文本历史发给它；编辑历史、不同 DSH 会话与并发请求不复用上游会话。工具以提示词协议转换，首版只处理一次一个已声明的工具；带工具时缓冲文本至回合结束。没有图像、额度查询或自动续期。取消会断开传输，Studio 是否立即停止计费需要线上验证。

人工验收：先禁用工具发送短文本、流中取消；再仅启用一个无副作用的测试工具，检查它只被执行一次且模型能复述工具返回的随机值；最后编辑历史并开启新会话，确认没有旧分支内容。不要把账号凭据放入对话或测试日志。

协议对照：[step2api Playground 客户端](https://github.com/minc-nice-100/step2api/blob/6e8db485/step2api/client.py)、[请求构造](https://github.com/minc-nice-100/step2api/blob/6e8db485/step2api/server.py)。本实现直接请求 Studio，不启动桥接服务。
