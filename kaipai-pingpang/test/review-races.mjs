// Run only with the loopback gateway and fresh database of isolated-mysql.mjs.
import assert from 'node:assert/strict';

export async function testReviewRaces({ t, db, api, localGateway, consent, startApi }) {
  async function account(suffix) {
    const openid = 'synthetic-races-' + suffix;
    const { playerId: id, sessionToken: token } = await api('auth/wechat', { openid }, consent);
    const { nickname } = await api('me', { openid, token });
    return { openid, id, token, nickname };
  }
  const submit = (p, nickname) => localGateway(p.openid)({
    method: 'POST', path: '/api/profile', data: { nickname },
    header: { 'Content-Type': 'application/json', 'X-Club-Client': 'miniprogram', Authorization: 'Bearer ' + p.token },
  });
  async function state(p) {
    const rows = async sql => (await db.execute(sql, [p.id]))[0];
    const [player] = await rows('SELECT nickname FROM players WHERE id=?');
    const checks = await rows('SELECT scope,decision,sample FROM content_checks WHERE player_id=? ORDER BY id');
    return { nickname: player.nickname, checks };
  }

  const child = await startApi(true);
  // Hold the first real HTTP request at the simulated detector. Any additional
  // checks get "pass" so a duplicate that bypasses the first decision is observable.
  async function inspect(p, nickname, suggest, during) {
    const calls = [];
    const first = Promise.withResolvers();
    const listener = message => {
      calls.push(message);
      if (message.unexpected) first.reject(Error('模拟接口收到意外请求或回包超时'));
      else if (calls.length === 1) first.resolve(message.id);
      else child.send({ id: message.id, suggest: 'pass' });
    };
    child.on('message', listener);
    try {
      const pending = submit(p, nickname);
      const id = await Promise.race([first.promise, pending.then(r => {
        throw Error('检测前请求已结束，HTTP ' + r.statusCode);
      })]);
      let other;
      try {
        other = await during?.();
      } finally {
        child.send({ id, suggest });
      }
      const reply = await pending;
      for (const call of calls) {
        assert.equal(call.openid, p.openid);
        assert.equal(call.text, nickname);
      }
      return { reply, other, count: calls.length };
    } finally {
      child.off('message', listener);
    }
  }
  try {
    await t.test('审核并发 · 同一昵称检测中再次提交，第二次不能抢先写入', async t => {
      const p = await account('duplicate');
      const name = '本机并发检测';
      const { reply, other, count } = await inspect(p, name, 'review', () => submit(p, name));
      const { nickname, checks } = await state(p);
      t.diagnostic(`检测 ${count} 次，首次 ${reply.statusCode}，重复 ${other.statusCode}，待审 ${checks.length}，昵称变更 ${nickname !== p.nickname}`);
      assert.equal(other.statusCode, 409);
      assert.equal(other.data.error, '内容正在检测，请勿重复提交');
      assert.equal(count, 1);
      assert.equal(reply.statusCode, 423);
      assert.match(reply.data.error, /人工审核/);
      assert.equal(nickname, p.nickname);
      assert.equal(checks.length, 1);
      assert.equal(checks[0].scope, '/api/profile');
      assert.equal(checks[0].decision, 'pending');
      assert.deepEqual(JSON.parse(checks[0].sample), { text: name, image: null });
    });

    for (const suggest of ['review', 'pass']) {
      await t.test('审核并发 · 撤回同意后返回 ' + suggest + '，不得写入昵称或审核样本', async t => {
        const p = await account('withdraw-' + suggest);
        const { reply, count } = await inspect(p, '本机撤回复测', suggest,
          () => api('privacy/withdraw', p, { confirm: true }));
        const { nickname, checks } = await state(p);
        t.diagnostic(`撤回后返回 ${reply.statusCode}，审核记录 ${checks.length}，昵称变更 ${nickname !== p.nickname}`);
        assert.equal(count, 1);
        assert.equal(reply.statusCode, 403);
        assert.deepEqual(checks, []);
        assert.equal(nickname, p.nickname);
        assert.equal(await api('me', p), null);
      });
    }

    await t.test('审核并发 · 正常检测允许修改，拒绝时原昵称保留', async () => {
      const p = await account('control');
      const name = '本机正常通过';
      const allowed = await inspect(p, name, 'pass');
      assert.equal(allowed.count, 1);
      assert.equal(allowed.reply.statusCode, 200);
      assert.equal((await api('me', p)).nickname, name);
      const denied = await inspect(p, '本机拒绝示例', 'risky');
      assert.equal(denied.count, 1);
      assert.equal(denied.reply.statusCode, 400);
      assert.match(denied.reply.data.error, /安全检查/);
      assert.deepEqual(await state(p), { nickname: name, checks: [] });
    });
  } finally {
    // Drop the IPC handle before SIGTERM, so the child can exit after draining its pool.
    if (child.connected) child.disconnect();
    await startApi();
  }

  await t.test('审核并发 · 无微信密钥时 20 条不同内容竞争最后一个待审名额', async t => {
    const p = await account('limit');
    const seed = Array.from({ length: 9 }, (_, i) => '本机排队' + i);
    for (const nickname of seed) await api('profile', p, { nickname }, 423);
    const names = Array.from({ length: 20 }, (_, i) => '本机争位' + i);
    const results = await Promise.all(names.map(name => submit(p, name)));
    const accepted = names.filter((_, i) => results[i].statusCode === 423);
    const { nickname, checks } = await state(p);
    t.diagnostic(`并发新增 ${accepted.length} 条，数据库待审共 ${checks.length} 条`);
    assert.equal(accepted.length, 1);
    for (const r of results) {
      if (r.statusCode === 423) assert.match(r.data.error, /人工审核/);
      else {
        assert.equal(r.statusCode, 429);
        assert.match(r.data.error, /待审内容较多/);
      }
    }
    assert.equal(nickname, p.nickname);
    assert.ok(checks.every(c => c.decision === 'pending' && c.scope === '/api/profile'));
    assert.deepEqual(checks.map(c => JSON.parse(c.sample).text), [...seed, ...accepted]);
    assert.equal((await api('privacy', p)).checks.length, 10);
  });
}
