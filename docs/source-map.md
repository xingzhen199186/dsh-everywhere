# 源码对照：远程命令与文件管理的入口

用途：把 npm 发布包与仓库里的具体代码对上，方便按版本复核。

## npm 0.1.1 对应哪一份源码

- 提交：`85461c3`（该提交的 `package.json` 里 `version` = `0.1.1`）
- 复现：在该提交上执行 `npm pack --ignore-scripts`，产物 **sha1 = `64d4fcb7c92f6c4e08d5f4cf2484cfe74ae150fc`**，与 npm 上 `dsh-everywhere@0.1.1` 的 `dist.shasum` 一致。
- 固定快照：https://github.com/xingzhen199186/dsh-everywhere/tree/85461c3

## 远程命令的入口

| 通道 | 代码 | 前提 |
|---|---|---|
| 手机侧 `phone_shell` / `_output` / `_stop` | `lib/index.js` L1667 | 用户在手机上亲手确认开启手机桥；命令经 Termux 或自连 ADB 执行，两者都要系统级授权 |
| 执行通道 | `lib/bridge.js`，路由 `/mini/api/bridge/poll`、`/mini/api/bridge/result` | — |
| 跨机（A 操作 B） | `lib/index.js` L298–L303 默认 `agentMode` / `agentAllowWrite` / `agentAllowShell` 全为 `false` | 每次请求的 `allowShell` / `allowWrite` / `allowManage` 由用户在 A 端逐项打开（L8514 起）；B 端路由在 `lib/server.js` 的 `/mini-remote/remote/*` |

## 文件管理的入口

| 能力 | 代码 | 边界 |
|---|---|---|
| 浏览（只读） | `lib/server.js` L3296；实现 `lib/browse.js` | 默认只列目录，`files=1` 才列文件 |
| 建目录 | `lib/server.js` L3861 | 只建空目录 |
| 上传 | `lib/server.js` L3487 | 只落在固定收件目录，不接受任意目标路径 |
| 跨机写文件 | `lib/index.js` L8632 起 | 需 `allowWrite=true`，且路径在授权 roots 内；删除与移动要求模型带 `confirm` |
