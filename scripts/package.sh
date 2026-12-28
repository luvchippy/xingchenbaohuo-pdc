#!/usr/bin/env bash
# 打包可部署发行版：只含代码，不含任何账号凭据、日志、面板密码。
# 用法：bash scripts/package.sh [输出目录]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTDIR="${1:-/root/workspace/dist}"
STAMP="$(date +%Y%m%d)"
NAME="teleagent-multi-${STAMP}"
STAGE="$(mktemp -d)"
TARGET="$STAGE/$NAME"

cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

mkdir -p "$TARGET"

echo "==> 收集代码"
cp -r "$ROOT/lib" "$ROOT/public" "$ROOT/test" "$TARGET/"
cp "$ROOT/server.js" "$ROOT/package.json" "$ROOT/package-lock.json" \
   "$ROOT/Dockerfile" "$ROOT/docker-compose.yml" "$ROOT/README.md" "$TARGET/" 2>/dev/null || true

# 运行数据一律不打包（jwt / 密码密文 / 密钥 / 日志 / 面板密码）
rm -rf "$TARGET/data" "$TARGET/data.old-single" "$TARGET/node_modules" 2>/dev/null || true
rm -f "$TARGET/.env" "$TARGET/.env.bak" 2>/dev/null || true
rm -f "$TARGET"/start-dashboard.ps1 2>/dev/null || true

mkdir -p "$TARGET/data"
: > "$TARGET/data/.gitkeep"

echo "==> 生成部署说明"
cat > "$TARGET/DEPLOY.md" <<'MD'
# 部署说明

## 1. 启动

```bash
docker compose up -d --build
```

默认监听 `8590`。容器内 `data/` 挂载到宿主机 `./data`。

## 2. 首次访问：设置管理员密码

浏览器打开 `http://<服务器IP或域名>:8590`，会进入「首次初始化」页面：

- 设置管理员用户名与密码（至少 8 位），**只保存 sha256 哈希**
- 设置成功后自动登录，直接进面板
- 该入口**只能用一次**；初始化完成后只能登录，无法再初始化

> 安全限制：首次设置只允许**本机**（回环地址）发起。
> 如果面板在别的机器上，先建 SSH 隧道再在本地浏览器打开：
>
> ```bash
> ssh -N -L 8590:127.0.0.1:8590 root@<服务器IP>
> # 然后访问 http://127.0.0.1:8590
> ```
>
> 也可以不走进页面初始化，改用环境变量预设（适合自动化部署）：
>
> ```bash
> TA_PANEL_USER=admin TA_PANEL_PASSWORD='你的强密码' docker compose up -d
> ```

## 3. 添加要保活的账号

登录后点右上角「+ 新增账号」：

- **显示名**：随便起，面板上显示
- **登录账号 / 密码**：TeleAgent 平台（www.teleai.com.cn）的账号密码
- 创建时会立即登录一次并保存凭据，然后开始保活

每个账号独立保存自己的 JWT 和密码密文，互不影响。

## 4. 数据与备份

`data/` 目录结构：

```
data/
├── config.json          全局通知配置 + accounts[]（含密码密文）
├── .secret              密码加密密钥（AES-256-GCM）
├── panel.json           面板管理员密码哈希（首次设置后生成）
├── accounts/<id>/
│   ├── jwt.txt          该账号的登录态
│   └── account.json
└── logs/                活动日志（14 天滚动）
```

**备份就是把整个 `data/` 打包**。恢复时原样放回即可。

凭据只在这台机器上，不会外传。也请不要把 `data/` 提交到任何仓库。

## 5. 端口 / 反代

- 只在本机用：`TA_HOST=127.0.0.1`
- 对外提供：需要放行防火墙/安全组，且**强烈建议套 HTTPS 反代**（明文 HTTP 下密码和 Cookie 都是裸传）
- 如果前面挂了 nginx / Cloudflare Tunnel 等反代，首次设置会被拦截（因为请求不再来自本机），此时请用 `TA_PANEL_PASSWORD` 预设密码

## 6. 常用命令

```bash
docker compose logs -f        # 看日志
docker compose restart        # 重启
docker compose down           # 停止
docker compose up -d --build  # 更新代码后重建
```

## 7. 已有备份数据时

把旧的 `data/` 目录直接替换进来再启动即可，账号凭据会原样生效。
MD

echo "==> 脱敏自检"
# 确认没有凭据文件被打进去
for bad in data/config.json data/.secret data/jwt.txt data/panel.json .env; do
  if [ -e "$TARGET/$bad" ]; then
    echo "!! 发现敏感文件：$bad" >&2
    exit 1
  fi
done
# 确认没有残留的 JWT / 密钥形态字符串
if grep -rIqE 'operationToken=[A-Za-z0-9_-]{20,}\.|v1:[A-Za-z0-9+/=]{10,}:' "$TARGET" 2>/dev/null; then
  echo "!! 在代码/文档中发现疑似真实凭据" >&2
  grep -rInE 'operationToken=[A-Za-z0-9_-]{20,}\.|v1:[A-Za-z0-9+/=]{10,}:' "$TARGET" | head -5 >&2
  exit 1
fi
echo "   通过（无 data 凭据、无 .env、无内嵌 token）"

mkdir -p "$OUTDIR"
ARCHIVE="$OUTDIR/$NAME.tar.gz"
tar czf "$ARCHIVE" -C "$STAGE" "$NAME"

echo
echo "==> 打包完成"
echo "    $ARCHIVE"
echo "    大小：$(du -h "$ARCHIVE" | cut -f1)"
echo
echo "    内容："
tar tzf "$ARCHIVE" | sed 's#^#      #' | head -40