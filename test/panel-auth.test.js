// 面板鉴权 + 多账号 API 门禁测试（基于 ihpdc 的 panelauth + 新版 server.js）
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const assert = (c, m) => { if (!c) throw new Error('断言失败: ' + m); };
const PORT = 8602;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-auth-'));
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  version: 2, notify: { enabled: false }, accounts: [],
}));

const env = {
  ...process.env, TA_OFFLINE: '1', TA_DATA_DIR: dataDir, PORT: String(PORT), TA_HOST: '127.0.0.1',
  TA_PANEL_USER: 'admin', TA_PANEL_PASSWORD: 'panel-pass',
};
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] });

const req = (method, p, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers }, (res) => {
    let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d, headers: res.headers }));
  });
  r.on('error', reject);
  if (body) r.write(JSON.stringify(body));
  r.end();
});

(async () => {
  for (let i = 0; i < 60; i++) {
    try { const r = await req('GET', '/api/status'); if (r.status) break; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }

  // 未登录：页面 302 到 /login
  let r = await req('GET', '/', { headers: { Accept: 'text/html' } });
  assert(r.status === 302, '未登录首页应 302，实际 ' + r.status);
  assert(r.headers.location === '/login', '应跳 /login');

  // 未登录：API 401 且不弹浏览器原生框
  r = await req('GET', '/api/status');
  assert(r.status === 401, '未登录 API 应 401');
  assert(!r.headers['www-authenticate'], '不应带 WWW-Authenticate');

  // 登录页可访问
  r = await req('GET', '/login', { headers: { Accept: 'text/html' } });
  assert(r.status === 200, '登录页应 200');
  assert(/id="loginForm"/.test(r.body), '登录页应含表单');

  // 登录页依赖的 CSS 未登录也要能取（否则白屏）
  for (const css of ['/login.css']) {
    r = await req('GET', css);
    assert(r.status === 200, css + ' 未登录应可访问，实际 ' + r.status);
    assert(/css/.test(String(r.headers['content-type'])), css + ' 应返回 CSS');
  }

  // 密码错误
  r = await req('POST', '/api/panel/login', { body: { user: 'admin', password: 'bad' }, headers: { 'content-type': 'application/json' } });
  assert(r.status === 401, '错误密码应 401');

  // 密码正确 → 签发 Cookie
  r = await req('POST', '/api/panel/login', { body: { user: 'admin', password: 'panel-pass' }, headers: { 'content-type': 'application/json' } });
  assert(r.status === 200, '正确密码应 200');
  const cookie = (r.headers['set-cookie'] || [])[0] || '';
  assert(/ta_panel=/.test(cookie), '应签发 ta_panel Cookie');
  assert(/HttpOnly/.test(cookie), 'Cookie 应 HttpOnly');
  assert(/SameSite=Strict/.test(cookie), 'Cookie 应 SameSite=Strict');
  const sess = cookie.split(';')[0];

  // 带会话访问 API
  r = await req('GET', '/api/status', { headers: { Cookie: sess } });
  assert(r.status === 200, '有效会话应放行');
  assert(JSON.parse(r.body).accounts.length === 0, '空账号列表应正常返回');

  // 已登录访问登录页 → 回首页（ihpdc 行为：鉴权通过后正常读文件，含 302 逻辑在 panelauth）
  r = await req('GET', '/login', { headers: { Accept: 'text/html', Cookie: sess } });
  assert(r.status === 200 || r.status === 302, '已登录访问登录页应可用');

  // 伪造会话
  r = await req('GET', '/api/status', { headers: { Cookie: 'ta_panel=9999999999999.deadbeef' } });
  assert(r.status === 401, '伪造会话应被拒');

  // Basic 兼容
  const basic = 'Basic ' + Buffer.from('admin:panel-pass').toString('base64');
  r = await req('GET', '/api/status', { headers: { Authorization: basic } });
  assert(r.status === 200, 'Basic 认证应可用');

  // 登出
  r = await req('POST', '/api/panel/logout', { headers: { Cookie: sess } });
  assert(r.status === 200, '登出应 200');
  assert(/Max-Age=0/.test((r.headers['set-cookie'] || [])[0] || ''), '应清除 Cookie');

  console.log('PASS 面板鉴权（登录页、会话 Cookie、API 门禁、Basic 兼容、登出）');
  srv.kill('SIGTERM');
  setTimeout(() => process.exit(0), 300);
})().catch((e) => {
  console.error('FAIL:', e.message);
  try { srv.kill('SIGKILL'); } catch {}
  process.exit(1);
});