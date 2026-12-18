import mysql from 'mysql2/promise';

import {checkDatabase} from './guard.js';
export function createDatabasePool(env = process.env) {
  checkDatabase(env);
  let host, port, user, password, database;
  if (env.DATABASE_URL) {
    const url = new URL(env.DATABASE_URL);
    if (url.protocol !== 'mysql:') throw new Error('DATABASE_URL 必须使用 mysql://');
    host = url.hostname.replace(/^\[|\]$/g, '');
    port = Number(url.port || 3306);
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } else {
    if (!env.MYSQL_ADDRESS) throw new Error('请配置云托管 MYSQL_ADDRESS');
    const address = new URL('mysql://' + env.MYSQL_ADDRESS);
    host = address.hostname.replace(/^\[|\]$/g, '');
    port = Number(address.port || 3306);
    user = env.MYSQL_USERNAME;
    password = env.MYSQL_PASSWORD;
    database = env.MYSQL_DATABASE;
  }
  if (!user || !database) throw new Error('请配置数据库用户名与库名（MYSQL_USERNAME、MYSQL_DATABASE）');
  const ca = env.MYSQL_SSL_CA?.replace(/\\n/g, '\n');
  const pool = mysql.createPool({
    host, port, user, password, database,
    // mysql2 does not reap idle sockets when maxIdle equals connectionLimit.
    connectionLimit: 10, maxIdle: 3, idleTimeout: 60_000, connectTimeout: 10_000,
    charset: 'utf8mb4', timezone: 'Z',
    ssl: ca || env.MYSQL_SSL === 'true' ? { ca, rejectUnauthorized: true, verifyIdentity: true } : undefined,
    serverPublicKey: env.MYSQL_SERVER_PUBLIC_KEY?.replace(/\\n/g, '\n'),
    allowPublicKeyRetrieval: env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true',
    typeCast(field, next) {
      if (field.type === 'TINY' && field.length === 1) {
        const value = field.string();
        return value === null ? null : value === '1';
      }
      return next();
    },
  });
  // Queue session setup before a pooled connection executes its first request.
  pool.on('connection', connection => connection.query("SET SESSION time_zone = '+00:00'"));
  return pool;
}
