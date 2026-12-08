# 源码对照：远程命令与文件管理的入口

> 用途：让审核者能把 npm 包和仓库里的具体代码对上。npm 版本与提交的对应关系写在最前面；下面每条都带固定提交的行号链接。

感谢提出这条要求。对应关系可以逐字复核，如下。

## npm 0.1.1 对应哪一份源码

- **提交**：`85461c3`（该提交的 `package.json` 里 `version` = `0.1.1`）
- **复现方式**：在该提交上执行 `npm pack --ignore-scripts`，产物 **sha1 = `64d4fcb7c92f6c4e08d5f4cf2484cfe74ae150fc`**，与 npm registry 上 `dsh-everywhere@0.1.1` 的 `dist.shasum` 完全一致。
- **固定快照**：https://github.com/xingzhen199186/dsh-everywhere/tree/85461c3

也就是说，下面这些链接指向的就是 npm 上那个二进制包里的同一份代码，不是"最新 main 大概是这样"。

## 远程命令的入口

1. **手机侧**：`phone_shell` / `phone_shell_output` / `phone_shell_stop`
   - https://github.com/xingzhen199186/dsh-everywhere/blob/85461c3/lib/index.js#L1667
   - 执行通道在 `lib/bridge.js`（轮询协议：`/mini/api/bridge/poll`、`/mini/api/bridge/result`）。
   - **前提**：用户必须在手机上亲手点"允许"开启手机桥（原生确认框，见 `MainActivity.confirmOnPhone`），命令经 Termux 或自连 ADB 执行——两者都要系统级授权，插件无法自行获得。

2. **跨机 A/B（A 的 DSH 操作 B）**：默认全关
   - `lib/index.js#L298-L303`：`agentMode=false`、`agentAllowWrite=false`、`agentAllowShell=false`
   - 每次请求的 `allowShell` / `allowWrite` / `allowManage` 由用户在 A 端逐项打开，入口在 `lib/index.js#L8514` 起；B 端路由在 `lib/server.js` 的 `/mini-remote/remote/*` 与 agent 路由。

3. **手机页不给任意命令**：手机网页没有通用 shell 接口；能执行命令的只有上面那组需要本机确认的桥工具。

## 文件管理的入口

- **浏览（只读）**：`lib/server.js#L3296`，默认只列目录，`files=1` 才列文件；实现在 `lib/browse.js`。
- **建目录**：`lib/server.js#L3861`。
- **上传**：`lib/server.js#L3487`，只落在固定收件目录，不接受任意目标路径。
- **跨机写文件**：`lib/index.js#L8632` 起，`allowWrite=true` 且路径在授权 roots 内才落盘；删除与移动要求模型带 `confirm`。
- **整机迁移（移魂）**：`lib/soul/*`，先出计划再执行，计划绑定目标机的指纹（机器名、路径、`package.json` 哈希）。

## 一点需要说明的版本情况

以上是 npm `0.1.1` 的内容。此后我们加了**请求准入栅栏**（挡跨站调用与 DNS 重绑定，并接入宿主的 `connection.requestRejection`），这部分**尚未发版**。

下一次发版时我会：
1. 打 tag；
2. 在发布页同时写明 tag 与 tarball 的 sha256；
3. 回到这条 issue 补上对应提交，方便按版本复核。

如果你们希望以某一版为准复核，告诉我，我可以先把 `0.1.2` 发出来再回这条。
