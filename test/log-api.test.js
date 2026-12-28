// 日志 HTTP API：按账号筛选、最新在前、清空
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const assert = (c, m) => { if (!c) throw new Error('断言失败: ' + m); };
const PORT = 8604;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-logapi-'));
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  version: 2, notify: {}, accounts: [
    { id: 'aaa1', name: '甲号', enabled: true, auth: { account: 'jia' }, keepalive: { enabled: true }, points: {}, power: {} },
    { id: 'bbb2', name: '乙号', enabled: true, auth: { account: 'yi' }, keepalive: { enabled: true }, points: {}, power: {} },
  ],
}));

const env = { ...process.env, TA_OFFLINE: '1', TA_DATA_DIR: dataDir, PORT: String(PORT), TA_HOST: '127.0.0.1', TA_PANEL_USER: 'admin', TA_PANEL_PASSWORD: 'logpass' };
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] });

const req = (method, p, headers = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers }, (res) => {
    let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d }));
  });
  r.on('error', reject);
  r.end();
});

(async () => {
  for (let i = 0; i < 80; i++) {
    try { const r = await req('GET', '/api/logs'); if (r.status) break; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  const auth = { Authorization: 'Basic ' + Buffer.from('admin:logpass').toString('base64') };

  // 未鉴权 401
  let r = await req('GET', '/api/logs');
  assert(r.status === 401, '未鉴权应 401');

  // 全部日志：最新在前
  r = await req('GET', '/api/logs', auth);
  assert(r.status === 200, '鉴权后应 200');
  const all = JSON.parse(r.body);
  assert(Array.isArray(all.data), '应返回 {ok,data}');
  assert(all.data.length >= 2, '应有多条日志，实际 ' + all.data.length);
  for (let i = 1; i < all.data.length; i++) {
    assert(all.data[i - 1].id >= all.data[i].id, '列表必须按时间倒序（最新在前）');
  }

  // 各账号都产生了带 account 的日志
  const accounts = new Set(all.data.map((x) => x.account).filter(Boolean));
  assert(accounts.has('甲号') || accounts.has('乙号'), '日志应带账号标记，实际: ' + [...accounts].join(','));

  // 按账号筛选
  r = await req('GET', '/api/logs?account=' + encodeURIComponent('甲号'), auth);
  const jia = JSON.parse(r.body).data;
  assert(jia.length > 0, '甲号应有日志');
  assert(jia.every((x) => x.account === '甲号'), '筛选结果必须只含甲号');
  const yi = JSON.parse((await req('GET', '/api/logs?account=' + encodeURIComponent('乙号'), auth)).body).data;
  assert(yi.every((x) => x.account === '乙号'), '筛选结果必须只含乙号');
  assert(jia.every((x) => !yi.some((y) => y.id === x.id)), '两账号日志不应重叠');

  // 清空
  r = await req('POST', '/api/logs/clear', auth);
  assert(r.status === 200, '清空应 200');
  const after = JSON.parse((await req('GET', '/api/logs', auth)).body).data;
  // 清空后只剩「日志已清空」这条系统日志
  assert(after.length <= 1, '清空后应几乎为空，实际 ' + after.length);
  assert(!after.some((x) => x.message.includes('保活启动')), '旧日志应被清除');

  console.log('PASS 日志 API（鉴权、倒序、按账号筛选、清空）');
  srv.kill('SIGTERM');
  setTimeout(() => process.exit(0), 300);
})().catch((e) => {
  console.error('FAIL:', e.message);
  try { srv.kill('SIGKILL'); } catch {}
  process.exit(1);
});