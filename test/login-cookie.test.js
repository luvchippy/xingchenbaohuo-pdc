// 回归测试：operationToken 必须在回跳链路中存活
// 场景 1：回调同时下发真 token（domain 级）+ 两个同名空删除 cookie → 不能把真 token 清掉
// 场景 2：登录响应的 cookie（operToken）必须带到回跳请求里
'use strict';
const assert = require('node:assert/strict');
const path = require('path');
const os = require('os');
const fs = require('fs');

const Login = require(path.join(__dirname, '..', 'lib', 'login.js'));

function response({ status = 302, location, setCookies = [], body = '' } = {}) {
  const headers = new Headers();
  if (location) headers.set('location', location);
  for (const c of setCookies) headers.append('set-cookie', c);
  return new Response(body, { status, headers });
}

const silentLog = { info() {}, warn() {}, error() {} };
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-login-test-'));

// --- 测试 1：同名多 cookie，空值不得覆盖真 token ---
function testDuplicateOperationTokenCookies() {
  const login = new Login(tmpDir, silentLog);
  if (typeof login.mergeCookies !== 'function') throw new Error('mergeCookies 未实现（修复未生效）');
  const headers = new Headers();
  headers.append('set-cookie', 'operationToken=jwt-from-callback; Domain=.teleai.com.cn; Path=/');
  headers.append('set-cookie', 'operationToken=; Domain=agent.teleai.com.cn; Path=/');
  headers.append('set-cookie', 'operationToken=; Path=/');
  const jar = login.mergeCookies({}, headers);
  assert.equal(jar.operationToken, 'jwt-from-callback', '空删除 cookie 不应覆盖真 token');
  console.log('PASS testDuplicateOperationTokenCookies');
}

// --- 测试 2：跳转链必须携带初始 cookie ---
async function testFollowCarriesInitialCookies() {
  const login = new Login(tmpDir, silentLog);
  if (typeof login.mergeCookies !== 'function') throw new Error('mergeCookies 未实现（修复未生效）');
  const requests = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    requests.push({ url: String(url), cookie: (options && options.headers && options.headers.Cookie) || '' });
    if (requests.length === 1) return response({ status: 302, location: 'https://agent.teleai.com.cn/step-2', setCookies: ['step=two; Path=/'] });
    return response({ status: 200, setCookies: ['operationToken=jwt-from-final; Path=/'] });
  };
  try {
    const token = await login.followRedirectForToken('https://agent.teleai.com.cn/step-1', { operToken: 'website-session' });
    assert.equal(token, 'jwt-from-final');
    assert.match(requests[0].cookie, /operToken=website-session/, '初始 cookie 应带到第一跳');
    assert.match(requests[1].cookie, /step=two/, '前一跳的 cookie 应带到下一跳');
  } finally {
    global.fetch = originalFetch;
  }
  console.log('PASS testFollowCarriesInitialCookies');
}

(async () => {
  testDuplicateOperationTokenCookies();
  await testFollowCarriesInitialCookies();
  console.log('ALL PASS');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });