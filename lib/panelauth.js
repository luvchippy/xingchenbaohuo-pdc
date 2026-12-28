'use strict';
// 面板登录：会话 Cookie + Basic 双通道
//   - 页面/浏览器：登录页 POST /api/panel/login → 签名 Cookie（HttpOnly, SameSite=Strict, 7 天）
//   - API/脚本：Authorization: Basic（照旧支持）
// 密码来源（优先级从高到低）：
//   1) env TA_PANEL_USER（默认 admin）+ TA_PANEL_PASSWORD
//   2) env TA_PANEL_PASSWORD_HASH —— sha256("user:password") 的 64 位 hex
//   3) data/panel.json（首次访问时在页面上设置，落盘 0600）
// 三者都未配置 = 首次运行，开放「首次设置」流程：只有本机（回环地址）可完成初始化，
// 设置成功后立即写盘、立即生效，之后的访问都走登录校验。
// Cookie 密钥由 pass_hash 派生：密码不变则重启后会话仍有效，改密码则全部失效。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COOKIE_NAME = 'ta_panel';
const COOKIE_TTL_MS = 7 * 24 * 3600 * 1000; // 7 天
// 暴力破解节流：10 分钟内连续失败 N 次后锁定该窗口剩余时间
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 8;
const MIN_PASSWORD_LEN = 8;

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function hmacHex(key, msg) { return crypto.createHmac('sha256', key).update(msg).digest('hex'); }
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

class PanelAuth {
  /**
   * @param {object} config 全局配置（可含 panel.pass_hash）
   * @param {object} log
   * @param {string} dataDir 面板密码落盘目录（data/panel.json）
   */
  constructor(config, log, dataDir) {
    this.log = log;
    this.dataDir = dataDir || null;
    this.panelFile = dataDir ? path.join(dataDir, 'panel.json') : null;
    this.user = String(process.env.TA_PANEL_USER || 'admin').trim() || 'admin';
    this.showHint = process.env.TA_PANEL_HINT === '1';
    this._fails = [];
    this._loadHash(config);
  }

  _loadHash(config) {
    let hash = String(process.env.TA_PANEL_PASSWORD_HASH || '').trim().toLowerCase();
    const pass = String(process.env.TA_PANEL_PASSWORD || '');
    if (!hash && pass) hash = sha256(this.user + ':' + pass);
    if (!hash && config && config.panel && config.panel.pass_hash) {
      hash = String(config.panel.pass_hash).trim().toLowerCase();
    }
    // 页面首次设置时写入的密码
    if (!hash && this.panelFile && fs.existsSync(this.panelFile)) {
      try {
        const j = JSON.parse(fs.readFileSync(this.panelFile, 'utf8'));
        if (j && typeof j.pass_hash === 'string') {
          if (j.user) this.user = String(j.user);
          hash = String(j.pass_hash).trim().toLowerCase();
        }
      } catch (e) {
        this.log.warn('PanelAuth', `panel.json 读取失败：${e.message}`);
      }
    }
    this.enabled = /^[0-9a-f]{64}$/.test(hash);
    this.hash = this.enabled ? hash : '';
    this._refreshCookieKey();
  }

  // 密码变化后重新派生 Cookie 密钥，使旧会话立即失效
  _refreshCookieKey() {
    this._cookieKey = crypto.createHash('sha256').update('ta-panel-cookie-v1:' + (this.hash || 'none')).digest();
  }

  // 是否处于「首次运行、等待设置密码」状态
  needsSetup() { return !this.enabled; }

  /**
   * 首次设置管理员密码。仅允许在未初始化时调用一次。
   * @returns {{ok:boolean, error?:string}}
   */
  setup(user, password) {
    if (this.enabled) return { ok: false, error: '面板密码已设置过，不能再初始化' };
    const u = String(user || '').trim() || 'admin';
    const p = String(password || '');
    if (!/^[A-Za-z0-9_.@-]{1,32}$/.test(u)) return { ok: false, error: '用户名只能用字母、数字和 _.@-' };
    if (p.length < MIN_PASSWORD_LEN) return { ok: false, error: `密码至少 ${MIN_PASSWORD_LEN} 位` };
    if (p.length > 128) return { ok: false, error: '密码太长' };
    if (!this.panelFile) return { ok: false, error: '数据目录不可写，无法保存密码' };
    const hash = sha256(u + ':' + p);
    try {
      fs.writeFileSync(this.panelFile, JSON.stringify({ user: u, pass_hash: hash, created_at: new Date().toISOString() }, null, 2), { mode: 0o600 });
    } catch (e) {
      return { ok: false, error: `保存失败：${e.message}` };
    }
    this.user = u;
    this.hash = hash;
    this.enabled = true;
    this._refreshCookieKey();
    this.log.info('PanelAuth', `面板管理员已初始化（用户 ${u}）`);
    return { ok: true };
  }

  // ---------- 凭证校验（登录表单用，带节流） ----------
  verifyLogin(user, password) {
    if (!this.enabled) return { ok: true };
    const now = Date.now();
    this._fails = this._fails.filter((t) => now - t < FAIL_WINDOW_MS);
    if (this._fails.length >= FAIL_LIMIT) {
      const wait = Math.ceil((FAIL_WINDOW_MS - (now - this._fails[0])) / 60000);
      return { ok: false, error: `尝试次数过多，约 ${Math.max(wait, 1)} 分钟后再试` };
    }
    const pair = String(user || '') + ':' + String(password || '');
    let ok = false;
    if (pair.length <= 256) {
      ok = safeEq(sha256(pair), this.hash);
    }
    if (ok) { this._fails = []; return { ok: true }; }
    this._fails.push(now);
    return { ok: false, error: '用户名或密码不对' };
  }

  // ---------- Cookie ----------
  issueCookie(req) {
    return this._cookie(req, Date.now() + COOKIE_TTL_MS, Math.floor(COOKIE_TTL_MS / 1000));
  }
  clearCookie(req) {
    return this._cookie(req, 0, 0);
  }
  _cookie(req, exp, maxAge) {
    const parts = [
      `${COOKIE_NAME}=${exp}.${hmacHex(this._cookieKey, String(exp))}`,
      'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`,
    ];
    // 经 HTTPS（直连 https 或 CF Tunnel 的 x-forwarded-proto）时加 Secure
    const fwd = String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase();
    if (fwd === 'https' || (req.socket && req.socket.encrypted)) parts.push('Secure');
    return parts.join('; ');
  }
  _verifyCookie(req) {
    const raw = String(req.headers.cookie || '');
    const m = new RegExp(COOKIE_NAME + '=([0-9]+)\\.([0-9a-f]{64})').exec(raw);
    if (!m) return false;
    const exp = m[1];
    if (Date.now() > Number(exp)) return false;
    return safeEq(m[2], hmacHex(this._cookieKey, exp));
  }

  // ---------- 请求门禁 ----------
  // 未启用放行；Basic 或 Cookie 任一通过放行。
  // 页面请求未认证 → 302 登录页；API 请求未认证 → 401（不带 WWW-Authenticate，避免浏览器弹原生框）
  check(req, res) {
    if (!this.enabled) return true;
    if (this._verify(req) || this._verifyCookie(req)) return true;
    const accept = String(req.headers.accept || '');
    const wantsHtml = /text\/html/.test(accept) || /application\/xhtml/.test(accept);
    const isPage = (req.method === 'GET' || req.method === 'HEAD') && !/api\//.test(req.url) && wantsHtml;
    if (isPage) {
      res.writeHead(302, {
        'cache-control': 'no-store',
        location: '/login' + (this.showHint ? `?hint=1&user=${encodeURIComponent(this.user)}` : ''),
      });
      res.end();
    } else {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    return false;
  }

  _verify(req) {
    const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(String(req.headers.authorization || ''));
    if (!m) return false;
    let pair = '';
    try { pair = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return false; }
    if (!pair || pair.length > 256) return false;
    return safeEq(sha256(pair), this.hash);
  }
}

module.exports = PanelAuth;
