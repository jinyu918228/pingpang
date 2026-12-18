// Only invoked by the isolated MySQL harness. Use the local gateway for every client.
// The few clock changes below are scoped to individual rows in this disposable database.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { phone, openForm, submit } from './tournament.mjs';

const waiver = { waiver_agreed: true };
const ahead = ms => new Date(Date.now() + ms).toISOString();
const signed = (player, id) => player.api('draw/' + id + '/check-in', {});
const playerIds = rows => rows.map(row => row.player_id);
const injury = (page, game, playerId) => ({
  rev: page.rev, table: game.table_no, matchId: game.id, playerId,
  reason: '演练受伤无法继续', partial: [[11, 8], [3, 5]],
});

export async function simulateExceptions(t, { db, appId, consent, localGateway, api, reviewer }) {
  const dialogs = [];
  const host = phone(appId, localGateway('synthetic-organizer'), modal => dialogs.push(modal));
  await host.api('auth/wechat', consent);
  const [clubId] = (await host.api('me')).clubAdminIds;
  assert.ok(clubId);
  const players = [];
  for (let n = 1; n <= 10; n++) {
    const client = phone(appId, localGateway('synthetic-exception-' + n));
    await client.api('auth/wechat', consent);
    await client.api('reapply', {
      real_name: '异常演练' + n, phone: String(13000000200 + n),
      gender: 'F', city: '徐州市', initial_rating: 1350,
    });
    const { id, number, rating, review_status } = await client.api('me');
    assert.equal(review_status, 'approved');
    assert.equal(rating, 1350);
    players.push({ ...client, id, number });
  }
  const byId = id => players.find(p => p.id === id);
  async function judgeFromPage(eventId, game, playerId, reason, partial) {
    const screen = host.draw;
    screen.onLoad({ eventId });
    await screen.refresh();
    assert.equal(screen.data.error, '');
    const { page } = screen.data;
    const index = page.games.findIndex(row => row.id === game.id);
    assert.ok(page.active && page.manager && !page.early && !page.pendingRuling);
    assert.equal(page.games[index].status, 'scheduled');
    assert.ok([page.games[index].a,page.games[index].b].includes(playerId));
    screen.openJudge({ currentTarget: { dataset: { index, id: playerId } } });
    assert.equal(screen.data.judge.matchId, game.id);
    for (const [key,value] of Object.entries({ reason, partial })) {
      screen.judgeInput({ currentTarget: { dataset: { key } }, detail: { value } });
    }
    screen.submitJudge();
    const modal = dialogs.shift();
    assert.match(modal.title, /弃权/);
    modal.success({ confirm: true });
    for (let n = 0; screen.data.busy && n < 500; n++) await sleep(10);
    assert.equal(screen.data.busy, false);
    assert.equal(screen.data.error, '');
    assert.equal(screen.data.judge, null);
    assert.equal(dialogs.length, 0);
    assert.equal(screen.data.page.games[index].withdrawn_player, playerId);
  }
  const play = async game => {
    const path = 'matches/' + game.id;
    const games = game.a < game.b ? [[11,8],[11,9]] : [[8,11],[9,11]];
    await host.api(path + '/report', { expected: 0, games });
    assert.ok((await byId(game.a).api(path + '/confirm', { expected: 1 })).waiting);
    await byId(game.b).api(path + '/confirm', { expected: 1 });
  };

  async function create(title, entrants, mode = 'league', waitlist = false) {
    // Early start is restricted to the same Shanghai calendar day.
    const left = 86400000 - (Date.now() + 8 * 3600000) % 86400000;
    if (left <= 60000) await sleep(left + 100);
    const event = {
      title, venue: '演练馆', club_id: clubId, tier: 'T1', capacity: entrants.length, fee_yuan: 0,
      division: '精英公开组 Open', format: 'singles', best_of: 3, scope: 'invited',
      invitees: players.map(p => p.number).join(','), offer_minutes: waitlist ? 30 : 0,
      drawMode: mode, mode: 'players', deadline: ahead(30000), starts_at: ahead(60000),
    };
    await assert.rejects(host.api('events', event), /人工审核/);
    const { queue } = await api('privacy', reviewer);
    const request = queue.find(row => row.scope === '/api/events' && JSON.parse(row.sample).text === title + ' · ' + event.venue);
    assert.ok(request);
    await api('privacy/review', reviewer, { id: request.id, decision: 'allow', confirm: true });
    const { id } = await host.api('events', event);
    const draw = (action, data) => host.api('draw/' + id + (action ? '/' + action : ''), data);
    const enter = (p, action, data = {}) => p.api('events/' + id + '/' + action, data);
    const manage = (action, data) => host.api('event/' + id + '/' + action, data);
    const step = async action => draw(action, { rev: (await draw()).rev });
    const query = async sql => (await db.execute(sql, [id]))[0];
    const awards = () => query('SELECT player_id,points FROM qp_awards WHERE event_id=? ORDER BY points DESC');
    const ledger = () => query('SELECT l.match_id,l.player_id,l.before_rating,l.after_rating FROM rating_ledger l JOIN matches m ON m.id=l.match_id WHERE m.event_id=? ORDER BY l.match_id,l.player_id');
    if (mode === 'knockout') {
      await draw('configure', { rev: (await draw()).rev,
        config: { mode, tables: 2, bye: 'rating', bronze: true } });
    }
    await Promise.all(entrants.map(p => enter(p, 'join', waiver)));
    assert.equal((await api('event/' + id + '/roster')).people.length, entrants.length);
    if (!waitlist) {
      for (const p of entrants) await signed(p, id);
      await manage('close', { revision: 0, reason: '模拟报名完成' });
      await manage('start-now', { revision: 1, reason: '模拟全员到场同意开赛' });
      await draw('start', { rev: (await draw('preview', {})).rev });
    }
    return { id, draw, enter, manage, step, query, awards, ledger };
  }

  await t.test('候补、缺席和迟到按同一场比赛连续办理', async t => {
    const [a,b,c,d,e,f,g,h,i] = players;
    const { id, draw, enter, manage, query, step, ledger, awards } = await create('本地到场演练', players.slice(0,4), 'league', true);
    const roster = async () => playerIds(await query('SELECT player_id FROM registrations WHERE event_id=? ORDER BY player_id'));
    const queue = async () => (await query('SELECT player_id,offer_until FROM event_waitlist WHERE event_id=? ORDER BY seq'))
      .map(row => [row.player_id, !!row.offer_until]);
    const close = revision => manage('close', { revision, reason: '演练截止' });
    const absence = (p, revision) => ({ player_id: p.id, revision, reason: '已联系并确认本次缺席' });
    const absent = (p, revision) => manage('absent', absence(p, revision));
    const accept = async p => {
      await openForm(p.events, id, 'accept-seat');
      assert.equal(p.events.data.events.find(row => row.id === id)?.action, 'accept-seat');
      assert.ok(p.events.data.editor.needWaiver);
      p.events.toggleWaiver();
      await submit(p.events);
    };

    for (const p of [e,f,g]) {
      await openForm(p.events, id, 'waitlist');
      assert.equal(p.events.data.events.find(row => row.id === id)?.action, 'waitlist');
      await submit(p.events);
      if (p === f) await enter(f, 'waitlist');
    }
    assert.deepEqual(await queue(), [[e.id,false],[f.id,false],[g.id,false]]);
    await enter(d, 'leave');
    assert.deepEqual(await roster(), [a.id,b.id,c.id]);
    assert.deepEqual(await queue(), [[e.id,true],[f.id,false],[g.id,false]]);
    await assert.rejects(close(0), /候补保留/);
    await assert.rejects(enter(f, 'accept-seat', waiver), /名额未到/);
    await assert.rejects(enter(i, 'join', waiver), /满员/);
    await openForm(e.events, id, 'drop-seat');
    assert.ok(e.events.data.events.find(row => row.id === id)?.waitingMine);
    await submit(e.events);
    assert.deepEqual(await queue(), [[f.id,true],[g.id,false]]);
    const [expired] = await db.execute('UPDATE event_waitlist SET offer_until=NOW(3)-INTERVAL 1 SECOND WHERE event_id=? AND player_id=? AND offer_until IS NOT NULL', [id,f.id]);
    assert.equal(expired.affectedRows, 1);
    await enter(h, 'waitlist');
    assert.deepEqual(await queue(), [[g.id,true],[h.id,false]]);
    await assert.rejects(enter(f, 'accept-seat', waiver), /失效/);
    await assert.rejects(enter(g, 'accept-seat'), /健康安全声明/);
    await accept(g);
    assert.deepEqual(await roster(), [a.id,b.id,c.id,g.id]);
    t.diagnostic('4 个名额，候补不占报名数。首人放弃、第二人超时、第三人确认后补入，拒绝插队和抢位');

    await assert.rejects(absent(c, 0), /截止后/);
    assert.equal((await close(0)).revision, 1);
    await signed(a, id);
    const desk = host.events;
    await desk.refresh();
    await desk.loadRoster(id);
    assert.ok(desk.data.internal && desk.data.rosterManager);
    const card = desk.data.events.find(row => row.id === id);
    assert.ok(card.canChange && card.closed && !card.wait_confirm);
    await desk.roll({ currentTarget: { dataset: { id, player: b.id, checked: false } } });
    assert.ok(desk.data.roster.find(row => row.id === b.id).verified);
    assert.equal((await draw()).checked, 1);
    await assert.rejects(absent(a, 1), /已到场/);
    await assert.rejects(absent(b, 1), /已到场/);
    await assert.rejects(a.api('event/' + id + '/absent', absence(c, 1)), /授权人员/);
    await desk.act({ currentTarget: { dataset: { id, player: c.id, action: 'absent' } } });
    assert.equal(desk.data.editor?.absentPlayer, c.id, desk.data.error);
    desk.data.editor.fields.find(field => field.key === 'reason').value = absence(c, 1).reason;
    await submit(desk);
    await assert.rejects(absent(c, 1), /已更新/);
    assert.deepEqual(await roster(), [a.id,b.id,g.id]);
    assert.deepEqual(await queue(), [[h.id,false]]);
    assert.deepEqual(playerIds(await query("SELECT player_id FROM notices WHERE event_id=? AND title='已登记缺席'")), [c.id]);
    const publicCard = (await api('events?view=current&page=1')).items.find(row => row.id === id);
    assert.equal(publicCard.change_reason, '参赛名单已调整');
    await manage('reopen', { revision: 2, deadline: ahead(15000) });
    assert.deepEqual(await queue(), [[h.id,true]]);
    await assert.rejects(enter(h, 'accept-seat', waiver), /已更新/);
    await accept(h);
    assert.deepEqual(await roster(), [a.id,b.id,g.id,h.id]);
    assert.deepEqual(await queue(), []);
    assert.deepEqual(playerIds(await query("SELECT player_id FROM notices WHERE event_id=? AND title='候补名额已到' ORDER BY id")), [e.id,f.id,g.id,h.id]);
    assert.equal((await close(3)).revision, 4);
    t.diagnostic('缺席只能在截止后、排赛前处理。已签到或已核对到场者受保护。缺席原因未公开，重开报名后第 4 位候补确认递补');

    await assert.rejects(manage('start-now', { revision: 4, reason: '模拟尝试提前开赛' }), /全员签到/);
    await db.execute('UPDATE events SET deadline=NOW(3)-INTERVAL 2 MINUTE, starts_at=NOW(3)-INTERVAL 1 MINUTE WHERE id=?', [id]);
    await signed(b, id);
    const old = await draw('preview', {});
    assert.equal(old.count, 2);
    g.draw.onLoad({ eventId: id });
    await g.draw.refresh();
    assert.ok(g.draw.data.page.canCheck && g.draw.data.page.enrolled);
    await g.draw.sign({ currentTarget: { dataset: {} } });
    assert.ok(g.draw.data.page.signed, g.draw.data.error);
    await assert.rejects(draw('start', { rev: old.rev }), /已变化/);
    const current = await draw('preview', {});
    assert.equal(current.count, 3);
    await draw('start', { rev: current.rev });
    h.draw.onLoad({ eventId: id });
    await h.draw.refresh();
    assert.equal(h.draw.data.page.canCheck, false);
    await assert.rejects(signed(h, id), /锁定/);
    await assert.rejects(absent(h, 4), /排赛前/);
    const locked = await draw();
    assert.equal(locked.roster.length, 4);
    assert.deepEqual(locked.groups.flat().sort((x,y) => x-y), [a.id,b.id,g.id]);
    assert.deepEqual(await ledger(), []);
    t.diagnostic('过了开赛时间仍可在锁定前补签，旧预览被拒绝。4 人报名、3 人排入，锁定后剩余 1 人不能补签');
    // With an odd number of entrants one player sits out each round.
    const scheduled = new Set();
    for (let round = 1; round <= 3; round++) {
      const { games } = await draw();
      assert.equal(games.length, 1);
      const [game] = games;
      assert.ok([game.a,game.b].every(player => [a.id,b.id,g.id].includes(player)));
      scheduled.add([game.a,game.b].sort().join('-'));
      await play(game);
      await step(round < 3 ? 'advance' : 'finish');
    }
    assert.equal(scheduled.size, 3);
    const closed = await draw();
    assert.equal(closed.phase, 'ended');
    assert.deepEqual(closed.standings.map(p => p.id), [a.id,b.id,g.id]);
    assert.deepEqual(playerIds(await awards()), [a.id,b.id,g.id]);
    assert.equal((await ledger()).length, 6);
    t.diagnostic('3 人轮空轮转，3 组对阵各打 1 场。被移出的缺席者和未赶上锁定者均无成绩或积分');
  });

  await t.test('循环赛打完首轮，第二轮伤退，第三轮跳过退赛者', async t => {
    const { id, draw, step, ledger, awards } = await create('本地循环退赛', players.slice(0,4));
    const first = await draw();
    assert.equal(first.games.length, 2);
    for (const game of first.games) await play(game);
    const initial = await ledger();
    assert.equal(initial.length, 4);
    await step('advance');
    const page = await draw();
    const [game, other] = page.games;
    const ruling = injury(page, game, game.a);
    await assert.rejects(byId(game.a).api('draw/' + id + '/judge', ruling), /管理权限/);
    await assert.rejects(draw('judge', { ...ruling, reason: '' }), /原因/);
    await assert.rejects(draw('judge', { ...ruling, partial: [[11,5],[11,7]] }), /已有完整胜负/);
    await assert.rejects(draw('judge', { ...ruling, partial: [[3,5],[11,7]] }), /最后一局/);
    await judgeFromPage(id, game, game.a, ruling.reason, '11:8 3:5');
    await assert.rejects(draw('judge', ruling), /已变化/);
    const current = (await draw()).games.find(row => row.id === game.id);
    assert.equal(current.status, 'void');
    assert.equal(current.games, null);
    assert.deepEqual(current.partial, ruling.partial);
    assert.equal(current.win, game.b);
    assert.equal(current.reason, ruling.reason);
    assert.ok(!JSON.stringify(await api('draw/' + id)).includes(ruling.reason));
    assert.deepEqual(await ledger(), initial);
    await play(other);
    await step('advance');
    const last = await draw();
    const skip = last.games.find(row => row.skip);
    assert.ok([skip.a,skip.b].includes(game.a));
    assert.ok(!skip.match);
    await play(last.games.find(row => !row.skip));
    await step('finish');
    const final = await draw();
    assert.equal(final.phase, 'ended');
    assert.equal(final.history.filter(row => row.status === 'confirmed').length, 4);
    assert.equal(final.history.filter(row => row.status === 'void').length, 1);
    const retired = final.standings.find(row => row.id === game.a);
    assert.deepEqual([retired.withdrawn, retired.rank, retired.points], [true,null,0]);
    const entries = await ledger();
    assert.equal(entries.length, 8);
    assert.deepEqual(entries.filter(row => row.player_id === game.a), initial.filter(row => row.player_id === game.a));
    const points = await awards();
    assert.deepEqual(points.map(row => row.points), [40,28,20]);
    assert.ok(!playerIds(points).includes(game.a));
    t.diagnostic('小程序表单提交伤退成功。6 场计划中 4 场完赛、1 场伤退、1 场跳过。伤退保留局分和首轮水平分，退出排名，其他 3 人获 40、28、20 分');
  });

  await t.test('半决赛伤退后核对季军赛安排与结赛条件', async t => {
    const { id, draw, step, ledger, awards } = await create('本地淘汰伤退', players.slice(4,8), 'knockout');
    const page = await draw();
    const [semi, other] = page.games;
    const injured = semi.a;
    await judgeFromPage(id, semi, injured, '半决赛中途伤退', '11:8 3:5');
    await play(other);
    await step('advance');
    const medal = await draw();
    const final = medal.games.find(g => !g.bronze);
    assert.ok([final.a,final.b].includes(semi.b));
    await play(final);
    const bronze = medal.games.find(g => g.bronze);
    assert.ok([bronze.a,bronze.b].includes(injured));
    assert.equal(bronze.status, 'scheduled');
    await assert.rejects(step('finish'), /全部对局/);
    await judgeFromPage(id, bronze, injured, '因伤不能参加季军赛', '');
    await step('finish');
    const closed = await draw();
    assert.equal(closed.phase, 'ended');
    assert.equal(closed.history.filter(row => row.status === 'void').length, 2);
    assert.equal(closed.standings.find(row => row.id === injured).points, 0);
    assert.ok(!playerIds(await awards()).includes(injured));
    const entries = await ledger();
    assert.equal(entries.length, 4);
    assert.ok(!playerIds(entries).includes(injured));
    t.diagnostic('半决赛伤退者仍被排入季军赛。决赛结束后未能直接结赛，季军赛另判弃权才可结赛。该球员未完赛，无水平分变动和赛季分');
  });

  await t.test('比分退回重录、赛后申诉、升级和独立复核改判', async t => {
    const { id, draw, step, ledger, awards, query } = await create('本地比分争议', players.slice(8,10));
    const platform = phone(appId, localGateway(reviewer.openid), async () => ({ confirm: true }));
    await platform.api('auth/wechat', consent);
    assert.ok((await platform.api('me')).isPlatformAdmin);
    const [game] = (await draw()).games;
    const a = byId(game.a), b = byId(game.b);
    const score = 'matches/' + game.id + '/';
    const confirm = (p, expected) => p.api(score + 'confirm', { expected });
    const appeal = 'official/' + game.id + '/appeal';
    const state = async () => (await query('SELECT status,games,reporter FROM matches WHERE event_id=?'))[0];
    const work = async (kind, status) => {
      const cases = await platform.api('official/cases');
      const found = cases.find(w => w.kind === kind && w.object_id === game.id && w.status === status);
      assert.ok(found, '缺少 ' + kind + ' ' + status);
      return found;
    };
    async function processCase(person, record, action, reply) {
      const screen = person.openManage();
      screen.onLoad({});
      await screen.refresh();
      assert.equal(screen.data.error, '');
      const index = screen.data.items.findIndex(row => row.id === record.id && row.kind === record.kind);
      const item = screen.data.items[index];
      assert.ok(action === 'escalate' ? item?.canEscalate : item?.canAct);
      screen.open({ currentTarget: { dataset: { index, action, area: 'case' } } });
      assert.equal(screen.data.form.url, 'official/' + record.id + '/' + action);
      if (reply) screen.input({ currentTarget: { dataset: { index: 0 } }, detail: { value: reply } });
      await screen.submit();
      assert.equal(screen.data.error, '');
      assert.equal(screen.data.form, null);
    }
    const settlement = async (winner, loser) => {
      const closed = await draw();
      assert.equal(closed.history[0].win, winner.id);
      assert.deepEqual(closed.standings.map(row => [row.id,row.rank,row.points]), [[winner.id,1,40],[loser.id,2,28]]);
      assert.deepEqual((await awards()).map(row => [row.player_id,row.points]), [[winner.id,40],[loser.id,28]]);
      const entries = await ledger();
      assert.equal(entries.length, 2);
      for (const [p, expected] of [[winner,1425],[loser,1275]]) {
        const row = entries.find(r => r.player_id === p.id);
        assert.deepEqual([row.before_rating,row.after_rating], [1350,expected]);
        assert.equal((await p.api('me')).rating, expected);
      }
    };

    await host.api(score + 'report', { expected: 0, games: [[11,7],[11,9]] });
    assert.ok((await confirm(a, 1)).waiting);
    await assert.rejects(step('finish'), /全部对局/);
    await openForm(b.events, game.id, 'return-score', id);
    await submit(b.events);
    assert.deepEqual(await state(), { status: 'scheduled', games: null, reporter: null });
    assert.deepEqual(await ledger(), []);
    const original = [[11,8],[11,9]];
    await host.api(score + 'report', { expected: 2, games: original });
    await assert.rejects(confirm(a, 1), /比分已变化/);
    assert.ok((await confirm(a, 3)).waiting);
    assert.deepEqual(await ledger(), []);
    await confirm(b, 3);
    assert.equal((await ledger()).length, 2);
    const proof = 'data:image/jpeg;base64,/9j/2Q==';
    const claim = { detail: '模拟核对原始记分单', proof };
    await assert.rejects(a.api(appeal, claim), /72/);
    await step('finish');
    await settlement(a,b);
    t.diagnostic('单方确认后对手退回，清空原比分且不计分。重录后拒绝旧确认，两人重新确认后只计分一次');

    await assert.rejects(players[0].api(appeal, claim), /限本人/);
    const form = a.openManage();
    form.onLoad({ match: game.id });
    await form.refresh();
    assert.equal(form.data.form?.url, appeal, form.data.error);
    form.input({ currentTarget: { dataset: { index: 0 } }, detail: { value: claim.detail } });
    form.data.form.files = [proof];
    await form.submit();
    assert.equal(form.data.error, '');
    assert.equal(form.data.form, null);
    await assert.rejects(a.api(appeal, claim), /原申诉/);
    const first = await work('appeal','pending');
    const path = 'official/' + first.id + '/';
    assert.ok(first.hasProof);
    assert.ok(!JSON.stringify(first).includes(proof));
    await assert.rejects(b.api(path + 'evidence'), /无权/);
    assert.deepEqual((await host.api(path + 'evidence')).files, [proof]);
    await t.test('对手兼任办赛馆管理员或平台管理员，仍须回避申诉正文、回复和证明', async () => {
      const find = async person => (await person.api('official/cases')).find(w => w.id === first.id);
      const visible = [];
      const checkOpponent = async role => {
        if (await find(b)) visible.push(role);
        await assert.rejects(b.api(path + 'evidence'), /无权/);
        await assert.rejects(b.api(path + 'answer', {reply:'对手不可处理'}), /利益冲突/);
      };
      await checkOpponent('普通对手');
      await db.execute('INSERT INTO club_admins(club_id,player_id,granted_by) VALUES(?,?,?)',
        [clubId,b.id,(await host.api('me')).id]);
      try {
        await checkOpponent('本馆管理员');
      } finally {
        await db.execute('DELETE FROM club_admins WHERE club_id=? AND player_id=?',[clubId,b.id]);
      }
      await db.execute('UPDATE players SET admin=1 WHERE id=?',[b.id]);
      try {
        await checkOpponent('平台管理员');
      } finally {
        await db.execute('UPDATE players SET admin=0 WHERE id=?',[b.id]);
      }
      assert.deepEqual(visible, [], '申诉列表对以下对手身份仍然可见');
      for (const person of [a,host,platform]) {
        const item=await find(person);
        assert.equal(item.detail,claim.detail);
        assert.equal(item.mine,person===a);
        assert.equal('author' in item,false);
        assert.deepEqual((await person.api(path+'evidence')).files,[proof]);
      }
    });
    await assert.rejects(a.api(path + 'escalate', {}), /尚未满足/);
    await processCase(host, first, 'answer', '主办核对记录后答复');
    assert.equal((await work('appeal','answered')).id, first.id);
    await processCase(a, first, 'escalate');
    await assert.rejects(host.api(path + 'answer', { reply: '主办再次答复' }), /不能处理/);
    await processCase(platform, first, 'answer', '平台核实后请主办提交更正');
    assert.equal((await work('appeal','closed')).id, first.id);

    // Backdate only this event, restore the true end and then test the second participant.
    const [{ ended_at }] = await query('SELECT ended_at FROM event_control WHERE event_id=?');
    await db.execute('UPDATE event_control SET ended_at=NOW(3)-INTERVAL 73 HOUR WHERE event_id=?', [id]);
    await assert.rejects(b.api(appeal, claim), /72/);
    await db.execute('UPDATE event_control SET ended_at=? WHERE event_id=?', [ended_at,id]);
    await b.api(appeal, { detail: '模拟等待主办答复' });
    const second = await work('appeal','pending');
    assert.notEqual(second.id, first.id);
    await db.execute('UPDATE casework SET created_at=NOW(3)-INTERVAL 49 HOUR WHERE id=? AND object_id=?', [second.id,game.id]);
    await processCase(b, second, 'escalate');
    assert.equal((await work('appeal','escalated')).id, second.id);
    await processCase(platform, second, 'answer', '平台受理逾期申诉并完成核对');
    assert.deepEqual((await state()).games, original);
    await settlement(a,b);
    t.diagnostic('主办答复后和未答复满 49 小时均可升级，拒绝提前升级、重复申诉、非当事人及结赛 73 小时后申诉。申诉本身不改分');

    const flipped = [[9,11],[8,11]];
    const correct = () => host.api(score + 'correct', { expected: 3, games: flipped, reason: '模拟原始记分单双方位置记反' });
    assert.equal((await correct()).review, true);
    await assert.rejects(correct(), /审核中/);
    const rejected = await work('correction','pending');
    await processCase(platform, rejected, 'reject', '补充模拟原始记录');
    assert.equal((await work('correction','rejected')).id, rejected.id);
    await settlement(a,b);
    const profile = host.openProfile();
    await profile.refresh();
    assert.equal(profile.data.loadError, '');
    profile.setData({ taskFilter: 'done' });
    await profile.filterTasks();
    const target = profile.data.scoreRows.find(row => row.id === game.id);
    assert.ok(target?.buttons.some(btn => btn.key === 'correct'), profile.data.scoreError);
    profile.editScore({ currentTarget: { dataset: { id: game.id, action: 'correct' } } });
    const editor = profile.data.editor;
    assert.equal(editor.path, score + 'correct');
    editor.fields.find(field => field.key === 'reason').value = '双方位置记反，已补交模拟原始记录';
    flipped.forEach((pair, i) => { editor.games[i].scores = pair.map(String); });
    await profile.submitEditor();
    assert.equal(profile.data.error, '');
    assert.equal(profile.data.editor, null);
    const accepted = await work('correction','pending');
    assert.notEqual(accepted.id, rejected.id);
    const approve = 'official/' + accepted.id + '/approve';
    const decision = { reply: '复核原始记录同意更正', drawDecision: accepted.payload.drawDecision };
    for (const person of [host,a,b]) await assert.rejects(person.api(approve, decision), /利益冲突/);
    await settlement(a,b);
    await processCase(platform, accepted, 'approve', decision.reply);
    await assert.rejects(platform.api(approve, decision), /另一位平台管理员/);
    assert.equal((await work('correction','approved')).id, accepted.id);
    assert.deepEqual((await state()).games, flipped);
    await settlement(b,a);
    const records = await query('SELECT c.match_id FROM corrections c JOIN matches m ON c.match_id=m.id WHERE m.event_id=?');
    assert.equal(records.length, 1);
    t.diagnostic('驳回与待审期间原分不变，拒绝自审和重复批准。改判后双方水平分 1425 与 1275 对调，赛季分 40 与 28 对调，仅 1 次更正');
  });

  await t.test('两场比赛使用不同匿名编号，撤销公开后历史对阵恢复匿名，计分不变', async () => {
    const p = players[0];
    const [events] = await db.execute('SELECT event_id FROM registrations WHERE player_id=? ORDER BY event_id', [p.id]);
    assert.equal(events.length, 2);
    const snapshot = async () => Promise.all(events.map(async ({ event_id: id }) => {
      const { meId } = await p.api('draw/' + id);
      const publicDraw = await api('draw/' + id);
      assert.ok(publicDraw.roster.some(row => row.id === meId));
      assert.ok([...publicDraw.history,...publicDraw.games].some(m => [m.a,m.b].includes(meId)));
      return meId;
    }));
    const before = await snapshot();
    for (const [i, alias] of before.entries()) {
      assert.match(alias, new RegExp('^E' + events[i].event_id + '-[0-9A-V]{12}$'));
    }
    assert.notEqual(before[0].split('-')[1], before[1].split('-')[1]);
    const { rating, number } = await p.api('me');
    await p.api('privacy/publish', { confirm: true });
    assert.deepEqual(await snapshot(), [p.id,p.id]);
    await p.api('privacy/hide', { confirm: true });
    assert.deepEqual(await snapshot(), before);
    const after = await p.api('me');
    assert.deepEqual([after.rating,after.number], [rating,number]);
  });
}
