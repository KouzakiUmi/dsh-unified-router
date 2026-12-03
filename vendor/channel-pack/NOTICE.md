# 渠道源码、移植与二进制的来源

本目录的基线是 [Ebony-Vinyl/dsh-our-free-model 2.8.0 的 `vendor/channel-pack`](https://github.com/Ebony-Vinyl/dsh-our-free-model/tree/999e9f784ea3ea7a11cae383b142697b1ff2c42f/vendor/channel-pack)。Unified Router 裁剪、修改了渠道源码，并增加了本地模块；构建结果包括 `lib/backend.js` 和 `lib/managed-providers/loomy-login.js`。以下声明分别适用于所指实现，不是对同目录所有文件的统一授权。

| 来源 | 本副本保留的内容 | 上游声明 |
| --- | --- | --- |
| [Jet（iJetLi）](https://gitee.com/iJetLi)，经上述渠道包带入 | 账号池、渠道适配器等 TypeScript 源码；[上游 NOTICE](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/999e9f784ea3ea7a11cae383b142697b1ff2c42f/vendor/channel-pack/NOTICE.md) 记录吸收的渠道提交为 `345f0a07b22713c0ae189ca7d8b97ec4f64626c6`。 | [LICENSE](LICENSE)，`Copyright (c) 2026 Jet`，MIT。 |
| [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/999e9f784ea3ea7a11cae383b142697b1ff2c42f/LICENSE) | 上游再构建时加入的实现，例如 `src/credential-expiry.ts` 与 `src/credit-expiry-window.ts`。 | [LICENSE.OFM](LICENSE.OFM)，`Copyright (c) 2026 Ebony-Vinyl`，MIT。 |
| trae2api | `src/trae-errors.ts` 移植了 Go 的 [`Classify`](https://github.com/connectedGraph/trae2api-web/blob/3aabdaa5b02037469a8b019cf1c41d6261a87f49/internal/upstream/client.go#L61-L92) 和 [`SOLOStreamError.Kind`](https://github.com/connectedGraph/trae2api-web/blob/3aabdaa5b02037469a8b019cf1c41d6261a87f49/internal/upstream/solosse.go#L59-L68)，不是整个代理或冷却状态机。 | [LICENSE.trae2api](LICENSE.trae2api)，`Copyright (c) 2026 connectedGraph`，MIT。 |
| [luckymiaow/trae-mate](https://github.com/luckymiaow/trae-mate/tree/dec60772dc01dbae13f6c925816179e492079c2b/src-tauri/src) | `src/trae-credits.ts` 注明重构自 `checkin.rs`、`credits.rs`；该提交用于核对来源，非原移植版本记录。 | [LICENSE.trae-mate](LICENSE.trae-mate)，`Copyright (c) 2026 TraeMate`，MIT。 |
| [Project Nayuki / QR Code generator（TypeScript）](https://github.com/nayuki/QR-Code-generator/blob/720f62bddb7226106071d4728c292cb1df519ceb/typescript-javascript/qrcodegen.ts) | `src/raccoon-qr.ts` 注明按参考实现结构重写；定位图案、扫描和掩码评分仍有对应片段，不是整库引入。 | [LICENSE.Nayuki](LICENSE.Nayuki) 保留参考实现文件头的许可原文：`Copyright (c) Project Nayuki. (MIT License)`。 |

## COSY 签名实现：直接来源与更早的授权链

`src/qoder-cosy.ts` 的引入记录（本仓库 `6177ab0`）指名 `dsh-qoder-connect` / `qoder2api`，但未记录版本或提交。与之对应的 JS 实现为 [marsma-101/dsh-qoder-connect 的 `cosy.js`](https://github.com/marsma-101/dsh-qoder-connect/blob/22a92d1e9f5b887fcff3a383bd1ccc46ff2ab628/cosy.js)：设备指纹的三个派生函数、`signLegacy`、会话及请求头构造均有对应。该项目的 [LICENSE.qoder-connect](LICENSE.qoder-connect) 原文为 `Copyright (c) 2026 marsma-101`，MIT。此处保留其声明，并不借同名 npm 包推断其他权利人。`lib/managed-providers/qwenwork-cosy.js` 又由本目录的实现移植。

更早的 Go 来源未确认授权链：上述 JS 文件头写 `Ported from qoder2api (MIT) internal/cosy`，但其 [README](https://github.com/marsma-101/dsh-qoder-connect/blob/22a92d1e9f5b887fcff3a383bd1ccc46ff2ab628/README.md) 的 qoder2api 链接仅指向 GitHub 首页。具有相应[指纹实现](https://github.com/Zhengyuuuui/qoder2api/blob/893e24484b8c07bfccf1a3447843c8ce2d51e456/internal/cosy/fingerprint.go)的 Go 仓库在该提交没有独立 `LICENSE`，其 [README 的 License 段](https://github.com/Zhengyuuuui/qoder2api/blob/893e24484b8c07bfccf1a3447843c8ce2d51e456/README.md#license) 原文为：“二次开发基于 [QCCG](https://github.com/wangtufly/QCCG) 的开源协议；请同时遵守原项目 [LICENSE](https://github.com/wangtufly/QCCG/blob/main/LICENSE) 的要求。”[QCCG 的许可证（固定提交）](https://github.com/wangtufly/QCCG/blob/af875b2fffede6393cfacf48e323352b839643ad/LICENSE) 为 GNU GPL version 3。以上不证明实际采用的是哪一版 Go 源码，不能由此断言整个插件适用 GPL，也不能用 JS 项目的 MIT 代替更早来源的授权。再分发相关移植前须核实真实来源与适用条件。

## Qoder WASM：文件来源已核对，再分发许可未核实

`qoder-auth-wasm.wasm` 和 `src/qoder-auth-wasm.wasm` 都与[基线中的二进制](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/999e9f784ea3ea7a11cae383b142697b1ff2c42f/vendor/channel-pack/qoder-auth-wasm.wasm)相同；构建时前者原样复制到 `lib/qoder-auth-wasm.wasm`。三份文件的 SHA-256 均为 `6419471effa631519def7797d76d7ede38b9fcfa9a83c2148c8ef5d43355b43d`。

上游称其为 Qoder 客户端内嵌的模块；在所核对的渠道包提交中未找到针对该二进制的权利人许可或明确的再分发授权。哈希只证明文件相同，不证明有权分发。Jet、OFM、上述签名实现和本项目的 MIT 均不能代替对这个二进制的独立授权；再分发前须取得或核实相应许可，否则应排除该文件。此限制与调用它的 TypeScript / JavaScript 桥接代码分开。
