# 多机保活部署（双机互备）

本目录记录 **teleagent-dashboard 在「常开服务器 + TeleAgent 云电脑本机」双份部署** 的标准做法。
所有地址、账号、密钥、端口均为 `<...>` 占位符，真实值只保存在部署机器上，不要提交到仓库。

## 为什么需要两份 / 为什么需要中转

- TeleAgent 云电脑在平台虚拟网络内，**没有公网 IP**，入站只能走官方网页桌面（临时票据）；
  想让云电脑上的服务能被外部访问，必须由云电脑上的 `frpc` 主动连到一台有公网 IP 的中转机（`frps`）。
- 保活面板放在**常开服务器**上，才能在云电脑被平台关机时调用 `instance/start` 把它拉起来（自愈）。
  云电脑本机再放一份，可以在常开服务器到期/不可达时继续用原有登录态保活——互为备份。
- 同一个 TeleAgent 账号的多份面板共享同一个账号登录态；面板数据在 `data/`，
  迁移/复制时复制整个 `data/`（`jwt.txt`、`config.json`、`.secret`、`state.json`）。

## 拓扑

```
TeleAgent 云电脑（Windows，无公网 IP）
  ├─ sshd :22（便携 Win32-OpenSSH，公钥登录）
  ├─ frpc → <PUBLIC_HOST>:7000（frps，token 鉴权）
  │        ├─ remotePort <SSH_REMOTE_PORT> → 127.0.0.1:22      （SSH 运维入口）
  │        └─ remotePort <WEB_REMOTE_PORT> → 127.0.0.1:8590   （本机面板，可选）
  └─ teleagent-dashboard（Node >= 18，127.0.0.1:8590，计划任务 TA-dashboard）

常开服务器 <PUBLIC_HOST>（Linux + Docker）
  ├─ frps :7000（/opt/frp/frps.toml，allowPorts 按需限制）
  ├─ teleagent-dashboard（Docker，127.0.0.1:<LOCAL_PORT>）
  └─ cloudflared / 反向代理 → https://<SUBDOMAIN>
```

## 数据脱敏（务必遵守）

- **绝不提交**：`.env`、`data/`（`jwt.txt`、`config.json`、`.secret`、`state.json`、`logs/`）、
  TeleAgent 手机号/密码、面板密码、SSH 私钥/公钥、frp token、真实公网 IP/域名。
- `.gitignore` 已忽略 `data/`、`.env`、`node_modules/`、`*.log`。
- 文档与示例统一使用 `<PUBLIC_HOST>`、`<SUBDOMAIN>`、`<FRP_TOKEN>`、`<SSH_REMOTE_PORT>` 等占位符。

## 1. 常开服务器（Docker，主保活）

```bash
git clone <REPO_URL>
cd <REPO_DIR>
cp .env.example .env    # 设置 TA_PANEL_USER / TA_PANEL_PASSWORD
docker compose up -d --build
```

打开 `http://127.0.0.1:<LOCAL_PORT>` 或反代域名 → 面板登录 → 「🔑 账号登录」输入 TeleAgent 手机号 + 密码。
JWT 会自动落盘 `data/jwt.txt`，快过期时自动重登，保活每 5 分钟一轮。

同一服务器跑第二个账号：复制一份目录，修改 `container_name`、端口映射，并设置不同的
`COMPOSE_PROJECT_NAME`（否则 `docker compose` 会把另一份当成同一个项目并重建其容器）。

## 2. TeleAgent 云电脑（Windows，本机保活）

云电脑上需要：

1. Node >= 18（TeleAgent 云电脑自带 `D:\TeleAgent\data\runtimes\node\node.exe`）。
2. 代码解压到 `C:\teleagent-dashboard`，执行 `npm install --omit=dev --registry=https://registry.npmmirror.com`。
3. `data/config.json` 填 `panel.pass_hash = sha256("<面板用户>:<面板密码>")`（64 位 hex），
   或用环境变量 `TA_PANEL_USER` / `TA_PANEL_PASSWORD`。
4. 计划任务 `TA-dashboard` 运行 `C:\teleagent-dashboard\start-dashboard.ps1`（见 `deploy/TA-dashboard.xml`），
   要点：SYSTEM、开机延迟 30 秒、每 5 分钟重复、`ExecutionTimeLimit=PT0S`、失败自动重启。
5. 用 `deploy/setup-cloudpc.ps1` 配好 SSH 公钥与 frp 隧道（见下）。

```powershell
# 云电脑管理员 PowerShell
.\setup-cloudpc.ps1 -BaseUrl 'http://<PUBLIC_HOST>/dl-<RANDOM>' -PubKey 'ssh-ed25519 AAAA...'
```

### 端口受限时的转发桥

如果中转机安全组只放行了部分公网端口（例如只开了 3389），可以用
`deploy/frp-port-forward.py` 在公网端口与 frps 内部端口之间做一层 TCP 转发：

```
公网 <PUBLIC_HOST>:<ALLOWED_PORT> → 127.0.0.1:<FRPS_PROXY_PORT> → frpc → 云电脑:22
```

systemd 单元模板见 `deploy/frp-port-forward.service.example`。

## 3. 验证

```bash
# 本机 SSH 配置示例（~/.ssh/config）
# Host teleagent-cloudpc
#     HostName <PUBLIC_HOST>
#     User Administrator
#     Port <SSH_REMOTE_PORT>
#     IdentityFile <PRIVATE_KEY_PATH>
#     IdentitiesOnly yes
ssh -p <SSH_REMOTE_PORT> Administrator@<PUBLIC_HOST> 'hostname'
```

- 云电脑本机面板：`http://127.0.0.1:8590/login`（RDP 或 SSH 隧道访问）。
- 常开服务器面板：`docker compose ps` 为 healthy，`https://<SUBDOMAIN>/login` 返回 200。
- 保活日志（云电脑 `C:\teleagent-dashboard\data\logs\`、服务器容器 `/app/data/logs/`）应出现：
  `保活中（第 N 轮换票，实例运行中）`。

## 4. 注意事项

- 计划任务默认「运行超过 72 小时就停止」，常驻任务必须设 `ExecutionTimeLimit=PT0S` 并配 watchdog/失败重启。
- 发送到 Windows 的 `.ps1` 必须纯 ASCII + CRLF + 无 BOM（PowerShell 5.1 按 GBK 解析无 BOM 的 UTF-8 中文会吞引号）。
- Windows 管理员账户的公钥文件是 `C:\ProgramData\ssh\administrators_authorized_keys`，ACL 只能留 Administrators + SYSTEM。
- 便携 OpenSSH 的主机密钥每台机器单独生成，不要跨机器复制。
- 云电脑上的面板只在云电脑开机时有效；常开服务器上的那份才是「关机也能拉起」的自愈保底。
