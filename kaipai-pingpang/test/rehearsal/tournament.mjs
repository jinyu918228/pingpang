// Run only inside isolated-mysql.mjs. The app, gateway and database are all disposable.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadWechatPages } from '../wechat-pages.mjs';

const initial = 1350;
const tap = (id, action) => ({ currentTarget: { dataset: { id, action } } });

export function phone(appId, callContainer, showModal) {
  const storage = new Map();
  const { api, openEvents, openDraw, openManage, openProfile } = loadWechatPages({
    getAccountInfoSync: () => ({ miniProgram: { appId } }),
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
    pageScrollTo() {}, showToast() {}, showModal, cloud: { callContainer },
  });
  const events = openEvents();
  events.onLoad();
  return { api, events, draw: openDraw(), openManage, openProfile };
}

export async function openForm(events, id, action, eventId) {
  await events.refresh();
  assert.equal(events.data.loadError, '');
  if (eventId) {
    if (events.data.expandedEvent !== eventId) await events.openPairings(eventId);
    assert.equal(events.data.matchError, '');
    const row = events.data.matchRows.find(m => m.id === id);
    assert.ok(row?.actions.includes(action),
      JSON.stringify({action,id,rows:events.data.matchRows.map(m => [m.id,m.status,m.actions])}));
  }
  await events.act(tap(id, action));
  assert.equal(events.data.editor?.action, action, events.data.error || '未打开 ' + action);
}

export async function submit(events) {
  await events.submit();
  assert.equal(events.data.error, '');
  assert.equal(events.data.editor, null);
  assert.equal(events.data.loadError, '');
}

export async function simulateTournament(t, { db, appId, consent, localGateway, api, reviewer, startApi }) {
  const host = phone(appId, localGateway('synthetic-organizer'));
  await host.api('auth/wechat', consent);
  const [clubId] = (await host.api('me')).clubAdminIds;
  assert.ok(clubId);
  const players = new Map();
  // Same initial rating and ordered IDs give a reproducible snake draw. The ninth
  // invited player attempts to join after all eight places have been filled.
  for (let n = 1; n <= 9; n++) {
    const p = phone(appId, localGateway('synthetic-tournament-' + n));
    await p.api('auth/wechat', consent);
    await p.api('reapply', {
      real_name: '演练球员' + n, phone: '1300000010' + n, gender: n % 2 ? 'F' : 'M',
      city: '徐州市', initial_rating: initial,
    });
    const me = await p.api('me');
    assert.equal(me.review_status, 'approved');
    assert.equal(me.rating, initial);
    assert.equal(me.rd, 220);
    players.set(me.id, { ...p, n, number: me.number });
  }
  assert.equal(players.size, 9);
  const roster = [...players.values()];
  const entrants = roster.slice(0, 8);
  const number = id => players.get(id).n;
  // Early start is allowed only on the scheduled date in Shanghai.
  const untilMidnight = 86400000 - (Date.now() + 8 * 3600000) % 86400000;
  if (untilMidnight <= 60000) await sleep(untilMidnight + 100);
  const event = {
    title: '本机八人周赛', venue: '演练馆', club_id: clubId, tier: 'T1', capacity: 8, fee_yuan: 0,
    division: '精英公开组 Open', format: 'singles', best_of: 3, scope: 'invited',
    invitees: roster.map(p => p.number).join(','), offer_minutes: 0, drawMode: 'group', mode: 'players',
    deadline: new Date(Date.now() + 30000).toISOString(),
    starts_at: new Date(Date.now() + 60000).toISOString(),
  };
  await assert.rejects(host.api('events', event), /人工审核/);
  const { queue } = await api('privacy', reviewer);
  const pending = queue.find(x => x.scope === '/api/events' && JSON.parse(x.sample).text === event.title + ' · ' + event.venue);
  assert.ok(pending);
  await api('privacy/review', reviewer, { id: pending.id, decision: 'allow', confirm: true });
  const { id } = await host.api('events', event);
  const drawPath = 'draw/' + id;
  const draw = (action, body) => host.api(drawPath + (action ? '/' + action : ''), body);
  const query = async sql => (await db.execute(sql, [id]))[0];
  const awards = () => query('SELECT player_id,points FROM qp_awards WHERE event_id=? ORDER BY player_id');
  const ledger = () => query(`SELECT m.id, l.player_id, l.before_rating, l.after_rating, l.before_rd, l.after_rd,
    l.qr_weight,l.repeat_factor FROM rating_ledger l JOIN matches m ON m.id=l.match_id
    WHERE m.event_id=? ORDER BY m.confirmed_order,l.player_id`);
  await draw('configure', { rev: (await draw()).rev,
    config: { mode: 'group', groups: 2, tables: 4, advance: 2, bronze: true, bracket: 'fixed', bye: 'fixed' } });

  const join = 'events/' + id + '/join';
  const waiver = { waiver_agreed: true };
  await Promise.all(entrants.map(async ({events}) => {
    await openForm(events, id, 'join');
    assert.equal(events.data.editor.needWaiver, true);
    events.toggleWaiver();
  }));
  await Promise.all([...entrants.map(p => submit(p.events)), entrants[0].api(join, waiver)]);
  await assert.rejects(roster[8].api(join, waiver), /满员/);
  const bibs = entrants.map(p => p.events.data.events.find(e => e.id === id).bib);
  assert.equal(new Set(bibs).size, 8);
  const { people } = await api('event/' + id + '/roster');
  assert.equal(people.length, 8);
  assert.deepEqual(people.map(p => p.alias).sort(), bibs.slice().sort());
  for (const p of people) assert.equal(p.nickname, '球友 ' + p.alias);
  assert.equal((await draw()).checked, 0);
  await Promise.all(entrants.map(async p => {
    p.draw.onLoad({eventId: id});
    await p.draw.refresh();
    assert.equal(p.draw.data.page?.canCheck, true, p.draw.data.error);
    await p.draw.sign(tap());
    assert.equal(p.draw.data.page.signed, true, p.draw.data.error);
  }));
  const before = await draw('preview', {});
  assert.equal(before.count, 8);
  assert.equal(before.summary.total, 16);
  assert.equal(before.summary.waves, 5);
  assert.equal(before.fixtures.length, 12);
  assert.deepEqual(before.groups.map(g => g.map(number)), [[1,4,5,8],[2,3,6,7]]);
  await assert.rejects(draw('start', { rev: before.rev }), /报名截止/);
  t.diagnostic('8 人并发报名和签到，重复报名不占位，满员拒绝第 9 人，8 个匿名参赛号与回执相符');

  // Use the organizer's real early-close and early-start controls.
  for (const action of ['close','start-now']) {
    await openForm(host.events, id, action);
    host.events.data.editor.fields.find(f => f.key === 'reason').value = '模拟参赛者均已签到并同意开赛';
    await submit(host.events);
  }
  const preview = await draw('preview', {});
  assert.deepEqual(preview.fixtures, before.fixtures);
  await draw('start', { rev: preview.rev });
  await assert.rejects(entrants[0].api(drawPath + '/check-in', {cancel:true}), /锁定/);
  const results = [];
  for (let wave = 1; wave <= 5; wave++) {
    const page = await draw();
    assert.equal(page.wave, wave);
    const games = page.games;
    assert.equal(games.length, wave <= 3 ? 4 : 2);
    assert.equal(new Set(games.flatMap(g => [g.a, g.b])).size, games.length * 2);
    assert.equal(new Set(games.map(g => g.table_no)).size, games.length);
    if (wave <= 3) {
      const scheduled = preview.fixtures.filter(f => f.wave === wave);
      assert.deepEqual(games.map(g => [g.a,g.b,g.table_no]), scheduled.map(f => [f.a,f.b,f.table]));
    } else {
      const pairs = games.map(g => [number(g.a), number(g.b)].sort()).sort();
      assert.deepEqual(pairs, wave === 4 ? [[1,3],[2,4]] : [[1,2],[3,4]]);
    }
    for (const game of games) {
      const {a, b, id: match} = game;
      const path = 'matches/' + match;
      const first = !results.length;
      // The lower simulation number always wins. Include deciding games and deuce.
      const line = results.length % 2 ? [[9,11],[12,10],[11,7]] : [[11,8],[11,9]];
      const scores = a < b ? line : line.map(([x,y]) => [y,x]);
      if (first) {
        await assert.rejects(draw('advance', {rev:page.rev}), /全部对局/);
        await assert.rejects(host.api(path + '/report', {games:[[11,10],[11,9]],expected:0}), /三局两胜/);
        await assert.rejects(players.get(a).api(path + '/report', {games:scores,expected:0}), /无权/);
      }
      await openForm(host.events, match, 'report', id);
      const form = host.events.data.editor;
      assert.equal(form.path, path + '/report');
      scores.forEach((pair, i) => { form.games[i].scores = pair.map(String); });
      await submit(host.events);
      const confirm = async player => {
        const {events} = players.get(player);
        await openForm(events, match, 'confirm', id);
        assert.equal(events.data.editor.path, path + '/confirm');
        assert.ok(events.data.editor.summary.some(line => line.startsWith('胜者')));
        await submit(events);
      };
      await confirm(a);
      assert.equal((await ledger()).length, results.length * 2, '单方确认不得计分');
      if (first) await assert.rejects(players.get(a).api(path + '/confirm', {expected:1}), /无权/);
      await confirm(b);
      if (first) await assert.rejects(players.get(b).api(path + '/confirm', {expected:1}), /状态已变化/);
      results.push({ match, wave, table:game.table_no, a, b, scores, bronze:!!game.bronze });
      assert.equal((await ledger()).length, results.length * 2);
    }
    const ready = await draw();
    assert.equal(ready.action, ['wave','wave','ko','ko','finish'][wave-1]);
    assert.deepEqual(await awards(), [], '结赛前不得发放赛季分');
    if (wave < 5) await draw('advance', {rev:ready.rev});
  }
  const final = await draw();
  assert.equal(results.length, 16);
  assert.equal(results.filter(g => g.bronze).length, 1);
  assert.equal(new Set(results.slice(0,12).map(g => [g.a,g.b].sort().join('-'))).size, 12);
  t.diagnostic('5 批自动对阵，12 场小组赛、2 场半决赛和 2 场奖牌赛，16 场逐局录入且双方确认');

  const finish = () => draw('finish', {rev:final.rev});
  const attempts = await Promise.allSettled([finish(), finish()]);
  assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
  assert.match(attempts.find(x => x.status === 'rejected').reason.message, /赛事已取消或结束/);
  const closed = await draw();
  assert.equal(closed.phase, 'ended');
  assert.equal(closed.history.length, 16);
  for (const g of results) {
    const recorded = closed.history.find(row => row.id === g.match);
    assert.equal(recorded.status, 'confirmed');
    assert.equal(recorded.win, Math.min(g.a,g.b));
    assert.deepEqual(recorded.games, g.scores);
  }
  const entries = await ledger();
  const points = await awards();
  assert.equal(entries.length, 32);
  assert.equal(points.length, 8);
  assert.equal(points.reduce((sum,p) => sum + p.points,0),124);
  const totals = new Map(entrants.map(p => [p.n,[initial,220]]));
  for (const [i,row] of entries.entries()) {
    const game = results[Math.floor(i/2)];
    assert.equal(row.id, game.match);
    assert.equal(row.player_id, i%2 ? Math.max(game.a,game.b) : Math.min(game.a,game.b));
    assert.equal(Number(row.qr_weight),0.8);
    assert.equal(Number(row.repeat_factor),1);
    const n = number(row.player_id);
    assert.deepEqual([row.before_rating,row.before_rd],totals.get(n));
    totals.set(n,[row.after_rating,row.after_rd]);
  }
  // Independently calculated Glicko expectations for the above draw, with
  // equal initial ratings, weight 0.8 and no dominant sweep or repeat discount.
  const ratingDelta = [259,167,69,-23,-60,-60,-176,-176];
  const season = [40,28,20,16,5,5,5,5];
  for (const [i,row] of points.entries()) {
    const n = number(row.player_id);
    const s = closed.standings.find(p => p.id === row.player_id);
    assert.equal(n,i+1);
    const matches = closed.history.filter(g => g.a === s.id || g.b === s.id);
    assert.equal(s.wins, matches.filter(g => g.win === s.id).length);
    assert.equal(s.losses, matches.length - s.wins);
    assert.deepEqual([s.rank,s.delta,s.points,row.points],[n<=4?n:null,ratingDelta[i],season[i],season[i]]);
    assert.deepEqual(totals.get(n),[initial+ratingDelta[i],n<=4?150:171]);
  }
  // A same-winner correction changes rating weight, but not the bracket or awards.
  // Undoing it must restore all 32 ledger rows, including the downstream matches.
  const firstGame = results[0];
  const correct = (games,expected) => host.api('matches/' + firstGame.match + '/correct',
    { games, expected, reason: '模拟赛核对首场局分' });
  assert.equal((await correct([[11,4],[11,5]],1)).review, undefined);
  const changed = await ledger();
  assert.equal(changed.length,32);
  assert.equal(changed[0].after_rating,initial+84);
  assert.notDeepEqual(changed.slice(2),entries.slice(2));
  assert.deepEqual(await awards(),points);
  await assert.rejects(correct(firstGame.scores,1), /比分已变化/);
  await correct(firstGame.scores,2);
  assert.deepEqual(await ledger(),entries);
  assert.deepEqual(await awards(),points);
  t.diagnostic('更正首场局分后后续水平分重新计算，旧版本提交被拒绝，恢复原比分后三十二条明细完全一致');
  await startApi();
  assert.deepEqual((await draw()).standings,closed.standings);
  assert.deepEqual(await awards(),points);
  assert.deepEqual(await ledger(),entries);
  for (const p of entrants) {
    const me = await p.api('me');
    assert.deepEqual([me.number,me.rating,me.rd,me.seasonQp],[p.number,...totals.get(p.n),season[p.n-1]]);
    await p.draw.refresh();
    assert.equal(p.draw.data.page.ended, true);
    assert.equal(p.draw.data.page.history.length, 16);
  }
  t.diagnostic('结赛并发提交只生效一次，32 条水平分明细，8 条赛季积分合计 124 分，重启后每人回读一致');
  if (process.env.QT_MATCH_REPORT === '1') {
    t.diagnostic('演练明细 ' + JSON.stringify({
      games: results.map(g => ({...g,a:number(g.a),b:number(g.b)})),
      standings: closed.standings.map(s => ({...s,id:number(s.id),rating:totals.get(number(s.id))[0]}))
    }));
  }
}
