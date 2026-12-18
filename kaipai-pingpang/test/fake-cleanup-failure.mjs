// Preloaded only in the disposable API child. No changes to the database driver on disk.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const mode = process.env.OFFLINE_CLEANUP_FAILURE;
assert.ok(process.connected && process.send);
assert.equal(process.env.HOST, '127.0.0.1');
assert.match(process.env.MYSQL_ADDRESS, /^127\.0\.0\.1:\d+$/);
assert.ok(!process.env.DATABASE_URL && !process.env.WECHAT_SECRET);
assert.ok(['cleanup-scan', 'cleanup-partial'].includes(mode));

const mysql = createRequire(new URL('../cloudrun/server.js', import.meta.url))('mysql2/promise');
const createPool = mysql.createPool;
const marker = 'synthetic-cleanup-failure';
const receipt = { mode, faults: 0, reports: 0, leaked: false, externalCalls: 0 };
globalThis.fetch = async () => {
  receipt.externalCalls++;
  throw Error('演练禁止调用外部服务');
};
mysql.createPool = options => {
  assert.equal(options.host, '127.0.0.1');
  const pool = createPool(options);
  const execute = pool.execute.bind(pool);
  pool.execute = async (sql, ...args) => {
    const statement = sql.replace(/\s+/g, ' ').trim();
    const hit = mode === 'cleanup-scan'
      ? statement.startsWith('SELECT w.id FROM casework w WHERE w.id>?')
      : statement.startsWith('UPDATE casework w SET w.detail=') && statement.includes('w.payload=NULL,w.reply=NULL');
    if (hit && !receipt.faults) {
      receipt.faults++;
      throw Error(marker);
    }
    return execute(sql, ...args);
  };
  return pool;
};

const report = console.error;
console.error = (...args) => {
  if (args.length === 1 && args[0] === '认证及申诉材料到期清理失败') receipt.reports++;
  if (args.some(value => String(value).includes(marker))) receipt.leaked = true;
  report(...args);
};
process.on('message', message => {
  if (message === 'cleanup-receipt') process.send(receipt);
});
process.channel.unref();
