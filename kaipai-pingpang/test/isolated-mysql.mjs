// Set MYSQL_HOME to a trusted MySQL 8.4 installation before running this test.
// Only MYSQL_HOME selects an installation. Neither child inherits credentials or connection settings.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appId, database, host, isolatedDatabase, ready, stop, user } from './isolated-fixture.mjs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadWechatPages } from './wechat-pages.mjs';
import { simulateTournament } from './rehearsal/tournament.mjs';
import { simulateExceptions } from './rehearsal/exceptions.mjs';
import { testRetention } from './retention-cases.mjs';
import { testPolicyChanges } from './policy-change-cases.mjs';
import { testRights } from './rights-cases.mjs';
import { testPairedPages } from './paired-pages.mjs';
import { testUserContent } from './ugc-cases.mjs';
import { testConcurrentEntries } from './concurrent-entries.mjs';
import { testReviewRaces } from './review-races.mjs';
import { testAdminEligibility } from './admin-eligibility-cases.mjs';
import { testCleanupFailure } from './recovery-cleanup.mjs';
import { testRestore } from './restore-cases.mjs';

const oldApp = 'wx4bcf9477f3b7080c';
const cloudrun = fileURLToPath(new URL('../cloudrun/', import.meta.url));
const entry = join(cloudrun, 'server.js');

test('球台网独立 MySQL 与模拟微信网关', {
  skip: process.env.MYSQL_HOME ? false : '请指定 MySQL 8.4 的 MYSQL_HOME'
}, async t => {
  let apiServer;
  const { dbServer, db, first, info, mysql, home, temp, options, password, port, apiPort, serviceEnv } =
    await isolatedDatabase(t, entry, () => stop(apiServer));
  await t.test('专用账号不能读取或写入其他测试库', async () => {
    for (const sql of ['SELECT * FROM kaipaixpingpang.other_data', 'INSERT INTO kaipaixpingpang.other_data VALUES (1)']) {
      await assert.rejects(db.query(sql), e => [1044, 1142].includes(e.errno));
    }
  });

  async function startApi(fake = false) {
    await stop(apiServer);
    const cleanup = ['cleanup-scan','cleanup-partial'].includes(fake);
    assert.ok(cleanup || typeof fake === 'boolean');
    const hook = cleanup ? './fake-cleanup-failure.mjs' : './fake-wechat-check.mjs';
    const args = fake ? ['--import', new URL(hook, import.meta.url).href, entry] : [entry];
    const env = cleanup ? { ...serviceEnv, OFFLINE_CLEANUP_FAILURE:fake }
      : fake ? { ...serviceEnv, WECHAT_SECRET: 'offline-check-only' } : serviceEnv;
    apiServer = spawn(process.execPath, args, {
      cwd: cloudrun, env, stdio: fake ? ['ignore','pipe','pipe','ipc'] : 'pipe',
    });
    await ready(apiServer, /已启动/, '新账号服务');
    return apiServer;
  }
  await startApi();
  const count = async table => (await first('SELECT COUNT(*) AS n FROM ' + table)).n;
  const api = async (path, { app = appId, from, openid, token } = {}, body, expected = 200) => {
    const headers = { 'Content-Type': 'application/json', 'X-Club-Client': 'miniprogram' };
    if (app) headers['X-WX-APPID'] = app;
    if (from) headers['X-WX-FROM-APPID'] = from;
    if (openid) headers['X-WX-OPENID'] = openid;
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch('http://' + host + ':' + apiPort + '/api/' + path, {
      headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, expected, path + ' 返回 ' + response.status + '，预期 ' + expected);
    return response.json();
  };
  const consent = { agree: true, age: 'adult', policy: '2.0.4' };
  const a = { openid: 'synthetic-player-a' };
  const b = { openid: 'synthetic-player-b' };
  await t.test('空库启动建好 59 张基础表，不带入旧账号或会话', async () => {
    const [tables] = await db.query("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
    assert.equal(tables.length, 59);
    for (const table of ['players', 'sessions', 'events']) assert.equal(await count(table), 0);
    assert.equal(await count('event_identity_key'), 1);
    assert.equal((await api('privacy/version')).policy, consent.policy);
    assert.equal((await api('meta')).version, consent.policy);
  });
  await t.test('新库只预设已认证的广盛家具城旗舰馆', async () => {
    assert.equal(await count('clubs'), 1);
    const venue = await first('SELECT name, org_type, verified FROM clubs');
    assert.equal(venue.name, '广盛家具城 · 卡派球台旗舰馆');
    assert.equal(venue.org_type, 'venue');
    assert.equal(Number(venue.verified), 1);
  });
  await t.test('游客打开俱乐部列表可见已认证旗舰馆，不创建账号或会话', async () => {
    const [me, directory] = await Promise.all([api('me'), api('clubs?view=directory&page=1&filter=all')]);
    assert.equal(me, null);
    assert.equal(directory.total, 1);
    assert.equal(directory.items.length, 1);
    const [venue] = directory.items;
    assert.equal(venue.name, '广盛家具城 · 卡派球台旗舰馆');
    assert.equal(venue.verified, true);
    assert.equal(venue.table_count, 12);
    assert.equal(venue.manage, false);
    assert.equal(await count('players'), 0);
    assert.equal(await count('sessions'), 0);
  });
  await t.test('重启修正首版旗舰馆认证，保留人工撤销结果，不认证异地同名场馆', async () => {
    const { id } = await first('SELECT id FROM clubs');
    const certified = () => api('clubs?view=directory&page=1&filter=verified');
    // 首版预设只有 clubs.verified=1，列表和认证筛选使用 club_details.certified。
    await db.execute('UPDATE club_details SET certified=0 WHERE club_id=?', [id]);
    await startApi();
    assert.deepEqual((await certified()).items.map(c => c.id), [id]);
    // 管理员撤销认证时同时清除两个字段。
    await db.execute('UPDATE clubs SET verified=0 WHERE id=?', [id]);
    await db.execute('UPDATE club_details SET certified=0 WHERE club_id=?', [id]);
    await db.execute(`INSERT INTO clubs (name,org_type,district,address,table_count,verified)
      SELECT name,org_type,'其他区',address,table_count,1 FROM clubs WHERE id=?`, [id]);
    await startApi();
    assert.equal(await count('clubs'), 2);
    assert.equal((await certified()).total, 0);
    assert.equal((await first('SELECT verified FROM clubs ORDER BY id LIMIT 1')).verified, 0);
  });
  await t.test('拒绝旧账号、缺少 AppID 和缺少 OpenID 的登录', async () => {
    for (const source of [{ app: oldApp }, { app: null }, { from: oldApp }]) {
      await api('privacy/version', source, undefined, 403);
      await api('auth/wechat', { ...a, ...source }, consent, 403);
    }
    await api('auth/wechat', {}, { ...consent, dev_openid: a.openid }, 401);
    await api('login', a, {}, 403);
    assert.equal(await count('players'), 0);
    assert.equal(await count('sessions'), 0);
  });
  await t.test('新账号首次登录、重复登录、续期及换号隔离', async () => {
    const login = async (wx, body = consent) => {
      const session = await api('auth/wechat', wx, body);
      assert.ok(/^[a-f0-9]{64}$/.test(session.sessionToken));
      wx.token = session.sessionToken;
      const me = await api('me', wx);
      assert.equal(me.id, session.playerId);
      assert.ok(!('wechat_openid' in me));
      return me.id;
    };
    const id = await login(a);
    assert.equal(await login(a), id);
    assert.equal(await count('players'), 1);
    await api('me', { token: a.token }, undefined, 401);
    await api('me', { ...a, app: oldApp }, undefined, 403);
    assert.notEqual(await login(b), id);
    const switched = { openid: b.openid, token: a.token };
    await api('club-requests', switched, undefined, 401);
    await api('auth/wechat', switched, { resumePlayer: id }, 401);
    await db.execute('UPDATE sessions SET expires_at=NOW()-INTERVAL 1 DAY WHERE player_id=?', [id]);
    await api('club-requests', a, undefined, 401);
    assert.equal(await login(a, { resumePlayer: id }), id);
    assert.equal(await count('players'), 2);
  });

  const details = {
    real_name: '模拟球员甲', phone: '13000000001', gender: 'F', city: '徐州市', initial_rating: 1350,
  };
  await t.test('未开通一键取号时可手工登记，昵称留空沿用系统昵称，重复提交不能覆盖资料', async () => {
    const before = await api('me', a);
    assert.equal(before.review_status, 'incomplete');
    assert.equal(before.privacyReady, true);
    assert.equal((await api('meta', a)).wechatPhoneConfigured, false);
    assert.match((await api('auth/wechat-phone', a, { code: 'synthetic' }, 400)).error, /直接输入/);
    await api('reapply', a, { ...details, phone: '123' }, 400);
    assert.equal((await api('me', a)).review_status, 'incomplete');
    assert.equal((await api('reapply', a, details)).review_status, 'approved');
    await api('reapply', a, { ...details, real_name: '重复提交' }, 409);
    const saved = await api('me', a);
    assert.equal(saved.id, before.id);
    assert.equal(saved.nickname, before.nickname);
    assert.equal(saved.review_status, 'approved');
    assert.equal(saved.entryRating, details.initial_rating);
    assert.deepEqual(saved.memberClubIds, []);
    for (const [key, value] of Object.entries(details)) assert.equal(saved[key], value, key);
  });

  await t.test('退出后原会话失效，换号不带入资料，同号登记先确认，本人重登仍为原球员', async () => {
    const before = await api('me', a);
    assert.equal((await api('logout', a, {})).ok, true);
    assert.equal(await api('me', a), null);
    await api('reapply', a, details, 401);
    const duplicate = await api('reapply', b, { ...details, real_name: '模拟球员乙' });
    assert.deepEqual(duplicate, { needsPhoneConfirmation: true });
    const other = await api('me', b);
    assert.notEqual(other.id, before.id);
    assert.equal(other.review_status, 'incomplete');
    assert.equal(other.real_name, null);
    assert.equal(other.phone, null);
    const session = await api('auth/wechat', { openid: a.openid }, consent);
    assert.equal(session.isNew, false);
    assert.equal(session.needsProfile, false);
    assert.ok(session.sessionToken && session.sessionToken !== a.token);
    a.token = session.sessionToken;
    const restored = await api('me', a);
    for (const key of ['id', 'number', 'nickname', 'review_status', 'privacyReady', ...Object.keys(details)]) {
      assert.equal(restored[key], before[key], key);
    }
    assert.equal(await api('me', { openid: b.openid, token: a.token }), null);
    assert.equal(await count('players'), 2);
  });

  const reviewer = { openid: 'synthetic-reviewer' };
  const adminCheck = await readFile(new URL('../check-first-admin.sql', import.meta.url), 'utf8');
  const checkAccount = number => first(adminCheck.replace('QT-待填', number));
  await t.test('首位管理员只读核对区分完整编号、未登记和未匹配，只返回目标库与核对结果', async () => {
    const registered = await api('me', a);
    const pending = await api('me', b);
    const missing = { 当前库: database, 管理员人数: 0, 目标微信已登记: 0, 符合新版资格: 0 };
    await db.query('START TRANSACTION READ ONLY');
    try {
      assert.deepEqual(await checkAccount(registered.number), { ...missing, 目标微信已登记: 1, 符合新版资格: 1 });
      assert.deepEqual(await checkAccount(registered.number.toLowerCase()), missing);
      assert.deepEqual(await checkAccount(pending.number), missing);
      assert.deepEqual(await checkAccount('QT-待填'), missing);
      assert.deepEqual(await checkAccount(registered.number + '0'), missing);
      // A different selected schema must never look like an empty administrator list.
      await db.query('USE information_schema');
      assert.equal(await checkAccount(registered.number), undefined);
    } finally {
      await db.rollback();
      await db.query('USE ' + database);
    }
  });
  await t.test('登记不自动授予管理权，首次开通拒绝未登记、青少年、旧协议和已撤回账号', async () => {
    const bootstrapAdmin = number => execFileSync(process.execPath, ['scripts/grant-admin.js', number], {
      cwd: cloudrun, env: serviceEnv, encoding: 'utf8', stdio: 'pipe', timeout: 10000,
    });
    const admin = await api('auth/wechat', reviewer, consent);
    reviewer.token = admin.sessionToken;
    const { number } = await api('me', reviewer);
    assert.throws(() => bootstrapAdmin(number), /已完成登记/);
    await api('reapply', reviewer, { ...details, real_name: '模拟审核员', phone: '13000000002' });
    assert.equal((await api('me', reviewer)).isPlatformAdmin, false);
    for (const [age, policy] of [['teen', consent.policy], ['adult', '2.0.3'], ['adult', null]]) {
      await db.execute('UPDATE player_privacy SET age_band=?,policy=? WHERE player_id=?', [age, policy, admin.playerId]);
      assert.deepEqual(await checkAccount(number), { 当前库: database, 管理员人数: 0, 目标微信已登记: 1, 符合新版资格: 0 });
      assert.throws(() => bootstrapAdmin(number), /登记|成年|协议/);
      assert.equal((await checkAccount(number)).管理员人数, 0);
    }
    await db.execute("UPDATE player_privacy SET age_band='adult',policy=? WHERE player_id=?", [consent.policy, admin.playerId]);
    assert.match(bootstrapAdmin(number), /首位平台管理员已开通/);
    assert.equal((await api('me', reviewer)).isPlatformAdmin, true);
    assert.deepEqual(await checkAccount(number), { 当前库: database, 管理员人数: 1, 目标微信已登记: 1, 符合新版资格: 1 });
    const other = await api('me', a);
    assert.throws(() => bootstrapAdmin(other.number), /已有平台管理员/);
    assert.equal((await api('me', a)).isPlatformAdmin, false);
    const [log] = await db.query("SELECT actor,target FROM operations WHERE action='bootstrap-admin'");
    assert.deepEqual(log.map(r => [r.actor, r.target]), [[admin.playerId, admin.playerId]]);
  });

  await t.test('未配置自动检测时昵称与赛事文案需人工审核，公开单打可报名及取消', async () => {
    const organizer = { openid: 'synthetic-organizer' };
    const manager = await api('auth/wechat', organizer, consent);
    organizer.token = manager.sessionToken;
    const approve = async (scope, sample) => {
      const { queue } = await api('privacy', reviewer);
      assert.equal(queue.length, 1);
      const [item] = queue;
      assert.equal(item.scope, scope);
      assert.equal(JSON.parse(item.sample).text, sample);
      const decision = { id: item.id, decision: 'allow', confirm: true };
      await api('privacy/review', a, decision, 403);
      await api('privacy/review', reviewer, decision);
    };
    const profile = { ...details, nickname: '模拟馆长', real_name: '模拟负责人', phone: '13000000003' };
    await api('reapply', organizer, profile, 423);
    assert.equal((await api('me', organizer)).review_status, 'incomplete');
    await approve('/api/reapply', profile.nickname);
    assert.equal((await api('reapply', organizer, profile)).review_status, 'approved');
    const club = await first('SELECT id FROM clubs ORDER BY id LIMIT 1');
    await db.execute('UPDATE clubs SET owner_id=? WHERE id=?', [manager.playerId, club.id]);
    const event = {
      title: '本机测试周赛', venue: '模拟场地', club_id: club.id, capacity: 4,
      tier: 'T1', format: 'singles', scope: 'public', division: '精英公开组 Open',
      deadline: new Date(Date.now() + 86400000).toISOString(),
      starts_at: new Date(Date.now() + 172800000).toISOString(),
    };
    await api('events', reviewer, { ...event, title: '模拟审核员提交的比赛' }, 423);
    const { checks, queue } = await api('privacy', reviewer);
    const own = checks.find(item => item.scope === '/api/events' && item.decision === 'pending');
    assert.ok(own);
    assert.equal(queue.length, 0);
    const selfReview = await api('privacy/review', reviewer,
      { id: own.id, decision: 'allow', confirm: true }, 409);
    assert.match(selfReview.error, /不能自审/);
    await api('events', organizer, event, 423);
    assert.equal(await count('events'), 0);
    await approve('/api/events', event.title + ' · ' + event.venue);
    const { id } = await api('events', organizer, event);
    const card = async wx => (await api('events?view=current&page=1', wx)).items.find(e => e.id === id);
    assert.equal((await card()).scope, 'public');
    const join = 'events/' + id + '/join';
    const leave = 'events/' + id + '/leave';
    const entry = { waiver_agreed: true };
    assert.match((await api(join, b, entry, 403)).error, /参赛登记/);
    assert.match((await api(join, a, {}, 400)).error, /健康安全声明/);
    assert.equal(await count('registrations'), 0);
    await api(join, a, entry);
    await api(join, a, entry);
    assert.equal(await count('registrations'), 1);
    assert.equal((await card(a)).joined, true);
    assert.equal((await card(b)).joined, false);
    await api(leave, b, {});
    assert.equal((await card(a)).joined, true);
    await api(leave, a, {});
    assert.equal((await card(a)).joined, false);
    assert.equal(await count('registrations'), 0);
  });

  // All simulated clients use the same disposable service and separate identities.
  const localGateway = openid => async ({ path, header, method, data }) => {
    assert.ok(path.startsWith('/api/'));
    const response = await fetch('http://' + host + ':' + apiPort + path, {
      headers: { ...header, 'X-WX-APPID': appId, 'X-WX-OPENID': openid },
      method, body: JSON.stringify(data), redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    return { statusCode: response.status, data: await response.json() };
  };
  const storage = new Map(), routes = [], dialogs = [], notices = [], writes = [];
  let ageChoices = 0;
  const { auth, profile, openEvents } = loadWechatPages({
    getAccountInfoSync: () => ({ miniProgram: { appId } }),
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
    navigateTo: ({ url }) => routes.push(url),
    switchTab: ({ url }) => routes.push(url),
    showActionSheet: async () => { ageChoices++; return { tapIndex: 0 }; },
    showModal: async dialog => { dialogs.push(dialog); return { confirm: true }; },
    showToast: ({ title }) => notices.push(title),
    pageScrollTo() {},
    cloud: {
      // Forward the generated client's requests only to this test's loopback server.
      async callContainer(request) {
        if (request.method === 'POST') writes.push(request.path);
        return localGateway('synthetic-registration')(request);
      },
    },
  });

  await t.test('从小程序登记到我的资料回读，待审昵称不误报成功，留空后沿用编号和系统昵称', async () => {
    await profile.refresh();
    await profile.wechatLogin();
    assert.equal(routes.at(-1), '/pages/auth/index');
    await auth.onLoad();
    assert.equal(auth.data.loadError, '');
    const { number, nickname } = auth.data.me;
    assert.ok(number && nickname);
    const input = (key, value) => auth.onInput({ currentTarget: { dataset: { key } }, detail: { value } });
    input('real_name', '模拟登记员');
    input('phone', '123');
    await auth.submitProfile();
    assert.match(auth.data.error, /手机号/);
    assert.deepEqual(writes, ['/api/auth/wechat']);
    input('phone', '13000000004');
    input('nickname', '模拟自选昵称');
    auth.pickGender({ currentTarget: { dataset: { gender: 'F' } } });
    auth.pickLevel({ currentTarget: { dataset: { points: auth.data.levels[2].points } } });
    await auth.submitProfile();
    assert.match(auth.data.error, /人工审核.*尚未保存/);
    assert.equal(routes.at(-1), '/pages/auth/index');
    await profile.refresh();
    assert.equal(profile.data.me.review_status, 'incomplete');
    input('nickname', '');
    await Promise.all([auth.submitProfile(), auth.submitProfile()]);
    assert.equal(auth.data.error, '');
    assert.equal(notices.at(-1), '已登记，可报名');
    assert.equal(routes.at(-1), '/pages/events/index');
    assert.deepEqual(writes, ['/api/auth/wechat', '/api/reapply', '/api/reapply']);
    await profile.refresh();
    const saved = profile.data.me;
    assert.equal(saved.reviewActionText, '已登记，可报名');
    assert.equal(saved.isPlatformAdmin, false);
    assert.equal(saved.nickname, nickname);
    assert.equal(saved.number, number);
    assert.equal(saved.initial_rating, auth.data.initial_rating);
    assert.equal(saved.gender, 'F');
    assert.equal(saved.published, false);
    profile.handleReviewTap();
    const details = dialogs.at(-1);
    assert.equal(details.title, '我的登记资料');
    assert.ok(details.content.includes(number) && details.content.includes('模拟登记员'));
    assert.ok(details.content.includes('130****0004') && !details.content.includes('13000000004'));
    assert.equal(ageChoices, 1);
  });

  await t.test('小程序公开单打报名须确认健康声明，名单使用本场参赛号，退出释放名额并保留球员编号', async () => {
    const { number, nickname } = profile.data.me;
    const events = openEvents();
    events.onLoad();
    await events.refresh();
    const card = () => events.data.visibleEvents.find(item => item.title === '本机测试周赛');
    assert.ok(card(), events.data.loadError);
    assert.equal(events.data.me.canPublish, false);
    const { id } = card();
    const tap = () => events.act({ currentTarget: { dataset: { id, action: card().action } } });
    const before = writes.length;
    assert.equal(card().action, 'join');
    await tap();
    assert.equal(events.data.editor.needWaiver, true);
    await events.submit();
    assert.equal(events.data.error, '请先确认健康安全声明');
    assert.equal(writes.length, before);
    assert.equal(await count('registrations'), 0);

    events.toggleWaiver();
    await Promise.all([events.submit(), events.submit()]);
    assert.equal(events.data.error, '');
    assert.equal(card().statusText, '已报名');
    assert.equal(card().action, 'leave');
    assert.ok(!card().canWithdraw);
    assert.equal(events.data.featured.id, id);
    assert.equal(Number(card().enrolled), 1);
    assert.equal(await count('registrations'), 1);
    const { bib } = card();
    assert.match(bib, new RegExp('^E' + id + '-[0-9A-V]{12}$'));
    await events.refresh();
    assert.equal(card().bib, bib);
    const showRoster = () => events.showRoster({ currentTarget: { dataset: { id } } });
    await showRoster();
    assert.equal(events.data.roster.length, 1);
    assert.equal(events.data.roster[0].bib, bib);
    assert.equal(events.data.roster[0].nickname, '球友 ' + bib);
    const { people } = await api('event/' + id + '/roster');
    assert.equal(people[0].nickname, '球友 ' + bib);
    const publicList = JSON.stringify(people);
    for (const privateValue of [number, nickname, '模拟登记员', '13000000004']) {
      assert.ok(!publicList.includes(privateValue));
    }

    await tap();
    assert.equal(events.data.editor.title, '确认退出报名');
    events.cancel();
    assert.equal(card().bib, bib);
    await tap();
    await events.submit();
    assert.equal(events.data.error, '');
    assert.equal(card().action, 'join');
    assert.equal(card().statusText, '可报名');
    assert.equal(card().bib, '');
    assert.equal(events.data.featured, null);
    assert.equal(Number(card().enrolled), 0);
    await showRoster();
    assert.equal(events.data.detailId, id);
    assert.equal(events.data.roster.length, 0);
    assert.equal(await count('registrations'), 0);
    assert.deepEqual(writes.slice(before), ['/api/events/' + id + '/join', '/api/events/' + id + '/leave']);
    await profile.refresh();
    assert.equal(profile.data.me.number, number);
    assert.equal(profile.data.me.reviewActionText, '已登记，可报名');
    assert.equal(ageChoices, 1);
  });

  await t.test('馆长经他人审核发布免费 T1 邀请单打，未获邀球员可见但不可报，指定编号报名后可退出', async () => {
    const organizer = { openid: 'synthetic-organizer' };
    const manager = await api('auth/wechat', organizer, consent);
    assert.equal(manager.isNew, false);
    organizer.token = manager.sessionToken;
    const club = await first('SELECT id, owner_id FROM clubs WHERE owner_id IS NOT NULL');
    assert.equal(club.owner_id, manager.playerId);
    assert.notEqual((await api('me', reviewer)).id, manager.playerId);
    const event = {
      title: '本机免费邀请单打', venue: '模拟场地', club_id: club.id, capacity: 4,
      tier: 'T1', format: 'singles', division: '精英公开组 Open', fee_yuan: 0,
      scope: 'invited', invitees: profile.data.me.number,
      deadline: new Date(Date.now() + 86400000).toISOString(),
      starts_at: new Date(Date.now() + 172800000).toISOString(),
    };
    await api('events', organizer, event, 423);
    assert.equal(await count('event_invites'), 0);
    const { queue } = await api('privacy', reviewer);
    const pending = queue.find(item => item.scope === '/api/events' &&
      JSON.parse(item.sample).text === event.title + ' · ' + event.venue);
    assert.ok(pending);
    await api('privacy/review', reviewer, { id: pending.id, decision: 'allow', confirm: true });
    const { id } = await api('events', organizer, event);
    assert.equal(await count('event_invites'), 1);

    assert.equal((await api('me', a)).review_status, 'approved');
    const { items } = await api('events?view=current&page=1', a);
    const listed = items.find(item => item.id === id);
    assert.equal(listed.title, event.title);
    assert.equal(listed.scope, 'invited');
    assert.equal(Number(listed.scope_allowed), 0);
    const denied = await api('events/' + id + '/join', a, { waiver_agreed: true }, 403);
    assert.equal(denied.error, '本场仅限受邀球友报名');
    assert.equal(await count('registrations'), 0);

    const events = openEvents();
    events.onLoad();
    await events.refresh();
    const card = () => events.data.visibleEvents.find(item => item.id === id);
    const tap = () => events.act({ currentTarget: { dataset: { id, action: card().action } } });
    assert.match(card().groupFeeText, /邀请赛.*免费/);
    assert.equal(card().action, 'join');
    assert.equal(Number(card().enrolled), 0);
    await tap();
    events.toggleWaiver();
    await events.submit();
    assert.equal(events.data.error, '');
    assert.equal(card().action, 'leave');
    assert.equal(Number(card().enrolled), 1);
    await tap();
    await events.submit();
    assert.equal(events.data.error, '');
    assert.equal(card().action, 'join');
    assert.equal(Number(card().enrolled), 0);
    assert.equal(await count('registrations'), 0);
  });

  await t.test('八人邀请赛从并发报名到结赛，重启后复核水平分和赛季积分', async t => {
    await simulateTournament(t, { db, appId, consent, localGateway, api, reviewer, startApi });
  });
  await simulateExceptions(t, { db, appId, consent, localGateway, api, reviewer });

  await t.test('新号网关验证监护确认、一次性确认码及解除后的限制', async () => {
    const teen = { openid: 'synthetic-teen' }, adult = { openid: 'synthetic-guardian' };
    const agreement = { ...consent, age: 'teen' };
    const before = await count('players');
    for (const change of [{ age: 'child' }, { agree: false }, { policy: 'old' }]) {
      await api('auth/wechat', teen, { ...agreement, ...change }, 403);
    }
    assert.equal(await count('players'), before);
    teen.token = (await api('auth/wechat', teen, agreement)).sessionToken;
    adult.token = (await api('auth/wechat', adult, consent)).sessionToken;
    const { number, ready } = await api('privacy', teen);
    assert.equal(ready, false);
    await api('reapply', teen, {}, 403);
    await api('auth/wechat', teen, consent, 409);
    const old = await api('privacy/code', teen, {});
    const { code } = await api('privacy/code', teen, {});
    const claim = { number, code, confirm: true };
    await api('privacy/guardian', teen, claim, 403);
    await api('privacy/guardian', adult, { ...claim, code: old.code }, 409);
    await api('privacy/guardian', adult, claim);
    await api('privacy/guardian', adult, claim, 409);
    assert.equal((await api('me', teen)).privacyReady, true);
    await api('privacy/publish', teen, { confirm: true }, 403);
    await api('privacy/release', adult, { number, confirm: true });
    assert.equal((await api('privacy', teen)).ready, false);
    await api('reapply', teen, {}, 403);
  });
  await testPairedPages({t,db,appId,localGateway,reviewer,consent});
  await testUserContent({t,db,api,appId,localGateway,reviewer,consent,startApi});
  await testPolicyChanges({t,db,api,first,consent,localGateway,appId});
  await testRetention({t,db,api,first,startApi,consent});
  await testRights({t,db,api,consent});
  await testConcurrentEntries({t,db,api,localGateway,consent,reviewer});
  await testReviewRaces({t,db,api,localGateway,consent,startApi});
  await testAdminEligibility({t,db,api,consent,first,appId,localGateway,reviewer,startApi});
  await testCleanupFailure({t,db,api,startApi,reviewer,appId,localGateway,consent,first});
  await testRestore({t,db,dbServer,apiServer,stop,ready,mysql,home,temp,options,user,password,port,database,info});
});
