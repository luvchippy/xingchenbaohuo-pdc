// 多账号改造测试：配置迁移、账号注册表、账号运行时装配、HTTP 鉴权
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Store } = require(path.join(__dirname, '..', 'lib', 'store.js'));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ta-store-'));

// 1) 原版单账号平铺结构 → accounts[0]，凭据原样保留
function testV1Migration() {
  const dir = tmp();
  const legacy = {
    port: 8590,
    token_file: '/app/data/jwt.txt',
    auth: { account: 'lizez', passwordEnc: 'v1:abc:def:ghi', autoRelogin: true, reloginDays: 7 },
    keepalive: { enabled: true, mode: 'ticket', refreshSec: 300 },
    points: { claim_time: '08:05', catchup_on_start: true, poll_minutes: 10 },
    power: { restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } },
    notify: { enabled: true, wecomWebhook: 'https://example.com/hook', cooldownMin: 30 },
    api_base: 'https://agent.teleai.com.cn/superCowork/sapi',
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(legacy));

  const store = new Store(dir);
  assert.equal(store.migrated, true, '应检测到旧结构并迁移');
  assert.equal(store.list().length, 1, '迁移后应有 1 个账号');

  const acc = store.list()[0];
  assert.equal(acc.name, 'lizez', '账号名取自 auth.account');
  assert.equal(acc.auth.account, 'lizez');
  assert.equal(acc.auth.passwordEnc, 'v1:abc:def:ghi', '密码密文必须原样保留');
  assert.equal(acc.keepalive.refreshSec, 300);
  assert.equal(acc.api_base, 'https://agent.teleai.com.cn/superCowork/sapi');
  assert.ok(acc.id, '应分配 id');
  assert.equal(store.notify().wecomWebhook, 'https://example.com/hook', '通知配置提到全局');

  // 回写后再读一遍，结构应为 v2 且不再重复迁移
  const again = new Store(dir);
  assert.equal(again.migrated, false, '不应重复迁移');
  assert.equal(again.list().length, 1);
  assert.equal(again.list()[0].auth.passwordEnc, 'v1:abc:def:ghi');
  console.log('PASS testV1Migration');
}

// 2) 增删改与 per-account 目录
function testAccountCrud() {
  const dir = tmp();
  const store = new Store(dir);

  const a = store.add({ name: '账号A', auth: { account: 'a1', passwordEnc: 'x' } });
  const b = store.add({ name: '账号B', auth: { account: 'b1', passwordEnc: 'y' } });
  assert.equal(store.list().length, 2);
  assert.notEqual(a.id, b.id, 'id 必须唯一');

  const cfgA = store.configFor(a.id);
  assert.equal(cfgA._accountId, a.id);
  assert.equal(cfgA.name, '账号A');
  assert.ok(cfgA._file.startsWith(path.join(dir, 'accounts', a.id)), '每账号独立目录');
  assert.ok(fs.existsSync(path.dirname(cfgA._file)), '目录应被创建');
  // per-account jwt 路径互不冲突
  assert.notEqual(store.jwtPathFor(a.id), store.jwtPathFor(b.id));

  store.patch(a.id, { keepalive: { refreshSec: 120 } });
  assert.equal(store.get(a.id).keepalive.refreshSec, 120);
  assert.equal(store.get(a.id).keepalive.mode, 'ticket', '深合并应保留其它默认值');
  assert.equal(store.get(a.id).name, '账号A', '未指定字段不应被改动');

  assert.equal(store.remove(a.id), true);
  assert.equal(store.list().length, 1);
  assert.equal(store.get(a.id), null);
  console.log('PASS testAccountCrud');
}

// 3) 每个账号拿到的是独立 config 对象，改 A 不影响 B
function testConfigIsolation() {
  const dir = tmp();
  const store = new Store(dir);
  const a = store.add({ name: 'A', auth: { account: 'a' } });
  const b = store.add({ name: 'B', auth: { account: 'b' } });

  const ca = store.configFor(a.id);
  const cb = store.configFor(b.id);
  ca.keepalive.refreshSec = 999;
  assert.equal(cb.keepalive.refreshSec, 300, '账号配置必须互相隔离');
  assert.equal(store.get(b.id).keepalive.refreshSec, 300);
  console.log('PASS testConfigIsolation');
}

testV1Migration();
testAccountCrud();
testConfigIsolation();
console.log('ALL PASS');