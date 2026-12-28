// 回归：页面登录/新建账号设置的密码必须回写进 Store，面板才能正确显示「密码登录/自动续期」
// Bug 现象：新建账号输入了密码，状态却显示「JWT 文件」「未配置自动续期」。
// 根因：Auth.saveConfig 只写 data/accounts/<id>/account.json，Store 却只读 config.json。
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Store } = require(path.join(__dirname, '..', 'lib', 'store.js'));
const Auth = require(path.join(__dirname, '..', 'lib', 'auth.js'));

const silentLog = { info() {}, warn() {}, error() {} };

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-pw-'));
  return { dir, store: new Store(dir) };
}

// 模拟「页面登录成功」：Auth 写入密码密文后，Store 必须能立刻感知
function testPasswordPersistsToStore() {
  const { dir, store } = makeStore();
  const acc = store.add({ name: '小号', auth: { account: 'xiaohao', passwordEnc: '' } });

  const config = store.configFor(acc.id);
  const auth = new Auth(config, silentLog, {
    jwtPath: () => path.join(store.accountDir(acc.id), 'jwt.txt'),
    encryptPassword: (p) => 'v1:fake:' + Buffer.from(p).toString('base64'),
    decryptPassword: (b) => Buffer.from(String(b).split(':')[1], 'base64').toString(),
    loginByPassword: async () => ({ operationToken: 'aaa.bbb.ccc' }),
  });

  // 直接调用 saveConfig 之外的路径：模拟 loginAndStore 的写入行为
  config.auth = { account: 'xiaohao', passwordEnc: 'v1:fake:eA==', autoRelogin: true, reloginDays: 7 };
  config.token_file = store.jwtPathFor(acc.id);
  auth.saveConfig();

  // 1) Store 内存里必须已经有密码密文
  const inStore = store.get(acc.id);
  assert.equal(inStore.auth.passwordEnc, 'v1:fake:eA==', 'Store 内存应立即反映密码密文');

  // 2) config.json 落盘里也要有
  const diskCfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  const diskAcc = diskCfg.accounts.find((a) => a.id === acc.id);
  assert.equal(diskAcc.auth.passwordEnc, 'v1:fake:eA==', 'config.json 里应保存密码密文');

  // 3) 重建 Store（模拟重启）后仍然存在
  const store2 = new Store(dir);
  const after = store2.get(acc.id);
  assert.equal(after.auth.passwordEnc, 'v1:fake:eA==', '重启后密码密文不能丢');

  // 4) 新 `configFor` 读到的也是带密码的
  const cfg2 = store2.configFor(acc.id);
  assert.equal(cfg2.auth.passwordEnc, 'v1:fake:eA==', 'configFor 应带回密码密文');

  // 5) 账号文件不该塞入全局 notify
  const perAcc = JSON.parse(fs.readFileSync(path.join(store.accountDir(acc.id), 'account.json'), 'utf8'));
  assert.equal(perAcc.notify, undefined, '账号文件不应包含全局 notify');
  assert.equal(perAcc.id, acc.id, '账号文件应带 id');

  console.log('PASS 密码密文回写 Store / 落盘 / 重启保持');
}

// 模拟清除登录：密码密文也要同步清掉
function testClearLoginSyncsBack() {
  const { dir, store } = makeStore();
  const acc = store.add({ name: '清A', auth: { account: 'aaa', passwordEnc: 'v1:old:x' } });
  const config = store.configFor(acc.id);
  const auth = new Auth(config, silentLog, {
    jwtPath: () => store.jwtPathFor(acc.id),
    encryptPassword: (p) => p,
    decryptPassword: (b) => b,
    loginByPassword: async () => ({ operationToken: 'x.y.z' }),
  });

  config.auth = { account: '', passwordEnc: '', autoRelogin: true, reloginDays: 7 };
  config.token_file = '';
  auth.saveConfig();

  assert.equal(store.get(acc.id).auth.passwordEnc, '', 'Store 应同步清除');
  assert.equal(store.get(acc.id).token_file, '', 'token_file 也应同步');
  const store2 = new Store(dir);
  assert.equal(store2.get(acc.id).auth.passwordEnc, '', '重启后仍为空');
  console.log('PASS 清除登录同步回 Store');
}

// account.json 优先于 config.json（历史遗留：密码只写进了账号文件）
function testAccountFileIsAuthoritative() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-pw2-'));
  const store = new Store(dir);
  // 手工造一个：config.json 里没密码，account.json 里有
  store.data.accounts.push({ id: 'zz1', name: '遗留', auth: { account: 'legacy', passwordEnc: '' }, keepalive: {}, points: {}, power: {} });
  store.save();
  fs.mkdirSync(path.join(dir, 'accounts', 'zz1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'accounts', 'zz1', 'account.json'), JSON.stringify({
    id: 'zz1', name: '遗留', auth: { account: 'legacy', passwordEnc: 'v1:from:file', autoRelogin: true, reloginDays: 20 },
  }));

  const store2 = new Store(dir);
  const acc = store2.get('zz1');
  assert.equal(acc.auth.passwordEnc, 'v1:from:file', 'account.json 里的密码应回填到 Store（修复历史数据）');
  assert.equal(acc.auth.reloginDays, 20, '其它字段也应回填');
  console.log('PASS account.json 作为权威来源回填');
}

testPasswordPersistsToStore();
testClearLoginSyncsBack();
testAccountFileIsAuthoritative();
console.log('ALL PASS');