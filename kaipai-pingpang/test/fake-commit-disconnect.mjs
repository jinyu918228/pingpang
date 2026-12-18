// Only the local test service imports this file. Simulate a lost acknowledgement
// after the server has committed one specific synthetic feedback submission.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

assert.equal(process.env.HOST, '127.0.0.1');
assert.match(process.env.MYSQL_ADDRESS, /^127\.0\.0\.1:\d+$/);
assert.ok(!process.env.DATABASE_URL && !process.env.WECHAT_SECRET);
const mysql = createRequire(new URL('../cloudrun/server.js', import.meta.url))('mysql2/promise');
const createPool = mysql.createPool;
mysql.createPool = (options) => {
  assert.equal(options.host, '127.0.0.1');
  const pool = createPool(options);
  const getConnection = pool.getConnection.bind(pool);
  pool.getConnection = async () => {
    const connection = await getConnection();
    const execute = connection.execute.bind(connection);
    connection.execute = async (sql, args) => {
      if (sql.startsWith('INSERT INTO casework(') && args[1] === 'feedback' && args[3] === '模拟回执丢失') {
        const commit = connection.commit.bind(connection);
        connection.commit = async () => {
          await commit();
          connection.destroy();
          throw Object.assign(new Error('synthetic commit disconnect'), { code: 'ECONNRESET' });
        };
      }
      return execute(sql, args);
    };
    return connection;
  };
  return pool;
};
