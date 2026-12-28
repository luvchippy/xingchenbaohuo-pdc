// 机器状态：CPU 采样必须基于足够短的间隔，且高频轮询不抖动
'use strict';
const assert = require('node:assert/strict');
const path = require('path');
const SysMon = require(path.join(__dirname, '..', 'lib', 'sysmon.js'));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const s = new SysMon();

  // 采样间隔不足时，应复用上一次的值而不是用超短间隔算抖动
  const a = s.snapshot();
  assert.ok(a.cpu_pct >= 0 && a.cpu_pct <= 100, 'CPU 必须在 0-100');
  const b = s.snapshot(); // 紧接着再取
  assert.equal(b.cpu_pct, a.cpu_pct, '间隔不足 500ms 应复用缓存值');

  // 间隔够长应重新采样，且仍是合法区间
  await wait(700);
  const c = s.snapshot();
  assert.ok(c.cpu_pct >= 0 && c.cpu_pct <= 100, '重新采样后仍在 0-100');

  // 连续 10 次高频调用不应产生越界值
  const vals = [];
  for (let i = 0; i < 10; i++) { vals.push(s.snapshot().cpu_pct); await wait(60); }
  assert.ok(vals.every((v) => v >= 0 && v <= 100), '高频采样不应越界: ' + vals.join(','));
  // 关键回归：原来构造快照与首次取样间隔极长，会把累计空闲算成占用（曾显示 91%）
  assert.ok(vals.every((v) => v < 100), '不应长期显示满值: ' + vals.join(','));

  // 内存字段齐全
  assert.ok(c.mem_total_gb > 0, '应有内存总量');
  assert.ok(c.mem_pct >= 0 && c.mem_pct <= 100, '内存百分比合法');
  assert.ok(c.hostname, '应有主机名');

  console.log('PASS CPU 采样（缓存复用、区间合法、无满值回归）');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });