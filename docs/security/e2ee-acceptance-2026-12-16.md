# E2EE 中继抓包验收记录（2026-12-16）

对象：dsh-everywhere `0.2.0` 前的 E2EE 实现（`lib/e2ee/*`、`lib/page-e2ee-shim.js`、Android `E2eeClient/E2eeBridge`）。
结论：**两条中继上的加密流量验收通过**；未覆盖的通道和与设计草案的差异见
[E2EE 的威胁模型与实际边界](e2ee-threat-model.md)，本文不重复。

## 方法

- 测试客户端：在开发机上运行的合成客户端（一次性脚本，未入库），使用这台电脑设备名册里
  已登记根密钥的 E2EE 设备记录（只读本机数据，不打印任何密钥），对每个入口各自新建一次加密会话：
  一次性挑战 → HMAC 持钥证明 → 建会话 → 加密 RPC → 加密 SSE → 加密上传 → 加密下载。
- 入口：
  - 自建中继：`remote.tzxwdscb.icu`（nginx → frps `127.0.0.1:8080`，frpc 控制隧道在 `7000`）；
  - 共享多用户中继：租户 `4nlhd...` 的公网域名（nginx → 租户 frps `127.0.0.1:8109`，隧道在 `7109`）。
- 抓包点：中继服务器本机回环口（`tcpdump -i lo`），过滤上述四个端口。
  回环口上 nginx 到 frps 的请求已经是 nginx 终止 TLS 之后的明文 HTTP，正是中继运营方能看到的内容；
  也包含 nginx 到 frps 的 WebSocket 隧道流量。
- 一次性标记（每次运行的随机标记，不是凭据）：一个明文 canary 句子
  `DSH-E2EE-CANARY-final1-…`、上传文件名 `e2ee-canary-final1.txt`、以及同样带 canary 的
  307,188 字节文本文件（两片，每片 256 KiB 明文上限）。
- 抓包文件：`7,027,032` 字节，带负载的 TCP 包 2,180 个。原始 pcap 与一次性脚本留在开发机
  `scratch/e2ee-canary/`（已被 `.gitignore` 忽略，不入库、不向外发送）；本文只记判定结果。

## 业务结果（解密后核对）

| 项目 | 自建中继 | 共享中继 |
|---|---|---|
| 挑战 + 持钥证明 + 建会话 | 通过（约 2.5 s） | 通过（约 2.4 s） |
| 加密 RPC：`GET /mini/api/version` 解密后 HTTP 200，字段 `ok,build,dshVersion,canCreateSession,machine` | 通过 | 通过 |
| 加密 RPC：查询串里带 canary 的 `GET /mini/api/trajectory?sessionId=<canary>`，解密后 HTTP 200 | 通过 | 通过 |
| 加密 RPC：请求体带 canary 的未知路径，解密后 HTTP 404 | 通过 | 通过 |
| 加密 SSE：解密出 `state` 事件，198,987 字节 | 通过；首帧约 4.1 s 到达，连接保持打开 | 通过；首帧约 3.4 s 到达，连接保持打开 |
| 加密上传：307,188 字节，2 片，最后一片回执 HTTP 200；服务端回 `bytes=307188`、`name` 与测试文件名一致 | 通过 | 通过 |
| 加密下载：`GET /mini/api/version`，单包 112 字节，解密后是合法 JSON | 通过 | 通过 |

> 说明：首帧时间包含公网往返与单次请求开销，只用于说明「SSE 没有被整段缓冲到连接结束」——
> 上游 SSE 一直保持打开，客户端在连接未关闭时已逐事件收到并解密；本机直连对照约 55 ms。
> 上传的文件进了 DSH 的附件存储，但没有作为消息发出（登记为待发附件，插件进程内会按上限自动淘汰）。

## 中继侧抓包看到了什么

在两个中继的回环口上，本测试的流量只出现以下外层路径（按 TCP 负载中的 HTTP 请求行统计）：

| 外层路径 | 自建（8080） | 共享（8109） |
|---|---|---|
| `POST /mini/e2e/v1/challenge` | 1 | 1 |
| `POST /mini/e2e/v1/session` | 1 | 1 |
| `POST /mini/e2e/v1/rpc` | 4 | 3 |
| `POST /mini/e2e/v1/stream/open` | 1 | 1 |
| `GET /mini/e2e/v1/stream` | 1 | 1 |
| `POST /mini/e2e/v1/blob` | 3 | 3 |

- 加密 SSE 只用不透明的一次性票据（`sid` + `ticket`），真实路径 `/mini/api/stream?clientId=<canary>`
  只出现在密文信封里；外层看不到。
- 外层 JSON 只出现信封字段（`v/t/kid/sid/d/seq/ord/n/data`），业务内容全部是 `data` 里的密文。

### 明文标记：全部搜不到（命中数为 0）

在每一段 TCP 负载及每条流的合并负载中搜索（包含两端的双向流量、隧道端口 7000 / 7109）：

| 搜索对象 | 命中 |
|---|---|
| canary 明文句子 | 0 |
| 上传文件名 | 0 |
| 上传文件内容（同一 canary） | 0 |
| 电脑入场令牌 `token` | 0 |
| 根密钥（base64url 形式） | 0 |
| 根密钥（原始 32 字节） | 0 |

内层明文的特征串也一个都没有出现：`dshVersion`、`canCreateSession`、`/mini/api/version`、
`/mini/api/trajectory`、`/mini/api/stream`、`/mini/api/upload`、`text/plain`、canary 请求体里的探测路径。
（设备凭据字符串本身没有参与这次合成客户端：它只用根密钥做持钥证明，从不在线上发送设备凭据，
因此「抓包里没有设备凭据」不作为本次的验证结论。）

### 同窗口看到的明文流量（不属于加密通道）

同一时段抓包里还能看到别的客户端发出的明文 `GET /mini/api/bridge/poll`（自建入口 8080 上 168 次）
和 `GET /mini/api/pending`（3 次），并出现在隧道口；这些对应 App 的原生后台服务与手机桥轮询。
它们本来就仍是明文通道（见威胁模型），本次**没有**把它们算进加密覆盖，也提醒：中继侧并非所有流量都是密文。

## nginx 配置核对（只读检查，未改动）

- 自建公网入口 `zz-remote.tzxwdscb.icu.conf`：`proxy_http_version 1.1`、`proxy_buffering off`、
  `proxy_request_buffering off`、升级头按 `$http_upgrade` 透传、读写超时 3600 s。
- 共享租户入口 `zz-relay-<租户>-data.conf`：同样 `proxy_http_version 1.1`、`proxy_buffering off`、
  `proxy_request_buffering off`、升级头透传、读写超时 3600 s。
- 主配置 `nginx.conf` 打开了 `gzip on`，但默认 `gzip_types` 只含 `text/html`，没有把
  `text/event-stream` 或 `application/json` 列入；`nginx -t` 配置语法通过。
- 配合客户端实测：SSE 在连接未关闭时收到并在本地解出逐事件密文信封，说明该响应没有被整体缓冲。

## 自动化回归（同日）

- `node scripts/run-tests.mjs`：1877 项，1877 通过，0 失败（含 `test/e2ee-*.test.mjs` 全套：
  向量互通、信封篡改、防重放、限流、SSE、二进制包、页面 shim 等）。
- 发布前另跑过 `client/verify.mjs`（客户端自检）。

## 结论

- 通过：新版 App 页面发起的 `/mini/api/*` 业务流量（RPC、SSE、上传下载）经两条真实中继时，
  中继侧只能看到 `/mini/e2e/v1/*` 的密文信封和连接元数据；canary、文件名、上传内容、令牌与根密钥均未出现。
- 未通过 / 未覆盖（不能按通过宣传）：新配对的服务端强制加密与拒收明文、远程镜像的加密或关闭入口、
  App 原生后台服务（通知 / 手机桥轮询）加密。详见威胁模型。
