import assert from 'node:assert/strict';

// The isolated MySQL fixture supplies both the database and its loopback gateway.
export async function testRights({ t, db, api, consent }) {
  const query = async (sql, args) => (await db.execute(sql, args))[0];
  const one = async (...args) => (await query(...args))[0];
  const login = async (name, age = 'adult') => {
    const openid = 'synthetic-rights-' + name;
    const { playerId: id, sessionToken: token } = await api('auth/wechat', { openid }, { ...consent, age });
    return { id, openid, token };
  };
  const confirm = { confirm: true };
  const state = p => api('privacy', p);
  const claim = async teen => ({
    ...confirm, number: (await state(teen)).number, code: (await api('privacy/code', teen, {})).code,
  });
  const event = async player => {
    const { insertId: id } = await query(`INSERT INTO events(title,venue,starts_at,deadline,capacity)
      VALUES('本机权益演练','虚拟场馆',NOW(3),NOW(3),4)`, []);
    await query('INSERT INTO registrations(event_id,player_id,waiver_agreed) VALUES(?,?,1)', [id, player.id]);
    return id;
  };
  const checkSignedOut = async (p, second) => {
    assert.equal((await one('SELECT COUNT(*) AS n FROM sessions WHERE player_id=?', [p.id])).n, 0);
    for (const session of [p, second]) {
      await api('privacy', session, undefined, 401);
      await api('auth/wechat', session, { resumePlayer: p.id }, 401);
    }
  };

  await t.test('协议更新后监护人重新确认，旧版未用码、过期码、串号与重复提交均无效', async () => {
    const teen = await login('renew', 'teen');
    const other = await login('other', 'teen');
    const parent = await login('renew-guardian');
    const old = await claim(teen);
    await query("UPDATE player_privacy SET policy='2.0.3' WHERE player_id=?", [teen.id]);
    await api('privacy/decision', teen, {
      policy: consent.policy, playerId: teen.id, previousPolicy: '2.0.3', agree: true,
    });
    await api('privacy/guardian', parent, old, 409);
    const expired = await claim(teen);
    await query('UPDATE player_privacy SET expires_at=NOW(3)-INTERVAL 1 SECOND WHERE player_id=?', [teen.id]);
    await api('privacy/guardian', parent, expired, 409);
    const fresh = await claim(teen);
    await api('privacy/guardian', parent, { ...fresh, number: (await state(other)).number }, 409);
    await api('privacy/guardian', parent, { ...fresh, confirm: false }, 400);
    assert.equal((await state(teen)).ready, false);
    const profile = { real_name: '模拟青少年', phone: '13000000998', gender: 'F', city: '徐州市', initial_rating: 1350 };
    await api('reapply', teen, profile, 403);
    await api('privacy/guardian', parent, fresh);
    await api('privacy/guardian', parent, fresh, 409);
    assert.equal((await state(teen)).ready, true);
    assert.equal((await api('reapply', teen, profile)).review_status, 'approved');
    await api('privacy/publish', teen, confirm, 403);
    assert.equal((await state(other)).ready, false);
    assert.deepEqual((await state(parent)).children, [fresh.number]);
  });

  await t.test('监护人撤回同意后两个会话失效，公开和监护授权撤销，登记资料及报名保留', async () => {
    const parent = await login('withdraw');
    const second = await login('withdraw');
    const teen = await login('withdraw-teen', 'teen');
    const number = (await state(parent)).number;
    await query("UPDATE players SET real_name='模拟监护人',review_status='approved' WHERE id=?", [parent.id]);
    await api('privacy/guardian', parent, await claim(teen));
    await api('privacy/publish', parent, confirm);
    const id = await event(parent);
    await api('privacy/withdraw', parent, { confirm: false }, 400);
    assert.equal((await state(second)).published, true);
    assert.equal((await state(teen)).ready, true);
    await api('privacy/withdraw', parent, confirm);
    await checkSignedOut(parent, second);
    assert.equal((await state(teen)).ready, false);
    await api('reapply', teen, {}, 403);
    const { sessionToken: token } = await api('auth/wechat', { openid: parent.openid }, { rightsOnly: true });
    const rights = { ...parent, token };
    const p = await state(rights);
    assert.equal(p.number, number);
    assert.equal(p.age, 'adult');
    assert.equal(p.accepted, false);
    assert.equal(p.published, false);
    assert.deepEqual(p.children, []);
    await api('me', rights, undefined, 403);
    assert.equal((await one('SELECT real_name FROM players WHERE id=?', [parent.id])).real_name, '模拟监护人');
    assert.deepEqual(await query('SELECT player_id FROM registrations WHERE event_id=?', [id]), [{ player_id: parent.id }]);
    await api('privacy/accept', rights, consent);
    assert.equal((await state(rights)).published, false);
    assert.equal((await state(teen)).ready, false);
  });

  await t.test('青少年本人撤回后解除监护，仍可仅核验原账号并注销，不要求重新同意', async () => {
    const teen = await login('opt-out', 'teen');
    const parent = await login('opt-out-guardian');
    await api('privacy/guardian', parent, await claim(teen));
    await api('privacy/withdraw', teen, confirm);
    assert.deepEqual((await state(parent)).children, []);
    await api('privacy', teen, undefined, 401);
    const { openid } = teen;
    const { playerId, sessionToken: token } = await api('auth/wechat', { openid }, { rightsOnly: true });
    assert.equal(playerId, teen.id);
    const rights = { openid, token };
    const p = await state(rights);
    assert.equal(p.age, 'teen');
    assert.equal(p.accepted, false);
    assert.equal(p.ready, false);
    await api('privacy/code', rights, {}, 403);
    await api('privacy/close', rights, confirm);
    await api('privacy', rights, undefined, 401);
    await api('auth/wechat', { openid }, { rightsOnly: true }, 404);
    assert.equal((await state(parent)).ready, true);
  });

  await t.test('注销先核对权限移交、未结赛事和申诉，办结后清除资料、会话和关联，保留原编号与赛果', async () => {
    const p = await login('close');
    const second = await login('close');
    const teen = await login('close-teen', 'teen');
    const opponent = await login('close-opponent');
    await api('privacy/guardian', p, await claim(teen));
    await query(`UPDATE players SET real_name='模拟注销球员',phone='13000000999',review_status='approved',admin=1
      WHERE id=?`, [p.id]);
    await api('privacy/close', p, { confirm: false }, 400);
    const blocked = async reason => assert.match((await api('privacy/close', p, confirm, 409)).error, reason);
    await blocked(/移交平台/);
    await query('UPDATE players SET admin=0 WHERE id=?', [p.id]);
    const id = await event(p);
    await blocked(/未结束赛事/);
    await query('INSERT INTO event_control(event_id,ended_at) VALUES(?,NOW(3))', [id]);
    const games = [[11, 6], [11, 4]];
    const { insertId: match } = await query(`INSERT INTO matches(event_id,a,b,starts_at,venue,status,games,confirmed_order)
      VALUES(?,?,?,NOW(3),'虚拟场馆','confirmed',?,100000000)`, [id, p.id, opponent.id, JSON.stringify(games)]);
    const { insertId: ticket } = await query(`INSERT INTO casework(author,kind,object_id,detail,payload,reply)
      VALUES(?,'appeal',?,'模拟申诉',JSON_OBJECT('proof','模拟原件'),'模拟答复')`, [p.id, match]);
    for (const status of ['pending', 'answered', 'escalated']) {
      await query('UPDATE casework SET status=? WHERE id=?', [status, ticket]);
      await blocked(/办结/);
    }
    assert.equal((await state(teen)).ready, true);
    assert.equal((await state(second)).accepted, true);
    assert.equal((await one('SELECT real_name FROM players WHERE id=?', [p.id])).real_name, '模拟注销球员');
    await query("UPDATE casework SET status='closed',handled_at=NOW(3) WHERE id=?", [ticket]);
    await api('privacy/close', p, confirm);
    await checkSignedOut(p, second);
    assert.equal((await state(teen)).ready, false);
    await api('auth/wechat', { openid: p.openid }, { rightsOnly: true }, 404);
    assert.deepEqual(await one('SELECT id,real_name,phone,wechat_openid FROM players WHERE id=?', [p.id]),
      { id: p.id, real_name: null, phone: null, wechat_openid: null });
    assert.ok((await one('SELECT closed_at FROM player_privacy WHERE player_id=?', [p.id])).closed_at);
    assert.deepEqual(await one('SELECT status,payload,reply FROM casework WHERE id=?', [ticket]),
      { status: 'closed', payload: null, reply: null });
    assert.deepEqual(await one('SELECT a,b,status,games FROM matches WHERE id=?', [match]),
      { a: p.id, b: opponent.id, status: 'confirmed', games });
    const replacement = await login('close');
    assert.notEqual(replacement.id, p.id);
    assert.equal((await api('me', replacement)).review_status, 'incomplete');
  });
}
