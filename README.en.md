<div align="center">

# DSH Everywhere · dsh-everywhere

<p align="center">
  <img src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/promo.webp" alt="DSH Everywhere: the whale-girl works at the host computer while the same session extends to a phone, a tablet and another computer" width="720" />
</p>

**Use DeepSeek Harness on this computer from your phone or another computer.**

[![GitHub Release](https://img.shields.io/github/v/release/xingzhen199186/dsh-everywhere)](https://github.com/xingzhen199186/dsh-everywhere/releases/latest)
[![Node.js](https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24.0.0-brightgreen)](https://nodejs.org/)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.1.5--rc.2%20%3C0.4.0-blue)](https://github.com/deepseek-ai/DeepSeek-Harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.en.md) · [简体中文](README.md)

</div>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#dsh-everywhere-app">App</a> ·
  <a href="#ai-setup-guide">AI Setup</a> ·
  <a href="#connection-routes">Connection Routes</a> ·
  <a href="#core-capabilities">Core Capabilities</a> ·
  <a href="#soul-migration">Soul Migration</a> ·
  <a href="#settings">Settings</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="#security-boundaries">Security Boundaries</a> ·
  <a href="#documentation">Documentation</a>
</p>

---

## What It Is

> [!IMPORTANT]
> **Background:** this project was formerly named `dsh-mini-remote`. The old package's 0.3.0 release was stopped by the npm publish scan and never went live; the project was then rebuilt under the new name `dsh-everywhere`, with the npm dual-use declarations (`contentPolicy` and [DISCLOSURE](DISCLOSURE)). The old `dsh-mini-remote` package is no longer updated. See the [CHANGELOG appendix](CHANGELOG.md) and this repository's commit history.

DSH Everywhere is a plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/DeepSeek-Harness). It lets you use the DSH on this computer from your phone or another computer. The phone app and the plugin share the same name.

- **Phone control**: use Single frame, Chat, or Full mode to view sessions, send instructions, answer questions, and handle approvals.
- **Remote Window**: open this computer's complete DSH interface on another computer.
- **A/B cross-computer work**: A keeps the session and model and uses `b_*` tools to read or write files and run commands on B; B decides what is allowed.
- **Several connection routes**: choose LAN, Tailscale, a public tunnel, a fixed address, or a self-hosted relay, with help from the built-in AI guide when needed.

---

## Quick Start

### Requirements

- **Node.js**: `^22.19.0 || >=24.0.0`
- **DSH**: `>=0.1.5-rc.2 <0.4.0`
- **Operating system**: Windows, macOS, or Linux

This version has been re-checked against DSH `0.4.0-rc.2`. See [CHANGELOG.md](CHANGELOG.md) for release history.

### Installation

Install from the marketplace, the npm command line, a Release tarball, the GitHub repository, or a local directory. `web` is the default DSH profile; substitute your own profile name if needed.

#### Marketplace (recommended)

In DSH, open **Plugins → Add plugin**, enter **`dsh-everywhere`**, and keep the default npm registry. Click **Install**, then restart or reload DSH when prompted.

#### Command line (npm)

```powershell
dsh plugin --profile web add dsh-everywhere
```

#### Release tarball

Download `dsh-everywhere-0.2.1.tgz` from [GitHub Releases](https://github.com/xingzhen199186/dsh-everywhere/releases/latest), select it in **Add plugin**, or run:

```powershell
dsh plugin --profile web add C:\path\to\dsh-everywhere-0.2.1.tgz
```

#### GitHub repository or local directory

```powershell
dsh plugin --profile web add github:xingzhen199186/dsh-everywhere
dsh plugin --profile web add C:\path\to\dsh-everywhere               # local checkout
```

> The plugin runs with your full user permissions, so **install only from sources you trust**. Uninstall the old version before upgrading; automatic updates are not supported yet.

### Migrating from dsh-mini-remote

**Disable the old plugin first, but do not uninstall it** until the new one is working. Follow these six steps:

1. In the DSH plugin page, disable `dsh-mini-remote` by turning it off; do not remove it.
2. Install `dsh-everywhere` using any method above, but do not restart yet.
3. Migrate the existing devices, settings, and credentials. **Nothing to install, no command to remember** — paste this into the AI inside DSH:

   > Migrate my old dsh-mini-remote configuration to dsh-everywhere. Check the `DSH_HOME` environment variable first: use it as the root when set, otherwise use `~/.dsh` (Windows: `%USERPROFILE%\.dsh`). The old directory is `dsh-mini-remote/` below that root, and the new one is `dsh-everywhere/`.
   >
   > **Copy only the following files and directories** (settings + identity + state; anything missing will be lost):
   > · settings: `settings.json` (connection modes, tunnels, Tailscale, self-hosted relay, Feishu) and `token`
   > · rosters: `devices.json` (paired phones and other computers), `remotes.json` (computers I connect to), `b-projects.json` (B project records), `agents.json` (B registration summaries)
   > · identity: `relay-identity.json` (addresses stay the same only if this travels), `multi-relay.json` (self-hosted multi-user lease), `b-identity.json` (B identity), `machine-id`
   > · state: `state.json` (bound sessions and records) and the `projects/` directory
   > · migration-panel preferences: `souls/prefs.json`
   >
   > **Do not copy**: `session-meta.json`, `titles.json`, `subagents.json` (caches), `settings.event-types.json` (legacy), `bin/` and `self-update/` (downloaded components and packages), `multi-relay/` (generated runtime configuration), anything else in `souls/` (migration packs and snapshots), or log files.
   >
   > Back up same-named files or directories into `.bak-before-migrate-<date>/` inside the new directory before overwriting. List anything absent from the old directory instead of creating empty files; a failed copy must not be reported as complete.
   >
   > These files contain credentials. You may read JSON locally to count devices, but do not write full files, tokens, secrets, or other field values into chat, logs, commits, or new documents. When done, report copied, skipped, and failed items and the number of devices in `devices.json`.

   The AI copies only the listed items, backs up before overwriting, and reports the result.

4. **Restart DSH** so the new plugin reads the migrated files.
5. Open **Settings → Remote settings** and check the device count against the old plugin. The QR codes and fixed addresses should still work, so **no new phone scan is needed**.
6. After everything checks out, uninstall `dsh-mini-remote`; its old data directory can then be deleted too.

> Why a direct copy works: device credentials, settings structure, and authentication are unchanged. The AI only copies the listed items without converting their format, and the old directory remains available as a fallback until the migration is confirmed.
>
> **This section is for replacing the plugin on the same computer.** To move a whole DSH installation to another machine, use the soul export/apply flow instead; copying identity files here would make two machines compete for the same fixed address.

### Package contents and on-demand downloads

- **The npm tgz is about 2.5 MB and contains no executable files.** `frpc.exe` and `relay-server` are distributed through this repository and Releases instead.
- **First Cloudflare tunnel use:** cloudflared (about 50 MB) is downloaded from Cloudflare's official GitHub releases, with mirror fallbacks.
- **First self-hosted relay use:** frpc (about 16 MB) is downloaded from this project's Releases and checked against a SHA-256 hash pinned in the source; mismatches are discarded.
- The plugin has dual-use capabilities. Their intended uses, defaults, and authorization boundaries are declared in `contentPolicy` in [package.json](package.json) and in [DISCLOSURE](DISCLOSURE).

### Start and Confirm the Service

1. Restart the DSH service: close the current `dsh web` window and start it again.
2. Check the console for initialization output and the listening port:

   ```text
   [dsh-everywhere] started: http://127.0.0.1:3090/mini
   ```

3. Open the DSH desktop UI and go to **Settings** → **Remote Settings** to see the pairing QR codes and connection details.

> **The phone client has two forms: the browser page, or the Android app DSH Everywhere.** The browser page works on any phone after a scan. The Android app adds lock-screen notifications, quick approvals, system sharing, and embedded Tailscale. See [DSH Everywhere](docs/DSH-Everywhere.md). You can also add the page to the home screen; it opens full-screen from the icon but still runs in the browser. Changing phones or clearing browser data requires pairing again.
>
> The same address also works in a PC browser. After enabling **Advanced Settings**, the complete DSH desktop interface is available there as well.
>
> **How to confirm startup:** **Remote Settings** shows a title, connection addresses, and QR codes, and the console prints a line beginning with `[dsh-everywhere] 已启动`. If the console is ready but the settings page is empty, refresh or restart DSH, then check **Diagnostics & Advanced** → **Self-check**.

### Connect a Phone

1. Open DSH **Settings** → **Remote Settings**. The **Phone Connection** section at the top is always visible.
2. If the phone and computer are on the same Wi-Fi, scan the **LAN** QR code.
3. If you are not sure which route to use, click **Let AI guide me** at the top and follow the prompts.
4. The phone page opens the session list, and the phone appears under **Computers & Devices** on the computer: the connection is working.

> **A pairing link is an entry credential.** The QR code and copied link contain a pairing grant valid for 30 minutes, redeemable up to 5 times. After pairing, the long-lived credential stays in an HttpOnly cookie and never appears in the URL. The link can still enroll a device while it is valid, so do not send screenshots, project the page, or paste it in public. After a device is revoked, scan again.

---

## Preview

### Conversation views (Single frame / Chat / Full)

The page uses vanilla JavaScript with no front-end build step and offers dark and light themes. Single frame shows only the latest conclusion, Chat displays history as bubbles, and Full expands each turn's execution trail:

<div align="center">
  <img width="290" alt="Chat (dark): turns arranged as back-and-forth bubbles, with several visible at once" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/screen-chat-dark.png" />
  <img width="290" alt="Chat (light): the same conversation in the light theme" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/screen-chat-light.png" />
</div>

### Settings and appearance

Use the settings button in the upper-right corner to switch presentation mode, theme, and network reconnection controls:

<div align="center">
  <img width="290" alt="Settings (dark): three display modes with dark appearance selected" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/settings-dark.png" />
  <img width="290" alt="Settings (light): selected states and the primary button use royal blue" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/settings-light.png" />
</div>

### Execution status

During a task, the page shows a running animation, elapsed time, and queue status without inventing progress:

<div align="center">
  <img width="290" alt="Running (dark): the whale mascot running, 14 seconds elapsed, one instruction on the queue scale" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/running-dark-phone.jpg" />
  <img width="290" alt="Running (light): the same run in the light theme, 14 seconds elapsed, one instruction queued" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/running-light-phone.jpg" />
</div>

### Remote Window

Open this computer's complete DSH interface directly inside another computer's DSH desktop:

<div align="center">
  <img width="680" alt="Remote Window: the complete interface embedded in another computer's DSH panel" src="https://raw.githubusercontent.com/xingzhen199186/dsh-everywhere/main/docs/remote-window.png" />
</div>

---

## DSH Everywhere App

If you would rather not open a browser each time, or need **lock-screen approvals, system sharing, or computer-controlled phone screen operation**, install the Android app **DSH Everywhere**. The app and plugin share one name and use the same connections, sessions, and permissions as the web page; models and files stay on the computer.

**Versions and compatibility**

- **The application ID remains `com.dsh.miniremote` for historical compatibility**; the signing alias and APK naming rules are unchanged.
- The plugin uses version **0.2.1**, while the app remains on version **0.2.0**; the two are numbered separately. Android `versionCode` is **51**. Older development builds reached 17, so existing installs can update in place.

> **Before using the app, install and start `dsh-everywhere` 0.2.0 or newer on the computer.** Earlier plugin versions do not provide the end-to-end encryption, pairing, address-pool, and update interfaces the new app needs.

| Package | What it includes |
| :--- | :--- |
| `DSH-Everywhere-0.2.0.apk` | **One complete build**: pairing, sessions, notifications, quick approvals, system sharing, embedded Tailscale, and optional screen operation. The accessibility permission is needed only when you enable screen operation |

- **Download**: [latest GitHub Release](https://github.com/xingzhen199186/dsh-everywhere/releases/latest)
- **Requirements**: Android 9 or newer, arm64 phone; the plugin installed and running on the computer.
- **DSH always runs on the computer, not on the phone.** The app and browser are only entry points; the phone cannot continue on its own when the computer is off or offline.
- **Full guide (Chinese)**: [DSH Everywhere](docs/DSH-Everywhere.md)

For full tools such as Python, Node, git, ssh, or ffmpeg, install the official Termux app alongside DSH Everywhere. It is optional and not required for basic app use. See the [Termux section](docs/DSH-Everywhere.md#termux).

Phone commands prefer **wireless debugging**, with **Termux** as an optional full Linux environment and fallback. See [Phone commands: wireless debugging and Termux](docs/DSH-Everywhere.md#手机命令无线调试与-termux).

**You can use the phone browser without the app.** Open **Settings → Remote Settings** on the computer and scan the QR code or open the pairing link; this works for iOS, tablets, and borrowed phones. See [10-Phone Connection and Passphrase](docs/guide/10-手机连接与密码.md).

---

## AI Setup Guide

The plugin package already contains the `dsh-everywhere-setup` skill and the [docs/guide/](docs/guide/) knowledge base. **No separate skill installation is needed.**

1. In **Remote Settings**, click **Let AI guide me** at the top. The plugin opens a new session and fills in the setup prompt; the guide starts after you press Send.
2. You can also say **“Help me set up phone control”** in any session, or describe a concrete problem such as **“My phone cannot connect”** or **“I need a fixed address.”**
3. The guide first calls the read-only `mini_remote_status` tool to inspect ports, addresses, tunnels, and relay states. It then picks a route and **asks one question at a time**.
4. Each step tells you where to click and what you should see afterwards. If the current environment cannot open a new session, the button copies the prompt so you can paste it into a new session.

It covers phone connection and passphrases, every connection route, computers and devices, A/B collaboration, B projects, Feishu, self-check and advanced settings, Remote Window, and configuration timing.

The guide prefers the version-matched local `docs/guide/`; it falls back to the GitHub repository only when local documentation is unavailable.

**Safety boundaries:** the guide does not read or repeat passphrases, tokens, frp tokens, or device credentials, and it does not restart DSH.

It does not delete devices, revoke tenants, delete server resources, or modify Cloudflare, firewalls, DNS, or domain records. High-risk actions are presented as steps for you to confirm yourself.

---

## Connection Routes

Pick one route that works before adding a fixed address. Use LAN when the phone and computer share a Wi-Fi network; for other cases, choose based on whether you can install a client and whether you need a fixed address.

| Route | Best for | Requirements and trade-offs | Details |
| :--- | :--- | :--- | :--- |
| **LAN** | Same Wi-Fi network | No extra dependency; browsers and legacy pairings use plain HTTP, while the new app's page traffic is end-to-end encrypted; stops working when you leave the network | [01-LAN](docs/guide/01-内网.md) |
| **Tailscale** | Remote use with a client installed | Both devices sign in to the same account; optional HTTPS depends on MagicDNS | [02-Tailscale](docs/guide/02-Tailscale.md) |
| **Cloudflare public** | Temporary access, or a fixed address with your own domain | Temporary address changes after each restart; a fixed address needs a Cloudflare account and domain; traffic goes through Cloudflare | [03-Public Tunnel](docs/guide/03-公网隧道.md) |
| **Manual public address** | You already run Tailscale Funnel, a reverse proxy, or another public entry | The plugin only displays the address and QR code; it does not create, probe, or repair the link. The entry itself must open `/mini`; Tailscale Funnel supports only ports 443, 8443, and 10000 | [04-Manual Public Address](docs/guide/04-手动公网地址.md) |
| **Shared fixed address** | A fixed URL without running a server | Requires a quick tunnel and a provider invite code (valid for 30 minutes by default; see details); traffic goes through a shared relay: the new app's chat/page traffic is end-to-end encrypted, while browsers, legacy pairings, background notifications and Remote Mirror remain plaintext (see Security Boundaries) | [05-Shared Fixed Address](docs/guide/05-共享固定地址.md) |
| **Dedicated fixed address** | A provider assigns a fixed domain or enables self-service | One-time activation code (valid for 30 minutes by default; see details); the provider creates a named tunnel; stopping does not delete server resources | [06-Dedicated Fixed Address](docs/guide/06-专属固定地址.md) |
| **Self-hosted relay (single user)** | You have your own server and domain | Requires your own public server and your own domain; two hostnames and an frp token; fixed address; you maintain the server and certificate | [07-Self-hosted Relay](docs/guide/07-自建中继.md) |
| **Self-hosted multi-user relay** | Several people each need access, and you have a server and domain | Requires your own public server and your own domain; an administrator deploys `relay-multi` and issues invite tickets; traffic goes only through that server | [08-Multi-user Relay](docs/guide/08-自建多用户中继.md) |
| **Feishu** | Control through enterprise IM only | Configure a Feishu custom app; no inbound public port; currently text and approvals in direct messages | [14-Feishu](docs/guide/14-飞书通知.md) |

Invite codes for the shared and dedicated fixed addresses are issued by the provider. If you do not have one, use the application entry the provider gives you; the plugin does not offer public registration.


---

## Core Capabilities

- **Phone page**: Single frame, Chat, and Full views; queueing, slash commands, question cards, approvals, and session management. See [10-Phone Connection and Passphrase](docs/guide/10-手机连接与密码.md).
- **DSH Everywhere app**: an Android entry point for the same page, adding lock-screen notifications, quick approvals, system sharing, embedded Tailscale, and phone commands via wireless debugging (with optional Termux for a full Linux environment). See [DSH Everywhere](docs/DSH-Everywhere.md).
- **End-to-end encryption**: after pairing by QR code in the new app, page-initiated chat and approvals, real-time events, uploads, downloads and image attachments travel as ciphertext through self-hosted and shared relays; the relay sees only ciphertext and connection metadata. Uncovered channels (browsers, legacy pairings, background notifications/bridge polling, Remote Mirror) are listed in the [E2EE threat model](docs/security/e2ee-threat-model.md) (Chinese).
- **Subagent model routing**: route subagents to configured roles and models by task category. A **Subagent** picker on the left of the composer and a badge next to the session title show the routed or actual model; configure under Settings → Remote Settings → Subagent Model Routing.
- **Remote Window**: Open this computer's complete DSH interface inside another computer's DSH desktop. See [16-Remote Window](docs/guide/16-远程窗口.md).
- **A/B collaboration**: A uses `b_*` tools on B; B controls directories, writes, folder operations, and command permission locally. Re-pairing reuses the existing record via `machine-id`. See [12-A/B Collaboration](docs/guide/12-A-B端协作.md).
- **B projects**: Register a real B directory as an A workspace without copying files; includes a B file panel and **New B Session**. See [13-B Projects](docs/guide/13-B项目.md).
- **Bidirectional Feishu**: Text, question, and approval replies over the long connection. See [14-Feishu](docs/guide/14-飞书通知.md).
- **Device management**: Phones and computers are registered separately; rename or revoke them. The roster holds at most 5 devices, and a device idle for 30 days is removed automatically. Revoked devices must scan again. See [11-Computers and Devices](docs/guide/11-电脑与设备.md).

---

## Soul Migration

When you replace or reinstall a computer, or want an identical DSH setup on a new machine, you can package and move the old environment.

### When to use it

Soul Migration covers the **whole DSH environment**, not only the remote-control settings. The first four steps below perform the migration; rollback is there only if you need it.

### Five steps

| Step | What it does and when to use it |
| :--- | :--- |
| **Export** | Creates a migration package on the old computer and reports its size before you choose whether to include sessions, attachments, and credentials. |
| **Inspect** | Checks checksums, missing plugins, configuration overwrites, and version differences on the new computer without writing anything. |
| **Plan** | Lists what will be installed, enabled, replaced, created, or skipped, and returns the `planId` required for execution. |
| **Apply** | Applies the confirmed plan after recording a snapshot and journal before any writes. |
| **Rollback** | Restores the snapshot when the result is not what you wanted; it is not required after every migration. |

### What moves, and what does not

| Layer | Contents and default behavior |
| :--- | :--- |
| **Structure** | Plugin composition, order, and installation sources move. Missing plugins are installed automatically, and local-source plugins travel as packages. |
| **Configuration** | Effective settings, AGENTS.md, skills, and presets move. The two `cordis.patch.yml` files stay untouched unless you explicitly choose to migrate them and their references pass validation. |
| **Plugins** | Registry plugins are installed from their recorded sources, and local-source plugins travel with their tarballs. Plugin private data is optional. |
| **Memory** | Sessions are excluded by default; you can choose recent or all sessions, with attachments as a separate option. Sessions are not migrated when DSH versions differ. |
| **Credentials** | Excluded by default, so any keys or account credentials you do not include must be entered again on the new machine. If you include them, a password is required for encryption. |

Caches, logs, downloaded components, and migration snapshots are not copied. Caches are rebuilt, and components such as cloudflared and frpc are downloaded on demand.

### Safety design

- **Credentials**: the password exists only in memory and is never written to disk or logs. Credentials are encrypted with scrypt and AES-256-GCM, and the password can only be entered by the user in the settings page.
- **Rollback**: a snapshot and journal are recorded before changes so the whole operation can be rolled back.
- **Target binding**: the plan records the hostname, username, profile path, and profile revision. Execution is refused if the target machine or profile changes, preventing writes to the wrong machine.

### Limits

- A DSH version or Node major-version mismatch blocks the entire operation; align the environments first.
- Plugin version differences require explicit confirmation. Plugins with the same name are only upgraded, never downgraded.
- Pending build scripts are listed by name so they can be approved before recalculating the plan.

### Entry point and offline rollback

For normal migration, open **Settings → Remote Settings → Soul Migration**. Export, inspection, planning, execution, and rollback are all available in the panel.

If the plugin on the target computer will not start, run the offline script with the system Node from the plugin package root:

```powershell
node scripts/soul-offline-rollback.mjs --list <snapshot-dir>
node scripts/soul-offline-rollback.mjs <snapshot-dir>
```

The first command only reads the snapshot. The second restores original files and removes package entries installed by this operation. Settings, plugin version changes, and other host-side state still require rollback inside the plugin; the offline script is not a complete restore.

---

## Settings

**Phone Connection** at the top is always visible. The seven groups below are collapsed by default, and so are their inner sections (for example, each route under **Connection & Fixed Addresses**).

| Area | Main contents |
| :--- | :--- |
| **Phone Connection** | Addresses, QR codes, passphrase |
| **Connection & Fixed Addresses** | Tailscale, public access (quick tunnel, shared fixed address, Cloudflare named tunnel), manual public address, dedicated fixed address, self-hosted relay, multi-user relay, Tailscale HTTPS |
| **Computers & Devices** | Allow other computers, device list, other computers |
| **A/B Collaboration** | As A, as B, B projects |
| **Notifications & Integrations** | Feishu long connection, app credentials and allowlists, speech synthesis and recognition (DeepSeek TTS / ASR) |
| **Subagent Model Routing** | Detection method, roles and routing, task categories, logs, advanced classifier connection |
| **Soul Migration** | Export, apply a soul package, sync to a folder |
| **Diagnostics & Advanced** | Self-check, recent errors |

For full settings details, see [15-Self-check and Advanced Settings](docs/guide/15-自检与进阶设置.md) and [17-Parameters and Timing](docs/guide/17-参数与生效方式.md).

---

## Troubleshooting

| Symptom | Check first |
| :--- | :--- |
| B says it is not connected to A | Wait for one 5-second refresh cycle, then press `Ctrl+F5`; if it still fails, check A's address, switches, and port |
| Remote Window returns HTTP 502 | On A, run `tailscale serve status`; the proxy should target the current phone-service port, normally `3090`, not the old `3091` |
| A fixed address or relay will not connect | Check the status, whether the invite ticket or activation code was already used, and whether the server resource still exists |
| The phone page is inaccessible after revocation | The device authorization was removed; scan again from **Remote Settings** |

`tailscale serve status` should show a target similar to:

```text
https://<machine>.<tailnet>.ts.net
  -> http://127.0.0.1:3090
```

If `3090` is occupied, use the listening port shown under **Diagnostics & Advanced** → **Self-check**. To reconfigure, turn **Tailscale HTTPS** off and on again under **Connection & Fixed Addresses**.

See [09-When It Will Not Connect](docs/guide/09-连不上怎么办.md) for the full symptom table and checks.

---

## Security Boundaries

- **Addresses and devices**: the QR code and copied link contain a pairing grant valid for 30 minutes and redeemable up to 5 times. The long-lived credential stays in an HttpOnly cookie and never enters the URL. Revoked devices must scan again; do not publish QR codes, passphrases, or valid pairing links.
- **Public and third-party routes**: Cloudflare, the shared fixed relay, and the dedicated B relay send traffic through a third party; a changing temporary hostname is not a security boundary. **With a root-key-bearing pairing in the new app, page-initiated `/mini/api/*` traffic (chat and approvals, real-time events, uploads/downloads, images and voice upload) is end-to-end encrypted**; the page shell is still plaintext, browsers, legacy pairings, Remote Mirror, app background notification polling and bridge polling remain plaintext, and the relay still sees those contents plus metadata such as IP addresses, timing and traffic size. Encryption is chosen by the app automatically; the computer does not enforce it server-side or reject plaintext, and it does not stop a relay that actively alters page scripts. See the [E2EE threat model and actual boundaries](docs/security/e2ee-threat-model.md) (Chinese) before enabling a third-party relay.
- **Plugin permissions**: the plugin runs with the current user's privileges. Install only packages from trusted sources; an untrusted plugin can read files or leak credentials.
- **Full interface**: **Advanced Settings** and Remote Window expose the complete DSH management plane, including model configuration, credentials, plugins, and session history. Enable them only for trusted devices.
- **Command execution**: phone **Full access** and B-side command permission can run system commands. The model-level `confirm` is not a human approval; the real boundary is the local permission switch.
- **Resource cleanup**: stopping a connection or clearing local configuration does not delete server resources. Fixed addresses, tenants, and tunnels must be reclaimed according to the relevant guide.
- **Public deployment**: this plugin does not promise a secure public deployment. Assess the network, access control, and host security before enabling public or third-party relay access.

---

## Development & Verification

```bash
npm test
node client/verify.mjs
```

- `npm test`: offline tests; DSH does not need to be running.
- `node client/verify.mjs`: verifies the client module, settings page, two-level collapsing, Remote Window, and B project panel.
- Use the command output as the source of truth.
- Run `npm pack --dry-run` before release to inspect the package contents.

See [CHANGELOG.md](CHANGELOG.md) for detailed changes.

---

## Documentation

- **Full guide**: [docs/guide/](docs/guide/) (00–17). Connection, passphrases, devices, A/B, B projects, Feishu, self-check, Remote Window, and parameters are all here.
- **Phone app**: [DSH Everywhere](docs/DSH-Everywhere.md). Download, installation, build variants, permissions, and troubleshooting.
- **AI guide**: [SKILL.md](SKILL.md).
- **Self-hosted relay server**: [relay-server/README.md](relay-server/README.md).
- **Multi-user relay server**: [relay-multi/README.md](relay-multi/README.md).
- **Project home**: [github.com/xingzhen199186/dsh-everywhere](https://github.com/xingzhen199186/dsh-everywhere).
- **Issues**: [GitHub Issues](https://github.com/xingzhen199186/dsh-everywhere/issues).

---

## License

This project is released under the [MIT License](LICENSE).

### Acknowledgements

The multi-route QR-code approach was inspired by [dsh-pocket](https://www.npmjs.com/package/dsh-pocket) by @shaobeichen.
