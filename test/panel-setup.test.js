// 首次设置管理员密码：仅在未初始化且本机访问时可用，一次性、落盘哈希
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const assert = (c, m) => { if (!c) throw new Error('断言失败: ' + m); };
const PORT = 8603;

const req = (method, p, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers }, (res) => {
    let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d, headers: res.headers }));
  });
  r.on('error', reject);
  if (body) r.write(JSON.stringify(body));
  r.end();
});

const waitUp = async () => {
  for (let i = 0; i < 80; i++) {
    try { const r = await req('GET', '/api/panel/setup-state'); if (r.status) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('服务未启动');
};

function startServer(dataDir) {
  const env = {
    ...process.env, TA_OFFLINE: '1', TA_DATA_DIR: dataDir, PORT: String(PORT), TA_HOST: '127.0.0.1',
    TA_PANEL_USER: '', TA_PANEL_PASSWORD: '', TA_PANEL_PASSWORD_HASH: '',
  };
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  return srv;
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-setup-'));
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ version: 2, notify: {}, accounts: [] }));
  let srv = startServer(dataDir);
  await waitUp();

  // 未初始化状态
  let r = await req('GET', '/api/panel/setup-state');
  let j = JSON.parse(r.body);
  assert(j.need_setup === true, '初始应需要设置');
  assert(j.local === true, '本机访问应被识别为 local');

  // 未初始化时登录被拒并提示
  r = await req('POST', '/api/panel/login', { body: { user: 'admin', password: 'whatever1' }, headers: { 'content-type': 'application/json' } });
  assert(r.status === 409, '未初始化时登录应 409，实际 ' + r.status);
  assert(JSON.parse(r.body).need_setup === true, '应提示 need_setup');

  // 密码太短
  r = await req('POST', '/api/panel/setup', { body: { user: 'admin', password: 'short' }, headers: { 'content-type': 'application/json' } });
  assert(r.status === 400, '短密码应 400');

  // 正常设置
  r = await req('POST', '/api/panel/setup', { body: { user: 'boss', password: 'my-strong-pass' }, headers: { 'content-type': 'application/json' } });
  assert(r.status === 200, '设置应成功，实际 ' + r.status);
  const cookie = (r.headers['set-cookie'] || [])[0] || '';
  assert(/ta_panel=/.test(cookie), '设置成功后应直接签发会话');
  assert(fs.existsSync(path.join(dataDir, 'panel.json')), 'panel.json 应落盘');

  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'panel.json'), 'utf8'));
  assert(saved.user === 'boss', '用户名应保存');
  assert(/^[0-9a-f]{64}$/.test(saved.pass_hash), '应只存 sha256 哈希');
  assert(!r.body.includes('my-strong-pass'), '响应不得包含明文密码');

  // 再次 setup 必须被拒（一次性）
  r = await req('POST', '/api/panel/setup', { body: { user: 'x', password: 'another-pass' }, headers: { 'content-type': 'application/json' } });
  assert(r.status === 409, '二次设置应 409，实际 ' + r.status);

  // 新密码可登录
  r = await req('POST', '/api/panel/login', { body: { user: 'boss', password: 'my-strong-pass' }, headers: { 'content-type': 'application/json' } });
  assert(r.status === 200, '设置后应能用新密码登录，实际 ' + r.status);

  // 带会话可访问 API
  const sess = cookie.split(';')[0];
  r = await req('GET', '/api/status', { headers: { Cookie: sess } });
  assert(r.status === 200, '会话应有效');

  // 重启后仍然生效（落盘持久化）
  srv.kill('SIGTERM');
  await new Promise((r2) => setTimeout(r2, 800));
  srv = startServer(dataDir);
  await waitUp();
  r = await req('GET', '/api/panel/setup-state');
  assert(JSON.parse(r.body).need_setup === false, '重启后不应再要求设置');
  r = await req('POST', '/api/panel/login', { body: { user: 'boss', password: 'my-strong-pass' }, headers: { 'content-type': 'application/json' } });
  assert(r.status === 200, '重启后旧密码应仍可用');

  // 通过反代转发头伪装本机 → 不允许设置（用新数据目录验证）
  srv.kill('SIGTERM');
  await new Promise((r2) => setTimeout(r2, 600));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-setup2-'));
  fs.writeFileSync(path.join(dir2, 'config.json'), JSON.stringify({ version: 2, notify: {}, accounts: [] }));
  srv = startServer(dir2);
  await waitUp();
  r = await req('GET', '/api/panel/setup-state', { headers: { 'x-forwarded-for': '1.2.3.4' } });
  assert(JSON.parse(r.body).local === false, '带转发头不应被当作本机');
  r = await req('POST', '/api/panel/setup', { body: { user: 'evil', password: 'hijack-pass' }, headers: { 'content-type': 'application/json', 'x-forwarded-for': '1.2.3.4' } });
  assert(r.status === 403, '反代来源不得完成首次设置，实际 ' + r.status);

  console.log('PASS 首次设置（一次性、本机限定、哈希落盘、重启保持、反代拦截）');
  srv.kill('SIGTERM');
  setTimeout(() => process.exit(0), 300);
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});