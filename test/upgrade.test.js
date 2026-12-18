import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDatabasePool } from '../database.js';
import { auditRelease } from '../scripts/audit-release.js';
import { beginUpgrade, finishUpgrade } from '../scripts/verify-upgrade.js';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const oldRevision = 'ab795f8ac4e7bf7375b6b973404ea2aa66acdc3f';
function legacySchema() {
  const read = revision => execFileSync('git', ['show', revision + ':schema.sql'], { cwd, encoding:'utf8' });
  const head = read('HEAD');
  // Once this release is committed, keep using the exact pre-release schema.
  const sql = head.includes('club_area_name') ? read(oldRevision) : head;
  assert.match(sql, /CHECK \(club_a_id <> club_b_id\)/);
  assert.match(sql, /2026 春夏全国赛季/);
  assert.doesNotMatch(sql, /club_area_name|CREATE TABLE IF NOT EXISTS live_queue/);
  return sql;
}

test('核对脚本只执行只读快照，隐去所有表外数据，查询失败也释放连接', async () => {
  const calls = [];
  const connection = {
    async query(sql) { calls.push(sql); },
    async execute(sql) {
      calls.push(sql);
      assert.match(sql, /^(SELECT|WITH) /);
      if (sql.includes('information_schema')) return [[
        {tbl:'players',col:'id'}, {tbl:'clubs',col:'id'}, {tbl:'matches',col:'id'},
        {tbl:'PRIVATE_TABLE',col:'PRIVATE_COLUMN'},
      ]];
      return [[{n:1, untrusted:'PRIVATE_DATA'}]];
    },
    async rollback() { calls.push('rollback'); },
    release() { calls.push('release'); },
  };
  const pool = { getConnection: async () => connection };
  const result = await auditRelease(pool);
  assert.equal(result.tableCount,4);
  assert.equal(result.rows.players,1);
  assert.equal(result.rows.team_squads,null);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
  assert.deepEqual(calls.slice(0,2),['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ','START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY']);
  assert.deepEqual(calls.slice(-2),['rollback','release']);
  calls.length = 0;
  connection.execute = async () => { throw Error('模拟查询失败'); };
  await assert.rejects(auditRelease(pool),/模拟查询失败/);
  assert.deepEqual(calls.slice(-2),['rollback','release']);
});

const legacyData = `
  INSERT INTO seasons (id,code,name,starts_at,ends_at,best_n,is_active)
    VALUES (2,'archive','旧馆自定赛季','2025-02-01','2025-10-01',5,0);
  INSERT INTO clubs (id,name,org_type,team_elo) VALUES (2,'PRIVATE_ASSOCIATION','partner',1481);
  UPDATE clubs SET team_elo=1519 WHERE id=1;
  INSERT INTO players (id,nickname,club_id,rating,review_status,admin,role,created_at) VALUES
    (1,'PRIVATE_PLAYER',1,1380,'approved',1,'platform_admin','2025-01-02'),
    (2,'受托人',2,1320,'approved',0,'club_admin','2025-01-01'),
    (3,'会员',1,1360,'approved',0,'player','2025-01-03'),
    (4,'旧城市角色',2,1340,'approved',0,'city_partner','2025-01-03'),
    (5,'资料缺失',NULL,1350,'pending',0,'player','2025-01-04'),
    (6,'待复核',NULL,1350,'pending',0,'player','2025-01-05'),
    (7,'首次登记',NULL,1350,'pending',0,'player','2025-01-06'),
    (9,'旧馆管角色',NULL,1350,'approved',0,'club_admin','2025-01-07');
  UPDATE players SET password_hash='PRIVATE_HASH',email='PRIVATE_EMAIL@example.invalid' WHERE id=1;
  UPDATE players SET wechat_openid='PRIVATE_OPENID' WHERE id=2;
  UPDATE players SET initial_rating=1350,real_name='PRIVATE_REAL',phone='13800000000' WHERE id IN (6,7);
  UPDATE players SET review_reason='需人工复核' WHERE id=6;
  UPDATE clubs SET owner_id=1 WHERE id=1;
  INSERT INTO club_admins(club_id,player_id,granted_by) VALUES(1,2,1);
  INSERT INTO events(id,title,venue,starts_at,deadline,capacity,tier,format,season_id,club_id) VALUES
    (1,'PRIVATE_ARCHIVE','旧馆','2025-05-02','2025-05-01',8,'T1','singles',2,1),
    (2,'旧练习','旧馆','2026-02-05','2026-02-04',8,'T0','singles',1,1),
    (3,'旧团体','旧馆','2026-03-02','2026-03-01',8,'T2','team',1,1),
    (4,'历史跨年','旧馆','2027-02-02','2027-02-01',8,'T1','singles',1,1);
  INSERT INTO registrations(event_id,player_id,club_id) VALUES
    (1,1,2),(1,2,1),(2,1,1),(2,2,2),(3,1,1),(3,2,2),(3,3,1),(3,4,2);
  INSERT INTO team_matches(id,event_id,club_a_id,club_b_id,club_a_wins,club_b_wins,winner_club_id,
    club_a_elo_before,club_a_elo_after,club_b_elo_before,club_b_elo_after,status,confirmed_at)
    VALUES(1,3,1,2,2,0,1,1500,1519,1500,1481,'confirmed','2026-03-02 01:30:00');
  INSERT INTO matches(id,event_id,team_match_id,rubber_no,a,b,starts_at,venue,status,games,confirmed_order,confirmed_at)
    VALUES(1,1,NULL,NULL,1,2,'2025-05-02','旧馆','confirmed','[[11,7],[11,4]]',1,'2025-05-02 01:00:00'),
    (2,2,NULL,NULL,1,2,'2026-02-05','旧馆','confirmed','[[7,11],[3,11]]',2,'2026-02-05 01:00:00'),
    (3,3,1,1,1,2,'2026-03-02','旧馆','confirmed','[[11,9],[11,8]]',3,'2026-03-02 01:00:00'),
    (4,3,1,2,3,4,'2026-03-02','旧馆','confirmed','[[12,10],[11,4]]',4,'2026-03-02 01:30:00'),
    (5,4,NULL,NULL,1,4,'2027-02-02','旧馆','reported','[[8,11],[9,11]]',NULL,NULL);
  INSERT INTO rating_ledger(match_id,player_id,before_rating,after_rating,qr_weight) VALUES
    (1,1,1350,1370,1),(1,2,1350,1330,1),(2,1,1370,1370,0),(2,2,1330,1330,0),
    (3,1,1370,1380,1),(3,2,1330,1320,1),(4,3,1350,1360,1),(4,4,1350,1340,1);
  INSERT INTO qp_awards(season_id,event_id,player_id,track,placement,points)
    VALUES (2,1,1,'旧组别','champion',66),(1,4,2,'跨年保留','participant',9);
  INSERT INTO corrections(match_id,admin_id,old_games,new_games,reason)
    VALUES (1,1,'[[11,7],[11,5]]','[[11,7],[11,4]]','PRIVATE_CORRECTION');
  UPDATE rating_state SET confirmation_order=12 WHERE id=1;
`;

const testUrl = process.env.TEST_DATABASE_URL;
const sensitive = /PRIVATE|13800000000|mysql:\/\/|qiutai_upgrade_test_/;
test('升级中断后沿用原始汇总，积分变化时阻止启动，重试不能覆盖异常记录', {
  skip: !testUrl, timeout:30000,
}, async t => {
  const url = new URL(testUrl);
  const schema = 'qiutai_upgrade_test_' + randomBytes(8).toString('hex');
  url.pathname = '/information_schema';
  const admin = createDatabasePool({ DATABASE_URL:url.href });
  let pool, db, created=false;
  t.after(async () => {
    try {
      db?.release();
      if (pool) await pool.end();
      if (created) await admin.query('DROP DATABASE ' + schema);
    } finally { await admin.end(); }
  });
  await admin.query('CREATE DATABASE ' + schema + ' CHARACTER SET utf8mb4');
  created=true;
  url.pathname = '/' + schema;
  pool = createDatabasePool({ DATABASE_URL:url.href });
  db = await pool.getConnection();
  for (const src of [legacySchema(),legacyData]) {
    for (const sql of src.split(';').map(s=>s.trim()).filter(Boolean)) await db.query(sql);
  }
  const before = await beginUpgrade(db);
  db.release();
  db = await pool.getConnection();
  await db.query('UPDATE players SET rating=rating+1 WHERE id=1');
  const retried = await beginUpgrade(db, false);
  assert.deepEqual(retried,before);
  await db.query('CREATE TABLE club_members AS SELECT id AS player_id,club_id FROM players WHERE club_id IS NOT NULL');
  for (const name of ['live_sessions','live_tables','live_queue']) await db.query('CREATE TABLE '+name+' (id INT)');
  await assert.rejects(finishUpgrade(db,retried),/升级核对未通过/);
  await assert.rejects(beginUpgrade(db,false),/升级核对未通过/);
  const env = {...process.env,DATABASE_URL:url.href,HOST:'127.0.0.1',PORT:'0',PINGPANG_VERIFY_UPGRADE:'1'};
  await assert.rejects(promisify(execFile)(process.execPath,['server.js'],{cwd,env,timeout:8000}), error=>{
    assert.ok(!error.killed && error.code===1);
    assert.match(error.stderr,/升级前核对失败/);
    assert.doesNotMatch(error.stdout+error.stderr,sensitive);
    return true;
  });
  const [[saved]]=await db.execute('SELECT before_summary,after_summary,passed FROM release_audits');
  assert.equal(saved.passed,0);
  assert.deepEqual(saved.before_summary,before);
  assert.equal(saved.after_summary.totals.personalRating,before.totals.personalRating+1);
});

for (const verifyUpgrade of [false,true]) test(verifyUpgrade
  ? 'MySQL 8 自动核对拒绝空库，首次迁移保存前后汇总，重启保留原始核对记录'
  : 'MySQL 8 旧版带数据升级和重复启动，保留旧赛季、授权、主战、正式与练习战绩，关闭电脑入口', {
  skip: !testUrl, timeout: 60000,
}, async t => {
  const ddl = legacySchema();
  const url = new URL(testUrl);
  assert.equal(url.protocol,'mysql:');
  if (!url.pathname || url.pathname === '/') url.pathname = '/information_schema';
  const admin = createDatabasePool({ ...process.env, DATABASE_URL:url.href });
  const schema = 'qiutai_upgrade_test_' + randomBytes(8).toString('hex');
  let pool, child, created = false;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child,'exit');
      child.kill();
      await exited;
    }
  }
  t.after(async () => {
    try {
      await stop();
      if (pool) await pool.end();
      if (created) await admin.query('DROP DATABASE ' + schema);
    } finally { await admin.end(); }
  });
  await admin.query('CREATE DATABASE ' + schema + ' CHARACTER SET utf8mb4');
  created = true;
  url.pathname = '/' + schema;
  const env = { ...process.env, DATABASE_URL:url.href, NODE_ENV:'production', HOST:'127.0.0.1',
    WECHAT_APPID:'',WECHAT_SECRET:'',WECHAT_TRUST_CLOUD_IDENTITY:'false',
    DEV_WECHAT_LOGIN:'true',COOKIE_SECURE:'false', // Production must ignore a stale local development switch.
    PINGPANG_VERIFY_UPGRADE:verifyUpgrade ? '1' : '0' };
  pool = createDatabasePool(env);
  const query = async (sql,args=[]) => (await pool.execute(sql,args))[0];
  if (verifyUpgrade) {
    await assert.rejects(promisify(execFile)(process.execPath,['server.js'],{
      cwd,env:{...env,PORT:'0'},timeout:8000,
    }), error => {
      assert.ok(Number.isInteger(error.code) && error.code !== 0 && !error.killed, '空库应主动拒绝升级');
      assert.ok(!sensitive.test(error.stdout+error.stderr), '启动失败日志不应包含账号、库名或业务明细');
      assert.ok(!/已启动|升级核对通过/.test(error.stdout+error.stderr));
      return true;
    });
    assert.deepEqual((await pool.query('SHOW TABLES'))[0],[], '空库不应初始化任何表');
  }
  const loadSql = async src => {
    for (const sql of src.split(';').map(s => s.trim()).filter(Boolean)) await pool.query(sql);
  };
  await loadSql(ddl);
  if (verifyUpgrade) {
    // 1.3.0 added these same three tables to the earlier schema.
    const live = readFileSync(new URL('../schema.sql',import.meta.url),'utf8').match(/CREATE TABLE IF NOT EXISTS live_sessions [\s\S]+$/)[0];
    assert.equal(live.match(/CREATE TABLE/g).length,3);
    await loadSql(live);
    const db = await pool.getConnection();
    try {
      await assert.rejects(beginUpgrade(db),/原业务库未确认/);
      assert.deepEqual((await db.query("SHOW TABLES LIKE 'release_audits'"))[0],[]);
    } finally { db.release(); }
  }
  await loadSql(legacyData);
  if (verifyUpgrade) {
    await query('INSERT INTO live_sessions(event_id,table_count) VALUES (1,1)');
    await query('INSERT INTO live_queue(event_id,player_id) VALUES (1,1),(1,2)');
    await query('INSERT INTO live_tables(match_id,table_no) VALUES (1,1)');
  }
  const tokens = {};
  for (const id of [1,2,4,9]) {
    tokens[id] = randomBytes(32).toString('hex');
    await query('INSERT INTO sessions VALUES (SHA2(?,256),?,NOW()+INTERVAL 1 HOUR)',[tokens[id],id]);
  }
  const legacy = async () => {
    const data = {};
    for (const [table,order] of Object.entries({
      events:'id',clubs:'id',club_admins:'club_id,player_id',registrations:'event_id,player_id',
      matches:'id',team_matches:'id',qp_awards:'id',corrections:'id',rating_ledger:'match_id,player_id',rating_state:'id',
    })) data[table] = await query('SELECT * FROM ' + table + ' ORDER BY ' + order);
    data.players = await query('SELECT id,role,admin,club_id,rating,rd,created_at,review_reason,wechat_openid,password_hash FROM players ORDER BY id');
    data.archive = await query("SELECT * FROM seasons WHERE code='archive'");
    if (verifyUpgrade) {
      data.live = await query('SELECT * FROM live_sessions ORDER BY event_id');
      data.queue = await query('SELECT * FROM live_queue ORDER BY ticket');
      data.tables = await query('SELECT * FROM live_tables ORDER BY match_id');
    }
    return data;
  };
  const original = await legacy();
  const before = await auditRelease(pool);
  assert.equal(before.rows.club_members,null);
  assert.equal(before.rows.matches,5);
  assert.equal(before.rows.rating_ledger,8);
  assert.equal(before.totals.seasonPoints,75);
  assert.equal(before.totals.personalRating,10800);
  assert.equal(before.totals.clubRating,3000);
  assert.equal(before.totals.outOfSeasonEvents,1);
  assert.equal(before.accounts.clubRoleWithoutAuthority,1);
  assert.equal(before.accounts.passwordWithoutWechat,1);
  assert.equal(before.accounts.cityPartnerRole,1);
  assert.deepEqual(before.qt,{orderDifferences:2,sequenceDifferences:3});
  assert.deepEqual(before.history,{officialConfirmed:3,t0Confirmed:1,t0LedgerRows:2,t0RatingChanges:0,t0NonzeroWeights:0,t0AbsoluteChange:0});
  let first;
  for (let attempt=1;attempt<=2;attempt++) {
    // A new score after the upgrade must not invalidate or replace the release snapshot.
    if (verifyUpgrade && attempt===2) await query('UPDATE players SET rating=rating+1 WHERE id=9');
    const probe = createServer().listen(0,'127.0.0.1');
    await once(probe,'listening');
    env.PORT = String(probe.address().port);
    await new Promise(resolve=>probe.close(resolve));
    child = spawn(process.execPath,['server.js'],{ cwd,env,stdio:['ignore','pipe','pipe'] });
    let logs='';
    const started = new Promise(resolve => {
      for (const stream of [child.stdout,child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data',chunk=>{
          logs+=chunk;
          if (logs.includes('已启动')) resolve(true);
        });
      }
    });
    const closed = once(child,'close');
    assert.ok(await Promise.race([started,closed.then(()=>false)]), '服务未启动');
    const request = async (path,id=null,status=200,method='GET') => {
      const res = await fetch('http://127.0.0.1:' + env.PORT + path, {
        method, headers:{ ...(id ? { Authorization:'Bearer ' + tokens[id] } : {}), 'Content-Type':'application/json' },
        body: method==='POST' ? '{}' : undefined,
      });
      const text = await res.text();
      assert.equal(res.status,status,path + ' ' + text);
      return path==='/' ? text : JSON.parse(text);
    };
    assert.match(await request('/'),/请在微信小程序/);
    for (const file of ['/app.js','/style.css']) await request(file,null,404);
    for (const path of ['/api/register','/api/login']) await request(path,null,403,'POST');
    const auth = await fetch('http://127.0.0.1:' + env.PORT + '/api/auth/wechat',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dev_openid:'isolated-test'}),
    });
    assert.equal(auth.status,400);
    assert.equal((await request('/api/meta')).version,JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version);
    const owner = await request('/api/me',1);
    assert.equal(owner.number,'QT-00000001');
    assert.equal(owner.isPlatformAdmin,true);
    assert.equal(owner.rating,1380);
    assert.equal(owner.played,2);
    const delegate = await request('/api/me',2);
    assert.equal(delegate.club_id,2);
    assert.deepEqual(delegate.memberClubIds.sort(),[1,2]);
    assert.deepEqual(delegate.managedClubIds,[1]);
    assert.equal((await request('/api/clubs/1/members',2)).canRevoke,false);
    assert.equal((await request('/api/clubs/1/members',1)).canRevoke,true);
    await request('/api/clubs/2/members',2,403);
    for (const id of [4,9]) {
      assert.deepEqual((await request('/api/me',id)).managedClubIds,[]);
      await request('/api/clubs/1/members',id,403);
    }
    const own = await request('/api/me/card',1);
    assert.deepEqual(own.official.map(m=>m.id),[1,3]);
    assert.deepEqual(own.practice.map(m=>m.id),[2]);
    assert.equal(own.wins,2);
    if(attempt===1) {
      await request('/api/players/1',2,404);
      await query("INSERT INTO player_privacy(player_id,policy,age_band,published) VALUES(1,'2.0.2','adult',1)");
    }
    const visible = await request('/api/players/1',2);
    assert.deepEqual(visible.official.map(m=>m.id),[1,3]);
    assert.equal('practice' in visible,false);
    await stop();
    await closed;
    assert.ok(!sensitive.test(logs), '日志不应包含业务明细或库名');
    if (verifyUpgrade && attempt===1) assert.ok(logs.includes('升级核对通过'));
    if (verifyUpgrade && attempt===2) await query('UPDATE players SET rating=rating-1 WHERE id=9');

    assert.deepEqual(await legacy(),original);
    const audit = await auditRelease(pool);
    if (verifyUpgrade) {
      const stored = await query('SELECT version,before_summary,after_summary FROM release_audits');
      assert.ok(!sensitive.test(JSON.stringify(stored)), '核对表应仅保存版本号和汇总，不含业务明细');
      assert.deepEqual(stored,[{version:'2.0.0',before_summary:before,after_summary:audit}]);
    } else {
      assert.deepEqual((await pool.query("SHOW TABLES LIKE 'release_audits'"))[0],[]);
    }
    assert.deepEqual(audit.history,before.history);
    assert.deepEqual(audit.totals,{...before.totals,missingPrimaryMembership:0});
    assert.deepEqual(audit.accounts,{...before.accounts,pending:1,incomplete:1});
    assert.deepEqual(audit.qt,before.qt);
    assert.equal(audit.rows.club_members,5);
    assert.equal(audit.rows.founders,1);
    assert.equal(audit.rows.match_affiliations,3);
    assert.equal(audit.rows.identity_links,0);
    assert.equal(audit.rows.city_grants,0);
    assert.equal(audit.rows.team_squads,0);
    assert.ok(audit.tableCount>before.tableCount);
    const indexes = (await pool.query('SHOW INDEX FROM clubs'))[0];
    assert.equal(indexes.some(i=>i.Key_name==='name'),false);
    assert.deepEqual(indexes.filter(i=>i.Key_name==='club_area_name' && !i.Non_unique)
      .sort((a,b)=>a.Seq_in_index-b.Seq_in_index).map(i=>i.Column_name),['name','province','city','district']);
    assert.deepEqual(await query('SELECT match_id,club_a_id,club_b_id FROM match_affiliations ORDER BY match_id'),[
      {match_id:1,club_a_id:2,club_b_id:1},{match_id:3,club_a_id:1,club_b_id:2},{match_id:4,club_a_id:1,club_b_id:2},
    ]);
    assert.deepEqual(await query('SELECT kind,certified FROM club_details WHERE club_id=2'),[{kind:'association',certified:0}]);
    assert.deepEqual((await query('SELECT review_status FROM players WHERE id IN (5,6,7) ORDER BY id')).map(p=>p.review_status),['incomplete','pending','approved']);
    const [{team_lock_until}] = await query('SELECT team_lock_until FROM player_details WHERE player_id=1');
    assert.equal(+team_lock_until,Date.parse('2026-03-02T01:00:00Z') + 90 * 86400000);
    const seasons = await query("SELECT code,starts_at,ends_at FROM seasons WHERE code IN ('2026-S1','2027-S1') ORDER BY code");
    assert.equal(seasons.length,2);
    assert.equal(seasons[0].starts_at.toISOString(),'2025-12-31T16:00:00.000Z');
    assert.equal(seasons[0].ends_at.toISOString(),'2026-12-31T15:59:59.999Z');
    assert.equal(+seasons[1].starts_at,+seasons[0].ends_at+1);
    const snapshot = {
      audit,seasons,members:await query('SELECT * FROM club_members ORDER BY club_id,player_id'),
      details:await query('SELECT * FROM player_details ORDER BY player_id'),
      hosts:await query('SELECT * FROM event_host_history ORDER BY event_id'),
    };
    if (attempt===1) first=snapshot;
    else assert.deepEqual(snapshot,first);
    const {stdout,stderr} = await promisify(execFile)(process.execPath,['scripts/audit-release.js'],{cwd,env});
    assert.ok(!sensitive.test(stdout+stderr), '只读汇总不应包含业务明细或库名');
    assert.deepEqual(JSON.parse(stdout),audit);
  }
});
