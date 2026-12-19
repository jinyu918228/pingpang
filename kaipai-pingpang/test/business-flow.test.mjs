// The fixture runs isolated mysqld and HTTP children on loopback. All players,
// affiliations, dates and pre-existing registrations below are synthetic.
import { testManualAwards } from './manual-awards-cases.mjs';
import { jpeg } from './image-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { host, appId, isolatedDatabase, ready, stop } from './isolated-fixture.mjs';
import { loadWechatPages } from './wechat-pages.mjs';
import { settings } from '../cloudrun/features/draw-engine.js';
import { numberOf } from '../cloudrun/features/public.js';

process.env.TZ = 'UTC';
const path = fileURLToPath(new URL('../cloudrun/server.js', import.meta.url));
test(
  '球台网跨流程业务回归',
  { skip: !process.env.MYSQL_HOME && '请设置 MySQL 8.4 的 MYSQL_HOME' },
  async (t) => {
    assert.equal(host, '127.0.0.1');
    assert.ok(process.env.MYSQL_HOME, '需要本机 MySQL 8.4 的 MYSQL_HOME');
    let service;
    const { db, serviceEnv, apiPort, info, temp } = await isolatedDatabase(t, path, () => stop(service));
    t.diagnostic(info.version);
    const hook = new URL('./fake-commit-disconnect.mjs', import.meta.url).href;
    service = spawn(process.execPath, ['--import', hook, path], {
      env: serviceEnv,
      stdio: 'pipe',
      cwd: temp,
    });
    await ready(service, /已启动/, '临时业务服务');
    const query = async (sql, values = []) => (await db.execute(sql, values))[0];
    const one = async (...args) => (await query(...args))[0];
    const add = async (...args) => (await query(...args)).insertId;
    let seq = 0;
    async function person({ admin = false, club = null, rating = 1350 } = {}) {
      const n = ++seq,
        openid = 'synthetic-review-' + n,
        storage = new Map(),
        calls = [],
        alerts = [];
      const wx = {
        getAccountInfoSync: () => ({ miniProgram: { appId } }),
        getStorageSync: (key) => storage.get(key),
        setStorageSync: (k, v) => storage.set(k, v),
        removeStorageSync: (k) => storage.delete(k),
        pageScrollTo() {},
        showToast: ({ title }) => alerts.push(title),
        showModal: ({ success }) => success?.({ confirm: true, content: wx.content }),
        cloud: {
          async callContainer({ path, method, header, data }) {
            assert.ok(path.startsWith('/api/'));
            const r = await fetch('http://' + host + ':' + apiPort + path, {
              method,
              headers: { ...header, 'X-WX-APPID': appId, 'X-WX-OPENID': openid },
              body: JSON.stringify(data),
              redirect: 'error',
              signal: AbortSignal.timeout(7000),
            });
            calls.push([path, r.status]);
            return { statusCode: r.status, data: await r.json() };
          },
        },
      };
      const pages = loadWechatPages(wx);
      const { playerId: id } = await pages.api('auth/wechat', {
        policy: '2.0.4',
        age: 'adult',
        agree: true,
      });
      await query(
        "UPDATE players SET review_status='approved',admin=?,club_id=?,real_name=?,phone=?,rating=?,peak_rating_12m=?,initial_rating=? WHERE id=?",
        [admin, club, '本地球员' + n, String(13000000000 + n), rating, rating, rating, id],
      );
      if (club) await query('INSERT INTO club_members(club_id,player_id) VALUES (?,?)', [club, id]);
      return { ...pages, wx, id, calls, alerts };
    }
    const owner = await person({ admin: true }),
      other = await person({ admin: true });
    const club = async (name, who) => {
      const id = await add('INSERT INTO clubs(name,owner_id,verified) VALUES (?,?,0)', [
        name,
        who?.id ?? null,
      ]);
      await query("INSERT INTO club_details(club_id,kind) VALUES (?,'club')", [id]);
      return id;
    };
    const hostClub = await club('本地模拟俱乐部');
    async function event({
      c = hostClub,
      team = false,
      tier = 'T1',
      future = false,
      dual = false,
      cap = null,
      capacity = 8,
    } = {}) {
      const id = await add(
        "INSERT INTO events(title,venue,starts_at,deadline,capacity,club_id,tier,format,team_rating_cap) VALUES ('模拟赛','演练场',?,?, ?,?,?,?,?)",
        [
          new Date(Date.now() + (future ? 1 : -1) * 3600000),
          new Date(Date.now() + (future ? 20 : -80) * 60000),
          capacity,
          c,
          tier,
          team ? 'team' : 'singles',
          cap,
        ],
      );
      await query('INSERT INTO event_control(event_id,double_check) VALUES (?,?)', [id, dual]);
      if (team)
        await query(
          'INSERT INTO team_settings(event_id,minimum_players,per_club,fill_hours,offer_minutes) VALUES (?,3,2,6,120)',
          [id],
        );
      return id;
    }
    async function moderated(p, route, data) {
      try {
        return await p.api(route, data);
      } catch (e) {
        if (e.statusCode !== 423) throw e;
      }
      const item = await one(
        "SELECT id FROM content_checks WHERE player_id=? AND decision='pending' ORDER BY id DESC LIMIT 1",
        [p.id],
      );
      await (p === other ? owner : other).api('privacy/review', {
        id: item.id,
        decision: 'allow',
        confirm: true,
      });
      return await p.api(route, data);
    }
    async function group(n, opts = {}) {
      const a = [];
      for (let i = 0; i < n; i++) a.push(await person(opts));
      return a;
    }
    const register = async (id, a) => {
      for (const p of a)
        await query('INSERT INTO registrations(event_id,player_id) VALUES (?,?)', [id, p.id]);
    };
    const match = async (id, a, b, previous) =>
      (
        await owner.api('events/' + id + '/pair', {
          a: a.id,
          b: b.id,
          ...(previous ? { allow_rematch: true, rematch_after: previous } : {}),
        })
      ).id;
    const win = [
        [11, 8],
        [11, 8],
      ],
      lose = [
        [8, 11],
        [8, 11],
      ];
    async function play(mid, games = win) {
      await owner.api('matches/' + mid + '/report', { games, expected: 0 });
      await other.api('matches/' + mid + '/confirm', { expected: 1 });
    }
    async function draw(id, players) {
      await register(id, players);
      await query(
        "INSERT INTO draw_events(event_id,phase,config,seed) VALUES (?,'open',?,'0123456789abcdef0123456789abcdef')",
        [id, JSON.stringify(settings({ mode: 'league', tables: 1 }, players.length))],
      );
      for (const p of players) await owner.api('draw/' + id + '/check-in', { playerId: p.id });
      const { rev } = await owner.api('draw/' + id + '/preview', {});
      await owner.api('draw/' + id + '/start', { rev });
      return owner.api('draw/' + id);
    }
    async function squad(id, c, players) {
      const squad = await add('INSERT INTO team_squads(event_id,club_id,leader_id,name) VALUES (?,?,?,?)', [
        id,
        c,
        players[0].id,
        '本地队伍' + c,
      ]);
      let current;
      for (const p of players) {
        await players[0].api('team/' + id + '/invite', { squad, player: p.id });
        current = await p.api('team/' + id + '/accept', { squad, waiver_agreed: true });
      }
      return { squad, state: current.state };
    }
    async function duel(cap = 0, open = false) {
      const id = await event({ team: true, future: true, cap: cap || null });
      const c1 = await club('模拟甲' + id),
        c2 = await club('模拟乙' + id);
      const a = await group(3, { club: c1, rating: 1600 }),
        b = await group(3, { club: c2, rating: 1100 });
      const A = await squad(id, c1, a),
        B = await squad(id, c2, b);
      if (!open)
        await query(
          'UPDATE events SET starts_at=NOW(3)-INTERVAL 1 HOUR,deadline=NOW(3)-INTERVAL 2 HOUR WHERE id=?',
          [id],
        );
      const schedule = () =>
        owner.api('team/' + id + '/schedule', {
          a: A.squad,
          b: B.squad,
          pairs: a.map((p, i) => ({ a: p.id, b: b[i].id })),
        });
      return { id, a, b, c1, c2, A, B, schedule };
    }
    await t.test('固定赛程的复核与误录', async () => {
      const players = await group(3),
        id = await event({ dual: true }),
        route = 'draw/' + id;
      let view = await draw(id, players);
      for (let i = 0; i < 3; i++) {
        const g = view.games[0];
        const k = players.findIndex((p) => p.id === g.a);
        await play(g.id, players[(k + 1) % 3].id === g.b ? win : lose);
        const v = await owner.api(route);
        await owner.api(route + '/advance', { rev: v.rev });
        view = await owner.api(route);
      }
      assert.equal(view.stage, 'tie');
      await owner.api(route + '/judge', { rev: view.rev, table: 1, score: [11, 9] });
      view = await other.api(route);

      const pending = view.rev;
      assert.deepEqual(view.games[0].reported.score, [11, 9]);
      assert.equal(view.action, null);
      const judge = (p, rev, change) => p.api(route + '/judge', { rev, table: 1, ...change });
      await assert.rejects(judge(owner, pending, { score: [11, 9] }), /另一位/);
      await assert.rejects(judge(other, pending, { score: [9, 11] }), /退回/);
      await judge(other, pending, { returnReport: true });
      view = await owner.api(route);
      assert.ok(!view.games[0].reported);
      await judge(owner, view.rev, { score: [9, 11] });
      await assert.rejects(judge(other, pending, { score: [11, 9] }));
      view = await other.api(route);
      await judge(other, view.rev, { score: [9, 11] });
      const corrected = (await owner.api(route)).games[0];
      assert.equal(corrected.win, corrected.b);
      assert.deepEqual(corrected.games, [[9, 11]]);
    });

    await t.test('固定赛程双人复核时，伤退待审不得录分或推进，可退回重录', async () => {
      const id = await event({ dual: true }),
        route = 'draw/' + id;
      const first = await draw(id, await group(2)),
        match = first.games[0];
      const body = { table: 1, matchId: match.id, playerId: match.a, reason: '伤退', partial: [[4, 6]] };
      const report = (p, rev) => p.api(route + '/judge', { rev, ...body });
      await report(owner, first.rev);
      const pending = await other.api(route);
      assert.equal(pending.games[0].status, 'disputed');
      assert.equal(pending.action, null);
      await assert.rejects(report(owner, pending.rev), /另一位/);
      await assert.rejects(owner.api('matches/' + match.id + '/report', { games: win, expected: 1 }));
      await other.api(route + '/judge', { rev: pending.rev, table: 1, returnReport: true });
      const reset = await owner.api(route);
      assert.equal(reset.games[0].status, 'scheduled');
      await report(owner, reset.rev);
      await assert.rejects(report(other, pending.rev));
      await report(other, (await other.api(route)).rev);
      const done = await owner.api(route);
      assert.equal(done.games[0].status, 'void');
      assert.equal(done.games[0].win, match.b);
      assert.equal(done.action, 'finish');
    });

    await t.test('取消已裁定团体赛', async () => {
      const { id, b, c1, c2, schedule } = await duel();
      await schedule();
      const rows = await query('SELECT id FROM matches WHERE event_id=? ORDER BY rubber_no', [id]);
      for (let i = 0; i < 2; i++)
        await owner.api('team/' + id + '/judge', {
          matchId: rows[i].id,
          expected: 0,
          player: b[i].id,
          kind: 'absent',
          reason: '赛前弃权',
        });
      const get = () => query('SELECT team_elo FROM clubs WHERE id IN (?,?) ORDER BY id', [c1, c2]);
      const before = await get();

      assert.deepEqual(
        before.map((c) => c.team_elo),
        [1516, 1484],
      );
      await assert.rejects(
        moderated(owner, 'event/' + id + '/cancel', { revision: 0, reason: '场地变化' }),
        /团体裁定|结算结果/,
      );
      assert.deepEqual(await get(), before);
      assert.equal(
        (await one('SELECT cancelled_at FROM event_control WHERE event_id=?', [id])).cancelled_at,
        null,
      );
    });

    await t.test('团队限分按可排出的阵容计算，超限队伍不能占用正式名额', async () => {
      const { id, A, B, c1, a } = await duel(4000, true);
      assert.equal(A.state, 'forming');
      assert.equal(B.state, 'confirmed');
      const sub = await person({ club: c1, rating: 800 });
      await a[0].api('team/' + id + '/invite', { squad: A.squad, player: sub.id });
      const result = await sub.api('team/' + id + '/accept', { squad: A.squad, waiver_agreed: true });
      assert.equal(result.state, 'confirmed');
    });

    await t.test('取消待补人队伍后退费登记', async () => {
      const id = await event({ team: true, future: true }),
        c = await club('退费案例');
      const a = await group(3, { club: c }),
        { squad: s } = await squad(id, c, a);
      await owner.api('event/' + id + '/payment', {
        player_id: a[0].id,
        payment: 'paid',
        amount_yuan: 80,
        previous: 'unpaid',
      });
      const roster = () => owner.api('event/' + id + '/roster'),
        before = await roster();
      const status = await a[2].api('team/' + id + '/leave', { squad: s });
      await moderated(owner, 'event/' + id + '/cancel', { revision: 0, reason: '主办方取消' });
      const after = await roster();

      assert.equal(before.people.length, 3);
      assert.equal(status.state, 'filling');
      assert.equal(after.people.length, 0);
      assert.equal(after.accounts.filter((p) => p.id === a[0].id && p.payment === 'paid').length, 1);
      await owner.api('event/' + id + '/payment', {
        player_id: a[0].id,
        payment: 'refunded',
        amount_yuan: 80,
        previous: 'paid',
      });
      assert.equal((await roster()).receipts.filter((r) => r.status === 'refunded').length, 1);
    });
    await t.test('会员候补顺延', async () => {
      const c = await club('会员候补案例'),
        id = await event({ capacity: 2, c, future: true });
      const [a, b, p, q] = await group(4, { club: c });
      await query("INSERT INTO event_access(event_id,scope) VALUES (?,'members')", [id]);
      await query('INSERT INTO event_wait_rules(event_id,offer_minutes) VALUES (?,120)', [id]);
      for (const u of [a, b]) await u.api('events/' + id + '/join', { waiver_agreed: true });
      for (const u of [p, q]) await u.api('events/' + id + '/waitlist', {});
      await p.api('community/leave', { club_id: c });
      await a.api('events/' + id + '/leave', {});

      const queue = await query(
        'SELECT player_id,offer_until IS NOT NULL held FROM event_waitlist WHERE event_id=?',
        [id],
      );
      assert.deepEqual(queue, [{ player_id: q.id, held: 1 }]);
      await q.api('events/' + id + '/accept-seat', { waiver_agreed: true });
      assert.ok(await one('SELECT 1 FROM registrations WHERE event_id=? AND player_id=?', [id, q.id]));
    });
    await t.test('停业后旧场改期与报名', async () => {
      const lead = await person(),
        c = await club('停业案例', lead),
        id = await event({ c });
      const caseId = (await lead.api('community/close', { club_id: c, detail: '撤场' })).id;
      await owner.api('community/approve', { id: caseId, reply: '停业' });
      await assert.rejects(
        moderated(lead, 'event/' + id + '/change', {
          revision: 0,
          starts_at: new Date(Date.now() + 86400000).toISOString(),
          venue: '新场',
          city: '徐州市',
          capacity: 8,
          fee_yuan: 0,
          reason: '变更时间',
        }),
        /停业/,
      );
      await assert.rejects(
        lead.api('event/' + id + '/reopen', {
          revision: 0,
          deadline: new Date(Date.now() + 3600000).toISOString(),
        }),
        /停业/,
      );
      // A legacy event reopened before the fix must also reject new entries.
      await query(
        'UPDATE events SET starts_at=NOW()+INTERVAL 2 HOUR, deadline=NOW()+INTERVAL 1 HOUR WHERE id=?',
        [id],
      );
      await assert.rejects((await person()).api('events/' + id + '/join', { waiver_agreed: true }), /停业/);
    });
    await t.test('迁址与旧认证交叉办理', async () => {
      const lead = await person(),
        c = await club('旧馆名称', lead);
      const files = Array(3).fill(jpeg);
      const cert = await lead.api('community/certify', { club_id: c, detail: '旧馆申请', files });
      const moving = await moderated(lead, 'community/move', {
        club_id: c,
        name: '新馆名称',
        address: '新址',
        province: '江苏省',
        city: '徐州市',
        district: '新城区',
        detail: '申请迁址',
      });
      const check = () =>
        one('SELECT name,certified FROM clubs JOIN club_details ON id=club_id WHERE id=?', [c]);
      await owner.api('community/approve', { id: moving.id, reply: '迁址确认' });
      const before = await check();

      await assert.rejects(
        owner.api('community/approve', { id: cert.id, reply: '原材料通过' }),
        (e) => e.statusCode === 409,
      );
      assert.equal(before.certified, 0);
      assert.deepEqual(await check(), before);
      const audit = await one(
        "SELECT action FROM operations WHERE target=? AND detail->>'$.kind'='certify' ORDER BY id DESC LIMIT 1",
        [cert.id],
      );
      assert.equal(audit.action, 'reject');
      const retry = await lead.api('community/certify', { club_id: c, detail: '新馆材料', files });
      await owner.api('community/approve', { id: retry.id, reply: '重新核对' });
      assert.equal((await check()).certified, 1);
    });
    await t.test('线下当班交接与不公开球员卡', async () => {
      const p = await person(),
        id = await event({ future: true });
      const page = owner.openEvents();
      page.onLoad({});
      await page.refresh();
      await page.loadRoster(id);
      assert.equal(page.data.loadError, '');
      owner.wx.content = numberOf(p.id);
      owner.calls.length = 0;
      await page.assignDuty({ currentTarget: { dataset: { id, duty: 'desk' } } });

      assert.ok(!owner.calls.some(([path]) => path.startsWith('/api/players/')));
      assert.equal(
        (await one("SELECT player_id FROM event_duty WHERE event_id=? AND duty='desk'", [id])).player_id,
        p.id,
      );
      assert.equal((await p.api('privacy')).published, false);
      await assert.rejects(
        owner.api('event/' + id + '/duty', { duty: 'lead', previous: 0, number: numberOf(p.id) }),
        (e) => e.statusCode === 403,
      );
    });
    await t.test('移交当班后保留历史发布人，不阻止注销', async () => {
      const p = await person({ club: hostClub });
      await query('INSERT INTO club_admins(club_id,player_id,granted_by) VALUES (?,?,?)', [
        hostClub,
        p.id,
        owner.id,
      ]);
      const { id } = await moderated(p, 'events', {
        title: '交班演练',
        venue: '模拟场地',
        city: '徐州市',
        club_id: hostClub,
        starts_at: new Date(Date.now() + 7200000).toISOString(),
        deadline: new Date(Date.now() + 3600000).toISOString(),
        fee_yuan: 0,
        capacity: 8,
      });
      await assert.rejects(p.api('privacy/close', { confirm: true }), /未结束赛事/);
      await owner.api('event/' + id + '/duty', {
        duty: 'lead',
        previous: p.id,
        number: numberOf(other.id),
      });
      await p.api('community/resign', { club_id: hostClub });

      await p.api('privacy/close', { confirm: true });
      assert.equal(
        (await one("SELECT player_id FROM event_duty WHERE event_id=? AND duty='publisher'", [id])).player_id,
        p.id,
      );
    });
    await t.test('手动名次人数', async () => {
      const id = await event({ tier: 'T2' }),
        players = await group(8);
      await register(id, players);
      for (let k = 0; k < 8; k += 2) await play(await match(id, players[k], players[k + 1]));
      await owner.api('event/' + id + '/finish', {});
      const { version } = await owner.api('awards/' + id);
      const awards = players.map((p, i) => ({
        player_id: p.id,
        placement: ['champion', 'runner_up'][i] ?? 'semifinal',
      }));

      const submit = (awards, version) =>
        owner.api('events/' + id + '/award-qp', { version, awards, reason: '核对前四' });
      await assert.rejects(submit(awards, version), /四强/);
      await submit(awards.slice(0, 4), version);
      await assert.rejects(submit([awards[4]], (await owner.api('awards/' + id)).version), /四强/);
      assert.equal((await one('SELECT COUNT(*) n FROM qp_awards WHERE event_id=?', [id])).n, 4);
    });
    await t.test('手动赛改判对已发名次和后一站成绩单的影响', async () => {
      const id = await event({ tier: 'T2' }),
        [a, b, c] = await group(3);
      await register(id, [a, b]);
      const mid = await match(id, a, b);
      await play(mid);
      await owner.api('event/' + id + '/finish', {});
      const { version } = await owner.api('awards/' + id);
      await owner.api('events/' + id + '/award-qp', {
        version,
        awards: [
          { player_id: a.id, placement: 'champion' },
          { player_id: b.id, placement: 'runner_up' },
        ],
      });
      const later = await event(),
        d = await draw(later, [a, c]),
        g = d.games[0];
      await play(g.id, a.id === g.a ? win : lose);
      const route = 'draw/' + later;
      await owner.api(route + '/finish', { rev: (await owner.api(route)).rev });
      const change = async () => ({
        stored: (await owner.api(route)).standings.find((p) => p.id === a.id)?.delta,
        ledger: (
          await one(
            'SELECT after_rating-before_rating delta FROM rating_ledger WHERE match_id=? AND player_id=?',
            [g.id, a.id],
          )
        ).delta,
      });
      const before = await change();
      await owner.api('matches/' + mid + '/correct', { expected: 1, reason: '胜负录反', games: lose });
      const ticket = await one("SELECT id FROM casework WHERE object_id=? AND kind='correction'", [mid]);
      await other.api('official/' + ticket.id + '/approve', { reply: '经复核，乙方胜' });

      const after = await change();
      assert.equal(before.stored, before.ledger);
      assert.notEqual(after.ledger, before.ledger);
      assert.equal(after.stored, after.ledger);
      assert.deepEqual(
        await query('SELECT player_id,placement,points FROM qp_awards WHERE event_id=? ORDER BY player_id', [
          id,
        ]),
        [
          { player_id: a.id, placement: 'runner_up', points: 70 },
          { player_id: b.id, placement: 'champion', points: 100 },
        ],
      );
    });
    await testManualAwards(t, { owner, other, group, event, match, register, play, query, one, win, lose });

    await t.test('两类已办结工单清理后的展示', async () => {
      const id = await event(),
        [a, b] = await group(2);
      await register(id, [a, b]);
      const mid = await match(id, a, b);
      await play(mid);
      await owner.api('event/' + id + '/finish', {});
      for (const kind of ['correction', 'award']) {
        const p = await person({ club: hostClub });
        await query('INSERT INTO club_admins(club_id,player_id,granted_by) VALUES (?,?,?)', [
          hostClub,
          p.id,
          owner.id,
        ]);
        if (kind === 'correction') {
          await p.api('matches/' + mid + '/correct', { expected: 1, reason: '比分录反', games: lose });
          const { id: ticket } = await one(
            "SELECT id FROM casework WHERE kind='correction' AND status='pending' AND author=?",
            [p.id],
          );
          await owner.api('official/' + ticket + '/reject', { reply: '核对后不调整' });
        } else {
          const award = async (placement) =>
            p.api('events/' + id + '/award-qp', {
              version: (await p.api('awards/' + id)).version,
              awards: [{ player_id: a.id, placement }],
              reason: '核对成绩',
            });
          await award('champion');
          const { id: ticket } = await award('runner_up');
          await owner.api('awards/' + ticket + '/reject', { reply: '核对后不调整' });
        }
        await p.api('community/resign', { club_id: hostClub });
        const measure = async (viewer = owner) => {
          const page = viewer.openManage();
          page.onLoad({});
          viewer.calls.length = 0;
          await page.refresh();
          return {
            cases: viewer.calls.find((c) => c[0] === '/api/official/cases')?.[1],
            error: page.data.error,
            admins: page.data.admins.length,
            items: page.data.items.length,
          };
        };
        const before = await measure();
        assert.equal(before.error, '');
        await p.api(kind === 'award' ? 'privacy/close' : 'privacy/delete', { confirm: true });
        const after = await measure();

        assert.equal(before.admins, 2);
        assert.ok(before.items > 0);
        assert.deepEqual(after, before);
        assert.deepEqual(await measure(other), before);
        const work = await one('SELECT id,payload,detail FROM casework WHERE author=?', [p.id]);
        assert.equal(work.payload, null);
        assert.equal(work.detail, '资料已删除');
        const entry = (await owner.api('official/cases')).find((row) => row.id === work.id);
        assert.ok(entry && !entry.canAct);
        if (kind === 'award') assert.equal(entry.changes, '资料已删除');
        else assert.deepEqual(entry.payload, { old: [], games: [] });
      }
    });

    await t.test('同一费用的发赛与修改', async () => {
      const data = {
        title: '会员联赛',
        venue: '测试馆',
        city: '徐州市',
        club_id: hostClub,
        starts_at: new Date(Date.now() + 7200000).toISOString(),
        deadline: new Date(Date.now() + 3600000).toISOString(),
        fee_yuan: 2001,
        capacity: 6,
      };

      await assert.rejects(moderated(owner, 'events', data), /2000/);
      const { id } = await moderated(owner, 'events', { ...data, fee_yuan: 2000 });
      const edit = (fee_yuan) =>
        moderated(owner, 'event/' + id + '/change', {
          ...data,
          fee_yuan,
          capacity: 8,
          reason: '增加两人',
          revision: 0,
        });
      await assert.rejects(edit(2001), /2000/);
      await query('UPDATE events SET fee_yuan=2001 WHERE id=?', [id]);
      await assert.rejects(edit(2002), /2000/);
      await edit(2001);
      assert.deepEqual(await one('SELECT capacity,fee_yuan FROM events WHERE id=?', [id]), {
        capacity: 8,
        fee_yuan: 2001,
      });
    });

    await t.test('提交成功后断连，回滚失败仍提示先核对，客户端不重发', async () => {
      const p = await person(),
        detail = '模拟回执丢失';
      await assert.rejects(
        p.api('community/feedback', { detail }),
        (e) => e.uncertainWrite && /勿重复提交/.test(e.message),
      );
      assert.deepEqual(
        p.calls.filter(([path]) => path === '/api/community/feedback'),
        [['/api/community/feedback', 503]],
      );
      assert.equal(
        (await one("SELECT COUNT(*) n FROM casework WHERE author=? AND kind='feedback'", [p.id])).n,
        1,
      );
      assert.ok((await p.api('community/inbox')).cases.some((w) => w.detail === detail));
    });
    await t.test('单局加赛伤退需独立复核且不伪造比分',async()=>{
      const players=await group(3),id=await event({dual:true}),route='draw/'+id;
      let view=await draw(id,players);
      for (let i=0;i<3;i++){
        const g=view.games[0],k=players.findIndex(p=>p.id===g.a);
        await play(g.id,players[(k+1)%3].id===g.b ? win:lose);
        const v=await owner.api(route);
        await owner.api(route+'/advance',{rev:v.rev});
        view=await owner.api(route);
      }
      assert.equal(view.stage,'tie');
      const report={table:1,playerId:view.games[0].a,reason:'伤退',partial:[[4,6]]};
      const judge=async (actor,data)=>actor.api(route+'/judge',{rev:(await owner.api(route)).rev,...data});
      await assert.rejects(judge(owner,{...report,partial:[[11,7]]}));
      await judge(owner,report);
      await assert.rejects(judge(owner,report),/另一位/);
      await assert.rejects(judge(other,{table:1,score:[11,9]}),/弃权/);
      await judge(other,{table:1,returnReport:true});
      await judge(owner,report);
      await judge(other,report);
      const done=await owner.api(route);
      assert.equal(done.games[0].win,view.games[0].b);
      assert.deepEqual(done.games[0].games,[]);
      assert.equal(done.action,'wave');
      const publicView=await players[0].api(route);
      assert.equal(publicView.games[0].reason,undefined);
    });
    await t.test('收起未保存的赛制恢复原配置',async()=>{
      const players=await group(8),id=await event({capacity:8});
      await register(id,players);
      await query("INSERT INTO draw_events(event_id,phase,config,seed) VALUES (?,'open',?,'0123456789abcdef0123456789abcdef')",[id,JSON.stringify(settings({mode:'league',tables:4},8))]);
      for (const p of players) await owner.api('draw/'+id+'/check-in',{playerId:p.id});
      const screen=owner.openDraw();screen.onLoad({eventId:id});await screen.refresh();
      assert.ok(screen.data.page.canEdit);screen.toggleSettings();
      screen.input({currentTarget:{dataset:{key:'tables'}},detail:{value:'1'}});
      screen.toggleSettings();
      assert.equal(String(screen.data.fields.find(f=>f.key==='tables').display),'4');
      await screen.preview();
      assert.equal(screen.data.preview.config.tables,4);
      await screen.send('start',{rev:screen.data.preview.rev});
      assert.equal(screen.data.page.games.length,4,screen.data.error);
    });
    await t.test('同人数换人后必须刷新再预览锁定',async()=>{
      const [a,b,c]=await group(3),id=await event({future:true,capacity:2}),route='draw/'+id;
      const attend=async p=>{
        await p.api('events/'+id+'/join',{waiver_agreed:true});
        await other.api(route+'/check-in',{playerId:p.id});
      };
      await query("INSERT INTO draw_events(event_id,phase,config,seed) VALUES (?,'open',?,'0123456789abcdef0123456789abcdef')",[id,JSON.stringify(settings({mode:'league',tables:1},2))]);
      await attend(a);await attend(b);
      const screen=owner.openDraw();screen.onLoad({eventId:id});await screen.refresh();
      assert.equal(screen.data.page.roster.length,2);
      await b.api('events/'+id+'/leave',{});
      await attend(c);
      await query("UPDATE events SET deadline=DATE_SUB(NOW(3),INTERVAL 1 SECOND) WHERE id=?",[id]);
      await screen.preview();
      assert.equal(screen.data.preview,null);
      assert.match(screen.data.error,/刷新/);
      await screen.refresh();
      await screen.preview();
      assert.ok(screen.data.preview,screen.data.error);
      assert.ok(screen.data.preview.fixtures.every(f=>!f.pair.includes('undefined')));
      await screen.send('start',{rev:screen.data.preview.rev});
      const game=screen.data.page.games[0];
      assert.ok([game.a,game.b].includes(c.id));
    });
    await t.test('接任会员注销后可改交另一人', async()=>{
      const lead=await person(), c=await club('交接模拟馆',lead);
      const [a,b]=await group(2,{club:c});
      const give=p=>lead.api('community/handover',{club_id:c,number:numberOf(p.id),detail:'办理交接'});
      const req=await give(a);
      await a.api('privacy/close',{confirm:true});
      assert.equal((await one('SELECT status FROM casework WHERE id=?',[req.id])).status,'rejected');
      const stale=await add("INSERT INTO casework(author,kind,object_id,detail,payload) VALUES (?,'handover',?,'历史交接',?)",
        [lead.id,c,JSON.stringify({target:a.id})]);
      await give(b);
      assert.equal((await one('SELECT status FROM casework WHERE id=?',[stale])).status,'rejected');
    });
    await t.test('过时未排赛仍有人报名时不得停业', async()=>{
      const lead=await person(), c=await club('待办模拟馆',lead);
      const p=await person(), id=await event({c});
      await register(id,[p]);
      const req=await lead.api('community/close',{club_id:c,detail:'停止营业'});
      await assert.rejects(owner.api('community/approve',{id:req.id,reply:'确认停业'}),/未结束/);
      assert.ok(!await one('SELECT 1 FROM club_closures WHERE club_id=?',[c]));
      await assert.rejects(p.api('privacy/close',{confirm:true}),/未结束赛事/);
    });
    await t.test('馆主直接授权时同步办结提名',async()=>{
      const lead=await person(), c=await club('授权模拟馆',lead);
      const [a,b]=await group(2,{club:c});
      const grant=p=>lead.api('clubs/'+c+'/admins/'+p.id+'/grant',{});
      await grant(a);
      const req=await a.api('community/nominate',{club_id:c,number:numberOf(b.id),detail:'提名管理员'});
      await grant(b);
      assert.equal((await one('SELECT status FROM casework WHERE id=?',[req.id])).status,'approved');
      await assert.rejects(a.api('community/nominate',{club_id:c,number:numberOf(b.id),detail:'重复提名'}),/已是管理员/);
      assert.equal((await one('SELECT COUNT(*) n FROM club_admins WHERE club_id=? AND player_id=?',[c,b.id])).n,1);
    });
    await t.test('更名后批准入会，通知显示新名称',async()=>{
      const lead=await person(), c=await club('改名前的球馆',lead), p=await person();
      const join=await p.api('me/club',{club_id:c});
      const move=await moderated(lead,'community/move',{club_id:c,name:'改名后的球馆',address:'新址',province:'江苏省',city:'徐州市',district:'新城区',detail:'更名'});
      await owner.api('community/approve',{id:move.id,reply:'批准更名'});
      await lead.api('club-requests/'+join.id+'/approve',{});
      assert.equal((await one('SELECT name FROM clubs c JOIN club_members m ON c.id=m.club_id WHERE c.id=? AND m.player_id=?',[c,p.id])).name,'改名后的球馆');
      assert.ok(await one("SELECT 1 FROM notices WHERE player_id=? AND title='改名后的球馆' AND detail LIKE '已通过%'",[p.id]));
    });
    await t.test('占位过期时提示候补，旧页面报名冲突也推进队列', async()=>{
      const c=await club('递补模拟馆'),id=await event({c,capacity:2,future:true});
      const [a,b,p,q,r]=await group(5,{club:c});
      await query('INSERT INTO event_wait_rules(event_id,offer_minutes) VALUES (?,120)',[id]);
      const join=x=>x.api('events/'+id+'/join',{waiver_agreed:true});
      await join(a); await join(b);
      for(const x of [p,q])await x.api('events/'+id+'/waitlist',{});
      await a.api('events/'+id+'/leave',{});
      await query('UPDATE event_waitlist SET offer_until=NOW(3)-INTERVAL 1 SECOND WHERE event_id=? AND player_id=?',[id,p.id]);
      const view=r.openEvents();view.onLoad();await view.refresh();
      const card=view.data.events.find(e=>e.id===id);
      assert.equal(card?.action,'waitlist',view.data.loadError);
      await assert.rejects(join(r),/候补确认/);
      assert.ok((await one('SELECT offer_until FROM event_waitlist WHERE event_id=? AND player_id=?',[id,q.id])).offer_until);
    });

    await t.test('团体结赛须逐一核对尚未出场的确认队伍',async()=>{
      const {id,b,schedule}=await duel(0,true);
      const c=await club('未出场队测试馆');
      const third=await squad(id,c,await group(3,{club:c}));
      await query('UPDATE events SET starts_at=NOW(3)-INTERVAL 1 HOUR,deadline=NOW(3)-INTERVAL 2 HOUR WHERE id=?',[id]);
      await schedule();
      const route='team/'+id;
      const rows=await query('SELECT id FROM matches WHERE event_id=? ORDER BY rubber_no',[id]);
      for(let i=0;i<2;i++)await owner.api(route+'/judge',{matchId:rows[i].id,expected:0,player:b[i].id,kind:'absent',reason:'赛前弃权'});
      const view=await owner.api(route);
      assert.deepEqual(view.unplayed,[third.squad]);
      await assert.rejects(owner.api(route+'/finish',{}),/未出场/);
      await assert.rejects(owner.api(route+'/finish',{confirmUnplayed:[-1]}),/未出场/);
      await owner.api(route+'/finish',{confirmUnplayed:view.unplayed});
      assert.ok((await one('SELECT ended_at FROM event_control WHERE event_id=?',[id])).ended_at);
    });
    await t.test('重大变更前报名者确认后仍能退出，后来加入或重新报名不继承此权利',async()=>{
      const id=await event({future:true}), route='event/'+id;
      const [p,q,r]=await group(3);
      const join=x=>x.api('events/'+id+'/join',{waiver_agreed:true});
      await join(p);await join(r);
      const data=await one('SELECT starts_at,deadline,city,capacity,fee_yuan FROM events WHERE id=?',[id]);
      const res=await moderated(owner,route+'/change',{...data,city:'徐州市',venue:'新场地',reason:'更换场地',revision:0});
      assert.equal(res.major,true);
      await p.api(route+'/confirm',{revision:1});
      await r.api(route+'/confirm',{revision:1});
      await q.api('events/'+id+'/join',{revision:1,waiver_agreed:true});
      await r.api('events/'+id+'/leave',{revision:1});
      await r.api('events/'+id+'/join',{revision:1,waiver_agreed:true});
      await query('UPDATE events SET deadline=NOW(3)-INTERVAL 1 SECOND WHERE id=?',[id]);
      await assert.rejects(q.api(route+'/leave',{revision:1}),/不适用/);
      await assert.rejects(r.api(route+'/leave',{revision:1}),/不适用/);
      await assert.rejects(owner.api('events/'+id+'/pair',{a:p.id,b:q.id}),/仍可退出/);
      await p.api(route+'/leave',{revision:1});
      assert.equal((await one('SELECT COUNT(*) n FROM registrations WHERE event_id=?',[id])).n,2);
      assert.equal((await one('SELECT COUNT(*) n FROM event_change_exits WHERE event_id=?',[id])).n,0);
    });
  },
);
