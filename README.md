<div align="center">

# DSH Everywhere

<p align="center">
  <img src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/promo.webp" alt="DSH Everywhere：鲸鱼娘坐在核心电脑前，能力沿着水流延伸到手机、平板与另一台电脑" width="720" />
</p>

**用手机或另一台电脑，远程使用本机的 DeepSeek Harness。**

[![GitHub Release](https://img.shields.io/github/v/release/xingzhen199186/dsh-everywhere)](https://github.com/xingzhen199186/dsh-everywhere/releases/latest)
[![Node.js](https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24.0.0-brightgreen)](https://nodejs.org/)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.1.5--rc.2%20%3C0.4.0-blue)](https://github.com/deepseek-ai/DeepSeek-Harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.en.md) · [简体中文](README.md)

</div>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#dsh-everywhere-手机-app">手机 App</a> ·
  <a href="#ai-配置向导">AI 配置</a> ·
  <a href="#连接方式">连接方式</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#移魂大法">移魂大法</a> ·
  <a href="#设置页">设置页</a> ·
  <a href="#排障">排障</a> ·
  <a href="#安全边界">安全边界</a> ·
  <a href="#文档">文档</a>
</p>

---

## 这是什么

> [!IMPORTANT]
> **前身说明**：本项目原名 `dsh-mini-remote`。旧包 0.3.0 的 npm 发布被发布扫描拦截、未能上线；项目随后以新包名 `dsh-everywhere` 重建，并按 npm 双用途内容政策补充了 `contentPolicy` 声明与 [DISCLOSURE](DISCLOSURE)。旧的 `dsh-mini-remote` 包已停止更新，详情见 [CHANGELOG 附录](CHANGELOG.md) 与本仓库提交历史。

DSH Everywhere 是一个运行在 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/DeepSeek-Harness) 里的插件，让你用手机或另一台电脑使用本机的 DSH。手机 App 与电脑插件使用同一个名字。

- **手机遥控**：用「单帧」、「聊天」或「完整」模式查看会话、发送指令、回答问题和处理审批。
- **远程窗口**：在另一台电脑打开本机的完整 DSH 界面。
- **A/B 跨机协作**：A 端保留会话和模型，通过 `b_*` 工具读写 B 端文件、执行命令；B 端决定授权范围。
- **多路连接**：支持内网、Tailscale、公网隧道、固定地址和自建中继，也可以让内置 AI 向导帮忙选择。

---

## 快速开始

### 环境

- **Node.js**：`^22.19.0 || >=24.0.0`
- **DSH**：`>=0.1.5-rc.2 <0.4.0`
- **系统**：Windows、macOS 或 Linux

当前版本在 DSH `0.4.0-rc.2` 上完成兼容复核。各版本改了什么，见 [CHANGELOG.md](CHANGELOG.md)。

### 安装

可以从插件市场、npm 命令行、Release 的 tgz、GitHub 仓库或本地目录安装。下面的 `web` 是默认 Profile 名，使用其他配置档时替换成你的名字。

#### 途径一：插件市场（推荐，点几下就行）

1. 点 DSH 顶部导航栏的「插件」，再点右上角「**添加插件**」。
2. 输入框里填包名 **`dsh-everywhere`**，安装源保持默认的「npm 官方源」。
3. 点「安装」，按提示重启或重新加载 DSH。

#### 途径二：命令行（npm 官方源）

```powershell
dsh plugin --profile web add dsh-everywhere
```

#### 途径三：Release 里的 tgz

从 [GitHub Releases](https://github.com/xingzhen199186/dsh-everywhere/releases/latest) 下载 `dsh-everywhere-0.2.1.tgz`，在「添加插件」里选这个文件，或执行：

```powershell
dsh plugin --profile web add C:\path\to\dsh-everywhere-0.2.1.tgz
```

#### 途径四：GitHub 仓库 / 本地目录

```powershell
dsh plugin --profile web add github:xingzhen199186/dsh-everywhere
dsh plugin --profile web add C:\path\to\dsh-everywhere   # 开发者调试
```

> 插件以当前用户的完整权限运行，**只安装可信来源的包**。升级前先在插件页卸载旧版本；暂不支持自动更新。

### 从旧插件 dsh-mini-remote 迁移

**先停用旧插件，不要卸载**，等新插件确认可用后再删。按下面六步做：

1. 在 DSH 插件页把 `dsh-mini-remote` **停用**（开关关掉即可，不要点卸载）。
2. 按上一节任一方式安装 `dsh-everywhere`，装完先不要重启。
3. 迁移已有配置（设备、设置、口令）。**不用装任何东西，也不用记命令**——把下面这段原样发给 DSH 里的 AI：

   > 帮我把旧插件 dsh-mini-remote 的配置迁到 dsh-everywhere。先看环境变量 `DSH_HOME`：设过就以它为根目录，没设才用 `~/.dsh`（Windows：`%USERPROFILE%\.dsh`）。旧目录是它下面的 `dsh-mini-remote/`，新目录是 `dsh-everywhere/`。
   >
   > **只复制下面列出的文件和目录**（配置 + 身份 + 状态，缺一样都会丢东西）：
   > · 设置：`settings.json`（连接方式、隧道、Tailscale、自建中继、飞书…全部设置）、`token`
   > · 名册：`devices.json`（已配对手机和其他电脑）、`remotes.json`（我能连接的另一台电脑）、`b-projects.json`（B 端项目门牌）、`agents.json`（B 端登记摘要）
   > · 身份：`relay-identity.json`（共享固定地址的身份，搬了地址才不变）、`multi-relay.json`（自建多用户中继租约）、`b-identity.json`（B 端身份）、`machine-id`
   > · 状态：`state.json`（绑定的会话与记录），以及 `projects/` 目录
   > · 移魂面板偏好：`souls/prefs.json`
   >
   > **不用复制**：`session-meta.json`、`titles.json`、`subagents.json`（缓存，会自己重建）、`settings.event-types.json`（旧版遗留）、`bin/` 和 `self-update/`（下载组件与安装包）、`multi-relay/`（运行中生成的配置）、`souls/` 里的其他内容（移魂包与快照）以及日志文件。
   >
   > 新目录里已有同名文件或目录的，先备份到新目录下的 `.bak-before-migrate-<日期>/` 再覆盖。旧目录不存在的项目要如实列出，不要创建空文件；复制失败不能算作完成。
   >
   > 这些文件含有凭据。可以在本地读取 JSON 来核对数量，但不要把文件全文、token、secret 或其他字段值写进聊天、日志、提交或新文档。做完告诉我复制、跳过和失败的项目，以及 `devices.json` 里有几台设备。

   AI 只复制清单里的内容，先备份再写入，并在完成后报告结果。

4. **重启 DSH**，让新插件读到这些配置。
5. 在「设置 → 遥控设置」确认配对信息：设备台数应和旧插件一致，二维码、固定地址照旧可用，**手机不必重新扫码**。
6. 确认无误后，再回插件页卸载 `dsh-mini-remote`；旧数据目录也可以删了。

> 为什么可以直接复制：设备凭据、设置结构和认证方式都没变，AI 只复制清单里的内容，不转换格式；旧目录会保留到确认迁移完成。
>
> **这一段只适用于同一台电脑换插件。** 如果你要把整套 DSH 搬到另一台电脑，请用「移魂大法」（soul 导出 / 注入）；照这里复制身份文件会让两台机器抢同一个固定地址。

### 包内内容与按需下载

- **npm tgz 约 2.5 MB，不含任何可执行文件**。`frpc.exe` 和 `relay-server` 不随包发布，改由本仓库和 Releases 提供。
- **首次使用 Cloudflare 隧道**：自动下载 cloudflared（约 50 MB），来源是 Cloudflare 官方 GitHub 发布页，含镜像兜底。
- **首次开启自建中继**：自动下载 frpc（约 16 MB），来源是本项目 Releases，下载后按源码中钉死的 SHA-256 校验，不匹配就删除。
- 插件具备远程命令、文件读写、屏幕操作和隧道等**双用途能力**。合法用途、默认开关和授权边界在 [package.json](package.json) 的 `contentPolicy` 与 [DISCLOSURE](DISCLOSURE) 中公开声明。

### 启动与服务确认

1. 重启 DSH 服务（关闭当前 `dsh web` 窗口并重新运行）。
2. 查看控制台启动日志。插件会输出初始化信息与本机监听端口：

   ```text
   [dsh-everywhere] 已启动：http://127.0.0.1:3090/mini
   ```

3. 打开 DSH 桌面端界面，进入「设置」→ 左侧导航选择「遥控设置」，查看配对二维码与连接详情。

> **手机端有两种形态：浏览器网页，或 Android 应用 DSH Everywhere。** 网页扫码即可用，所有手机都能开；Android 应用额外提供锁屏通知、快捷审批、系统分享和内置 Tailscale，详见 [DSH Everywhere 手机应用](docs/DSH-Everywhere.md)。页面也可以「添加到主屏幕」，图标打开时为全屏显示，实际仍由浏览器运行。更换手机或清除浏览器数据后，需要重新扫码配对。
>
> 同一地址也能在 PC 浏览器中打开；开启「进阶设置」后，还可在其中使用完整的 DSH 电脑端界面。
>
> **怎样确认启动成功**：设置页出现「遥控设置」标题、连接地址与二维码；控制台出现 `[dsh-everywhere] 已启动` 行。若只有控制台输出而设置页为空，先刷新或重启 DSH，再检查「诊断与高级」里的自检。

### 连接手机

1. 打开 DSH「设置」→「遥控设置」。顶部的「手机连接」始终显示。
2. 手机与电脑在同一 Wi-Fi 时，直接扫描「内网」二维码。
3. 不确定该选哪条路时，点击顶部的「让 AI 带我配置」，按提示操作。
4. 手机页面能打开会话列表，且「电脑与设备」里出现这台手机，即连接成功。

> **配对链接等同于入场凭据。** 二维码和复制出的链接里是配对 grant，30 分钟内有效，同一枚最多兑换 5 次；配对成功后长期凭据保存在 HttpOnly Cookie 中，不出现在网址里。有效期内的链接仍可登记设备，不要截图外发、投屏或粘贴到公开位置。撤销设备后，需要重新扫码。

---

## 效果预览

### 对话界面（单帧 / 聊天 / 完整）

页面使用原生 JavaScript，无前端构建步骤，提供深色和浅色两套主题。单帧只看最新结论，聊天按气泡查看历史，完整模式再展开每轮执行轨迹：

<div align="center">
  <img width="290" alt="聊天（深色）：一来一回排成气泡，一屏看得到多条历史" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/screen-chat-dark.png" />
  <img width="290" alt="聊天（浅色）：同一段对话的浅色版" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/screen-chat-light.png" />
</div>

### 设置面板与外观切换

通过右上角设置随时切换呈现模式、外观主题与网络重连控制：

<div align="center">
  <img width="290" alt="设置（深色）：显示模式三选一、外观选中深色" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/settings-dark.png" />
  <img width="290" alt="设置（浅色）：选中态和主按钮都跟着换成宝蓝" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/settings-light.png" />
</div>

### 执行动画状态

任务运行时显示跑动动画、耗时和排队情况，不用猜测任务是否还在进行：

<div align="center">
  <img width="290" alt="执行中（深色）：鲸鱼娘正在跑、已计时 14 秒、队列刻度上排着一条" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/running-dark-phone.jpg" />
  <img width="290" alt="执行中（浅色）：同一次执行，鲸鱼娘正在跑、已计时 14 秒、排队中 1 条" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/running-light-phone.jpg" />
</div>

### 远程窗口

在另一台电脑的 DSH 桌面端直接打开这台电脑的完整界面：

<div align="center">
  <img width="680" alt="远程窗口：在另一台电脑的 DSH 面板中嵌入完整界面" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/remote-window.png" />
</div>

---

## DSH Everywhere 手机 App

如果不想每次打开浏览器，或者需要**锁屏审批、系统分享、电脑操作手机屏幕**，可以安装 Android 应用 **DSH Everywhere**。App 与插件使用同一个名字，连接、会话和权限与网页版共用；模型和文件仍留在电脑。

**版本与兼容性**

- **应用标识沿用 `com.dsh.miniremote`，这是历史原因**；签名别名和 APK 命名规则也不变。
- 插件版本名为 **0.2.1**，App 版本名仍为 **0.2.0**，两者分开编号；Android `versionCode` 为 **51**。旧开发包已到 17，因此现有安装可以覆盖更新。

> **使用 App 前，请先在电脑上安装并启动 `dsh-everywhere` 插件 0.2.0 或以上版本。** 更早的插件没有新版 App 需要的端到端加密、配对、地址池和更新接口。

| 安装包 | 说明 |
| :--- | :--- |
| `DSH-Everywhere-0.2.0.apk` | 配对、会话、通知、快捷审批、系统分享、内置 Tailscale，以及可选的屏幕操作。无障碍权限只在你主动开启「屏幕操作」时才需要 |

- **下载**：[GitHub Releases 最新版](https://github.com/xingzhen199186/dsh-everywhere/releases/latest)
- **要求**：Android 9 及以上、arm64 手机；电脑端已安装并运行本插件。
- **DSH 始终在电脑上运行，不在手机上。** 手机 App 和浏览器只是入口；电脑关机或断网后，手机不能单独继续使用。
- **完整说明**：[DSH Everywhere 手机应用](docs/DSH-Everywhere.md)

需要 Python、Node、git、ssh、ffmpeg 等完整工具时，可以另装官方 Termux；不装也不影响 App 的基本使用。详见 [Termux 板块](docs/DSH-Everywhere.md#termux)。

手机命令有两条路：优先使用**无线调试**，Termux 作为可选的完整 Linux 环境和兜底。详见 [手机命令：无线调试与 Termux](docs/DSH-Everywhere.md#手机命令无线调试与-termux)。

**不用 App 也能直接用手机浏览器。** 在电脑端打开「设置 → 遥控设置」，用手机扫码或打开配对链接即可；iOS、平板和临时借用的手机都走这条路。详见 [10-手机连接与密码](docs/guide/10-手机连接与密码.md)。

---

## AI 配置向导

插件包内已经带有 `dsh-everywhere-setup` 技能和 [docs/guide/](docs/guide/) 知识库，**不需要单独安装技能**。

1. 在「遥控设置」顶部点击「让 AI 带我配置」。插件会打开新会话，并把配置提示词填进输入框；按发送后向导才开始工作。
2. 也可以直接在会话里说「帮我配置手机遥控」，或描述「手机连不上」「要固定地址」等具体问题。
3. 向导会先调用只读工具 `mini_remote_status`，查看端口、地址、隧道与中继状态，再判断场景并**一次只问一个问题**。
4. 每一步都会说明要点的位置和做完后应看到的结果。当前环境不能自动打开新会话时，按钮会复制提示词，粘贴到新会话即可。

覆盖范围包括：手机连接与密码、所有连接方式、电脑与设备、A/B 端协作、B 项目、飞书、自检与进阶设置、远程窗口，以及参数生效方式。

向导优先读取随插件版本发布的 `docs/guide/`，只有本地文档不可用时才以 GitHub 仓库兜底。

**安全边界**：向导不读取或复述密码、token、frp token 和设备凭据，也不自动重启 DSH。

它不删除设备、不撤销租户、不删除服务器资源，不修改 Cloudflare、防火墙、DNS 或域名解析。高风险操作只提供步骤，由你确认后执行。

---

## 连接方式

先选一条能走通的，再考虑固定地址。手机和电脑在同一 Wi-Fi 时用内网；其余场景按是否需要安装客户端、是否需要固定网址来选择。

| 方式 | 适合 | 前提与代价 | 详情 |
| :--- | :--- | :--- | :--- |
| **内网** | 同一 Wi-Fi | 无额外依赖；浏览器与旧配对走明文 HTTP，新版 App 的页面业务走端到端加密；离开局域网即失效 | [01-内网](docs/guide/01-内网.md) |
| **Tailscale** | 出门也要用，能装客户端 | 两端登录同一账号；可选 HTTPS，加密地址依赖 MagicDNS | [02-Tailscale](docs/guide/02-Tailscale.md) |
| **Cloudflare 公网** | 临时使用，或用自己的域名做固定地址 | 临时地址每次重启变化；固定地址需要 Cloudflare 账号和域名；流量经 Cloudflare | [03-公网隧道](docs/guide/03-公网隧道.md) |
| **手动公网地址** | 已在插件外配好 Tailscale Funnel、反向代理或其他公网入口 | 插件只展示地址和二维码，不建立、不探测、不修复链路；入口本身要能打开 `/mini`；Tailscale Funnel 只支持 443、8443、10000 三个公网端口 | [04-手动公网地址](docs/guide/04-手动公网地址.md) |
| **共享固定地址** | 要固定网址，但不想维护服务器 | 需要快速隧道和服务方邀请码（默认 30 分钟内有效，见详情）；流量经共享中继：新版 App 的聊天等页面业务走端到端加密，浏览器、旧配对、后台通知与远程镜像仍为明文（见「安全边界」） | [05-共享固定地址](docs/guide/05-共享固定地址.md) |
| **专属固定地址** | 服务方分配固定域名或开放自服务 | 一次性激活码（默认 30 分钟内有效，见详情）；服务方代建命名隧道，停止不会自动删除服务端资源 | [06-专属固定地址](docs/guide/06-专属固定地址.md) |
| **自建中继（单用户）** | 有自己的服务器和域名 | 需要一台自己的公网服务器和一个自有域名；准备两个域名和 frp token；地址固定，服务器和证书自行维护 | [07-自建中继](docs/guide/07-自建中继.md) |
| **自建多用户中继** | 多人各自使用，有自己的服务器和域名 | 需要一台自己的公网服务器和一个自有域名；管理员部署 `relay-multi` 并发邀请票；流量只经过管理员服务器 | [08-自建多用户中继](docs/guide/08-自建多用户中继.md) |
| **飞书** | 只通过企业 IM 使用 | 配置飞书自建应用；不需要公网入站，当前只处理单聊和审批 | [14-飞书通知](docs/guide/14-飞书通知.md) |

共享固定地址和专属固定地址的邀请码由服务方发放。没有邀请码时，通过服务方提供的申请入口获取；插件不提供公开注册入口。


---

## 核心能力

- **手机页面**：单帧、聊天、完整三种视图；支持队列、斜杠指令、选择题、审批和会话管理。详见 [10-手机连接与密码](docs/guide/10-手机连接与密码.md)。
- **DSH Everywhere 手机 App**：同一套页面的 Android 原生入口，补上锁屏通知、快捷审批、系统分享、内置 Tailscale，以及通过无线调试执行手机命令（需要完整 Linux 环境时可另装 Termux）；详见 [DSH Everywhere 手机应用](docs/DSH-Everywhere.md)。
- **端到端加密**：新版 App 扫码配对后，App 前台页面里的问答与审批、实时事件、上传下载与图片附件走加密通道，自建与共享中继只能看到密文和连接元数据；未覆盖的通道（浏览器、旧配对、后台通知/手机桥、远程镜像）见 [E2EE 威胁模型与实际边界](docs/security/e2ee-threat-model.md)。
- **子代理模型路由**：按任务类别把子代理交给配置好的角色与模型；会话输入框左侧有「子代理」选择器，本轮路由或实际模型显示在按钮和会话标题旁徽章上。配置在「设置 → 遥控设置 → 子代理模型路由」。
- **远程窗口**：在另一台电脑的 DSH 桌面端打开本机完整界面。详见 [16-远程窗口](docs/guide/16-远程窗口.md)。
- **A/B 端协作**：A 端使用 `b_*` 操作 B；B 端本地控制目录、写入、文件夹管理和命令权限。重新配对会按 `machine-id` 复用原记录。详见 [12-A/B 端协作](docs/guide/12-A-B端协作.md)。
- **B 项目**：把 B 端真实目录登记为 A 端工作区，不复制文件；提供 B 文件面板和「新建 B 会话」。详见 [13-B 项目](docs/guide/13-B项目.md)。
- **飞书双向遥控**：通过长连接收发文本、回答选择题和审批。详见 [14-飞书通知](docs/guide/14-飞书通知.md)。
- **设备管理**：手机和电脑分别登记，可改名、撤销；名册最多 5 台，30 天没有活动会自动删除，撤销后必须重新扫码。详见 [11-电脑与设备](docs/guide/11-电脑与设备.md)。

---

## 移魂大法

换电脑、重装系统，或给新机器搭一套相同的 DSH 时，可以把旧机器的环境打包带走。

### 适用场景

移魂处理的是**整套 DSH 环境**，不只是遥控器自己的设置。界面按下面的顺序走，前四步完成迁移，回滚只在需要时做。

### 五步流程

| 步骤 | 做什么、什么时候看它 |
| :--- | :--- |
| **导出** | 在旧电脑上生成移魂包，先报体积，再决定是否携带会话、附件和凭据。 |
| **体检** | 在新电脑上只读检查校验和、缺失插件、配置覆盖和版本差异，先看清代价。 |
| **计划** | 写入前列出会安装、启用、覆盖、创建或跳过什么，并生成执行用的 `planId`。 |
| **执行** | 确认计划后按计划注入，写入前记录快照与日志。 |
| **回滚** | 结果不满意时按快照整笔退回；不是每次迁移都要做。 |

### 能搬什么、不能搬什么

| 层 | 内容与默认处理 |
| :--- | :--- |
| **结构层** | 插件组合、顺序和安装来源会搬。目标机缺少的插件自动安装，本地源插件打包同行。 |
| **配置层** | 生效配置、AGENTS.md、技能和预设会搬；两层 `cordis.patch.yml` 默认不搬，只有显式选择并校验引用后才搬。 |
| **插件层** | 注册表插件按记录安装，本地源插件连同 tarball 一起带走；插件私有数据可选。 |
| **记忆层** | 会话默认不搬，可选择最近或全部会话，附件另行选择；两端 DSH 版本不一致时不搬会话。 |
| **凭据层** | 默认不搬，未选择携带的密钥和账号凭据要在新机器重新填写；选择携带时必须用密码加密。 |

缓存、日志、下载组件和移魂快照不搬。缓存会重建，cloudflared、frpc 等组件按需下载。

### 安全设计

- **凭据**：密码只在内存中使用，不落盘、不写日志；凭据用 scrypt 和 AES-256-GCM 加密，密码只能由本人在设置页输入。
- **回滚**：执行前写快照与日志，可按快照整笔退回。
- **目标绑定**：计划记录机器名、用户名、档案路径和档案 `package.json` 的指纹；目标机或档案发生变化就拒绝执行，避免写错机器。

### 使用限制

- 两端 DSH 版本或 Node 大版本不一致时，整笔拒绝，先统一环境。
- 插件版本不同会先拦下，可以显式放行；同名插件只升级、不降级。
- 目标机有未批准的构建脚本时会逐个列出名字，批准后再重算计划。

### 入口与带外回滚

普通迁移从 **设置 → 遥控设置 → 移魂大法** 进入，导出、体检、计划、执行和回滚都能在面板里完成。

如果目标机插件已经起不来，可以在插件包根目录用系统 Node 运行带外脚本：

```powershell
node scripts/soul-offline-rollback.mjs --list <快照目录>
node scripts/soul-offline-rollback.mjs <快照目录>
```

第一条只读查看快照，第二条恢复文件原件并移除本次新装包的清单记录。设置值、插件换版本等宿主状态仍需插件内回滚，不能把带外脚本当成完整恢复。

---

## 设置页

顶部「手机连接」始终显示；下方七个分组默认收起，组内小分类（例如「连接与固定地址」里的各个入口）也默认收起。

| 区域 | 主要内容 |
| :--- | :--- |
| **手机连接** | 地址、二维码、密码 |
| **连接与固定地址** | Tailscale、公网访问（快速隧道、共享固定地址、Cloudflare 命名隧道）、手动公网地址、专属固定地址、自建中继、自建多用户中继、Tailscale HTTPS |
| **电脑与设备** | 允许别的电脑连接、设备名单、其他电脑 |
| **A/B 端协作** | 作为 A 端、作为 B 端、B 项目 |
| **通知与集成** | 飞书长连接、应用凭据与来源名单、语音朗读与识别（DeepSeek TTS / ASR） |
| **子代理模型路由** | 判定方式、角色与路由、任务类别、日志、高级分类器连接 |
| **移魂大法** | 导出、注入、同步到目录 |
| **诊断与高级** | 自检、最近错误 |

设置项的完整说明见 [15-自检与进阶设置](docs/guide/15-自检与进阶设置.md) 与 [17-参数与生效方式](docs/guide/17-参数与生效方式.md)。

---

## 排障

| 现象 | 先检查 |
| :--- | :--- |
| B 端显示「还没连上 A」 | 等待一个 5 秒刷新周期，再按 `Ctrl+F5`；仍不成功时检查 A 的地址、开关和端口 |
| 远程窗口返回 HTTP 502 | 在 A 端执行 `tailscale serve status`，代理应指向当前手机服务端口；默认是 `3090`，不是旧 `3091` |
| 固定地址或中继连不上 | 查看状态、邀请票/激活码是否已用过，以及服务端资源是否仍在 |
| 手机页面被撤销后进不去 | 设备授权已被移除，需要回到「遥控设置」重新扫码 |

`tailscale serve status` 的代理目标应类似：

```text
https://<机器名>.<tailnet>.ts.net
  -> http://127.0.0.1:3090
```

如果 `3090` 被占用，以「诊断与高级」→「自检」显示的「在听端口」为准。修改后，在 A 端「连接与固定地址」将「Tailscale HTTPS」关闭再开启即可重新配置。

更完整的症状表和检查步骤见 [09-连不上怎么办](docs/guide/09-连不上怎么办.md)。

---

## 安全边界

- **地址与设备**：二维码和复制链接含配对 grant，30 分钟内有效，同一枚最多兑换 5 次；长期凭据在 HttpOnly Cookie 中，不进入网址。撤销设备后必须重新扫码，不要公开二维码、密码或仍有效的配对链接。
- **公网与第三方**：Cloudflare、共享固定中继和 B 专属固定都会让流量经过第三方；临时域名变化不是安全边界。**新版 App 用带根密钥的配对扫码后，App 前台页面发起的 `/mini/api/*` 业务（问答与审批、实时事件、上传下载、图片与语音上行）以密文经过中继**；但页面外壳仍明文，浏览器、旧配对、远程镜像、App 后台通知服务与手机桥轮询仍是明文，中继运营方仍能看到这些内容以及 IP、时间、流量大小等元数据。加密由 App 自动选择，电脑端没有服务端强制拒收明文，也挡不住主动修改页面脚本的中继——完整范围与实测记录见 [E2EE 威胁模型与实际边界](docs/security/e2ee-threat-model.md)。启用公网或第三方中继前请先读它。
- **插件权限**：插件以当前用户权限运行，只应安装可信来源的包；来源不明的插件可能读取文件或泄露凭据。
- **完整界面**：「进阶设置」和远程窗口会暴露完整 DSH 管理面，包括模型配置、凭据、插件和会话记录，只应对可信设备开放。
- **命令执行**：手机「完全权限」和 B 端命令权限都能执行系统命令；模型层 `confirm` 不是人工审批，真正的边界是本地权限开关。
- **资源回收**：停止连接或清空本地配置不等于删除服务器资源；固定地址、租户和隧道需要按对应文档单独回收。
- **公网承诺**：本插件不承诺公网部署安全。启用公网或第三方中继前，应自行评估网络环境、访问控制和主机安全。

---

## 开发与验证

```bash
npm test
node client/verify.mjs
```

- `npm test`：离线测试，不要求 DSH 正在运行。
- `node client/verify.mjs`：验证客户端模块、设置页、两级折叠、远程窗口和 B 项目面板。
- 以命令实际输出为准。
- 发布前可运行 `npm pack --dry-run` 检查打包内容。

详细变更见 [CHANGELOG.md](CHANGELOG.md)。

---

## 文档

- **完整指南**：[docs/guide/](docs/guide/)（00–17）。连接、密码、设备、A/B、B 项目、飞书、自检、远程窗口和参数都在这里。
- **手机 App**：[DSH Everywhere 手机应用](docs/DSH-Everywhere.md)。下载、安装、版本选择、权限与排障。
- **AI 向导**：[SKILL.md](SKILL.md)。
- **自建中继服务器**：[relay-server/README.md](relay-server/README.md)。
- **多用户中继服务器**：[relay-multi/README.md](relay-multi/README.md)。
- **项目主页**：[github.com/xingzhen199186/dsh-everywhere](https://github.com/xingzhen199186/dsh-everywhere)。
- **问题反馈**：[Issues](https://github.com/xingzhen199186/dsh-everywhere/issues)。

---

## 开源协议

本项目采用 [MIT 许可证](LICENSE) 开源。

### 致谢

本项目在通道交互和配对界面设计上参考了 [dsh-pocket](https://www.npmjs.com/package/dsh-pocket)（作者 @shaobeichen）的多路径独立二维码构思。
