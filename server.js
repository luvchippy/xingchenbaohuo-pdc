// teleagent-dashboard — 多账号会话保活 + 每日积分 + 电源管理 + 机器状态
// 底座：ihpdc/xingchenbaohuo-pdc（原版单账号）。本文件在原版基础上改为多账号：
//   每个账号一套独立的 Auth/Api/KeepAlive/Power/Scheduler（见 lib/account.js），
//   由 lib/manager.js 统一调度，配置结构 accounts[] 由 lib/store.js 管理。
// 鉴权：页面「账号登录」（密码换取 JWT 落盘 data/accounts/<id>/jwt.txt，快过期自动重登）；
//       密码以 AES-256-GCM 密文存 config.json。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const Log = require('./lib/log');
const Notifier = require('./lib/notify');
const PanelAuth = require('./lib/panelauth');
const SysMon = require('./lib/sysmon');
const { Store } = require('./lib/store');
const Manager = require('./lib/manager');

const ROOT = __dirname;
const DATA_DIR = process.env.TA_DATA_DIR || path.join(ROOT, 'data');
const PORT = parseInt(process.env.PORT || '8590', 10);
const HOST = process.env.TA_HOST || '127.0.0.1';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'accounts'), { recursive: true });

const log = new Log(DATA_DIR);
const store = new Store(DATA_DIR);
const notifier = new Notifier({ notify: store.notify() }, log);
const manager = new Manager({ store, log, notifier });
const sysmon = new SysMon();
const panelAuth = new PanelAuth({ panel: {} }, log, DATA_DIR);

if (store.migrated) {
  log.info('Store', '检测到原版单账号配置，已自动迁移为 accounts[] 结构（凭据原样保留）');
}
if (store.loadError) log.error('Store', `配置读取失败：${store.loadError}`);

// ---------- 状态聚合 ----------
function status() {
  return {
    time: new Date().toISOString(),
    accounts: manager.statusAll(),
    notify: { enabled: !!store.notify().enabled, has_webhook: !!store.notify().wecomWebhook },
    system: sysmon.snapshot(),
  };
}

// ---------- 路由辅助 ----------
function json(res, obj, code = 200) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function readJson(req) {
  let body = '';
  for await (const c of req) body += c;
  try { return JSON.parse(body || '{}'); } catch { return null; }
}

// 判断请求是否来自本机（直连回环；不接受通过代理转发的请求）
function isLoopback(req) {
  const remote = String((req.socket && req.socket.remoteAddress) || '');
  const direct = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!direct) return false;
  // 有转发头说明前面挂着反代，此时"本机"不代表真实用户
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['forwarded']) return false;
  return true;
}

// 取路径里的账号运行时；找不到返回 null 并已写响应
function rtOr404(res, id) {
  const rt = manager.runtime(id);
  if (!rt) {
    json(res, { ok: false, error: '账号不存在或未启动' }, 404);
    return null;
  }
  return rt;
}

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  // 登录页及其依赖的静态资源不走鉴权
  if (req.method === 'GET' && (p === '/login' || p === '/login.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, 'public', 'login.html')));
    return;
  }
  if (req.method === 'GET' && (p === '/login.css' || p === '/style.css')) {
    const f = path.join(ROOT, 'public', p.slice(1));
    if (!fs.existsSync(f)) return json(res, { ok: false, error: 'not found' }, 404);
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(fs.readFileSync(f));
    return;
  }
  if (req.method === 'POST' && p === '/api/panel/login') {
    const b = await readJson(req);
    if (!b) return json(res, { ok: false, error: '请求格式不对' }, 400);
    if (panelAuth.needsSetup()) {
      return json(res, { ok: false, error: '面板尚未初始化，请先设置管理员密码', need_setup: true }, 409);
    }
    const r = panelAuth.verifyLogin(b.user, b.password);
    if (!r.ok) {
      log.warn('PanelAuth', `面板登录失败：${r.error}`);
      return json(res, { ok: false, error: r.error }, 401);
    }
    res.setHeader('set-cookie', panelAuth.issueCookie(req));
    log.info('PanelAuth', '面板登录成功（会话 Cookie 已签发，7 天有效）');
    return json(res, { ok: true });
  }
  // 首次设置管理员密码：只在未初始化、且请求来自本机时允许
  // （避免公网第一次访问就被人抢先占号；经反代暴露时请用 TA_PANEL_PASSWORD 环境变量预设）
  if (req.method === 'GET' && p === '/api/panel/setup-state') {
    return json(res, { ok: true, need_setup: panelAuth.needsSetup(), local: isLoopback(req) });
  }
  if (req.method === 'POST' && p === '/api/panel/setup') {
    if (!panelAuth.needsSetup()) return json(res, { ok: false, error: '已初始化，不能再设置' }, 409);
    if (!isLoopback(req)) {
      return json(res, { ok: false, error: '首次设置只允许在本机进行（请 SSH 隧道访问，或用环境变量预设密码）' }, 403);
    }
    const b = await readJson(req);
    if (!b) return json(res, { ok: false, error: '请求格式不对' }, 400);
    const r = panelAuth.setup(b.user, b.password);
    if (!r.ok) return json(res, { ok: false, error: r.error }, 400);
    res.setHeader('set-cookie', panelAuth.issueCookie(req));
    return json(res, { ok: true, user: panelAuth.user });
  }
  if (req.method === 'POST' && p === '/api/panel/logout') {
    res.setHeader('set-cookie', panelAuth.clearCookie(req));
    return json(res, { ok: true });
  }
  if (!panelAuth.check(req, res)) return;

  try {
    // ---------- 页面 ----------
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html')));
      return;
    }

    // ---------- 全局 ----------
    if (req.method === 'GET' && p === '/api/status') return json(res, status());
    // 日志：支持按账号筛选（?account=<账号名>，不传=全部），始终最新在前
    if (req.method === 'GET' && p === '/api/logs') {
      const limit = Math.min(500, Math.max(20, Number(url.searchParams.get('limit')) || 200));
      const account = url.searchParams.get('account') || '';
      return json(res, { ok: true, data: log.tailByAccount(limit, account), account });
    }
    // 清空日志（内存 + 当天落盘文件）
    if (req.method === 'POST' && p === '/api/logs/clear') {
      const r = log.clear();
      if (r.ok) log.info('System', '日志已清空');
      return json(res, r, r.ok ? 200 : 500);
    }

    if (req.method === 'POST' && p === '/api/notify') {
      const b = await readJson(req);
      if (!b) return json(res, { ok: false, error: '请求格式不对' }, 400);
      store.notify(b);
      notifier.reset();
      return json(res, { ok: true, notify: { enabled: !!store.notify().enabled, has_webhook: !!store.notify().wecomWebhook } });
    }
    if (req.method === 'POST' && p === '/api/notify/test') {
      const r = await notifier.send('测试通知', `来自 teleagent-dashboard\n时间：${new Date().toLocaleString('zh-CN')}`);
      return json(res, r.ok ? { ok: true } : { ok: false, error: r.error || '未配置 webhook' }, r.ok ? 200 : 400);
    }

    // ---------- 账号列表：新增 ----------
    if (req.method === 'POST' && p === '/api/accounts') {
      const b = await readJson(req);
      if (!b) return json(res, { ok: false, error: '请求格式不对' }, 400);
      const account = String(b.account || '').trim();
      const name = String(b.name || account || '').trim();
      if (!name) return json(res, { ok: false, error: '请填写账号名' }, 400);
      if (!account) return json(res, { ok: false, error: '请填写登录账号' }, 400);
      const acc = await manager.add({
        name,
        enabled: true,
        auth: { account, passwordEnc: '' },
      });
      // 建好后立刻用密码登录一次（若给了密码）
      if (b.password) {
        const rt = manager.runtime(acc.id);
        if (rt) {
          try {
            const r = await rt.auth.loginAndStore(account, b.password, { remember: true });
            return json(res, { ok: true, id: acc.id, auth: r });
          } catch (e) {
            return json(res, { ok: false, error: `账号已创建，但登录失败：${e.message}`, id: acc.id }, 200);
          }
        }
      }
      return json(res, { ok: true, id: acc.id });
    }

    // ---------- 单账号：/api/accounts/:id/... ----------
    const m = p.match(/^\/api\/accounts\/([^/]+)(?:\/([a-z-]+))?$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const action = m[2] || '';
      const acc = store.get(id);
      if (!acc) return json(res, { ok: false, error: '账号不存在' }, 404);

      if (req.method === 'DELETE' && !action) {
        await manager.remove(id);
        return json(res, { ok: true });
      }

      if (req.method === 'POST' && action === 'login') {
        const b = await readJson(req);
        if (!b) return json(res, { ok: false, error: '请求格式不对' }, 400);
        let rt = rtOr404(res, id);
        if (!rt) return;
        try {
          const r = await rt.auth.loginAndStore(String(b.account || acc.auth.account).trim(), String(b.password || ''), { remember: b.remember !== false });
          return json(res, { ok: true, ...r });
        } catch (e) {
          log.error('Login', `[${acc.name}] 登录失败：${e.message}`);
          return json(res, { ok: false, error: e.message }, 400);
        }
      }
      if (req.method === 'POST' && action === 'relogin') {
        const rt = rtOr404(res, id);
        if (!rt) return;
        try { return json(res, await rt.auth.reloginSaved()); }
        catch (e) { return json(res, { ok: false, error: e.message }, 400); }
      }
      if (req.method === 'POST' && action === 'logout') {
        const rt = rtOr404(res, id);
        if (!rt) return;
        return json(res, await rt.auth.clearLogin());
      }

      if (req.method === 'POST' && action === 'keepalive-toggle') {
        const rt = rtOr404(res, id);
        if (!rt) return;
        return json(res, rt.ka.toggle());
      }
      if (req.method === 'POST' && action === 'reconnect') {
        const rt = rtOr404(res, id);
        if (!rt) return;
        try { return json(res, await rt.ka.reconnect()); }
        catch (e) { return json(res, { ok: false, error: e.message }, 500); }
      }
      if (req.method === 'POST' && action === 'desktop') {
        const rt = rtOr404(res, id);
        if (!rt) return;
        try { return json(res, { ok: true, url: await rt.ka.freshConnectUrl() }); }
        catch (e) { return json(res, { ok: false, error: e.message }, 500); }
      }
      if (req.method === 'POST' && action === 'points-refresh') {
        const rt = rtOr404(res, id);
        if (!rt) return;
        return json(res, await rt.api.refreshPoints());
      }
      if (req.method === 'POST' && action === 'points-claim') {
        const rt = rtOr404(res, id);
        if (!rt) return;
        return json(res, await rt.scheduler.triggerClaim('manual'));
      }
      if (req.method === 'POST' && action === 'restart') {
        const rt = rtOr404(res, id);
        if (!rt) return;
        if (!rt.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
        try { return json(res, await rt.ka.platformRestart()); }
        catch (e) { return json(res, { ok: false, error: e.message }, 500); }
      }
      if (req.method === 'POST' && action === 'cancel-queue') {
        const rt = rtOr404(res, id);
        if (!rt) return;
        if (!rt.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
        try { return json(res, await rt.ka.platformCancel()); }
        catch (e) { return json(res, { ok: false, error: e.message }, 500); }
      }
      if (req.method === 'POST' && action === 'rebuild') {
        if (String(url.searchParams.get('confirm') || '') !== 'RESET') {
          return json(res, { ok: false, error: '缺少确认参数（confirm=RESET）' }, 400);
        }
        const rt = rtOr404(res, id);
        if (!rt) return;
        if (!rt.auth.status().ok) return json(res, { ok: false, error: '未登录，无法调用平台接口' }, 400);
        try { return json(res, await rt.ka.platformRebuild()); }
        catch (e) { return json(res, { ok: false, error: e.message }, 500); }
      }

      if (req.method === 'POST' && action === 'config') {
        const b = await readJson(req);
        if (!b) return json(res, { ok: false, error: '请求格式不对' }, 400);
        const { deepMerge } = require('./lib/store');
        const patch = {};
        if (b.keepalive && typeof b.keepalive === 'object') {
          patch.keepalive = {};
          if (b.keepalive.enabled !== undefined) patch.keepalive.enabled = !!b.keepalive.enabled;
          if (b.keepalive.mode) patch.keepalive.mode = b.keepalive.mode === 'claim' ? 'claim' : 'ticket';
          if (b.keepalive.refreshSec != null) patch.keepalive.refreshSec = Math.max(60, parseInt(b.keepalive.refreshSec, 10) || 300);
        }
        if (b.points && typeof b.points === 'object') {
          patch.points = {};
          if (/^\d{2}:\d{2}$/.test(String(b.points.claim_time || ''))) patch.points.claim_time = String(b.points.claim_time);
          if (b.points.poll_minutes != null) patch.points.poll_minutes = Math.max(2, parseInt(b.points.poll_minutes, 10) || 10);
          if (typeof b.points.catchup_on_start === 'boolean') patch.points.catchup_on_start = b.points.catchup_on_start;
        }
        // auth 节仅允许改开关（账号/密码只能通过 login 设置）
        if (b.auth && typeof b.auth === 'object') {
          patch.auth = {};
          if (typeof b.auth.autoRelogin === 'boolean') patch.auth.autoRelogin = b.auth.autoRelogin;
          if (b.auth.reloginDays != null) patch.auth.reloginDays = Math.max(1, parseInt(b.auth.reloginDays, 10) || 7);
        }
        if (b.power && b.power.restart_plan && typeof b.power.restart_plan === 'object') {
          const rp = b.power.restart_plan;
          patch.power = { restart_plan: {
            enabled: !!rp.enabled,
            mode: rp.mode === 'weekly' ? 'weekly' : 'daily',
            time: /^\d{2}:\d{2}$/.test(String(rp.time)) ? String(rp.time) : '04:30',
            weekday: Number.isInteger(Number(rp.weekday)) && Number(rp.weekday) >= 0 && Number(rp.weekday) <= 6 ? Number(rp.weekday) : 0,
          } };
        }
        if (typeof b.name === 'string' && b.name.trim()) patch.name = b.name.trim();
        if (typeof b.enabled === 'boolean') patch.enabled = b.enabled;

        store.patch(id, patch);
        const rt = manager.runtime(id);
        if (rt) {
          // 让运行中的实例感知配置变化（不重建连接，只同步可变参数）
          rt.config = deepMerge(rt.config, patch);
          if (patch.keepalive && patch.keepalive.refreshSec != null) {
            rt.ka.refreshSec = Math.max(60, patch.keepalive.refreshSec);
          }
          if (patch.keepalive && patch.keepalive.enabled !== undefined) {
            if (patch.keepalive.enabled) { if (rt.auth.jwt) rt.ka.start(rt.auth.jwt); }
            else rt.ka.stop(true);
          }
          if (patch.power) rt.power.applyPlan(patch.power.restart_plan);
          if (patch.points && patch.points.claim_time != null) rt.scheduler.reschedule();
        } else if (patch.enabled) {
          await manager.reload(id);
        }
        return json(res, { ok: true, account: store.get(id) });
      }

      return json(res, { ok: false, error: 'not_found' }, 404);
    }

    json(res, { ok: false, error: 'not_found' }, 404);
  } catch (e) {
    json(res, { ok: false, error: String((e && e.message) || e) }, 500);
  }
});

// ---------- 启动 ----------
server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? '127.0.0.1（已监听全部网卡）' : HOST;
  log.info('System', `teleagent-dashboard 已就绪: http://${shown}:${PORT}（多账号）`);
  if (panelAuth.enabled) log.info('System', `面板登录保护已开启（用户 ${panelAuth.user}）`);
  else log.warn('System', '面板登录保护未开启（未设 TA_PANEL_PASSWORD）——仅建议本机 127.0.0.1 使用');
});

manager.startAll().catch((e) => log.error('Manager', `启动失败：${e.message}`));

function shutdown() {
  try { manager.stopAll(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);