// Disposable loopback-only fixture for source and archived service tests.
// Never take a connection string, real credentials or a data directory from the caller.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';

export const host = '127.0.0.1';
export const appId = 'wxbeb5aa45e6b25ae6';
export const database = 'kaipai_pingpang';
export const user = 'kaipaipp';

export async function freePort() {
  const server = createServer().listen(0, host);
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const done = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  try { await done; } finally { clearTimeout(timer); }
}

// Wait for this child's own ready message, never probe arbitrary listeners on localhost.
export async function ready(child, message, label) {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + ' 启动超时')), 45000);
    let output = '';
    function check(chunk) {
      output = (output + chunk).slice(-4096);
      if (message.test(output)) {
        clearTimeout(timer);
        resolve();
      }
    }
    child.stdout.on('data', check);
    child.stderr.on('data', check);
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', code => {
      clearTimeout(timer);
      const reason = output.match(/\b(?:ER_[A-Z_]+|MY-\d+|EADDRINUSE|EACCES|EPERM|ECONNREFUSED)\b/g);
      reject(new Error(label + ' 启动失败，退出码 ' + code + ' ' + (reason || []).slice(-5).join(' ')));
    });
  });
}

const defaultSchema = { database, user, neighbor: 'kaipaixpingpang' };
const testSchema = { database: 'qt_acceptance', user: 'qt_test_user', neighbor: 'qtxacceptance' };

export async function isolatedDatabase(t, entry, stopApi, profile = 'default') {
  assert.ok(['default', 'qtwtest'].includes(profile));
  const { database, user, neighbor } = profile === 'qtwtest' ? testSchema : defaultSchema;
  await access(entry);
  const mysql = createRequire(entry)('mysql2/promise');
  const home = await realpath(process.env.MYSQL_HOME);
  const mysqld = join(home, 'bin', 'mysqld');
  const dir = await mkdtemp('/tmp/kaipai-');
  const temp = await realpath(dir);
  let dbServer, db;
  t.after(async () => {
    await stopApi();
    db?.destroy();
    await stop(dbServer);
    await rm(temp, { recursive: true, force: true });
  });
  const local = { HOME: temp, TMPDIR: temp, LC_ALL: 'C', TZ: 'UTC' };
  const options = { cwd: temp, env: local };
  const datadir = join(temp, 'data');
  const port = await freePort();
  const password = randomBytes(24).toString('hex');
  const args = ['--no-defaults', '--basedir=' + home, '--datadir=' + datadir,
    '--tmpdir=' + temp, '--socket=' + join(temp, 'mysql.sock'), '--pid-file=' + join(temp, 'mysql.pid'),
    '--bind-address=' + host, '--port=' + port, '--mysqlx=OFF', '--skip-name-resolve',
    '--skip-log-bin', '--secure-file-priv=NULL'];
  execFileSync(mysqld, [...args, '--initialize-insecure'], { ...options, timeout: 60000, stdio: 'pipe' });
  // Bootstrap before accepting connections. Escape "_" in GRANT because it is a single-character
  // wildcard in a database grant. The second schema deliberately matches an unescaped grant.
  const bootstrap = join(temp, 'bootstrap.sql');
  await writeFile(bootstrap, [
    "ALTER USER 'root'@'localhost' ACCOUNT LOCK;",
    'CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4' + (profile === 'qtwtest' ? ' COLLATE utf8mb4_bin' : '') + ';',
    'CREATE DATABASE ' + neighbor + ';',
    'CREATE TABLE ' + neighbor + '.other_data(id INT PRIMARY KEY);',
    "CREATE USER '" + user + "'@'127.0.0.1' IDENTIFIED BY '" + password + "';",
    "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON `" + database.replaceAll('_', '\\_') + "`.* TO '" + user + "'@'127.0.0.1';",
  ].join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  dbServer = spawn(mysqld, [...args, '--init-file=' + bootstrap], options);
  await ready(dbServer, /ready for connections/i, '临时 MySQL');
  await rm(bootstrap);
  db = await mysql.createConnection({ host, port, user, password, database, allowPublicKeyRetrieval: true });
  const first = async sql => (await db.query(sql))[0][0];
  const info = await first('SELECT @@datadir AS dir, VERSION() AS version, DATABASE() AS db, CURRENT_USER() AS account');
  assert.equal(resolve(info.dir), datadir);
  assert.match(info.version, /^8\.4\./);
  assert.equal(info.db, database);
  assert.equal(info.account, user + '@' + host);
  assert.deepEqual((await db.query('SHOW TABLES'))[0], []);
  const apiPort = await freePort();
  // Both children must use only the disposable loopback database created above.
  const serviceEnv = {
    ...local, NODE_ENV: 'production', HOST: host, PORT: String(apiPort), COOKIE_SECURE: 'true',
    MYSQL_ADDRESS: host + ':' + port, MYSQL_DATABASE: database, MYSQL_USERNAME: user,
    MYSQL_PASSWORD: password, MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true',
    WECHAT_APPID: appId, WECHAT_TRUST_CLOUD_IDENTITY: 'true', DEV_WECHAT_LOGIN: 'false',
  };
  return { dbServer, db, first, info, mysql, home, temp, options, password, port, apiPort, serviceEnv };
}
