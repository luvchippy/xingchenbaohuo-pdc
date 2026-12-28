// 日志：按账号归属、筛选、最新在前、清空
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Log = require(path.join(__dirname, '..', 'lib', 'log.js'));
const { runAsAccount, currentAccount } = require(path.join(__dirname, '..', 'lib', 'log.js'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-log-'));
const log = new Log(dir);

// 1) 账号上下文自动打标
runAsAccount('账号甲', () => log.info('KeepAlive', '甲的消息'));
runAsAccount('账号乙', () => log.info('KeepAlive', '乙的消息'));
log.info('System', '全局消息（无账号）');

let all = log.tailByAccount(100, '');
assert.equal(all.length, 3, '全部应有 3 条');
assert.equal(all[0].message, '全局消息（无账号）', '最新在最前');
assert.equal(all[2].message, '甲的消息', '最旧在最后');
console.log('PASS 最新在前 + 无账号日志');

// 2) 按账号筛选
const jia = log.tailByAccount(100, '账号甲');
assert.equal(jia.length, 1, '甲应只有 1 条');
assert.equal(jia[0].message, '甲的消息');
assert.equal(jia[0].account, '账号甲', '应带 account 字段');

const yi = log.tailByAccount(100, '账号乙');
assert.equal(yi.length, 1);
assert.equal(yi[0].account, '账号乙');
console.log('PASS 按账号筛选');

// 3) 筛选结果同样最新在前
runAsAccount('账号甲', () => log.warn('KeepAlive', '甲的第二条'));
const jia2 = log.tailByAccount(100, '账号甲');
assert.equal(jia2.length, 2);
assert.equal(jia2[0].message, '甲的第二条', '筛选结果也最新在前');
assert.equal(jia2[1].message, '甲的消息');
console.log('PASS 筛选后仍最新在前');

// 4) 账号上下文不会串：嵌套/异步里也能正确归属
(async () => {
  await runAsAccount('账号丙', async () => {
    await new Promise((r) => setTimeout(r, 10));
    log.info('Points', '丙的异步日志');
  });
  assert.equal(currentAccount(), undefined, '异步结束后上下文应已退出');
  const bing = log.tailByAccount(100, '账号丙');
  assert.equal(bing.length, 1, '异步回调中的日志应归属账号丙');
  assert.equal(bing[0].account, '账号丙');
  console.log('PASS 异步上下文归属');

  // 5) 清空：内存与当天文件都清掉
  assert.ok(log.tailByAccount(100, '').length > 0);
  const r = log.clear();
  assert.equal(r.ok, true, '清空应成功');
  assert.equal(log.tailByAccount(100, '').length, 0, '内存应清空');
  const today = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const day = `${today.getFullYear()}-${p2(today.getMonth() + 1)}-${p2(today.getDate())}`;
  const f = path.join(dir, 'logs', `dashboard-${day}.jsonl`);
  assert.ok(fs.existsSync(f), '当天日志文件应仍存在（被截断而非删除）');
  assert.equal(fs.readFileSync(f, 'utf8'), '', '当天文件应被清空');

  // 清空后仍能继续写
  log.info('System', '清空后的新日志');
  const after = log.tailByAccount(100, '');
  assert.equal(after.length, 1);
  assert.equal(after[0].message, '清空后的新日志');
  console.log('PASS 清空日志（含文件截断与继续写入）');

  console.log('ALL PASS');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });