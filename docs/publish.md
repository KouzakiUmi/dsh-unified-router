# 发布与发布流程

> 面向维护者：CI 与版本发布工作流的实际行为。两个工作流的源码是 [ci.yml](../.github/workflows/ci.yml) 与 [release.yml](../.github/workflows/release.yml)，本文按其实际步骤与校验规则描述。

## CI：触发与步骤

[`ci.yml`](../.github/workflows/ci.yml) 在**推送到 `main` / `master`** 或**提交 Pull Request** 时触发，工作流权限为 `contents: read`，单个 job 超时 15 分钟，运行在 `ubuntu-latest`。

步骤依次为：

1. **检出代码**：`actions/checkout@v4`，`persist-credentials: false`。
2. **准备运行时**：`actions/setup-node@v4`，`node-version: 22`。
3. **安装开发依赖**：`npm install --no-audit --no-fund --legacy-peer-deps`。peer 依赖由宿主提供，本地不安装，因此使用 `--legacy-peer-deps`。
4. **构建并运行测试**：`npm test`（先 `node scripts/build.mjs` 再跑全部测试）。
5. **产物语法与 vendor 残留检查**：`node --check lib/web-host.js` 与 `node --check lib/backend.js`；残留检查在分支推送时以父提交为基准，在 PR 中与目标分支比较。
6. **打包并校验发布产物**：`npm pack --ignore-scripts --json > pack.json`，随后用 `scripts/verify-pack.mjs` 校验，规则见下文「打包校验规则」。校验通过后把 tarball 复制为 `dist/dsh-unified-router.tgz`。
7. **上传构建产物**：仅当事件为 push 且分支是 `refs/heads/main` 时，用 `actions/upload-artifact@v4` 上传 `dist/dsh-unified-router.tgz`，artifact 名为 `build-package`，`if-no-files-found: error`，保留 7 天。

分支推送与 Pull Request 只运行 CI，不产生 Release、不发布 npm。

## 版本标签流程

[`release.yml`](../.github/workflows/release.yml) 只在**推送匹配 `v[0-9]*.[0-9]*.[0-9]*` 的标签**时触发。`release` job 使用 `environment: npm`、超时 30 分钟，权限为 `contents: write` 与 `id-token: write`，并通过并发组 `release-dsh-unified-router` 串行化（`cancel-in-progress: false`），避免多次发布互相覆盖。

流程：

1. **检出代码**。
2. **公开分发第三方材料声明闸门**：`npm run check:redistribution`。NOTICE 必须把两类云知声提示词单独列为“不适用本项目 MIT”，并注明来源与版权归属；缺少任一声明时禁止公开上传/发布。本地开发与本地打包不受影响。
3. **准备 Node 22 运行时**。
4. **校验标签与包版本一致**：读取 `package.json` 的 `version`，要求 `github.ref_name` 等于 `v` 加该版本号，不一致直接失败。
5. **安装开发依赖**与**构建并运行测试**：与 CI 相同的两条命令。
6. **vendor 残留检查**：`npm run check:residue`，与 CI 使用同一静态闸门。
7. **打包并校验发布产物**：与 CI 相同的校验脚本。
8. **写校验和**：`(cd dist && sha256sum dsh-unified-router.tgz > dsh-unified-router.tgz.sha256)`。
9. **创建版本化 GitHub Release**：`softprops/action-gh-release@v2`，`tag_name` 为当前标签，`target_commitish` 为当前提交，上传 `dist/dsh-unified-router.tgz` 与 `dist/dsh-unified-router.tgz.sha256` 两个资产，`fail_on_unmatched_files: true`，`generate_release_notes: true`，`make_latest: legacy`（由 GitHub 按版本与发布时间判定 latest）。
10. **可选 npm 发布**：见下节。

发布前由维护者在本地完成版本号与说明的更新，再推送标签：

```console
git tag vX.Y.Z
git push origin vX.Y.Z
```

标签必须等于 `v` 加 `package.json` 的 `version`。

## 打包校验规则

CI 与 release 工作流使用同一个 `scripts/verify-pack.mjs` 校验脚本，对 `npm pack --ignore-scripts --json` 的输出逐项检查，任何一项不满足即失败：

| 检查项 | 规则 |
|---|---|
| 包数量 | 必须恰好一个包 |
| 包名与版本 | 包名必须是 `dsh-unified-router`，版本号匹配 `^\d+\.\d+\.\d+(-[\w.]+)?$` |
| tarball 文件名 | 文件名不能含路径分隔符，且必须等于 `dsh-unified-router-<版本>.tgz` |
| 必须包含的文件 | `package.json`、`README.md`、`LICENSE`、`NOTICE.md`、`cordis.patch.yml`、`lib/web-host.js`、`lib/client.js`、`lib/backend.js`、`vendor/sensenova-token-plan/index.js`、`vendor/workbuddy/index.mjs`、`vendor/channel-pack/LICENSE` |
| 必须排除的文件 | 停用的 AStudio、Loomy、TeleAgent 实现、专用转接服务和已打入后端的构建期槽位表。任何位于 `src/`、`test/` 下的文件；`scripts/` 仅放行 `package.json.files` 显式列出的文件；任何 `*.tgz`，任何 `*.log` |

两条工作流都会先运行[许可打包回归](../test/packed-notices.test.mjs)：它用 `npm pack --dry-run --ignore-scripts --json` 生成清单，交给[许可材料检查](../scripts/check-packed-notices.mjs)逐项核对。发布前也可将实际 `npm pack --json` 的输出交给同一检查。此检查只验证文件是否随包，不判断再分发授权。Release 在打包前额外运行 `npm run check:redistribution`；[NOTICE 中的三类第三方材料](../NOTICE.md) 必须单独声明“不适用本项目 MIT”、来源与版权归属，否则禁止公开上传/发布，但不阻塞本地开发或本地打包。`package.json` 的 `files` 白名单是打包内容的来源，改动发布内容时同步更新该白名单。

## 可选：npm 发布

npm 发布是**可选**步骤，由仓库变量 `PUBLISH_NPM` 控制：只有当 `vars.PUBLISH_NPM == 'true'` 时，工作流才安装 Node 24 运行时并执行发布步骤；未开启时只产出 GitHub Release。

发布使用 **GitHub OIDC Trusted Publishing**，绑定本工作流：

- job 声明 `id-token: write`，`environment: npm`；npm 侧的信任绑定（owner、repository、workflow filename `release.yml`）须与本工作流一致。
- 发布脚本显式指定公共 registry `https://registry.npmjs.org/`，不生成空的令牌认证项；身份令牌由 GitHub 自动提供，不写入日志或仓库。
- 发布前先查 registry：`npm view <包名>@<版本> version --json --prefer-online`。**已存在该版本则跳过发布**；registry 返回非 `E404` 的错误则直接失败，不尝试发布。
- 发布命令为 `npm publish ./dist/dsh-unified-router.tgz --access public --ignore-scripts --json`。
- 发布后核验可见性：直接读取官方 registry 的包元数据，每 10 秒查询一次，最多 60 次；读到该版本即成功。读取失败或版本尚未可见时继续等候。窗口耗尽时先到 registry 核对实际状态，再决定是否重跑原标签的工作流。

## 固定下载地址

GitHub Release 的资产名固定为 `dsh-unified-router.tgz`，配套校验和资产为 `dsh-unified-router.tgz.sha256`。版本号由**标签**携带，因此固定下载地址按标签拼出：

```
https://github.com/KouzakiUmi/dsh-unified-router/releases/download/v<版本>/dsh-unified-router.tgz
```

`npm pack` 生成的 tarball 文件名带版本号（`dsh-unified-router-<版本>.tgz`），工作流在重命名上传前校验该文件名。

## 发布前清单

1. **版本号**：更新 `package.json` 的 `version`，版本号满足语义化格式（工作流校验 `^\d+\.\d+\.\d+(-[\w.]+)?$`）。
2. **更新记录**：在 [changelog.md](changelog.md) 增补本次变更条目。
3. **本地回归和实际包**：运行 `npm test`、三份入口的 `node --check` 及残留检查。以 `npm pack --ignore-scripts --json` 生成的实际 tarball 核对许可、权限和文件白名单；排除 `src/`、`test/`、压缩包和日志，`scripts/` 只允许清单中点名的维护命令。
4. **提交与 CI**：先推送 `main`，确认对应提交的 CI 通过。
5. **npm（可选）**：确认仓库变量 `PUBLISH_NPM` 与 npm Trusted Publisher 绑定，核实候选版本未被占用。
6. **标签与核验**：标签必须等于 `v` 加包版本、指向通过 CI 的提交。推送后核对 Release 工作流、两份资产和官方 npm 的版本与完整性。

本地测试通过不等于已发布；发布结果以标签对应的 Actions 状态、GitHub Release 资产与 npm registry 的实际返回为准。
