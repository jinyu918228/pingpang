// Shares the disposable database and local API clients from business-flow.test.mjs.
import assert from 'node:assert/strict';

export async function testManualAwards(
  t,
  { owner, other, group, event, match, register, play, query, one, win, lose },
) {
  const sheet = (id) => owner.api('awards/' + id);
  const posted = (id) =>
    query('SELECT player_id,placement,points,season_id FROM qp_awards WHERE event_id=? ORDER BY player_id', [
      id,
    ]);
  const award = (player, placement) => ({ player_id: player.id, placement });
  const submit = async (id, awards, reason) =>
    owner.api('events/' + id + '/award-qp', { version: (await sheet(id)).version, awards, reason });
  const approve = (id) => other.api('awards/' + id + '/approve', { reply: '已核对名次' });
  async function requestChange(mid) {
    const result = await owner.api('matches/' + mid + '/correct', {
      expected: 1,
      reason: '胜负录反',
      games: lose,
    });
    assert.equal(result.review, true);
    const ticket = await one(
      "SELECT id,payload FROM casework WHERE kind='correction' AND object_id=? AND status='pending'",
      [mid],
    );
    assert.match(ticket.payload.awardImpact, /赛季分/);
    return () => other.api('official/' + ticket.id + '/approve', { reply: '核实改判' });
  }

  await t.test('结赛后先改判再首次发分，过期或缺少版本的名单都不能写入', async () => {
    const id = await event(),
      [a, b] = await group(2);
    await register(id, [a, b]);
    const mid = await match(id, a, b);
    await play(mid, win);
    await owner.api('event/' + id + '/finish', {});
    const previous = await sheet(id);
    const approveChange = await requestChange(mid);
    await approveChange();
    const awards = [award(a, 'champion'), award(b, 'runner_up')];
    for (const version of [previous.version, undefined]) {
      await assert.rejects(owner.api('events/' + id + '/award-qp', { awards, version }), /成绩已变化/);
    }
    assert.deepEqual(await posted(id), []);
    await submit(id, [award(b, 'champion'), award(a, 'runner_up')]);
    assert.equal((await posted(id))[1].placement, 'champion');
  });

  await t.test('多轮改判不推断决赛，保留无关名次，旧名次申请失效，重新核对后补发', async () => {
    const id = await event({ tier: 'T2' }),
      [a, b, c] = await group(3);
    await register(id, [a, b, c]);
    const mid = await match(id, a, b);
    await play(mid, win);
    await play(await match(id, a, c), win);
    await play(await match(id, b, c), win);
    await owner.api('event/' + id + '/finish', {});
    await submit(id, [award(a, 'champion'), award(b, 'runner_up'), award(c, 'semifinal')]);
    const before = await posted(id);
    assert.equal(before.length, 3);
    const accept = await requestChange(mid);
    const stale = await submit(id, [award(c, 'withdraw')], '待核对第三名');
    assert.equal(stale.review, true);
    assert.deepEqual(await posted(id), before);
    await accept();
    assert.deepEqual(await posted(id), [before[2]]);
    assert.equal((await one('SELECT status FROM casework WHERE id=?', [stale.id])).status, 'rejected');
    await assert.rejects(approve(stale.id), /申请已处理/);
    assert.ok(
      await one("SELECT id FROM notices WHERE player_id=? AND event_id=? AND title='改判后名次处理'", [
        owner.id,
        id,
      ]),
    );
    const fresh = await submit(id, [award(a, 'runner_up'), award(b, 'champion')], '已核对三场循环赛');
    assert.equal(fresh.review, true);
    assert.deepEqual(await posted(id), [before[2]]);
    await approve(fresh.id);
    assert.deepEqual(await posted(id), [
      { ...before[0], placement: 'runner_up', points: 70 },
      { ...before[1], placement: 'champion', points: 100 },
      before[2],
    ]);
  });

  await t.test('同两人多场交手不能自动互换名次，全部撤回后补发仍需平台复核', async () => {
    const id = await event(),
      [a, b] = await group(2);
    await register(id, [a, b]);
    const mid = await match(id, a, b);
    await play(mid, win);
    await play(await match(id, a, b, mid), win);
    await owner.api('event/' + id + '/finish', {});
    const awards = [award(a, 'champion'), award(b, 'runner_up')];
    await submit(id, awards);
    const before = await posted(id);
    const accept = await requestChange(mid);
    await accept();
    assert.deepEqual(await posted(id), []);
    assert.equal((await sheet(id)).published, true);
    await assert.rejects(submit(id, awards), /名次复核说明/);
    const fresh = await submit(id, awards, '复核全部对局后重新登记');
    assert.equal(fresh.review, true);
    assert.deepEqual(await posted(id), []);
    await approve(fresh.id);
    assert.deepEqual(await posted(id), before);
  });

  await t.test('只更正局分且胜者不变，已发名次和赛季分保持，旧申请不能覆盖新成绩', async () => {
    const id = await event(),
      [a, b] = await group(2);
    await register(id, [a, b]);
    const mid = await match(id, a, b);
    await play(mid, win);
    await owner.api('event/' + id + '/finish', {});
    await submit(id, [award(a, 'champion'), award(b, 'runner_up')]);
    const before = await posted(id);
    const stale = await submit(id, [award(b, 'withdraw')], '待核对亚军');
    const games = [
      [11, 8],
      [8, 11],
      [11, 7],
    ];
    await owner.api('matches/' + mid + '/correct', { expected: 1, reason: '补正局分', games });
    assert.deepEqual((await one('SELECT games FROM matches WHERE id=?', [mid])).games, games);
    assert.deepEqual(await posted(id), before);
    await assert.rejects(approve(stale.id), /申请已处理/);
  });
}
