import {publicFixtures,reviewedFetch} from './fixtures-privacy.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createDatabasePool } from '../database.js';

test('电脑端团体对抗不显示普通排赛，超过四组和九盘仍可见', async () => {
  const script = await readFile('public/app.js', 'utf8');
  const html = runInNewContext(script.slice(0, script.indexOf("document.addEventListener('click'")) + `
    state.me = { id: 42, isPlatformAdmin: true };
    state.events = [{ id: 1, title: '团体测试', format: 'team', starts_at: 1, deadline: 1 }];
    state.teamMatches = Array.from({length: 5}, (_,i) => ({ event_title: '团体对抗' + (i+1) }));
    state.matches = Array.from({length: 12}, (_,i) => ({ id: i+1, event_id: 1, status: 'scheduled', starts_at: 1 }));
    renderEventsPage();
  `, { document: { getElementById: () => ({}) } });
  assert.match(html, /安排团体对抗/);
  assert.doesNotMatch(html, /智能排赛|手动排赛/);
  assert.match(html, /团体对抗5/);
  assert.equal((html.match(/data-action="report"/g) || []).length, 12);
});

const testUrl = process.env.TEST_DATABASE_URL;
test('MySQL 8：团体禁用普通排赛，交错更正只在决定胜负的盘次回滚团体分', {
  skip: !testUrl, timeout: 45000,
}, async t => {
  const url = new URL(testUrl);
  assert.equal(url.protocol, 'mysql:');
  if (!url.pathname || url.pathname === '/') url.pathname = '/information_schema';
  const admin = createDatabasePool({ ...process.env, DATABASE_URL: url.href });
  const schema = 'qiutai_team_test_' + randomBytes(8).toString('hex');
  let pool, child, created = false;
  t.after(async () => {
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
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
  const env = { ...process.env, DATABASE_URL: url.href, HOST: '127.0.0.1', PORT: String(port) };
  pool = createDatabasePool(env);
  child = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const [start] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]);
  assert.match(String(start), /已启动/);
  await publicFixtures(pool);

  const token = randomBytes(32).toString('hex');
  const query = async (sql, args = []) => (await pool.execute(sql, args))[0];
  await query("INSERT INTO players (id,nickname,admin,review_status) VALUES (99,'计分员',TRUE,'approved')");
  await query("INSERT INTO sessions VALUES (SHA2(?,256),99,DATE_ADD(NOW(),INTERVAL 1 HOUR))", [token]);
  const post = async (path, data = {}, expected = 200, auth = token) => {
    const response = await reviewedFetch(pool,'http://127.0.0.1:' + port + '/api/' + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const body = await response.json();
    assert.equal(response.status, expected, path + ' ' + JSON.stringify(body));
    return body;
  };
  const get = async (path,auth=token) => {
    const response = await reviewedFetch(pool,'http://127.0.0.1:' + port + '/api/' + path,{headers:{Authorization:'Bearer ' + auth}});
    const body = await response.json();
    assert.equal(response.status,200,path+' '+JSON.stringify(body));
    return body;
  };

  for (const club of [11, 12, 13, 14]) {
    await query('INSERT INTO clubs (id,name) VALUES (?,?)', [club, '测试馆' + club]);
    for (let i = 1; i <= 3; i++) {
      const id = club * 10 + i;
      await query("INSERT INTO players (id,nickname,club_id,review_status) VALUES (?,?,?,'approved')", [id, '测试' + id, club]);
    }
  }
  async function arrange(a, b) {
    const { insertId } = await query(
      "INSERT INTO events (title,venue,starts_at,deadline,capacity,format,club_id) VALUES (?, '测试馆',NOW(),NOW(),6,'team',?)",
      ['对抗' + a, a]
    );
    await query('INSERT INTO registrations (event_id,player_id) SELECT ?,id FROM players WHERE club_id IN (?,?)', [insertId,a,b]);
    const prefix = 'events/' + insertId + '/';
    const pairs = [1,2,3].map(i => ({ a: a*10+i, b: b*10+i }));
    for (const action of ['pair', 'auto-pair']) {
      const denied = await post(prefix + action, pairs[0], 409);
      assert.match(denied.error, /团体赛/);
    }
    const { team_match_id: teamId } = await post(prefix + 'team-matches', {
      club_a_id: a, club_b_id: b, total_rubbers: 3, pairs,
    });
    const rubbers = await query('SELECT id,team_match_id FROM matches WHERE event_id=? ORDER BY rubber_no', [insertId]);
    assert.equal(rubbers.length, 3);
    assert.ok(rubbers.every(r => r.team_match_id === teamId));
    return { teamId, paths: rubbers.map(r => 'matches/' + r.id + '/') };
  }
  const ab = await arrange(11, 12);
  const cd = await arrange(13, 14);
  const win = [[11, 8], [11, 4]], lose = [[9, 11], [8, 11]];
  const revision = async path => {
    const state = await query('SELECT revision FROM score_state WHERE match_id=?',[Number(path.split('/')[1])]);
    return state[0]?.revision ?? 0;
  };
  const record = async path => {
    await post(path + 'report', { games: win, expected:await revision(path) });
    await post(path + 'confirm', {expected:await revision(path)});
  };
  const correct = async (path, games) => post(path + 'correct', {games,expected:await revision(path),reason:'核实局分'});
  const reviewer = randomBytes(32).toString('hex');
  await query("INSERT INTO players(id,nickname,admin,review_status) VALUES(98,'复核员',TRUE,'approved')");
  await query("INSERT INTO sessions VALUES (SHA2(?,256),98,DATE_ADD(NOW(),INTERVAL 1 HOUR))",[reviewer]);
  const review = async path=>{
    const [pending]=await query("SELECT id FROM casework WHERE kind='correction' AND object_id=? AND status='pending'",[Number(path.split('/')[1])]);
    await post('official/'+pending.id+'/approve',{reply:'核验原始记录后同意补赛'},200,reviewer);
  };
  const team = async id => (await query('SELECT * FROM team_matches WHERE id=?', [id]))[0];
  const elo = async () => (await query('SELECT team_elo FROM clubs WHERE id BETWEEN 11 AND 14 ORDER BY id')).map(c => c.team_elo);
  await record(ab.paths[0]);
  await record(ab.paths[1]);
  await record(cd.paths[0]);
  await record(cd.paths[1]);
  const before = await team(cd.teamId);
  assert.equal(before.status, 'confirmed');
  await record(ab.paths[2]);
  await correct(ab.paths[2], [[11,8],[11,7]]);
  assert.deepEqual(await team(cd.teamId), before);
  assert.deepEqual(await elo(), [1516,1484,1516,1484]);
  await correct(ab.paths[2], lose);
  assert.equal((await team(ab.teamId)).club_b_wins, 1);
  assert.deepEqual(await elo(), [1516,1484,1516,1484]);

  // Changing the original decisive rubber moves settlement to the final rubber.
  await correct(ab.paths[1], lose);
  assert.equal((await team(ab.teamId)).winner_club_id, 12);
  assert.deepEqual(await elo(), [1484,1516,1516,1484]);
  assert.deepEqual(await team(cd.teamId), before);
  await correct(ab.paths[1], win);
  assert.equal((await team(ab.teamId)).winner_club_id, 11);
  assert.deepEqual(await elo(), [1516,1484,1516,1484]);
  assert.deepEqual(await team(cd.teamId), before);
  assert.equal((await query('SELECT COUNT(*) AS n FROM rating_ledger'))[0].n, 10);

  await t.test('旧赛事可用手机查看按主战分队和团体比分，结赛时停打未录分的余盘',async()=>{
    const event=(await team(cd.teamId)).event_id;
    const old=await get('team/'+event);
    assert.ok(old.legacy);
    assert.equal(old.teams.length,2);
    assert.equal(old.duels[0].club_a_wins,2);
    await post('team/'+event+'/finish');
    assert.ok((await get('team/'+event)).event.ended_at);
    assert.equal((await query('SELECT status FROM matches WHERE team_match_id=? AND rubber_no=3',[cd.teamId]))[0].status,'void');
  });

  await t.test('办赛分按实际完赛人数，跨馆与新人分不随换馆迁移，峰值按一年滚动',async()=>{
    await query("INSERT INTO club_members(club_id,player_id) SELECT club_id,id FROM players WHERE club_id IS NOT NULL");
    const scores = async id=>(await get('clubs')).find(c=>c.id===id);
    const original = await scores(11);
    assert.equal(original.memberCount,3);
    assert.equal(original.qualifiedCount,3);
    assert.equal(original.calibratedNewPlayers,3);
    assert.equal(original.crossClubMatches,3);
    assert.equal(original.influenceScore,69);
    await query("INSERT INTO event_control(event_id,ended_at) SELECT event_id,NOW(3) FROM team_matches WHERE id=?",[ab.teamId]);
    assert.equal((await scores(11)).influenceScore,117);
    await query('UPDATE players SET club_id=14 WHERE id=111');
    assert.equal((await scores(11)).influenceScore,117);
    assert.equal((await scores(11)).qualifiedCount,2);
    await query("UPDATE matches SET confirmed_at=DATE_SUB(NOW(3),INTERVAL 13 MONTH) WHERE team_match_id=?",[ab.teamId]);
    await query("UPDATE event_control SET ended_at=DATE_SUB(NOW(3),INTERVAL 13 MONTH)");
    assert.equal((await scores(11)).influenceScore,0);
    const old = randomBytes(32).toString('hex');
    await query("INSERT INTO sessions VALUES (SHA2(?,256),111,DATE_ADD(NOW(),INTERVAL 1 HOUR))",[old]);
    await query('UPDATE players SET peak_rating_12m=2000 WHERE id=111');
    const current = (await query('SELECT rating FROM players WHERE id=111'))[0].rating;
    assert.equal((await get('events',old))[0].entryRating,current);
  });

  await t.test('按队报名、领队授权、确认补人、候补顺延、同馆对抗与余盘恢复',async t=>{
    const memberTokens = {};
    await query("INSERT INTO clubs(id,name) VALUES(15,'团体新馆')");
    for(let i=201;i<=213;i++) {
      const auth=memberTokens[i]=randomBytes(32).toString('hex');
      await query("INSERT INTO players(id,nickname,club_id,review_status) VALUES (?,?,15,'approved')",[i,'队员'+i]);
      await query("INSERT INTO sessions VALUES (SHA2(?,256),?,DATE_ADD(NOW(),INTERVAL 1 HOUR))",[auth,i]);
      await query('INSERT INTO club_members(club_id,player_id) VALUES (15,?)',[i]);
    }
    const data={title:'同馆对抗',format:'team',team_mode:true,capacity:2,team_limit:2,team_min:3,tier:'T1',
      club_id:15,venue:'测试场',starts_at:new Date(Date.now()+7200000),deadline:new Date(Date.now()+3600000)};
    await post('events',{...data,team_fill_hours:1},400);
    const {id} = await post('events',data);
    const path = 'team/'+id;
    const doAs = (who,action,values,status=200)=>post(path+'/'+action,values,status,memberTokens[who]);
    const view = ()=>get(path);
    const teamState = async squad=>(await view()).teams.find(t=>t.id===squad)?.state;
    await post('events/'+id+'/join',{waiver_agreed:true},409);
    await doAs(201,'create',{club:15,leader:201,name:'越权'},403);
    const build = async leader=>{
      const {id:squad} = await post(path+'/create',{club:15,leader,name:'队'+leader});
      assert.equal(await teamState(squad),'forming');
      for(let i=leader;i<leader+3;i++){
        await doAs(leader,'invite',{squad,player:i});
        if(i===201) await doAs(i,'accept',{squad},400);
        await doAs(i,'accept',{squad,waiver_agreed:true});
      }
      return squad;
    };
    const a=await build(201),b=await build(204),c=await build(207),d=await build(210);
    assert.equal(await teamState(a),'confirmed');
    assert.equal(await teamState(c),'waiting');
    assert.equal((await view()).occupied,2);
    assert.equal((await get('events')).find(e=>e.id===id).enrolled,2);
    await doAs(201,'invite',{squad:b,player:213},403);
    await doAs(204,'invite',{squad:b,player:201});
    await doAs(201,'accept',{squad:b,waiver_agreed:true},409);
    await doAs(202,'leave',{squad:a});
    assert.equal(await teamState(a),'filling');
    await doAs(201,'invite',{squad:a,player:202});
    await doAs(202,'accept',{squad:a,waiver_agreed:true});
    assert.equal(await teamState(a),'confirmed');
    await doAs(205,'leave',{squad:b});
    await query("UPDATE team_squads SET until_at=NOW(3)-INTERVAL 1 SECOND WHERE id=?",[b]);
    assert.equal(await teamState(c),'offered');
    await query("UPDATE team_squads SET until_at=NOW(3)-INTERVAL 1 SECOND WHERE id=?",[c]);
    assert.equal(await teamState(d),'offered');
    await doAs(207,'take',{squad:c},409);
    await doAs(211,'take',{squad:d},403);
    await doAs(210,'take',{squad:d});
    assert.equal(await teamState(d),'confirmed');
    await doAs(201,'invite',{squad:a,player:213});
    await doAs(213,'accept',{squad:a,waiver_agreed:true});
    const pairs=[0,1,2].map(n=>({a:201+n,b:210+n}));
    await post(path+'/schedule',{a,b:d,pairs},409);
    await query('UPDATE events SET deadline=NOW(3)-INTERVAL 1 MINUTE,starts_at=NOW(3) WHERE id=?',[id]);
    await doAs(213,'leave',{squad:a},409);
    await doAs(201,'schedule',{a,b:d,pairs},403);
    const duel=(await post(path+'/schedule',{a,b:d,pairs})).team_match_id;
    const line=await query('SELECT id FROM matches WHERE team_match_id=? ORDER BY rubber_no',[duel]);
    const paths=line.map(g=>'matches/'+g.id+'/');
    const changed=[{a:213,b:210},...pairs.slice(1)];
    await post(path+'/schedule',{a,b:d,duel,pairs:changed,original:pairs});
    await post(path+'/schedule',{a,b:d,duel,pairs:changed,original:pairs},409);
    await post(paths[0]+'report',{games:win,expected:0},409);
    await post(path+'/schedule',{a,b:d,duel,pairs,original:changed});
    await record(paths[0]);
    await post(path+'/schedule',{a,b:d,duel,pairs:changed,original:pairs},409);
    await record(paths[1]);
    assert.equal((await team(duel)).status,'confirmed');
    assert.equal((await query('SELECT status FROM matches WHERE id=?',[line[2].id]))[0].status,'void');
    await post(paths[2]+'report',{games:win},409);
    await correct(paths[1],lose);
    assert.equal((await team(duel)).status,'scheduled');
    assert.equal((await query('SELECT status FROM matches WHERE id=?',[line[2].id]))[0].status,'scheduled');
    await record(paths[2]);
    await post(path+'/finish');
    await post(path+'/schedule',{a,b:d,pairs},409);
    const scored=(await get('clubs')).find(c=>c.id===15);
    assert.equal(scored.teamElo,1500);
    assert.equal(scored.crossClubMatches,0);
    assert.equal(scored.completedEntries,6);
    assert.equal(scored.calibratedNewPlayers,6);
    const locks=await query('SELECT player_id FROM player_details WHERE player_id>=201 AND team_lock_until>NOW(3)');
    assert.equal(locks.length,6);
    assert.ok(!locks.some(r=>r.player_id===213));

    const practice = await post('events',{...data,tier:'T0',title:'临时练习'});
    const practicePath='team/'+practice.id;
    const side=async leader=>{
      const squad=(await post(practicePath+'/create',{club:15,leader,name:'友谊队'+leader})).id;
      for (const player of [leader,leader+1,leader+2]) {
        await post(practicePath+'/invite',{squad,player},200,memberTokens[leader]);
        await post(practicePath+'/accept',{squad},200,memberTokens[player]);
      }
      return squad;
    };
    const x=await side(201),y=await side(210);
    await query('UPDATE events SET deadline=NOW(3)-INTERVAL 1 MINUTE,starts_at=NOW(3) WHERE id=?',[practice.id]);
    const practiceDuel=(await post(practicePath+'/schedule',{a:x,b:y,pairs})).team_match_id;
    const practiceGames=await query('SELECT id FROM matches WHERE team_match_id=? ORDER BY rubber_no',[practiceDuel]);
    const paths0=practiceGames.map(g=>'matches/'+g.id+'/');
    await query("INSERT INTO officials(event_id,player_id,duty,scope,granted_by) VALUES (?,213,'score','event',99)",[practice.id]);
    await record(paths0[0]);
    await record(paths0[1]);
    assert.equal((await team(practiceDuel)).status,'confirmed');
    await post(practicePath+'/finish');
    assert.equal((await correct(paths0[1],lose)).review,true);
    assert.ok((await get(practicePath)).event.ended_at);
    await review(paths0[1]);
    const resumed=(await get(practicePath)).event;
    assert.ok(resumed.resumed);
    assert.equal(resumed.ended_at,null);
    assert.equal((await team(practiceDuel)).status,'scheduled');
    await post(practicePath+'/schedule',{a:x,b:y,pairs},409);
    await post(paths0[2]+'report',{games:win},403,memberTokens[213]);
    await record(paths0[2]);
    await post(practicePath+'/finish');
    const after=(await get('clubs')).find(c=>c.id===15);
    for (const key of ['teamElo','clubPower','influenceScore','completedEntries','calibratedNewPlayers']) assert.equal(after[key],scored[key]);
    assert.equal((await query('SELECT COUNT(*) n FROM rating_ledger l JOIN matches m ON m.id=l.match_id WHERE m.event_id=?',[practice.id]))[0].n,0);

    await t.test('按队报名的交流赛弃权保留真实胜盘，停打余盘，改判不丢裁定',async()=>{
      const fresh=await post('events',{...data,tier:'T0',title:'团体赛弃权'});
      const route='team/'+fresh.id;
      const ids=[];
      for (const leader of [201,210]) {
        const squad=(await post(route+'/create',{club:15,leader,name:'队'+leader})).id;
        ids.push(squad);
        for (const player of [leader,leader+1,leader+2]) {
          await post(route+'/invite',{squad,player},200,memberTokens[leader]);
          await post(route+'/accept',{squad},200,memberTokens[player]);
        }
      }
      await query('UPDATE events SET deadline=NOW(3)-INTERVAL 1 MINUTE WHERE id=?',[fresh.id]);
      const match=(await post(route+'/schedule',{a:ids[0],b:ids[1],pairs})).team_match_id;
      const games=await query('SELECT id FROM matches WHERE team_match_id=? ORDER BY rubber_no',[match]);
      const ruling={matchId:games[1].id,player:211,kind:'absent',reason:'未到场',expected:0};
      await post(route+'/judge',ruling,409);
      await query('UPDATE events SET starts_at=NOW(3) WHERE id=?',[fresh.id]);
      await post(route+'/judge',ruling,403,memberTokens[201]);
      await post(route+'/judge',{...ruling,partial:[[0,0]]},400);
      await post(route+'/judge',ruling);
      assert.equal((await team(match)).club_a_wins,1);
      assert.equal((await get(route,memberTokens[213])).rulings.length,0);
      const path='matches/'+games[0].id+'/';
      await record(path);
      const state=async()=> (await query('SELECT status FROM matches WHERE team_match_id=? ORDER BY rubber_no',[match])).map(g=>g.status);
      assert.deepEqual(await state(),['confirmed','void','void']);
      await correct(path,lose);
      assert.deepEqual(await state(),['confirmed','void','scheduled']);
      await record('matches/'+games[2].id+'/');
      await post(route+'/finish');
      assert.equal((await team(match)).club_a_wins,2);
      assert.equal((await team(match)).club_b_wins,1);
      assert.equal((await get('clubs')).find(c=>c.id===15).teamElo,1500);
      assert.equal((await query('SELECT COUNT(*) n FROM rating_ledger l JOIN matches m ON m.id=l.match_id WHERE m.event_id=?',[fresh.id]))[0].n,0);
    });

    await t.test('处罚重试无重复、停赛不能扩权、复核恢复后仅保留余下处罚',async()=>{
      await query('UPDATE clubs SET owner_id=201 WHERE id=15');
      const penalty={request_id:'case-001',reason:'核实处罚',penalty_points:50,star_deduction:2,suspend_days:30};
      const attempts=await Promise.all([post('clubs/15/penalize',penalty),post('clubs/15/penalize',penalty)]);
      assert.equal(attempts[0].id,attempts[1].id);
      const penaltyId=attempts[0].id;
      await post('clubs/15/penalize',{...penalty,reason:'不一致'},409);
      await post('events',data,403);
      await post('clubs/15/admins/213/grant',{},403,memberTokens[201]);
      await post('clubs/15/penalize',{reason:'单独扣分',penalty_points:10,star_deduction:0,suspend_days:0});
      const history=await get('clubs/15/penalties',memberTokens[201]);
      assert.equal(history.length,2);
      assert.ok(history[1].effective_until);
      assert.equal(history[1].canRevoke,false);
      const path='clubs/15/penalties/'+penaltyId+'/revoke';
      await post(path,{reason:'撤销'},403,memberTokens[201]);
      await post(path,{reason:'复核通过'});
      assert.ok((await post(path,{reason:'复核通过'})).repeated);
      const restored=(await get('clubs')).find(c=>c.id===15);
      assert.equal(restored.penalty_points,10);
      assert.equal(restored.star_deduction,0);
      assert.equal(restored.suspended,false);
      assert.equal(restored.influenceScore,after.influenceScore-10);
      await post('clubs/15/admins/213/grant',{},200,memberTokens[201]);
    });
  });

  await t.test('赛后改判仅重开未决的原对抗，其他场和原赛季分保留',async()=>{
    const event=(await team(cd.teamId)).event_id;
    const unrelated=await team(ab.teamId);
    await query(`INSERT INTO qp_awards(season_id,event_id,player_id,track,placement,points)
      SELECT id,?,131,'精英公开组 Open','champion',40 FROM seasons ORDER BY id LIMIT 1`,[event]);
    const awards=()=>query('SELECT * FROM qp_awards WHERE event_id=?',[event]);
    const before=await awards();
    assert.equal(before.length,1);
    assert.equal((await correct(cd.paths[1],lose)).review,true);
    await review(cd.paths[1]);
    assert.equal((await team(cd.teamId)).status,'scheduled');
    assert.equal((await get('team/'+event)).event.ended_at,null);
    assert.deepEqual(await team(ab.teamId),unrelated);
    assert.deepEqual(await awards(),before);
    await post('events/'+event+'/team-matches',{club_a_id:13,club_b_id:14},409);
    await record(cd.paths[2]);
    await post('team/'+event+'/finish');
    assert.equal((await team(cd.teamId)).winner_club_id,13);
    assert.deepEqual(await team(ab.teamId),unrelated);
    assert.deepEqual(await awards(),before);
    assert.equal((await get('clubs')).find(c=>c.id===13).hostedEvents,0);
  });

  await t.test('决胜盘伤退双人裁定，复核单次生效，赛后重算保持原顺序且无个人流水',async()=>{
    for (const c of [16,17]) {
      await query('INSERT INTO clubs(id,name) VALUES (?,?)',[c,'裁定测试馆'+c]);
      for(let i=1;i<=3;i++) {
        await query("INSERT INTO players(id,nickname,club_id,review_status) VALUES (?,?,?,'approved')",[c*10+i,'球员'+i,c]);
      }
    }
    const fixture=await arrange(16,17);
    const event=(await team(fixture.teamId)).event_id;
    const route='team/'+event;
    const ids=fixture.paths.map(path=>Number(path.split('/')[1]));
    const holder=randomBytes(32).toString('hex');
    await query("INSERT INTO sessions VALUES (SHA2(?,256),163,DATE_ADD(NOW(),INTERVAL 1 HOUR))",[holder]);
    await query('UPDATE clubs SET owner_id=163 WHERE id=16');
    await record(fixture.paths[0]);
    await post(fixture.paths[1]+'report',{games:lose,expected:0});
    const judge={kind:'retired',matchId:ids[2],player:173,reason:'中途退出',partial:[[11,9],[3,5]],expected:0};
    await post(route+'/judge',{...judge,matchId:ids[1],player:172,expected:1},409);
    await post(fixture.paths[1]+'confirm',{expected:1});
    await query('INSERT INTO event_control(event_id,double_check) VALUES (?,1) ON DUPLICATE KEY UPDATE double_check=1',[event]);
    await post(route+'/judge',judge,403,holder);
    await post(route+'/judge',{...judge,expected:1},409);
    await post(route+'/judge',{...judge,player:999},400);
    await post(route+'/judge',{...judge,partial:win},400);
    assert.ok((await post(route+'/judge',judge)).pending);
    await post(route+'/finish',{},409);
    const check={matchId:ids[2],expected:1};
    await post(route+'/approve-judgment',check,403);
    await post(route+'/approve-judgment',check,403,holder);
    await post(route+'/return-judgment',{...check,reason:'核对左右顺序'},200,reviewer);
    await post(route+'/approve-judgment',check,409,reviewer);
    await post(route+'/judge',{...judge,expected:2});
    await post(route+'/approve-judgment',{...check,expected:3},200,reviewer);
    await post(route+'/approve-judgment',{...check,expected:3},409,reviewer);
    await post(fixture.paths[2]+'report',{games:win,expected:4},409);
    await post(route+'/finish');
    const ruled=await team(fixture.teamId);
    assert.deepEqual([ruled.club_a_wins,ruled.club_b_wins,ruled.winner_club_id],[2,1,16]);
    const score=async()=> (await query('SELECT team_elo FROM clubs WHERE id IN (16,17) ORDER BY id')).map(c=>c.team_elo);
    assert.deepEqual(await score(),[1516,1484]);
    const rows=await query('SELECT status,games,confirmed_order FROM matches WHERE id=?',[ids[2]]);
    assert.deepEqual(rows,[{status:'void',games:null,confirmed_order:null}]);
    assert.equal((await query('SELECT COUNT(*) n FROM rating_ledger WHERE match_id=?',[ids[2]]))[0].n,0);
    assert.equal((await query('SELECT COUNT(*) n FROM player_details WHERE player_id IN (163,173) AND team_lock_until>NOW(3)'))[0].n,2);
    assert.deepEqual((await get(route)).rulings[0].partial,judge.partial);
    assert.equal((await get('players/173')).played,0);
    const guest=randomBytes(32).toString('hex');
    await query("INSERT INTO sessions VALUES (SHA2(?,256),171,DATE_ADD(NOW(),INTERVAL 1 HOUR))",[guest]);
    assert.equal((await get(route,guest)).rulings[0].reason,undefined);
    await correct(fixture.paths[0],[[11,7],[11,4]]);
    assert.deepEqual(await team(fixture.teamId),ruled);
    assert.deepEqual(await score(),[1516,1484]);
    await correct(fixture.paths[0],lose);
    await review(fixture.paths[0]);
    assert.deepEqual(await score(),[1484,1516]);
    assert.equal((await team(fixture.teamId)).club_a_wins,1);
    assert.equal((await team(fixture.teamId)).club_b_wins,2);
    assert.equal((await query('SELECT COUNT(*) n FROM rating_ledger WHERE match_id=?',[ids[2]]))[0].n,0);
    assert.equal((await query('SELECT COUNT(*) n FROM team_rulings WHERE match_id=?',[ids[2]]))[0].n,1);
  });
});
