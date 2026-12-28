// 离线端到端：用真实多账号配置跑一遍 server.js（不连平台）
// 用法：TA_OFFLINE=1 TA_PORT=8601 node test/e2e-offline.js
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 8601;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-e2e-'));
// 造一份「两个账号」的 v2 配置
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  version: 2,
  notify: { enabled: false, wecomWebhook: '', cooldownMin: 30 },
  accounts: [
    { id: 'aaa1', name: '账号甲', enabled: true, auth: { account: 'jia', passwordEnc: 'v1:a:b:c', autoRelogin: true, reloginDays: 7 },
      keepalive: { enabled: true, mode: 'ticket', refreshSec: 300 }, points: { claim_time: '08:05', catchup_on_start: false, poll_minutes: 10 },
      power: { restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } }, api_base: 'https://agent.teleai.com.cn/superCowork/sapi' },
    { id: 'bbb2', name: '账号乙', enabled: true, auth: { account: 'yi', passwordEnc: 'v1:d:e:f', autoRelogin: true, reloginDays: 7 },
      keepalive: { enabled: true, mode: 'ticket', refreshSec: 300 }, points: { claim_time: '09:10', catchup_on_start: false, poll_minutes: 10 },
      power: { restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } }, api_base: 'https://agent.teleai.com.cn/superCowork/sapi' },
  ],
}, null, 2));

const env = {
  ...process.env,
  TA_OFFLINE: '1',
  TA_DATA_DIR: dataDir,
  PORT: String(PORT),
  TA_HOST: '127.0.0.1',
  TA_PANEL_USER: 'admin',
  TA_PANEL_PASSWORD: 'testpass',
};

const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
srv.stdout.on('data', (d) => { out += d; });
srv.stderr.on('data', (d) => { out += d; });

const req = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers }, (res) => {
    let d = '';
    res.on('data', (c) => { d += c; });
    res.on('end', () => resolve({ status: res.statusCode, body: d, headers: res.headers }));
  });
  r.on('error', reject);
  if (body) r.write(JSON.stringify(body));
  r.end();
});

const assert = (cond, msg) => { if (!cond) throw new Error('断言失败: ' + msg); };

(async () => {
  // 等服务起来
  for (let i = 0; i < 60; i++) {
    try { const r = await req('GET', '/api/status'); if (r.status === 401 || r.status === 200) break; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  const auth = 'Basic ' + Buffer.from('admin:testpass').toString('base64');

  // 1) 未鉴权 → 401
  let r = await req('GET', '/api/status');
  assert(r.status === 401, '未鉴权应 401');

  // 2) 两个账号都在列表里，且互相独立
  r = await req('GET', '/api/status', null, { Authorization: auth });
  assert(r.status === 200, '鉴权后应 200');
  const st = JSON.parse(r.body);
  assert(st.accounts.length === 2, '应有两个账号');
  const names = st.accounts.map((a) => a.name).sort().join(',');
  assert(names === '账号乙,账号甲', '账号名应正确，实际: ' + names);
  const jia = st.accounts.find((a) => a.name === '账号甲');
  const yi = st.accounts.find((a) => a.name === '账号乙');
  assert(jia.id === 'aaa1' && yi.id === 'bbb2', 'id 应对应');

  // 3) 每个账号有独立的目录与 jwt 路径
  const jiaDir = path.join(dataDir, 'accounts', 'aaa1');
  assert(fs.existsSync(jiaDir), '账号甲应有独立目录');

  // 4) 改账号甲的保活间隔，不影响账号乙
  r = await req('POST', '/api/accounts/aaa1/config', { keepalive: { refreshSec: 600 } }, { Authorization: auth, 'content-type': 'application/json' });
  assert(JSON.parse(r.body).ok === true, '配置保存应成功');
  r = await req('GET', '/api/status', null, { Authorization: auth });
  const st2 = JSON.parse(r.body);
  const jia2 = st2.accounts.find((a) => a.name === '账号甲');
  const yi2 = st2.accounts.find((a) => a.name === '账号乙');
  assert(jia2.keepalive.refresh_sec === 600, '甲应为 600，实际 ' + jia2.keepalive.refresh_sec);
  assert(yi2.keepalive.refresh_sec === 300, '乙不应被改动，实际 ' + yi2.keepalive.refresh_sec);

  // 5) 新增账号
  r = await req('POST', '/api/accounts', { name: '账号丙', account: 'bing' }, { Authorization: auth, 'content-type': 'application/json' });
  const addRes = JSON.parse(r.body);
  assert(addRes.ok === true && addRes.id, '新增应成功并返回 id');
  r = await req('GET', '/api/status', null, { Authorization: auth });
  assert(JSON.parse(r.body).accounts.length === 3, '应变成 3 个账号');

  // 6) 删除账号
  r = await req('DELETE', '/api/accounts/' + addRes.id, null, { Authorization: auth });
  assert(JSON.parse(r.body).ok === true, '删除应成功');
  r = await req('GET', '/api/status', null, { Authorization: auth });
  assert(JSON.parse(r.body).accounts.length === 2, '删除后应回到 2 个');

  // 7) 不存在的账号 → 404
  r = await req('POST', '/api/accounts/nope/login', { password: 'x' }, { Authorization: auth, 'content-type': 'application/json' });
  assert(r.status === 404, '不存在账号应 404');

  // 8) 停用账号：status 仍可见，enabled=false
  await req('POST', '/api/accounts/bbb2/config', { enabled: false }, { Authorization: auth, 'content-type': 'application/json' });
  r = await req('GET', '/api/status', null, { Authorization: auth });
  const st3 = JSON.parse(r.body);
  const yi3 = st3.accounts.find((a) => a.name === '账号乙');
  assert(yi3.enabled === false, '乙应显示为停用');
  assert(st3.accounts.length === 2, '停用不应删除账号');

  console.log('PASS 离线端到端（多账号注册、独立配置、增删、停用、鉴权）');
  srv.kill('SIGTERM');
  setTimeout(() => process.exit(0), 300);
})().catch((e) => {
  console.error('FAIL:', e.message);
  console.error('--- server output ---\n' + out.slice(-3000));
  try { srv.kill('SIGKILL'); } catch {}
  process.exit(1);
});