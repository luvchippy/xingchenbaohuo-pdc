// 单个账号运行时：把原版 server.js 里的模块装配逻辑（Auth/Api/KeepAlive/Power/Scheduler）
// 封装成「一个账号一套实例」，由 Manager 统一调度。
// 这里不新增任何平台逻辑，全部复用 lib/ 下原版模块。
'use strict';

const fs = require('fs');
const { runAsAccount } = require('./log');
const Login = require('./login');
const Auth = require('./auth');
const Api = require('./api');
const KeepAlive = require('./keepalive');
const Power = require('./power');
const Scheduler = require('./scheduler');

class AccountRuntime {
  /**
   * @param {object} opts
   * @param {object} opts.config   账号级配置（Store.configFor 返回，已深拷贝）
   * @param {object} opts.log      Log 实例（全局共享，按账号打标签）
   * @param {object} opts.notifier Notifier（全局共享，按账号注入 webhook）
   */
  constructor({ config, log, notifier }) {
    this.config = config;
    this.id = config._accountId;
    this.name = config.name || this.id;   // 日志归属用的账号名
    this.log = bindAccountLog(log, this.name);
    this.notifier = notifier;

    this.login = new Login(require('path').join(config._file, '..'), this.log);
    this.auth = new Auth(config, this.log, this.login);
    this.api = new Api(this.auth, config, this.log);
    this.ka = new KeepAlive(this.auth, config, this.log, this.notifier);
    this.power = new Power(config, this.log, this.notifier, this.ka);
    this.scheduler = new Scheduler({
      config, log: this.log, api: this.api, ka: this.ka, power: this.power, notifier: this.notifier,
    });
    this.power.setBusyCheck(() => this.scheduler.running);

    this.started = false;
    this.svcTimer = null;
  }

  async start() {
    if (this.started) return;
    this.started = true;
    // 整个账号生命周期都包在日志上下文里：模块内部产生的定时器/回调中的日志
    // 也会自动归属到该账号，面板才能按账号筛选
    this.auth.onToken((jwt) => runAsAccount(this.name, async () => {
      this.api.bindToken(jwt);
      this.ka.bindToken(jwt);
      if (process.env.TA_OFFLINE === '1') return;
      if (this.config.keepalive.enabled) this.ka.start(jwt);
      try { await this.api.refreshPoints(); } catch (e) { /* 刷新失败不影响保活 */ }
      this.scheduler.start();
      this.ka.pollServiceStatus().catch(() => {});
      if (this.svcTimer) clearInterval(this.svcTimer);
      this.svcTimer = setInterval(() => runAsAccount(this.name, () => { this.ka.pollServiceStatus().catch(() => {}); }), 10 * 60 * 1000);
      if (this.svcTimer.unref) this.svcTimer.unref();
    }));
    try {
      await runAsAccount(this.name, () => this.auth.init());
    } catch (e) {
      this.log.error('Auth', `初始化失败: ${e.message}`);
    }
  }

  stop() {
    try { this.ka.stop(true); } catch {}
    try {
      if (this.scheduler.pollTimer) clearInterval(this.scheduler.pollTimer);
      if (this.scheduler.timer) clearTimeout(this.scheduler.timer);
    } catch {}
    if (this.svcTimer) { clearInterval(this.svcTimer); this.svcTimer = null; }
    if (this.auth.timer) { clearInterval(this.auth.timer); this.auth.timer = null; }
    this.started = false;
  }

  // 面板上看到的这个账号的全部状态（字段名沿用原版 status 的结构）
  status() {
    return {
      id: this.id,
      name: this.config.name,
      enabled: this.config.enabled !== false,
      auth: this.auth.status(),
      keepalive: this.ka.status(),
      points: this.api.pointsSnapshot(),
      power: this.power.status(),
      scheduler: this.scheduler.status(),
      account: this.config.auth && this.config.auth.account ? maskAccount(this.config.auth.account) : '',
    };
  }
}

function maskAccount(acc) {
  if (!acc) return '';
  if (/^\d{11}$/.test(acc)) return acc.slice(0, 3) + '****' + acc.slice(7);
  return acc.length > 3 ? acc.slice(0, 2) + '***' : acc;
}

// 给日志绑定账号上下文：log 方法在账号上下文中执行，Log 会自动打上 account 字段。
// 这样定时器/回调里产生的日志也能正确归属，面板可按账号筛选。
function bindAccountLog(log, accountName) {
  const wrap = (level) => (source, message) => runAsAccount(accountName, () => log[level](source, message));
  return {
    info: wrap('info'),
    warn: wrap('warn'),
    error: wrap('error'),
    debug: wrap('debug'),
    tail: (n) => log.tail(n),
    tailByAccount: (n, a) => log.tailByAccount(n, a),
    clear: () => log.clear(),
  };
}

module.exports = { AccountRuntime, maskAccount };