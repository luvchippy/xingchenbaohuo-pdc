# TeleAgent 多账号云电脑保活

基于 [ihpdc/xingchenbaohuo-pdc](https://github.com/ihpdc/xingchenbaohuo-pdc) 改造的 TeleAgent（星辰超级智能体）云电脑控制台。支持多个 TeleAgent 账号分别登录、分别保活；每个账号拥有独立 JWT、登录密码密文、保活循环、积分状态和定时重启计划。

> 本项目通过 TeleAgent / 天翼云电脑平台接口管理**你有权使用的账号和实例**。平台接口、空闲回收规则可能变化，无法保证服务端策略变化后仍能持续保活。

## 功能

- **多账号管理**：账号列表与详情面板；新增、重命名、停用、启用和删除账号。
- **账号独立保活**：每个账号各自运行换票、心跳、实例状态检测和故障自愈；实例关机或排队时可自动拉起。
- **账号密码登录与自动续期**：内置滑块验证码识别；可保存密码密文，在登录态临近过期时自动重新登录。
- **实例管理**：查看实例状态与换票信息、一键打开云电脑、手动重连、重启云电脑、取消排队；重置服务需二次确认。
- **积分任务**：查看积分、设置领取时间、自动补领、手动刷新或领取。
- **定时重启**：按每日或每周计划调用平台重启接口。
- **活动日志**：按账号筛选，最新记录显示在上方；可刷新或清空当天及内存中的日志，较早日期的归档保留。
- **部署机状态**：查看 CPU、内存、运行时长等信息。
- **面板登录**：支持首次设置管理员账号密码；之后通过登录页会话 Cookie（7 天）登录。API 仍兼容 HTTP Basic Auth。

## Docker 部署（推荐）

要求：已安装 Docker Engine 与 Docker Compose。

```bash
git clone https://github.com/zl498409533/teleagent-multi.git
cd teleagent-multi
cp .env.example .env
```

### 设置面板管理员密码

编辑 `.env`，设置 `TA_PANEL_USER` 和一个强 `TA_PANEL_PASSWORD`：

```dotenv
TA_PANEL_USER=admin
TA_PANEL_PASSWORD=请替换成你自己的强密码
```

不要把 `.env` 上传到 GitHub。也可以不配置这两个变量，首次运行后通过首次初始化页面设置；但初始化接口只接受服务器本机回环连接。Docker 端口映射或反向代理可能改变服务端看到的来源地址，因此**远程 Docker 部署建议在启动前通过 `.env` 预设面板密码**，不要依赖远程首次初始化。

启动：

```bash
docker compose up -d --build
docker compose logs -f
```

默认面板端口为 `8590`。容器重启策略为 `unless-stopped`。配置和运行数据持久化到当前目录的 `data/`。

## 本机 Node.js 部署

要求：Node.js 20 或更新版本。

```bash
npm install
node server.js
```

默认监听 `127.0.0.1:8590`。首次未配置面板密码时，从本机访问后会进入初始化页面，设置管理员用户名和至少 8 位密码。初始化只允许一次；密码以 SHA-256 哈希保存到 `data/panel.json`，文件权限为 `0600`。若要监听其他地址，可设置 `TA_HOST`，但请先配置面板密码，并使用 HTTPS 反向代理保护传输。

## 首次添加 TeleAgent 账号

登录面板后，点击「新增账号」，填写显示名、TeleAgent 登录账号和密码。创建时会尝试立即登录；成功后该账号开始保活。每个账号的登录态与设置独立保存，多个账号互不覆盖。

> 这里填写的是用于登录 TeleAgent / 星辰智能体平台的账号密码，不是面板管理员密码。

## 配置与数据

所有运行数据存放在 `data/`，不应提交到仓库。典型结构：

```text
data/
├── config.json                 # 账号列表与全局通知配置
├── panel.json                  # 首次初始化时生成的面板密码哈希（可选）
├── accounts/<account-id>/
│   ├── account.json            # 该账号的设置与密码密文
│   ├── .secret                 # 该账号的 AES-256-GCM 密码加密密钥
│   ├── jwt.txt                 # 该账号的 TeleAgent 登录态
│   └── state.json              # 该账号的积分计划状态
└── logs/                       # 按日期滚动的活动日志
```

密码密文依赖同一账号目录中的 `.secret` 解密；项目也在 `data/.secret` 保存共享密钥。因此备份或迁移时请**安全地备份并整体恢复整个 `data/` 目录**，不要单独复制 `config.json` 或 `account.json`。恢复数据前建议先停止容器。

仓库内 `.gitignore` 排除了 `data/` 和 `.env`。发布包脚本也会排除运行数据并执行凭据特征检查：

```bash
bash scripts/package.sh [输出目录]
```

## 网络与安全

- 面板管理员密码与 TeleAgent 账号密码是两套凭据。面板密码首次设置后只保存哈希；TeleAgent 密码以 AES-256-GCM 密文保存，JWT 单独落盘。
- 未配置面板密码时，管理 API 不受面板鉴权保护。不要将未鉴权面板暴露到公网。
- 当前 Docker Compose 默认发布 `8590:8590`，会监听宿主机全部接口。对公网使用前，建议设置强面板密码、配置 HTTPS 反向代理，并在云安全组/防火墙中只允许必要来源访问。
- HTTP Basic Auth 和登录表单在纯 HTTP 下均不加密。不要在不可信网络通过明文 HTTP 输入密码；公网部署请使用 HTTPS。
- 首次初始化只允许直连回环地址，带 `X-Forwarded-For`、`X-Real-IP` 或 `Forwarded` 的请求会被拒绝。使用反向代理时请通过 `TA_PANEL_PASSWORD` / `TA_PANEL_PASSWORD_HASH` 预设面板密码。
- 不要把 `.env`、`data/`、备份压缩包、JWT、密码、`.secret` 或 `panel.json` 提交到公开仓库或发送给他人。

## 常用命令

```bash
docker compose up -d --build   # 构建并启动
docker compose logs -f         # 查看容器日志
docker compose restart         # 重启容器
docker compose down            # 停止并移除容器（保留 data/）
```

## 兼容说明

升级到多账号版本时，原版单账号配置会自动迁移为 `accounts[]` 中的一个账号。迁移前仍建议备份完整 `data/` 目录。