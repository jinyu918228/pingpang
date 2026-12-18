// Invoked only inside isolated-mysql.mjs. All accounts, proofs and replies are synthetic.
import assert from 'node:assert/strict';
import { once } from 'node:events';

export async function testCleanupFailure({ t, db, api, startApi, reviewer, appId, localGateway }) {
  await t.test('恢复演练 · 启动清理失败与中途失败均不展示到期材料，正常重启补清且保留结果', async sub => {
    const run = async (sql, args = []) => (await db.execute(sql, args))[0];
    const one = async (...args) => (await run(...args))[0];
    const insert = async (...args) => (await run(...args)).insertId;
    const { policy } = await api('privacy/version', { app: appId });
    assert.equal(policy, '2.0.4');
    const admin = await api('me', reviewer);
    assert.equal(admin.isPlatformAdmin, true);
    async function player(suffix) {
      const openid = 'synthetic-recovery-' + suffix;
      const { playerId: id, sessionToken: token } = await api('auth/wechat', { openid }, { policy, agree: true, age: 'adult' });
      await run("UPDATE players SET review_status='approved' WHERE id=?", [id]);
      return { id, openid, token };
    }
    const owner = await player('author'), opponent = await player('opponent');
    const club = await insert("INSERT INTO clubs(name,owner_id,verified) VALUES('恢复清理模拟馆',?,1)", [owner.id]);
    const event = await insert(`INSERT INTO events(title,venue,starts_at,deadline,capacity,club_id)
      VALUES('恢复清理模拟赛','模拟馆',NOW(3),NOW(3),2,?)`, [club]);
    const match = await insert(`INSERT INTO matches(event_id,a,b,starts_at,venue,status,games,confirmed_order)
      VALUES(?,?,?,NOW(3),'模拟馆','confirmed','[[11,4],[11,7]]',100000009)`, [event, owner.id, opponent.id]);
    const outcome = () => one(`SELECT c.verified,m.status,m.games,m.confirmed_order FROM matches m
      JOIN events e ON e.id=m.event_id JOIN clubs c ON c.id=e.club_id WHERE m.id=?`, [match]);
    const before = await outcome();
    const expired = '材料已到期';
    const cases = [];
    for (const [kind, status, object, action, title, eventId] of [
      ['certify', 'approved', club, 'approve', '申请已处理', null],
      ['appeal', 'closed', match, 'answer', '成绩工单更新', event],
    ]) {
      const proof = 'data:image/png;base64,' + (kind === 'certify' ? 'C' : 'D').repeat(40);
      const detail = '恢复模拟附注-' + kind, reply = '恢复模拟答复-' + kind;
      const payload = kind === 'certify' ? { files: [proof] } : { proof };
      const id = await insert(`INSERT INTO casework(author,kind,object_id,detail,payload,status,reply,handler,created_at,handled_at)
        VALUES(?,?,?,?,?,?,?,?,NOW(3)-INTERVAL 60 DAY,NOW(3)-INTERVAL 29 DAY)`,
      [owner.id, kind, object, detail, JSON.stringify(payload), status, reply, admin.id]);
      const log = await insert(`INSERT INTO operations(actor,action,target,detail,created_at)
        VALUES(?,?,?,JSON_OBJECT('kind',?,'reply',?),NOW(3)-INTERVAL 31 DAY)`, [admin.id, action, id, kind, reply]);
      const notice = await insert(`INSERT INTO notices(player_id,event_id,title,detail,created_at)
        SELECT ?,?,?,?,created_at FROM operations WHERE id=?`, [owner.id, eventId, title, reply, log]);
      const url = kind === 'certify' ? 'community/evidence?id=' + id : 'official/' + id + '/evidence';
      // Both callers must actually be authorized prior to expiry.
      for (const p of [owner, reviewer]) assert.deepEqual((await api(url, p)).files, [proof]);
      cases.push({ id, kind, status, detail, reply, payload, proof, log, notice, url });
    }
    const [cert, appeal] = cases;
    await run('UPDATE casework SET handled_at=NOW(3)-INTERVAL 31 DAY WHERE id IN (?,?)', [cert.id, appeal.id]);
    // Controls include a recent final decision, an old but appealable answer and an unrelated notice.
    const keep = await insert(`INSERT INTO casework(author,kind,object_id,detail,payload,status,reply,handled_at)
      VALUES(?,'certify',?,'未满期限',JSON_OBJECT('files',JSON_ARRAY('keep')),'rejected','保留',NOW(3)-INTERVAL 29 DAY),
            (?,'appeal',?,'仍可升级',JSON_OBJECT('proof','keep'),'answered','保留',NOW(3)-INTERVAL 31 DAY)`,
    [owner.id, club, owner.id, match]);
    const preserved = () => run('SELECT * FROM casework WHERE author=? AND id>=? ORDER BY id', [owner.id, keep]);
    const controls = await preserved();
    assert.equal(controls.length, 2);
    const other = await insert("INSERT INTO notices(player_id,title,detail) VALUES(?,'申请已处理','无关通知')", [owner.id]);

    async function verifyHidden() {
      for (const p of [owner, reviewer]) {
        const inbox = (await api('community/inbox', p)).cases;
        const appeals = await api('official/cases', p);
        for (const c of cases) {
          const item = (c === cert ? inbox : appeals).find(w => w.id === c.id);
          assert.equal(item?.status, c.status);
          assert.equal(item.detail, expired);
          assert.equal(item.reply, null);
          // The certification inbox normalizes an empty payload to {}, appeals use null.
          assert.deepEqual(item.payload, c === cert ? {} : null);
          assert.ok(!item.hasProof);
          const response = await localGateway(p.openid)({
            method: 'GET', path: '/api/' + c.url,
            header: { 'X-Club-Client': 'miniprogram', Authorization: 'Bearer ' + p.token },
          });
          assert.equal(response.statusCode, 403);
          const received = JSON.stringify([item, response.data]);
          for (const raw of [c.proof, c.detail, c.reply]) assert.ok(!received.includes(raw));
        }
      }
      const notices = await api('community/notices', owner);
      for (const c of cases) assert.equal(notices.find(n => n.id === c.notice)?.detail, expired);
      assert.equal(notices.find(n => n.id === other)?.detail, '无关通知');
    }

    async function verifyStored({ originals, copies }) {
      for (const c of cases) {
        const row = await one('SELECT status,handler,handled_at,detail,reply,payload FROM casework WHERE id=?', [c.id]);
        assert.equal(row.status, c.status);
        assert.equal(row.handler, admin.id);
        assert.ok(row.handled_at);
        assert.equal(row.detail, originals ? c.detail : expired);
        assert.equal(row.reply, originals ? c.reply : null);
        assert.deepEqual(row.payload, originals ? c.payload : null);
        const op = await one('SELECT detail FROM operations WHERE id=?', [c.log]);
        assert.deepEqual(op.detail, copies ? { kind: c.kind, reply: c.reply } : { kind: c.kind });
        assert.equal((await one('SELECT detail FROM notices WHERE id=?', [c.notice])).detail, copies ? c.reply : expired);
      }
      assert.deepEqual(await preserved(), controls);
      assert.deepEqual(await outcome(), before);
    }

    try {
      for (const mode of ['cleanup-scan', 'cleanup-partial']) {
        const child = await startApi(mode);
        await verifyStored({ originals: true, copies: mode === 'cleanup-scan' });
        await verifyHidden();
        const receipt = once(child, 'message', { signal: AbortSignal.timeout(3000) });
        child.send('cleanup-receipt');
        assert.deepEqual((await receipt)[0], { mode, faults: 1, reports: 1, leaked: false, externalCalls: 0 });
      }
    } finally {
      await startApi();
    }
    await verifyStored({ originals: false, copies: false });
    await verifyHidden();
    sub.diagnostic('两次故障各记录一次固定提示。原件仍在库时本人和平台管理员均无法下载，列表与通知已脱敏。正常重启后两份原件及对应副本清理完成，保留两份对照、原认证与比分。');
  });
}
