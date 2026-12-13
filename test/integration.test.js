import {publicFixtures,reviewedFetch} from './fixtures-privacy.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { promisify } from 'node:util';
import { createDatabasePool } from '../database.js';

const database = process.env.TEST_DATABASE_URL;

test('MySQL 8：双轨积分、俱乐部一赛双算、反作弊与合规全流程', { skip: !database, timeout: 45000 }, async t => {
  const schema = 'qiutai_test_' + randomBytes(8).toString('hex');
  const scoped = new URL(database);
  assert.equal(scoped.protocol, 'mysql:', 'TEST_DATABASE_URL must refer to a MySQL test server');
  if (!scoped.pathname || scoped.pathname === '/') scoped.pathname = '/information_schema';
  const adminConnection = createDatabasePool({ ...process.env, DATABASE_URL: scoped.href });
  let pool;
  let child;
  let createdDatabase = false;
  async function stopServer() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  t.after(async () => {
    try {
      await stopServer();
      if (pool) await pool.end();
      if (createdDatabase) await adminConnection.query('DROP DATABASE ' + schema);
    } finally {
      await adminConnection.end();
    }
  });
  await adminConnection.query('CREATE DATABASE ' + schema + ' CHARACTER SET utf8mb4');
  createdDatabase = true;
  scoped.pathname = '/' + schema;
  pool = createDatabasePool({ ...process.env, DATABASE_URL: scoped.href });

  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  async function startServer(databaseEnv) {
    child = spawn(process.execPath, ['server.js'], {
      env: {
        ...process.env, ...databaseEnv, HOST: '127.0.0.1', PORT: String(port), TZ: 'Asia/Shanghai',
        WECHAT_TRUST_CLOUD_IDENTITY: 'true', DEV_WECHAT_LOGIN: 'false', WECHAT_APPID: '', WECHAT_SECRET: '',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const [output] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]);
    assert.match(String(output), /已启动/);

  }
  await startServer({ DATABASE_URL: scoped.href });
  await publicFixtures(pool);

  const base = 'http://127.0.0.1:' + port;
  async function api(path, data, cookie, expected = 200) {
    const headers = cookie ? { Cookie: cookie } : {};
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    const response = await reviewedFetch(pool,base + '/api/' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers,
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const result = await response.json();
    if (expected !== null) assert.equal(response.status, expected, path + ' ' + JSON.stringify(result));
    return { result, response };
  }

  // 1. Verify HTML & Meta & seeded flagship club & season
  assert.match(await (await reviewedFetch(pool,base)).text(), /球台/);
  const meta = (await api('meta')).result;
  assert.equal(meta.season.code, new Date(Date.now()+8*3600000).getUTCFullYear()+'-S1');
  assert.equal(meta.startingLevels.length, 6);
  assert.equal(meta.wechatPhoneConfigured, false);
  const initialClubs = (await api('clubs')).result;
  assert.equal(initialClubs.length, 1);
  assert.equal(initialClubs[0].starLevel, 3);
  const flagshipId = initialClubs[0].id;

  // 2. Register players + admin promotion + approval with external override
  const details = { real_name: '测试选手', phone: '13900000000', initial_rating: 1350, gender: 'M', city: '徐州市' };
  async function register(nickname, points = 1350, extra = {}) {
    const { response } = await api('register', {
      ...details,
      initial_rating: points,
      nickname,
      email: nickname + '@example.test',
      password: 'local-password',
      ...extra,
    });
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const { result } = await api('me', undefined, cookie);
    assert.equal(result.review_status, 'approved');
    assert.equal(result.role, 'player');
    return { cookie, id: result.id };
  }

  const admin = await register('admin', 1600, { club_id: flagshipId });
  await promisify(execFile)(process.execPath, ['scripts/grant-admin.js', 'admin@example.test'], {
    env: { ...process.env, DATABASE_URL: scoped.href },
  });

  const a = await register('alpha', 1350, { club_id: flagshipId, city: '徐州市' });
  const b = await register('beta', 1350, { club_id: flagshipId, city: '徐州市' });
  const c = await register('gamma', 1350, { city: '南京市' });
  const sandbag = await register('sandbag', 1350, { club_id: flagshipId, city: '徐州市' });

  assert.deepEqual((await api('reviews', undefined, admin.cookie)).result, []);
  const flag = { nickname: 'alpha', phone: details.phone };
  await api('reviews/flag', flag, b.cookie, 403);
  await api('reviews/flag', { ...flag, nickname: 'admin' }, admin.cookie, 403);
  await api('reviews/flag', { ...flag, phone: '13800000000' }, admin.cookie, 409);
  await api('reviews/flag', flag, admin.cookie);
  await api('clubs', { name: '异常' }, a.cookie, 403);
  assert.deepEqual((await api('reviews', undefined, admin.cookie)).result.map(p => p.id), [a.id]);
  await api(`reviews/${a.id}/reject`, { reason: '请核对手机号' }, admin.cookie);
  await api('reapply', { ...details, phone: '13800000000' }, a.cookie);
  assert.equal((await api('me', undefined, a.cookie)).result.review_status, 'pending');
  await api(`reviews/${a.id}/approve`, { override_rating: 1520 }, admin.cookie);
  assert.equal((await api('me', undefined, a.cookie)).result.rating, 1520);

  await api('reapply', details, b.cookie, 409);
  await api(`reviews/${b.id}/approve`, {}, admin.cookie, 409);

  async function decide(request,actor,action='approve',expected=200) {
    return (await api(`club-requests/${request.id}/${action}`, action === 'reject' ? { reason: '补充信息' } : {}, actor.cookie,expected)).result;
  }
  async function requests(actor) { return (await api('club-requests',undefined,actor.cookie)).result; }
  async function membership(actor, reviewer) {
    const req = (await requests(actor)).find(x => x.mine && x.kind === 'join' && x.status === 'pending');
    assert.ok(req);
    assert.equal((await api('me',undefined,actor.cookie)).result.club_id,null);
    await decide(req,reviewer);
    const me=(await api('me',undefined,actor.cookie)).result;
    assert.equal(me.club_id,null);
    assert.ok(me.memberClubIds.includes(req.club_id));
    await api('community/primary',{club_id:req.club_id},actor.cookie);
  }
  const own=(await requests(admin)).find(r=>r.mine);
  await decide(own,admin,'approve',403);
  await decide(own,admin,'cancel');
  for (const actor of [a,b,sandbag]) await membership(actor,admin);
  // 3. Create second club & test 90-day transfer cooldown
  const creation = (
    await api(
      'clubs',
      { name: '彭城民间战队', org_type: 'club', province: '江苏省', city: '南京市', table_count: 0 },
      c.cookie
    )
  ).result;
  assert.equal(creation.status,'pending');
  assert.equal((await api('clubs')).result.length,1);
  assert.equal((await api('me',undefined,c.cookie)).result.role,'player');
  await decide(creation,c,'approve',403);
  assert.ok((await requests(admin)).some(r => r.id === creation.id && r.canReview));
  const created = await decide(creation,admin);
  await decide(creation,admin,'approve',409);
  const club2 = (await api('clubs')).result.find(x => x.id === created.club_id);
  assert.equal(club2.table_count, 0);
  assert.deepEqual((await api('me',undefined,c.cookie)).result.managedClubIds,[club2.id]);
  assert.equal((await api('me',undefined,c.cookie)).result.club_id,null);
  await api('community/primary',{club_id:club2.id},c.cookie);
  await api('community/primary',{club_id:flagshipId},c.cookie,409);

  // 4. Compliance redline checks when publishing events
  const futureStart = new Date(Date.now() + 120000).toISOString();
  const futureDeadline = new Date(Date.now() + 60000).toISOString();

  // T1 cash prohibited (400)
  await api(
    'events',
    {
      title: '违规现金周赛',
      venue: '一号台',
      tier: 'T1',
      club_id: flagshipId,
      capacity: 8,
      starts_at: futureStart,
      deadline: futureDeadline,
      reward_type: 'sponsored_cash',
      cash_pool_yuan: 500,
    },
    admin.cookie,
    400
  );

  // 1-star club owner trying to host T3 city league rejected (403)
  await api(
    'events',
    {
      title: '跨级城际赛',
      venue: '球馆',
      tier: 'T3',
      club_id: club2.id,
      capacity: 8,
      starts_at: futureStart,
      deadline: futureDeadline,
    },
    c.cookie,
    403
  );

  // Valid T2 U1600 Singles event & T2 Team event
  const evSingles = (
    await api(
      'events',
      {
        title: '周末 U1600 分级赛',
        venue: '广盛中心',
        tier: 'T2',
        format: 'singles',
        division: '进阶组 U1600',
        club_id: flagshipId,
        capacity: 2,
        starts_at: futureStart,
        deadline: futureDeadline,
        fee_yuan: 30,
        reward_type: 'supplies',
      },
      admin.cookie
    )
  ).result;

  // 5. Health waiver mandatory + peak rating sandbagging lock + concurrency race
  const createdEvent = (await api('events')).result.find(event => event.id === evSingles.id);
  assert.equal(createdEvent.insurance_yuan, 0);
  for (const waiver_agreed of [undefined, false, 'false', 'true', 1]) {
    await api(`events/${evSingles.id}/join`, {waiver_agreed}, a.cookie, 400);
  }
  await pool.execute('UPDATE players SET peak_rating_12m=1750, rating=1550 WHERE id=?', [sandbag.id]);
  await api(`events/${evSingles.id}/join`, { waiver_agreed: true }, sandbag.cookie, 409);

  await api(`events/${evSingles.id}/join`, { waiver_agreed: true }, a.cookie);
  const joinRace = await Promise.all([
    api(`events/${evSingles.id}/join`, { waiver_agreed: true }, b.cookie, null),
    api(`events/${evSingles.id}/join`, { waiver_agreed: true }, c.cookie, null),
  ]);
  assert.deepEqual(joinRace.map(r => r.response.status).sort(), [200, 409]);
  const joinedOpp = joinRace[0].response.ok ? b : c;
  await api(`events/${evSingles.id}/roster`, undefined, a.cookie, 403);
  await api(`events/${evSingles.id}/roster`, undefined, admin.cookie);

  // Close deadline & run auto-pair
  await pool.execute('UPDATE events SET starts_at=UTC_TIMESTAMP(),deadline=UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id=?', [evSingles.id]);
  await api(`events/${evSingles.id}/auto-pair`, {}, a.cookie, 403);
  const paired = (await api(`events/${evSingles.id}/auto-pair`, {}, admin.cookie)).result;
  assert.equal(paired.createdCount, 1);

  const [m1] = (await api('matches')).result;
  await api(`matches/${m1.id}/report`, { games: [[11, 5], [11, 6]] }, admin.cookie);
  const confirmations = await Promise.all([
    api(`matches/${m1.id}/confirm`, {}, admin.cookie, null),
    api(`matches/${m1.id}/confirm`, {}, admin.cookie, null),
  ]);
  assert.deepEqual(confirmations.map(r => r.response.status).sort(), [200, 409]);
  const [ledger] = await pool.execute('SELECT player_id FROM rating_ledger WHERE match_id=? ORDER BY player_id', [m1.id]);
  assert.deepEqual(ledger.map(r => r.player_id), [a.id, joinedOpp.id].sort((x, y) => x - y));

  const rankings1 = (await api('rankings')).result;
  assert.deepEqual(rankings1.qr, []);
  const aRank1 = (await api('me/card',undefined,a.cookie)).result;
  assert.equal(aRank1.played,1);
  assert.ok(aRank1.rating > 1520);
  assert.ok(aRank1.rd < 220);

  // 6. Test 30-day repeat opponent decay (4th match gets 0.5x) + score correction rollback/replay
  const pairPath=`events/${evSingles.id}/pair`;
  const forward={a:a.id,b:joinedOpp.id}, reverse={a:joinedOpp.id,b:a.id};
  await api(pairPath, reverse, admin.cookie,409);
  await api(pairPath, {...forward,allow_rematch:true}, admin.cookie,409);
  const rematch = last => ({...forward,allow_rematch:true,rematch_after:last});
  const repeat=await Promise.all([1,2].map(()=>api(pairPath,rematch(m1.id),admin.cookie,null)));
  assert.deepEqual(repeat.map(r=>r.response.status).sort(),[200,409]);
  const secondPair=repeat.find(r=>r.response.ok).result;
  await api(pairPath,{...rematch(m1.id),...reverse},admin.cookie,409);
  const thirdPair=(await api(pairPath,rematch(secondPair.id),admin.cookie)).result;
  await api(pairPath,rematch(thirdPair.id),admin.cookie);
  const roster=(await api(`events/${evSingles.id}/roster`,undefined,admin.cookie)).result;
  assert.deepEqual(roster.map(p=>Number(p.paired_count)),[4,4]);

  const extraMatches = (await api('matches')).result.filter(m => m.event_id === evSingles.id && m.id !== m1.id);
  for (const em of extraMatches) {
    await api(`matches/${em.id}/report`, { games: [[11, 8], [11, 7]] }, admin.cookie);
    await api(`matches/${em.id}/confirm`, {}, admin.cookie);
  }
  const allMatchesAfter4 = (await api('matches')).result;
  assert.ok(allMatchesAfter4.some(m => Number(m.repeat_factor) === 0.5), '4th match within 30d should have 0.5 repeat factor');

  // Correct m1 to opposite winner -> verifies RD/QR replay
  const ratingBeforeCorrect = (await api('me', undefined, a.cookie)).result.rating;
  await api(`matches/${m1.id}/correct`, { games: [[5, 11], [6, 11]], reason: '首场比分误录反转' }, admin.cookie);
  const ratingAfterCorrect = (await api('me', undefined, a.cookie)).result.rating;
  assert.notEqual(ratingAfterCorrect, ratingBeforeCorrect);

  // 7. Test Graduation lock: award 2 U1600 T2 champion QP awards -> blocked from next U1600 event
  await api(`events/${evSingles.id}/award-qp`, { player_id: a.id, placement: 'champion' }, admin.cookie,409);
  await api(`event/${evSingles.id}/finish`,{},admin.cookie);
  await api(`events/${evSingles.id}/award-qp`, { player_id: a.id, placement: 'champion' }, admin.cookie);
  await api(`events/${evSingles.id}/pair`, { a:a.id,b:joinedOpp.id,allow_rematch:true }, admin.cookie,409);
  const evSingles2 = (
    await api(
      'events',
      {
        title: '第二站 U1600',
        venue: '广盛中心',
        tier: 'T2',
        division: '进阶组 U1600',
        club_id: flagshipId,
        capacity: 4,
        starts_at: futureStart,
        deadline: futureDeadline,
      },
      admin.cookie
    )
  ).result;
  await api(`events/${evSingles2.id}/join`, { waiver_agreed: true }, a.cookie);
  await api(`events/${evSingles2.id}/join`, {waiver_agreed:true},joinedOpp.cookie);
  await pool.execute('UPDATE events SET starts_at=UTC_TIMESTAMP(),deadline=UTC_TIMESTAMP()-INTERVAL 1 MINUTE WHERE id=?',[evSingles2.id]);
  await api(`events/${evSingles2.id}/pair`,{a:a.id,b:joinedOpp.id},admin.cookie);
  const final=(await api('matches?eventId='+evSingles2.id)).result[0];
  await api('matches/'+final.id+'/report',{games:[[11,7],[11,8]]},admin.cookie);
  await api('matches/'+final.id+'/confirm',{},admin.cookie);
  assert.equal((await api('rankings')).result.qr.length,2);
  await api(`event/${evSingles2.id}/finish`,{},admin.cookie);
  await api(`events/${evSingles2.id}/award-qp`, { player_id: a.id, placement: 'champion' }, admin.cookie);
  const evSingles3 = (
    await api(
      'events',
      {
        title: '第三站 U1600',
        venue: '广盛中心',
        tier: 'T2',
        division: '进阶组 U1600',
        club_id: flagshipId,
        capacity: 4,
        starts_at: futureStart,
        deadline: futureDeadline,
      },
      admin.cookie
    )
  ).result;
  await api(`events/${evSingles3.id}/join`, { waiver_agreed: true }, a.cookie, 409);

  // Verify QP leaderboard
  const qpBoard = (await api('rankings?track=U1600')).result.qp;
  assert.equal(qpBoard[0].id, a.id);
  assert.equal(qpBoard[0].seasonQp, 200);

  // 8. Test Team Match "一赛双算" (individual QR + club team Elo simultaneously)
  const d = await register('delta', 1350, { club_id: club2.id, city: '南京市' });
  const ePlayer = await register('echo', 1350, { club_id: club2.id, city: '南京市' });


  const dJoin = (await requests(d))[0];
  await api('me/club',{club_id:club2.id},d.cookie,409);
  await decide(dJoin,admin,'approve',403);
  await decide(dJoin,ePlayer,'approve',403);
  await decide(dJoin,c,'reject');
  assert.equal((await requests(d))[0].reason,'补充信息');
  const retry = (await api('me/club',{club_id:club2.id},d.cookie)).result;
  await decide(retry,d,'cancel');
  await decide(retry,c,'approve',409);
  await api('me/club',{club_id:club2.id},d.cookie);
  await membership(d,c);
  const appoint = (actor,target,op='grant',expected=200) => api(
    `clubs/${club2.id}/admins/${target.id}/${op}`,{},actor.cookie,expected);
  await appoint(b,d,'grant',403);
  await appoint(c,b,'grant',409);
  await appoint(c,d);
  assert.ok((await requests(d)).some(r => r.canReview && r.applicant_id === ePlayer.id));
  await membership(ePlayer,d);
  await appoint(d,ePlayer,'grant',403);
  await appoint(c,ePlayer);
  await appoint(d,ePlayer,'revoke',403);
  await appoint(admin,c,'revoke',409);
  await api(`clubs/${club2.id}/members`,undefined,b.cookie,403);
  assert.equal((await api(`clubs/${club2.id}/members`,undefined,c.cookie)).result.members.length,3);
  await api(`events/${evSingles.id}/roster`,undefined,d.cookie,403);
  const teamForm = {
    title:'俱乐部对抗联赛', venue:'测试场地', tier:'T2', format:'team', division:'精英公开组 Open',
    club_id:flagshipId, capacity:12, team_rating_cap:5500, starts_at:futureStart, deadline:futureDeadline,
  };
  await api('events',teamForm,admin.cookie,400);
  const evTeam=(await api('events',{...teamForm,team_mode:true},admin.cookie)).result;
  await api(`events/${evTeam.id}/join`,{waiver_agreed:true},a.cookie,409);
  // Simulate a migrated event without team settings. Its published rules still apply.
  await pool.execute('DELETE FROM team_settings WHERE event_id=?',[evTeam.id]);

  for (const p of [a, b, c, d, ePlayer]) {
    await api(`events/${evTeam.id}/join`, { waiver_agreed: true }, p.cookie);
  }
  await pool.execute('UPDATE events SET starts_at=UTC_TIMESTAMP(),deadline=UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id=?', [evTeam.id]);

  const tmRes = (
    await api(
      `events/${evTeam.id}/team-matches`,
      {
        club_a_id: flagshipId,
        club_b_id: club2.id,
        total_rubbers: 3,
        pairs: [
          { a: a.id, b: c.id },
          { a: b.id, b: d.id },
          { a: a.id, b: ePlayer.id },
        ],
      },
      admin.cookie
    )
  ).result;
  assert.ok(tmRes.team_match_id);

  const teamRubbers = (await api('matches')).result.filter(m => m.team_match_id === tmRes.team_match_id);
  assert.equal(teamRubbers.length, 3);
  for (const r of teamRubbers.slice(0, 2)) {
    await api(`matches/${r.id}/report`, { games: [[11, 7], [11, 8]] }, admin.cookie);
    await api(`matches/${r.id}/confirm`, {}, admin.cookie);
  }
  const tms = (await api('team-matches')).result;
  const settledTm = tms.find(t => t.id === tmRes.team_match_id);
  assert.equal(settledTm.status, 'confirmed');
  assert.equal(settledTm.winner_club_id, flagshipId);
  assert.ok(settledTm.club_a_elo_after > settledTm.club_a_elo_before);

  await t.test('同俱乐部多人交接记分、撤权、换队与无管理员代审', async () => {
    const event = (await api('events', {
      title: '分工记分', venue: '球馆', tier: 'T1', division: '精英公开组 Open', club_id: club2.id,
      capacity: 4, starts_at: futureStart, deadline: futureDeadline,
    },d.cookie)).result;
    for (const p of [d,ePlayer]) await api(`events/${event.id}/join`,{waiver_agreed:true},p.cookie);
    await pool.execute('UPDATE events SET starts_at=UTC_TIMESTAMP(),deadline=UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id=?',[event.id]);
    await api(`events/${event.id}/auto-pair`,{},ePlayer.cookie);
    const match = (await api('matches')).result.find(m => m.event_id === event.id);
    assert.equal(match.event_club_id,club2.id);
    const path = `matches/${match.id}`;
    const games = [[11,7],[11,6]];
    await api(path+'/report',{games},b.cookie,403);
    await api(path+'/report',{games},d.cookie);
    await api(path+'/confirm',{},ePlayer.cookie,403);
    await api(path+'/confirm',{},c.cookie);
    await appoint(c,d,'revoke');
    await api(path+'/correct',{games,reason:'检查权限'},d.cookie,403);
    await api(path+'/correct',{games:[[11,8],[11,6]],reason:'核对'},c.cookie);
    await appoint(admin,ePlayer,'revoke');
    assert.deepEqual((await api('me',undefined,ePlayer.cookie)).result.managedClubIds,[]);
    await appoint(c,d);
    await pool.execute('UPDATE players SET club_bound_at=UTC_TIMESTAMP() - INTERVAL 91 DAY WHERE id=?',[d.id]);
    const transfer = (await api('me/club',{club_id:flagshipId},d.cookie)).result;
    assert.equal((await api('me',undefined,d.cookie)).result.club_id,club2.id);
    await api(`clubs/${flagshipId}/admins/${b.id}/grant`,{},admin.cookie);
    await decide(transfer,admin,'approve',403);
    const results = await Promise.all([1,2].map(() => api(`club-requests/${transfer.id}/approve`,{},b.cookie,null)));
    assert.deepEqual(results.map(x=>x.response.status).sort(),[200,409]);
    const joined=(await api('me',undefined,d.cookie)).result;
    assert.deepEqual(joined.managedClubIds,[club2.id]);
    assert.equal(joined.club_id,club2.id);
    assert.equal(joined.memberClubIds.length,2);
    await api('community/primary',{club_id:flagshipId},d.cookie,409);
    await api(`clubs/${flagshipId}/admins/${b.id}/revoke`,{},admin.cookie);
  });

  // 9. Calibration & Battle Card & Club Penalty连坐
  const cal = (await api('calibration')).result;
  assert.ok(cal.some(x => x.city === '徐州市' && x.bridgeCount >= 1));
  const card = (await api('me/card', undefined, a.cookie)).result;
  assert.equal(card.seasonQp, 200);

  await api(`clubs/${club2.id}/penalize`, { reason: '虚构对局测试处罚', penalty_points: 60, star_deduction: 1, suspend_days: 30 }, admin.cookie);
  const clubsAfterPenalty = (await api('clubs')).result;
  assert.equal(clubsAfterPenalty.find(x => x.id === club2.id).suspended, true);

  // 10. Phone-only registration/login & WeChat X-WX-OPENID auth + reapply flow
  const phoneReg = await api('register', {
    ...details,
    phone: '13711112222',
    password: 'phone-password',
    nickname: '手机馆长',
  });
  const phoneCookie = phoneReg.response.headers.get('set-cookie').split(';')[0];
  const phoneMe = (await api('me', undefined, phoneCookie)).result;
  assert.equal(phoneMe.review_status, 'approved');
  assert.equal(phoneMe.nickname, '手机馆长');
  await api('logout', {}, phoneCookie);
  const phoneLoginRes = await api('login', { phone: '13711112222', password: 'phone-password' });
  const phoneLoginCookie = phoneLoginRes.response.headers.get('set-cookie').split(';')[0];
  assert.equal((await api('me', undefined, phoneLoginCookie)).result.id, phoneMe.id);

  // 11. WeChat Mini-Program CloudBase Bearer Auth + X-WX-OPENID + Reapply onboarding
  await t.test('小程序云调用微信无邮箱登录、补填实名资料与退出', async () => {
    const storage = new Map();
    const wx = {
      showModal:async()=>({confirm:true}),showActionSheet:async()=>({tapIndex:0}),
      getStorageSync: key => storage.get(key),
      setStorageSync: (key, value) => storage.set(key, value),
      removeStorageSync: key => storage.delete(key),
      cloud: {
        async callContainer({ config, path, method, header, data }) {
          assert.equal(config.env, 'test-env');
          assert.equal(header['X-WX-SERVICE'], 'pingpang-api');
          const res = await reviewedFetch(pool,base + path, {
            method,
            headers: { ...header, 'X-WX-OPENID': 'wx_openid_demo_001' },
            body: data === undefined ? undefined : JSON.stringify(data),
          });
          return { statusCode: res.status, data: await res.json() };
        },
      },
    };
    const client = { exports: {} };
    const source = await readFile(new URL('../wechat/api.js', import.meta.url), 'utf8');
    runInNewContext(source, { wx, module: client, require: () => ({ cloudEnv: 'test-env', cloudService: 'pingpang-api' }) });
    const request = client.exports;
    assert.equal(await request('me'), null);

    const wxAuth1 = await request.wechatLogin({ nickname: '老陈' });
    assert.equal(wxAuth1.isNew, true);
    assert.equal(wxAuth1.needsProfile, true);
    const wxMe = await request('me');
    assert.match(wxMe.nickname, /^微信球友/);
    assert.equal(wxMe.review_status, 'incomplete');

    const join = () => request(`events/${evSingles3.id}/join`, { waiver_agreed: true });
    await assert.rejects(join(), /参赛登记/);
    await assert.rejects(request('auth/wechat-phone', { code: 'demo' }), /手工|直接输入/);
    await assert.rejects(request('reapply', { ...details, phone: '123' }), /手机号/);
    await assert.rejects(request('reapply', { ...details, real_name: '' }), /姓名/);
    await assert.rejects(request('reapply', { ...details, initial_rating: 1501 }), /初始积分档/);
    await request('reapply', {
      nickname: '睢宁老陈',
      real_name: '陈建军',
      phone: '13852106621',
      gender: 'M',
      city: '徐州市',
      initial_rating: 1350,
      club_id: flagshipId,
    });
    const afterReapply = await request('me');
    assert.equal(afterReapply.review_status, 'approved');
    assert.equal(afterReapply.nickname, '睢宁老陈');
    assert.equal(afterReapply.club_id, null);
    assert.equal((await request('club-requests'))[0].status, 'pending');

    await join();
    await request(`events/${evSingles3.id}/leave`, {});
    await api('reviews/flag', { nickname: afterReapply.nickname, phone: afterReapply.phone }, admin.cookie);
    await assert.rejects(join(), /复核/);
    const wxAuth2 = await request.wechatLogin();
    assert.equal(wxAuth2.isNew, false);
    assert.equal(wxAuth2.needsProfile, false);
    assert.ok((await request('clubs')).length >= 2);

    const token = storage.get('clubSession:test-env:pingpang-api');
    await request('logout', {});
    assert.equal(storage.size, 0);
    const stale = await reviewedFetch(pool,base + '/api/me', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(await stale.json(), null);
  });

  await t.test('随到随打：14 人分批加入、1→3→1 台、暂停、换人、结赛', async () => {
    const people = await Promise.all(Array.from({length:14},(_,i)=>register('live'+i)));
    const {id} = (await api('events', {
      title:'单台现场赛', venue:'广盛', tier:'T0', division:'精英公开组 Open',
      capacity:14, club_id:flagshipId, starts_at:futureStart, deadline:futureDeadline,
    },admin.cookie)).result;
    const send = (op,who=admin,data={},status=200)=>api('events/'+id+'/'+op,data,who.cookie,status);
    const list = async ()=>(await api('matches?eventId='+id,undefined,admin.cookie)).result;
    const card = async who=>(await api('events',undefined,who.cookie)).result.find(e=>e.id===id);
    await send('join',people[0]);
    await send('open-live',people[0],{},403);
    await send('open-live');
    await send('check-in',people[0]);
    assert.equal((await list()).length,0);
    await send('join',people[1],{checkIn:true});
    const [first] = await list();
    assert.equal(first.status,'scheduled');
    await pool.execute('UPDATE events SET deadline=UTC_TIMESTAMP()-INTERVAL 1 MINUTE WHERE id=?',[id]);
    await Promise.all(people.slice(2).map(p=>send('join',p,{checkIn:true})));
    assert.equal((await card(people[0])).ready_count,14);
    assert.equal((await list()).length,1);
    await send('pause',people[0],{},409);
    await send('pause',people[3]);
    assert.equal((await card(people[3])).checked_in,0);
    await send('check-in',people[3]);
    await send('auto-pair',admin,{},409);
    await send('pair',admin,{a:first.a,b:first.b},409);
    await send('end-live',people[0],{activeIds:[first.id]},403);
    const score = {games:[[11,6],[11,8]]};
    await api('matches/'+first.id+'/report',score,admin.cookie);
    await send('end-live',admin,{activeIds:[first.id]},409);
    const results = await Promise.all([1,2].map(()=>api('matches/'+first.id+'/confirm',{},admin.cookie,null)));
    assert.deepEqual(results.map(r=>r.response.status).sort(),[200,409]);
    await send('end-live',admin,{activeIds:[first.id]},409);
    const seen = new Set([first.a,first.b]);
    for (let i=1;i<7;i++) {
      const active=(await list()).filter(m=>m.status==='scheduled');
      assert.equal(active.length,1);
      const m=active[0];
      seen.add(m.a); seen.add(m.b);
      await api('matches/'+m.id+'/report',score,admin.cookie);
      await api('matches/'+m.id+'/confirm',{},admin.cookie);
    }
    assert.equal(seen.size,14);
    const [next]=await list();
    await send('sit-out',admin,{currentId:next.id,playerId:next.a});
    const [replacement]=await list();
    assert.notEqual(replacement.id,next.id);
    assert.ok(![replacement.a,replacement.b].includes(next.a));
    await send('tables',people[2],{table_count:3},403);
    await send('tables',admin,{table_count:0},400);
    await send('tables',admin,{table_count:3});
    const playing = async ()=>(await list()).filter(m=>m.status==='scheduled').sort((a,b)=>a.id-b.id);
    const three = await playing();
    assert.equal(three.length,3);
    assert.equal(new Set(three.flatMap(m=>[m.a,m.b])).size,6);
    assert.deepEqual(three.map(m=>m.table_no),[1,2,3]);
    await send('tables',admin,{table_count:1});
    assert.equal((await playing()).length,3);
    await Promise.all(three.map(async m=>{
      await api('matches/'+m.id+'/report',score,admin.cookie);
      await api('matches/'+m.id+'/confirm',{},admin.cookie);
    }));
    const remaining = await playing();
    assert.deepEqual(remaining.map(m=>m.table_no),[1]);
    await send('end-live',admin,{activeIds:remaining.map(m=>m.id)});
    assert.ok((await card(admin)).ended_at);
    assert.equal((await list()).filter(m=>m.status==='confirmed').length,10);
    assert.deepEqual((await api('matches?eventId='+id)).result,[]);
    assert.equal((await api('me/card',undefined,people[0].cookie)).result.played,0);
    const [practice]=await pool.execute('SELECT * FROM rating_ledger l JOIN matches m ON m.id=l.match_id WHERE m.event_id=?',[id]);
    assert.equal(practice.length,0);
    const own=(await api('matches?eventId='+id,undefined,people[0].cookie)).result;
    assert.ok(own.some(m=>m.id===first.id && m.canAppeal));
    assert.ok(own.every(m=>[m.a,m.b].includes(people[0].id)));
    assert.equal((await list()).filter(m=>m.status==='scheduled').length,0);
    await send('check-in',people[1],{},409);
    await send('join',a,{},409);
    await send('open-live',admin,{},409);
  });

  await t.test('切换为微信云托管连接变量后，重启仍保留账号、赛事和已结算的积分', async () => {
    await api('reviews/flag', { nickname: 'alpha', phone: '13800000000' }, admin.cookie);
    await api(`reviews/${a.id}/approve`, { override_rating: 1200 }, admin.cookie, 409);
    await api(`reviews/${a.id}/approve`, {}, admin.cookie);
    await pool.execute("UPDATE players SET review_status='pending' WHERE id IN (?,?)", [phoneMe.id, sandbag.id]);
    await pool.execute("UPDATE players SET real_name=NULL WHERE id=?", [sandbag.id]);
    const founder = await register('founder', 1100, { club_id: flagshipId });
    await membership(founder,admin);
    const own = (await api('clubs', { name: '新建俱乐部' }, founder.cookie)).result;
    await decide(own,admin);
    assert.equal((await api('me',undefined,founder.cookie)).result.club_id,flagshipId);
    await api(`events/${evSingles.id}/roster`, undefined, founder.cookie, 403);
    await stopServer();
    await startServer({
      DATABASE_URL: '',
      MYSQL_ADDRESS: scoped.host,
      MYSQL_USERNAME: decodeURIComponent(scoped.username),
      MYSQL_PASSWORD: decodeURIComponent(scoped.password),
      MYSQL_DATABASE: schema,
    });
    assert.equal((await api('me', undefined, phoneLoginCookie)).result.review_status, 'approved');
    assert.equal((await api('me', undefined, sandbag.cookie)).result.review_status, 'incomplete');
    assert.equal((await api('reviews', undefined, admin.cookie)).result[0].nickname, '睢宁老陈');
    assert.equal((await api('me', undefined, admin.cookie)).result.id, admin.id);
    assert.ok((await api('events')).result.some(event => event.id === evTeam.id));
    assert.equal((await api('me/card', undefined, a.cookie)).result.seasonQp, 200);
    assert.equal((await api('clubs')).result.length, 3);
  });
});
