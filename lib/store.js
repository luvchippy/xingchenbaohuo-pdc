// 多账号注册表：负责 config.json 的读取/迁移/落盘，以及每个账号的配置实例
// 与原版（ihpdc/xingchenbaohuo-pdc）的差别：原版 data/config.json 平铺单个账号，
// 这里改为 accounts[] 数组；首次启动时把旧结构包成 accounts[0] 并回写。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ACCOUNT_DEFAULTS = {
  id: '',                 // 账号唯一 id（目录名 / API 路径使用）
  name: '',               // 面板显示名
  enabled: true,
  // 鉴权（reloginDays 与已有账号保持一致：提前 20 天续期，登录态更耐用）
  auth: { account: '', passwordEnc: '', autoRelogin: true, reloginDays: 20 },
  token_file: '',
  // 保活
  keepalive: { enabled: true, mode: 'ticket', refreshSec: 300 },
  // 积分
  points: { claim_time: '08:05', catchup_on_start: true, poll_minutes: 10 },
  // 电源计划
  power: { restart_plan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 } },
  // 平台
  api_base: 'https://agent.teleai.com.cn/superCowork/sapi',
};

const GLOBAL_DEFAULTS = {
  port: 8590,
  notify: { enabled: false, wecomWebhook: '', cooldownMin: 30 },
};

function newId() {
  return crypto.randomBytes(4).toString('hex');
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// 深合并并深拷贝：b 中的对象/数组一律克隆，绝不把 b 的引用塞进结果。
// （原版平铺配置时无影响；多账号下账号间共享引用会导致改一个串到另一个。）
function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (isPlainObject(v)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = clone(v[k]);
    return out;
  }
  return v;
}

function deepMerge(a, b) {
  const out = clone(a);
  if (!isPlainObject(b)) return out;
  for (const k of Object.keys(b)) {
    if (isPlainObject(out[k]) && isPlainObject(b[k])) {
      out[k] = deepMerge(out[k], b[k]);
    } else if (b[k] !== undefined) {
      out[k] = clone(b[k]);
    }
  }
  return out;
}

class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'config.json');
    this.migrated = false;
    this.data = { version: 2, notify: { ...GLOBAL_DEFAULTS.notify }, accounts: [] };
    fs.mkdirSync(dataDir, { recursive: true });
    this.load();
  }

  load() {
    let raw = null;
    try {
      if (fs.existsSync(this.file)) raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      this.loadError = e.message;
    }
    if (!raw || typeof raw !== 'object') return;

    if (Array.isArray(raw.accounts)) {
      this.data = {
        version: 2,
        notify: deepMerge(GLOBAL_DEFAULTS.notify, raw.notify || {}),
        accounts: raw.accounts.map((a) => this.normalize(a)),
      };
    } else if (raw.auth || raw.token_file || raw.keepalive) {
      // v1（原版单账号平铺结构）→ v2：整体包成 accounts[0]，凭据原样保留
      const acc = this.normalize(raw);
      this.data = {
        version: 2,
        notify: deepMerge(GLOBAL_DEFAULTS.notify, raw.notify || {}),
        accounts: [acc],
      };
      this.migrated = true;
      this.save();
    }
  }

  normalize(src = {}) {
    const a = deepMerge(ACCOUNT_DEFAULTS, src);
    // 原版把 api_base / port 等放在顶层；多账号后 api_base 归账号级
    if (src.api_base) a.api_base = src.api_base;
    if (!a.id) a.id = newId();
    if (!a.name) a.name = a.auth && a.auth.account ? a.auth.account : `账号${a.id.slice(0, 4)}`;
    // token_file 指向 data/accounts/<id>/jwt.txt
    if (!a.token_file) a.token_file = this.jwtPathFor(a.id);
    // 每个账号的权威配置存在 data/accounts/<id>/account.json（Auth.saveConfig 写这里）。
    // 启动/热重载时以它为准回填，否则页面登录设置的密码密文会丢失（表现为「未保存密码/不自动续期」）。
    const perAcc = this.readAccountFile(a.id);
    if (perAcc) {
      a.auth = deepMerge(a.auth, perAcc.auth || {});
      a.token_file = perAcc.token_file || a.token_file;
      // 运行期可变参数也以账号文件为准
      for (const k of ['keepalive', 'points', 'power', 'name', 'enabled']) {
        if (perAcc[k] !== undefined) a[k] = deepMerge(a[k], perAcc[k]);
      }
    }
    delete a.port;
    delete a._file;
    delete a.system;
    return a;
  }

  // 读取该账号的 account.json（不存在则 null）
  readAccountFile(id) {
    const f = path.join(this.accountDir(id), 'account.json');
    try {
      if (!fs.existsSync(f)) return null;
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      return null;
    }
  }

  // 把账号配置写回 data/config.json 与 data/accounts/<id>/account.json 两份，
  // 保证 Auth.saveConfig 与 Store 看到的是同一份数据
  saveAccount(id) {
    const acc = this.get(id);
    if (!acc) return;
    const dir = this.accountDir(id);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'account.json'), JSON.stringify(acc, null, 2), { mode: 0o600 });
    } catch (e) {
      console.error('账号配置落盘失败:', e.message);
    }
    this.save();
  }

  jwtPathFor(id) {
    return path.join(this.dataDir, 'accounts', id, 'jwt.txt');
  }

  accountDir(id) {
    return path.join(this.dataDir, 'accounts', id);
  }

  // 每个账号一个独立 config 对象（模块直接读 config.xxx，与原版接口保持一致）
  // 关键：必须深拷贝——直接返回 store 内部对象会让账号之间共享引用，
  // 改 A 的配置会串到 B（多账号下最危险的串号问题）。
  configFor(id) {
    const acc = this.get(id);
    if (!acc) return null;
    const dir = this.accountDir(id);
    fs.mkdirSync(dir, { recursive: true });
    return {
      ...deepMerge({}, acc),
      notify: deepMerge({}, this.data.notify),
      _file: path.join(dir, 'account.json'),
      _accountId: id,
      // Auth.saveConfig 在登录/续期/清除登录后会写 account.json。
      // 这里同时把变化回写进 Store（config.json + account.json），
      // 否则新设置的密码密文只留在文件里，面板状态仍显示「未保存密码」。
      _onSaved: (next) => {
        try {
          const cur = this.get(id);
          if (!cur) return;
          // auth / token_file 必须整体替换而非深合并：
          // 清除登录时字段变成空串，深合并会跳过空值导致旧密码残留。
          if (next && next.auth !== undefined) cur.auth = deepMerge({}, next.auth);
          if (next && next.token_file !== undefined) cur.token_file = next.token_file;
          for (const k of ['keepalive', 'points', 'power']) {
            if (next && next[k] !== undefined) cur[k] = deepMerge(cur[k], next[k]);
          }
          this.save();
        } catch (e) {
          console.error('账号配置回写失败:', e.message);
        }
      },
    };
  }

  list() {
    return this.data.accounts;
  }

  get(id) {
    return this.data.accounts.find((a) => a.id === id) || null;
  }

  add(fields = {}) {
    const acc = this.normalize({ ...fields, id: newId() });
    this.data.accounts.push(acc);
    this.save();
    return acc;
  }

  remove(id) {
    const i = this.data.accounts.findIndex((a) => a.id === id);
    if (i < 0) return false;
    this.data.accounts.splice(i, 1);
    this.save();
    return true;
  }

  patch(id, patch = {}) {
    const acc = this.get(id);
    if (!acc) return null;
    for (const k of Object.keys(patch)) {
      if (patch[k] && typeof patch[k] === 'object' && !Array.isArray(patch[k]) && acc[k] && typeof acc[k] === 'object' && !Array.isArray(acc[k])) {
        acc[k] = deepMerge(acc[k], patch[k]);
      } else if (patch[k] !== undefined) {
        acc[k] = patch[k];
      }
    }
    this.save();
    return acc;
  }

  notify(patch) {
    if (patch) {
      this.data.notify = deepMerge(this.data.notify, patch);
      this.save();
    }
    return this.data.notify;
  }

  save() {
    try {
      const out = { version: 2, notify: this.data.notify, accounts: this.data.accounts };
      fs.writeFileSync(this.file, JSON.stringify(out, null, 2));
    } catch (e) {
      console.error('配置落盘失败:', e.message);
    }
  }
}

module.exports = { Store, ACCOUNT_DEFAULTS, GLOBAL_DEFAULTS, deepMerge };