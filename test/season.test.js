import {publicFixtures,reviewedFetch} from './fixtures-privacy.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { runInNewContext } from 'node:vm';
import { createDatabasePool } from '../database.js';
import { BEST_N_EVENTS, eventTiers, qpPlacements, qpForPlacement } from '../rules.js';
import { awardSheet } from '../features/awards.js';

// Exercise the server's rules without starting its network listener or opening
// a database. The MySQL scenario below checks the actual queries and locks.
const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const functions = source.slice(source.indexOf('async function seasonForTime'), source.indexOf('async function getPlayerGraduations'));
const { seasonForTime, awardSeasonPoints } = runInNewContext(functions + '\n({ seasonForTime, awardSeasonPoints })', {
  BEST_N_EVENTS, eventTiers, qpPlacements, qpForPlacement,
  // The isolated check exercises team attribution. Review and locking are covered below on MySQL.
  authorizeAwards:async()=>null,clean:s=>s,digest:s=>s,
  fail: (status, text) => { throw Object.assign(new Error(text), { status }); },
  integer: n => n,
  row: async (db, sql, args) => (await db.execute(sql, args))[0][0],
  rows: async (db, sql, args) => (await db.execute(sql, args))[0],
});

test('赛季边界使用北京时间，闰年末最后一毫秒仍属本年', async () => {
  const db = {
    seasons: [],
    async execute(sql, args) {
      if (sql.includes('INSERT INTO seasons')) {
        const [code, name, starts_at, ends_at, best_n] = args;
        this.seasons.push({code, name, starts_at, ends_at, best_n});
      }
      return [this.seasons.filter(s => s.starts_at <= args[0] && s.ends_at >= args[0])];
    },
  };
  const old = await seasonForTime(db, new Date('2028-12-31T15:59:59.999Z'));
  const next = await seasonForTime(db, new Date('2028-12-31T16:00:00Z'));
  assert.equal(old.code, '2028-S1');
  assert.equal(next.code, '2029-S1');
  assert.equal(old.ends_at.getTime() + 1, next.starts_at.getTime());
  assert.equal(old.best_n, 8);
});

test('手动颁分只列本级别设置的名次，T3 十六强 30 分与参与 15 分区分',async()=>{
  const sheet=tier=>awardSheet({
    transaction:run=>run({}),row:async()=>({id:1,club_id:1,tier,ended:1}),
    rows:async()=>[],canOrganizeEvent:async()=>true,digest:s=>s,
    fail:(_,message)=>{throw Error(message);}
  },1);
  await assert.rejects(sheet('T0'),/不能手动登记/);
  for (const tier of ['T1','T2','T3','T4','T5']) {
    const {options}=await sheet(tier);
    assert.deepEqual(Object.fromEntries(options.map(o=>[o.code,o.points])),eventTiers[tier].qp);
    assert.equal(options.find(o=>o.code==='top16')?.points,tier==='T3'?30:undefined);
  }
  assert.equal((await sheet('T3')).options.find(o=>o.code==='participant').points,15);
});

test('团体赛以实际出战队伍归属颁分，同队共享冠军，不同队不能并列冠军', async () => {
  const event = { id: 1, tier: 'T2', format: 'team', starts_at: new Date(0), season_id: 77 };
  const db = {
    writes: [],
    async execute(sql, args) {
      if (sql.includes('FROM matches')) {
        return [[1,2,3].map(i => ({
          a:i, b:i+3, status:i === 3 ? 'scheduled' : 'confirmed',
          team_status:'confirmed', club_a_id:10, club_b_id:20,
        }))];
      }
      if (sql.includes('FROM registrations')) return [[1,2,3,4,5,6].map(player_id => ({player_id}))];
      if (sql.includes('FROM qp_awards')) return [[{player_id:1, placement:'champion', season_id:77}]];
      if (sql.includes('INSERT INTO notices')) return [];
      assert.match(sql, /INSERT INTO qp_awards/);
      this.writes.push(args);
    },
  };
  const champion = player_id => awardSeasonPoints(db, event, null, { player_id, placement:'champion' });
  await champion(2);
  await assert.rejects(champion(4), /冠军已登记/);
  await assert.rejects(champion(3), /已有确认赛果/);
  assert.equal(db.writes.length, 1);
  assert.equal(db.writes[0][0], 77);
});

const testUrl = process.env.TEST_DATABASE_URL;
test('MySQL 8：北京时间跨年、旧赛补发、赛前拦截和并发冠军校验', {
  skip: !testUrl, timeout: 45000,
}, async t => {
  const url = new URL(testUrl);
  if (!url.pathname || url.pathname === '/') url.pathname = '/information_schema';
  const admin = createDatabasePool({ ...process.env, DATABASE_URL: url.href });
  const schema = 'qiutai_season_test_' + randomBytes(8).toString('hex');
  let pool, child, created = false;
  t.after(async () => {
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        const ended = once(child, 'exit');
        child.kill();
        await ended;
      }
      if (pool) await pool.end();
      if (created) await admin.query('DROP DATABASE ' + schema);
    } finally {
      await admin.end();
    }
  });
  await admin.query('CREATE DATABASE ' + schema + ' CHARACTER SET utf8mb4');
  created = true;
  url.pathname = '/' + schema;
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const env = { ...process.env, DATABASE_URL: url.href, HOST: '127.0.0.1', PORT: String(port), TZ: 'UTC' };
  pool = createDatabasePool(env);
  child = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const [start] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]);
  assert.match(String(start), /已启动/);
  await publicFixtures(pool);

  const query = async (sql, args = []) => (await pool.execute(sql, args))[0];
  const token = randomBytes(32).toString('hex');
  await query(`INSERT INTO players (id,nickname,admin,review_status) VALUES
    (99,'管理员',TRUE,'approved'),(1,'甲',FALSE,'approved'),(2,'乙',FALSE,'approved'),(3,'丙',FALSE,'approved')`);
  await query('INSERT INTO sessions VALUES (SHA2(?,256),99,DATE_ADD(NOW(),INTERVAL 1 HOUR))', [token]);
  const reviewer=randomBytes(32).toString('hex');
  await query("INSERT INTO players(id,nickname,admin,review_status) VALUES (100,'复核人',TRUE,'approved')");
  await query('INSERT INTO sessions VALUES (SHA2(?,256),100,DATE_ADD(NOW(),INTERVAL 1 HOUR))',[reviewer]);
  const api = async (path, data, expected = 200,session=token) => {
    const response = await reviewedFetch(pool,'http://127.0.0.1:' + port + '/api/' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + session, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await response.json();
    if (expected === null) return response.status;
    assert.equal(response.status, expected, path + ' ' + JSON.stringify(result));
    return result;
  };
  const year = new Date(Date.now() + 8 * 3600000).getUTCFullYear();
  const season = async id => (await query(
    'SELECT code FROM events e JOIN seasons s ON e.season_id=s.id WHERE e.id=?', [id]))[0].code;
  await query('UPDATE seasons SET is_active=(code=?)', [(year + 1) + '-S1']);
  assert.equal((await api('meta')).season.code, year + '-S1');
  const publish = async starts_at => (await api('events', {
    title: '跨年赛', venue: '测试馆', starts_at, deadline: starts_at, capacity: 8, club_id: 1, tier: 'T2',
  })).id;
  const boundary = Date.UTC(year + 1, 0, 1) - 8 * 3600000;
  const future = await publish(new Date(boundary).toISOString());
  assert.equal(await season(future), (year + 1) + '-S1');
  assert.equal(await season(await publish(new Date(boundary - 1).toISOString())), year + '-S1');
  assert.equal(await season(await publish((year + 2) + '-01-01T00:00:00+08:00')), (year + 2) + '-S1');
  const award = 'events/' + future + '/award-qp';
  const first = { player_id: 1, placement: 'champion' };
  const second = { player_id: 2, placement: 'champion' };
  await query('INSERT INTO registrations(event_id,player_id) VALUES (?,1),(?,2),(?,3)', [future,future,future]);
  assert.match((await api(award, first, 409)).error, /尚未开始/);

  // Simulate a pre-upgrade event carrying the wrong season but no prior awards.
  const past = (year - 1) + '-02-01 00:00:00';
  await query('UPDATE events SET starts_at=?,deadline=? WHERE id=?', [past,past,future]);
  assert.match((await api(award, first, 409)).error, /确认赛果/);
  const { insertId: match } = await query(`INSERT INTO matches(event_id,a,b,starts_at,venue,status,games)
      VALUES (?,1,2,?,'测试馆','reported','[[11,8],[11,7]]')`, [future,past]);
  assert.match((await api(award, first, 409)).error, /未完成/);
  await query("UPDATE matches SET status='confirmed',confirmed_order=1,confirmed_at=? WHERE id=?", [past,match]);
  await api(award, { awards: [first, second] }, 409);
  await api(award, { awards: [first, first] }, 400);
  await api(award, { player_id: 3, placement: 'participant' }, 409);
  assert.equal((await query('SELECT * FROM qp_awards')).length, 0);
  await api(award,first,409);
  await api('event/'+future+'/finish',{});
  const initial=await api('awards/'+future);
  assert.equal(initial.people.length,2);
  assert.equal(initial.options.some(o=>o.code==='top16'),false);
  await api(award,{player_id:1,placement:'top16'},400);
  await api(award,{player_id:1,placement:'withdraw'},409);
  const race = await Promise.all([first,second].map(item => api(award,item,null)));
  assert.deepEqual(race.slice().sort(), [200,409]);
  const [winner, other] = race[0] === 200 ? [first,second] : [second,first];
  await api(award, winner);
  assert.equal(await season(future), (year - 1) + '-S1');
  const sheet=await api('awards/'+future);
  const swap={awards:[other,{...winner,placement:'runner_up'}],reason:'核实名次顺序',version:sheet.version};
  await api(award,{...swap,version:initial.version},409);
  const review=await api(award,swap);
  assert.equal(review.review,true);
  await api(award,swap,409);
  const path='awards/'+review.id+'/approve';
  await api(path,{reply:'自己审'},403);
  assert.equal((await query("SELECT player_id FROM qp_awards WHERE placement='champion'"))[0].player_id,winner.player_id);
  const cases=await api('official/cases',undefined,200,reviewer);
  assert.ok(cases.find(c=>c.id===review.id&&c.canAct&&c.changes.includes('冠军')));
  await api(path,{reply:'已核对'},200,reviewer);
  await api(path,{reply:'已核对'},409,reviewer);
  const historical = await api('rankings?season=' + (year - 1) + '-S1');
  assert.deepEqual(historical.qp.map(p => [p.id,p.seasonQp]), [[other.player_id,100],[winner.player_id,70]]);
  assert.deepEqual((await api('rankings')).qp, []);
  await api('rankings?season=missing', undefined, 404);
  assert.equal((await query("SELECT * FROM qp_awards WHERE placement='champion'")).length, 1);

  // A legacy award with no played match must be removable but cannot be promoted.
  await query(`INSERT INTO qp_awards(season_id,event_id,player_id,track,placement,points)
    SELECT season_id,id,3,division,'participant',10 FROM events WHERE id=?`,[future]);
  const invalid=await api('awards/'+future);
  assert.ok(invalid.people.find(p=>p.id===3).withdrawOnly);
  await api(award,{player_id:3,placement:'quarterfinal',version:invalid.version,reason:'改档'},409);
  const undo={awards:invalid.people.map(p=>({player_id:p.id,placement:'withdraw'})),version:invalid.version};
  await api(award,undo,400);
  const revoke=await api(award,{...undo,reason:'核对原记录，本次误发'});
  assert.equal(revoke.review,true);
  assert.equal((await query('SELECT * FROM qp_awards')).length,3);
  const withdrawalPath='awards/'+revoke.id+'/approve';
  await api(withdrawalPath,{reply:'本人操作'},403);
  await api(withdrawalPath,{reply:'复核通过'},200,reviewer);
  await api(withdrawalPath,{reply:'重复提交'},409,reviewer);
  assert.deepEqual((await api('rankings?season=' + (year - 1) + '-S1')).qp,[]);
  assert.equal((await query("SELECT * FROM notices WHERE title='赛季名次已撤销'")).length,3);
  const cleared=await api('awards/'+future);
  assert.equal(cleared.people.length,2);
  assert.notEqual(cleared.version,initial.version);
  await api(award,{...first,version:initial.version},409);
  const reissue=await api(award,{...first,version:cleared.version,reason:'补发须复核'});
  assert.equal(reissue.review,true);
  assert.equal((await query('SELECT * FROM qp_awards')).length,0);
});
