// Only invoked by the disposable MySQL harness, before the final restore shuts it down.
import assert from 'node:assert/strict';

export async function testConcurrentEntries({ t, db, api, localGateway, consent, reviewer }) {
  await t.test('24 人并发双击争 8 席，候补按入队顺序递补，退出和确认重试不多占位', async t => {
    const login = async openid => {
      const { sessionToken } = await api('auth/wechat', { openid }, consent);
      return { openid, token: sessionToken };
    };
    const host = await login('synthetic-organizer');
    const [club] = (await api('me', host)).clubAdminIds;
    assert.ok(club);
    const players = [];
    // Only the first 24 enter the race. The final invitee tries to take a reserved seat.
    for (let n = 1; n <= 25; n++) {
      const wx = await login('synthetic-concurrent-' + n);
      await api('reapply', wx, {
        real_name: '并发球员' + n, phone: String(13000000400 + n),
        city: '徐州市', gender: 'F', initial_rating: 1350,
      });
      const { id, number, review_status } = await api('me', wx);
      assert.equal(review_status, 'approved');
      players.push({ ...wx, id, number });
    }
    const capacity = 8;
    const event = {
      title: '本机并发报名演练', venue: '演练馆', club_id: club, tier: 'T1', capacity, fee_yuan: 0,
      format: 'singles', division: '精英公开组 Open', best_of: 3, mode: 'players', drawMode: 'group',
      scope: 'invited', invitees: players.map(p => p.number).join(','), offer_minutes: 30,
      deadline: new Date(Date.now() + 3600000).toISOString(),
      starts_at: new Date(Date.now() + 7200000).toISOString(),
    };
    await api('events', host, event, 423);
    const { queue } = await api('privacy', reviewer);
    const pending = queue.find(r => r.scope === '/api/events' && JSON.parse(r.sample).text === event.title + ' · ' + event.venue);
    assert.ok(pending);
    await api('privacy/review', reviewer, { id: pending.id, decision: 'allow', confirm: true });
    const { id } = await api('events', host, event);
    const path = 'events/' + id + '/';
    const waiver = { waiver_agreed: true };
    const query = async sql => (await db.execute(sql, [id]))[0];
    const ids = rows => rows.map(r => r.player_id);
    const sorted = list => [...list].sort((a, b) => a - b);
    const byId = new Map(players.map(p => [p.id, p]));
    const act = (player, action, body = {}, expected = 200) => api(path + action, byId.get(player), body, expected);
    const twice = (group, send) => group.flatMap(player => [send(player), send(player)]);
    const race = p => localGateway(p.openid)({
      method: 'POST', path: '/api/' + path + 'join', data: waiver,
      header: { 'Content-Type': 'application/json', 'X-Club-Client': 'miniprogram', Authorization: 'Bearer ' + p.token },
    });

    const entrants = players.slice(0, 24);
    const outsider = players[24].id;
    const replies = await Promise.all(twice(entrants, race));
    const winners = [], overflow = [];
    for (const [i, p] of entrants.entries()) {
      const pair = replies.slice(2 * i, 2 * i + 2);
      assert.equal(pair[0].statusCode, pair[1].statusCode);
      for (const { statusCode, data } of pair) {
        if (statusCode === 200) assert.equal(data.ok, true);
        else {
          assert.equal(statusCode, 409);
          assert.match(data.error, /满员/);
        }
      }
      (pair[0].statusCode === 200 ? winners : overflow).push(p.id);
    }
    assert.equal(winners.length, capacity);
    assert.equal(overflow.length, 16);
    const waitlist = () => query(`SELECT seq,player_id,offer_until>NOW(3) AS held
      FROM event_waitlist WHERE event_id=? ORDER BY seq`);
    assert.deepEqual(await waitlist(), []);
    await Promise.all(twice(overflow, p => act(p, 'waitlist')));
    // Request start order is not the serialization order. Use the committed queue as the FIFO baseline.
    const original = await waitlist();
    const order = ids(original);
    assert.deepEqual(sorted(order), sorted(overflow));
    await Promise.all(order.slice().reverse().map(p => act(p, 'waitlist')));
    assert.deepEqual(await waitlist(), original);

    async function check(registered, removed, held) {
      const remaining = order.slice(removed);
      const rows = await query('SELECT player_id,waiver_agreed FROM registrations WHERE event_id=? ORDER BY player_id');
      assert.deepEqual(ids(rows), sorted(registered));
      assert.ok(rows.every(r => r.waiver_agreed === 1));
      assert.equal(rows.length + held, capacity);
      assert.deepEqual(await waitlist(), original.slice(removed).map((r, i) => ({ ...r, held: i < held ? 1 : null })));
      const notices = await query("SELECT player_id FROM notices WHERE event_id=? AND title='候补名额已到' ORDER BY id");
      assert.deepEqual(ids(notices), order.slice(0, removed + held));
      const roster = await api('event/' + id + '/roster');
      assert.equal(roster.people.length, registered.length);
      assert.deepEqual(roster.waitlist, []);
      await Promise.all(players.map(async p => {
        const page = await api('events?view=current&page=1&q=' + encodeURIComponent(event.title), p);
        const card = page.items.find(e => e.id === id);
        assert.ok(card);
        const index = remaining.indexOf(p.id);
        assert.equal(card.enrolled, registered.length);
        assert.equal(card.joined, registered.includes(p.id));
        assert.equal(card.held, held);
        assert.equal(card.waiting, remaining.length - held);
        assert.equal(Boolean(card.on_waitlist), index >= 0);
        assert.equal(Boolean(card.offer_until), index >= 0 && index < held);
        if (index >= held) assert.equal(card.wait_position, index - held + 1);
      }));
    }
    await check(winners, 0, 0);
    t.diagnostic('48 次报名请求只占 8 席，16 人并发候补，重复提交和逆序重试均不改变队列');

    const blocked = async () => assert.match((await act(outsider, 'join', waiver, 409)).error, /满员/);
    const accept = p => act(p, 'accept-seat', waiver);
    await Promise.all([...twice(winners.slice(0, 4), p => act(p, 'leave')), blocked()]);
    await check(winners.slice(4), 0, 4);
    assert.match((await act(order[4], 'accept-seat', waiver, 409)).error, /名额未到/);
    assert.match((await act(order[0], 'accept-seat', {}, 400)).error, /健康安全声明/);
    await Promise.all([
      ...twice(order.slice(0, 2), accept),
      ...twice(order.slice(2, 4), p => act(p, 'drop-seat')),
      blocked(),
    ]);
    await check([...winners.slice(4), ...order.slice(0, 2)], 4, 2);
    await Promise.all([...twice(order.slice(4, 6), accept), blocked()]);
    await check([...winners.slice(4), ...order.slice(0, 2), ...order.slice(4, 6)], 6, 0);
    t.diagnostic('4 人同时退出，前 4 人获保留席。2 人确认、2 人放弃后顺延两位，最终 8 人正式、10 人候补、6 次通知，无抢位');
  });
}
