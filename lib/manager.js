// 多账号调度器：为每个启用的账号起一套运行时，负责增删改后的热启停。
'use strict';

const { AccountRuntime } = require('./account');

class Manager {
  constructor({ store, log, notifier }) {
    this.store = store;
    this.log = log;
    this.notifier = notifier;
    this.runtimes = new Map(); // id -> AccountRuntime
  }

  async startAll() {
    for (const acc of this.store.list()) {
      if (acc.enabled === false) continue;
      await this._startAccount(acc.id);
    }
    this.log.info('Manager', `多账号保活已启动，共 ${this.runtimes.size} 个账号在线保活`);
  }

  async _startAccount(id) {
    const acc = this.store.get(id);
    if (!acc) return null;
    if (this.runtimes.has(id)) return this.runtimes.get(id);
    const config = this.store.configFor(id);
    const rt = new AccountRuntime({ config, log: this.log, notifier: this.notifier });
    this.runtimes.set(id, rt);
    await rt.start();
    return rt;
  }

  _stopAccount(id) {
    const rt = this.runtimes.get(id);
    if (!rt) return;
    rt.stop();
    this.runtimes.delete(id);
  }

  runtime(id) { return this.runtimes.get(id) || null; }

  async reload(id) {
    this._stopAccount(id);
    if (this.store.get(id)) await this._startAccount(id);
  }

  async add(fields) {
    const acc = this.store.add(fields);
    if (acc.enabled !== false) await this._startAccount(acc.id);
    return acc;
  }

  async remove(id) {
    this._stopAccount(id);
    return this.store.remove(id);
  }

  async stopAll() {
    for (const id of [...this.runtimes.keys()]) this._stopAccount(id);
  }

  statusAll() {
    return this.store.list().map((acc) => {
      const rt = this.runtimes.get(acc.id);
      if (rt) return rt.status();
      // 未启动（停用）的账号也要能看到基本配置
      return {
        id: acc.id,
        name: acc.name,
        enabled: acc.enabled !== false,
        auth: {
          ok: false,
          expires_at: null,
          expires_text: '未加载',
          days_left: null,
          has_password: !!(acc.auth && acc.auth.passwordEnc),
          account_masked: maskAccount(acc.auth && acc.auth.account),
          error: '账号已停用',
        },
        keepalive: { enabled: acc.keepalive.enabled !== false, state: 'off', cycles: 0 },
        points: {},
        power: {},
        scheduler: {},
      };
    });
  }
}

function maskAccount(acc) {
  if (!acc) return '';
  if (/^\d{11}$/.test(acc)) return acc.slice(0, 3) + '****' + acc.slice(7);
  return acc.length > 3 ? acc.slice(0, 2) + '***' : acc;
}

module.exports = Manager;