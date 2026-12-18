// Each child imports the generated entry point. No HTTP listener, driver, IDE,
// external API, account or process environment is shared with production.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {writeSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {fileURLToPath} from 'node:url';

const marker = 'SYNTH_PRIVATE';
const token = 'b'.repeat(64);
const fakeApp = 'offline-app';
const generic = '服务器暂时无法处理请求';

function run(scenario, exitCode = 1) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--fixture', scenario], {
    encoding: 'utf8', timeout: 10000,
    env: {
      NODE_ENV: 'production', COOKIE_SECURE: 'true', DEV_WECHAT_LOGIN: 'false',
      WECHAT_APPID: fakeApp, WECHAT_TRUST_CLOUD_IDENTITY: 'true', WECHAT_SECRET: marker
    }
  });
  const output = child.stdout + child.stderr;
  for (const value of [marker, token, 'SELECT ', 'CREATE TABLE', 'DELETE FROM', 'cloudrun/server.js:']) {
    assert.ok(!output.includes(value), scenario + ' 暴露了内部信息');
  }
  assert.equal(child.status, exitCode, scenario);
  const line = child.stdout.split('\n').find(s => s.startsWith('RESULT '));
  assert.ok(line, scenario + ' 未退出演练子进程');
  return {...JSON.parse(line.slice(7)), stderr: child.stderr, stdout: child.stdout};
}

if (process.argv[2] === '--fixture') {
  await fixture(process.argv[3]);
} else {
  test('业务、团体赛和排赛的主动提示保持原样，重复记录仍为 409', () => {
    const {results, stderr} = run('known', 0);
    assert.deepEqual(results, [
      [401, '未获取到微信身份，请重新进入演练'],
      [404, '团体赛接口不存在'], [404, '赛程入口不存在'],
      [409, '记录已存在或重复操作'], [502, '获取微信调用凭证失败，请手工输入手机号']
    ]);
    assert.equal(stderr, '');
  });
  test('数据库异常、伪装成带状态的异常和取号异常均返回统一提示', () => {
    const {results, stderr} = run('unknown', 0);
    assert.deepEqual(results, Array.from({length: 5}, () => [500, generic]));
    assert.equal(stderr.trim(), Array(5).fill('处理请求失败').join('\n'));
  });
  test('瞬时故障最多初连三次，权限拒绝和初始化中断不重跑',()=>{
    const failed=run('persistent-timeout');
    assert.equal(failed.attempts,3);
    assert.equal(failed.ended,1);
    assert.equal((failed.stderr.match(/数据库初连失败 ETIMEDOUT/g)||[]).length,3);
    for(const scenario of ['denied','migration-lost']){
      const result=run(scenario);
      assert.equal(result.attempts,1);
      assert.equal(result.ended,1);
    }
  });
  test('首个只读查询断开时丢弃旧连接，运行中仅记录固定故障码',()=>{
    const result=run('read-lost',0);
    assert.equal(result.discarded,1);
    assert.equal(result.attempts,2);
    assert.match(result.stderr,/数据库初连失败 ECONNRESET/);
    assert.match(result.stderr,/请求连接异常 ETIMEDOUT/);
    assert.deepEqual(result.results,[[503,'服务连接中断，请刷新核对当前状态']]);
    assert.equal(result.failureCode,'TEMPORARY_CONNECTION');
  });
  test('四个定时任务失败仅写固定标签，正常停止释放连接和定时器', () => {
    const result = run('timers', 0);
    assert.deepEqual(result.stderr.trim().split('\n').sort(), [
      '内容审核到期清理失败', '认证及申诉材料到期清理失败',
      '团体报名定时检查失败', '报名确认时限检查失败'
    ].sort());
    assert.equal(result.stopped, 1);
    assert.equal(result.ended, 1);
    assert.equal(result.timers, 0);
  });
  test('启动、迁移和监听异常均安全退出，已创建的连接池只关闭一次', () => {
    for (const scenario of ['create', 'connect', 'schema', 'listen']) {
      const result = run(scenario);
      assert.match(result.stderr, /^服务(启动失败|监听异常)/);
      assert.equal(result.ended, scenario === 'create' ? 0 : 1);
      assert.equal(result.timers, 0);
      if (scenario === 'schema') assert.equal(result.released, 1);
    }
  });
  test('停止监听失败仍关闭数据库，连接池关闭失败不打印驱动错误', () => {
    const result = run('shutdown');
    assert.match(result.stderr, /服务停止监听失败\n数据库连接池关闭失败/);
    assert.equal(result.stopped, 1);
    assert.equal(result.ended, 1);
    assert.equal(result.timers, 0);
  });
  test('异步未捕获异常不向标准错误输出原文，进程非零退出', () => {
    assert.match(run('fatal').stderr, /^进程发生未处理的异常/);
  });
  test('首位管理员脚本保留业务提示，数据库、回滚和关停异常不输出原文', () => {
    assert.match(run('admin-missing').stderr, /请核对已完成登记、同意当前协议的成年微信球员编号/);
    assert.match(run('admin-existing').stderr, /已有平台管理员/);
    assert.match(run('admin-success', 0).stdout, /首位平台管理员已开通/);
    for (const scenario of ['admin-query', 'admin-rollback', 'admin-end']) {
      const result = run(scenario);
      assert.match(result.stderr, /^管理员开通流程异常/);
      assert.equal(result.ended, 1);
      assert.equal(result.released, 1);
      assert.equal(result.rolledBack, scenario === 'admin-end' ? 0 : 1);
    }
  });
}

async function fixture(scenario) {
  const state = {results: [], ended: 0, released: 0, stopped: 0, rolledBack: 0, attempts:0, discarded:0};
  const timers = new Set();
  process.on('exit', () => writeSync(1, 'RESULT ' + JSON.stringify({...state, timers: timers.size}) + '\n'));
  globalThis.setInterval = fn => {
    const timer = {fn, unref() { return this; }};
    timers.add(timer);
    return timer;
  };
  globalThis.clearInterval = timer => timers.delete(timer);
  const error = sql => Object.assign(new Error(marker), {sql, sqlMessage: marker});
  let action = 'startup';
  const connection = {
    async beginTransaction() {}, async commit() {},
    async rollback() {
      state.rolledBack++;
      if (scenario === 'admin-rollback') throw error();
    },
    release() { state.released++; },
    destroy() { state.discarded++; },
    async query(sql) {
      if (scenario==='migration-lost') throw Object.assign(error(sql),{code:'ECONNRESET'});
      if (scenario === 'schema') throw error(sql);
      return [[]];
    },
    async execute(sql) {
      if (scenario==='read-lost' && state.attempts===1) throw Object.assign(error(sql),{code:'ECONNRESET'});
      if (['admin-query', 'admin-rollback'].includes(scenario)) throw error(sql);
      if (scenario === 'admin-existing' && sql.includes('platform_admin')) return [[{id: 1}]];
      if (['admin-success', 'admin-end'].includes(scenario) && sql.includes('review_status')) {
        return [[{id:1, review_status:'approved', policy:'2.0.4', age_band:'adult', closed_at:null}]];
      }
      if (sql.includes('VERSION()')) return [[{version:'8.4.7', db_name:'offline'}]];
      if (sql.includes('GET_LOCK')) return [[{acquired:1}]];
      if (sql.includes('event_identity_key')) return [[{secret:Buffer.alloc(32)}]];
      return [[]];
    }
  };
  globalThis.mockPool = () => {
    if (scenario === 'create') throw error();
    return {
      async getConnection() {
        state.attempts++;
        if(scenario==='persistent-timeout') throw Object.assign(error(),{code:'ETIMEDOUT'});
        if(scenario==='denied') throw Object.assign(error(),{code:'ER_ACCESS_DENIED_ERROR'});
        if (scenario === 'connect') throw error();
        return connection;
      },
      async end() {
        state.ended++;
        if (['shutdown','admin-end'].includes(scenario)) throw error();
      },
      async execute(sql) {
        if (action === 'startup') return [[]];
        if (action === 'timeout') throw Object.assign(error(sql),{code:'ETIMEDOUT'});
        if (action === 'duplicate') throw Object.assign(error(sql), {code: 'ER_DUP_ENTRY'});
        if (action === 'status') throw Object.assign(error(sql), {status: 503});
        if (action.startsWith('phone')) return [[{id: 1, policy:'2.0.4', age_band:'adult'}]];
        throw error(sql);
      }
    };
  };
  globalThis.fetch = async url => {
    if (action === 'phone-reject') return Response.json({errmsg:marker}, {status: 401});
    if (action === 'phone-json') return new Response(marker);
    if (action === 'phone-access' && url.includes('/cgi-bin/stable_token')) return Response.json({access_token:marker});
    throw new Error('offline', {cause:{url}});
  };
  let handle;
  const server = Object.assign(new EventEmitter(), {
    listen(port, host, ready) {
      if (scenario === 'listen') this.emit('error', error());
      else { this.listening = true; ready(); }
    },
    close(done) {
      state.stopped++;
      done(scenario === 'shutdown' ? error() : undefined);
    }
  });
  globalThis.mockServer = callback => { handle = callback; return server; };
  const modules = new Map([
    ['node:http', 'export const createServer=globalThis.mockServer'],
    ['./database.js', 'export const createDatabasePool=globalThis.mockPool'],
    ['../database.js', 'export const createDatabasePool=globalThis.mockPool'],
    ['jpeg-js', 'export default {}'], ['pngjs', 'export const PNG={}']
  ]);
  registerHooks({resolve(name, context, next) {
    if (name === './target.json') return {shortCircuit:true, url:'data:application/json,' +
      encodeURIComponent(JSON.stringify({appId:fakeApp, displayName:'演练'}))};
    if (modules.has(name)) return {shortCircuit:true, url:'data:text/javascript,' + encodeURIComponent(modules.get(name))};
    if (name.startsWith('mysql2')) throw Error('真实数据库驱动禁用');
    return next(name, context);
  }});
  if (scenario.startsWith('admin-')) {
    process.argv[2] = 'QT-00000001';
    await import('../cloudrun/scripts/grant-admin.js');
    return;
  }
  await import('../cloudrun/server.js');
  if (!server.listening) return;
  if (scenario === 'fatal') return queueMicrotask(() => { throw error('SELECT 1'); });

  async function request(kind, path = '/api/me') {
    action = kind;
    const phone = kind.startsWith('phone');
    const headers = {'x-wx-appid':fakeApp, 'x-club-client':'miniprogram', 'content-type':'application/json'};
    if (kind !== 'route') headers.authorization = 'Bearer ' + token;
    if (kind !== 'gateway') headers['x-wx-openid'] = marker;
    const req = {method:phone ? 'POST' : 'GET', url:phone ? '/api/auth/wechat-phone' : path, headers,
      async *[Symbol.asyncIterator]() { yield Buffer.from('{"code":"offline"}'); }};
    const res = {setHeader() {}, end(body) {
      const parsed=JSON.parse(body);
      state.results.push([this.statusCode, parsed.error]);
      state.failureCode=parsed.code;
    }};
    await handle(req, res);
  }
  if (scenario === 'read-lost') await request('timeout');
  if (scenario === 'known') {
    await request('gateway');
    await request('route','/api/team/missing');
    await request('route','/api/draw/missing');
    await request('duplicate');
    await request('phone-reject');
  }
  if (scenario === 'unknown') {
    for (const kind of ['db','status','phone-json','phone-secret','phone-access']) await request(kind);
  }
  if (scenario === 'timers') {
    action = 'timer';
    for (const timer of timers) await timer.fn();
  }
  process.emit('SIGTERM');
  await new Promise(resolve => setImmediate(resolve));
}
