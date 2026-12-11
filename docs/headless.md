# 在没有屏幕的服务器上跑

DSH 本体可以装在 Linux 服务器上，用 `dsh web` 常驻；手机通过本插件连进来。
这里记的是「服务器上怎么开始」，以及**没有浏览器时怎么配对**。

## 前提

- Node.js ≥ 24.9（DSH 的 `engines` 要求）
- 1 GB 内存起步可用；2 GB 更稳（DSH 进程常驻约 200–400 MB）
- 磁盘 ≥ 2 GB 空闲

## 一、装 DSH

```sh
npm i -g @deepseek-ai/dsh
dsh --version
```

国内网络慢时先换源：`npm config set registry https://registry.npmmirror.com`。

## 二、起服务（不要开浏览器）

```sh
dsh web --host 127.0.0.1 --port 3080 --no-open
```

- 只绑回环：对外由 nginx / frp 转发，别把 3080 直接暴露到公网。
- 走域名反代时要加 `--trusted-host 你的域名`，否则 DSH 自己的 Host 栅栏会拒。
- 建议加 `--public-url https://你的域名`：不加的话 DSH 对外报的地址是 `127.0.0.1`，
  打印的链接、生成的地址都会指向本机。
- **账号登录在公网域名下用不了，这是设计限制**：DSH 的账号模块只接受
  `http://localhost|127.0.0.1:<端口>` 形式的回调地址，其他来源一律判为协议不合法，
  页面只报「登录失败 / 操作未完成」（2026-12-11 在服务器上复现）。
  两条可用路径：
  1. **配 API Key**（设置里「添加 API Key」），不依赖浏览器回调，推荐；
  2. SSH 端口转发后从本机访问：`ssh -L 3080:127.0.0.1:3080 用户@服务器`，
     浏览器打开 `http://127.0.0.1:3080/?token=…`，回调落回本机转发端口即可闭环。
- 想开机自启，用 systemd 拉起上面这条命令即可（`Restart=always`）。

## 三、装插件

```sh
dsh plugin --profile web add dsh-everywhere
```

装完重启 `dsh web`。插件会另起一个手机服务（默认 3090），手机连的是它。

## 四、终端配对（没有浏览器也能扫）

```sh
npx dsh-everywhere-pair
```

它向本机的 3090 要一份配对信息，把二维码直接打在终端里——手机对着终端扫即可。
端口改过就加 `--port`；要交给脚本处理就加 `--json`。

**这条接口只认本机回环、并且拒收浏览器请求**，所以它拿到的入场口令不会漏给网页。

## 五、验证

```sh
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3090/mini/api/state
```

回 `401` 是正常的（没带凭据）；回 `000` 说明手机服务没起来。

## 这台服务器上还没有的

- **frpc 的 Linux 二进制**：仓库的 Release 目前只有 `frpc.exe`，所以「自建 frp 中继」这条路在 Linux 上还不能一键起。
- **内置 Tailscale 的检测**：代码只找 Windows 的安装路径。服务器上装了系统级 Tailscale 时，走它的 IP 仍然能连，只是设置页里那个「启动激活内置 Tailscale」不可用。
- **图形界面**：DSH 的桌面端是 Windows 应用；服务器上只有网页版。
