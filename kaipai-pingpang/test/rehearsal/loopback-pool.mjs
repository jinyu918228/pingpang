// Loaded only by the archive rehearsal. Route the driver's synthetic private host
// to our disposable loopback instance after the original package checks its target.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

assert.equal(process.env.HOST, '127.0.0.1');
assert.equal(process.env.MYSQL_ADDRESS, '192.168.250.254:' + process.env.LOCAL_DB_PORT);
assert.ok(!process.env.DATABASE_URL && !process.env.WECHAT_SECRET);
assert.ok(process.connected);
const mysql = createRequire(process.argv[1])('mysql2/promise');
const pool = mysql.createPool;
mysql.createPool = options => {
  assert.equal(options.host, '192.168.250.254');
  assert.equal(options.port, Number(process.env.LOCAL_DB_PORT));
  assert.equal(options.database, 'qt_acceptance');
  assert.equal(options.user, 'qt_test_user');
  return pool({...options, host:'127.0.0.1'});
};
globalThis.fetch = async () => { throw Error('离线演练禁止外呼'); };
process.channel.unref();
