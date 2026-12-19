import assert from 'node:assert/strict';
import { EVIDENCE_RETENTION_DAYS, purgeExpiredEvidence } from '../cloudrun/features/retention.js';

// Invoked only by the disposable MySQL harness, never with deployed credentials.
export async function testRetention({ t, db, api, startApi, consent }) {
  await t.test('认证、申诉从最终办结满 30 天即停止展示，重启清理后仍保留结论和赛果', async () => {
    assert.equal(EVIDENCE_RETENTION_DAYS, 30);
    const run = async (sql, args = []) => (await db.execute(sql, args))[0];
    const one = async (...args) => (await run(...args))[0];
    const insert = async (...args) => (await run(...args)).insertId;
    async function createPlayer(openid, admin = false) {
      const { playerId: id, sessionToken: token } = await api('auth/wechat', { openid }, consent);
      await run("UPDATE players SET review_status='approved',admin=? WHERE id=?", [admin, id]);
      return { openid, token, id };
    }
    const author = await createPlayer('synthetic-evidence-author');
    const other = await createPlayer('synthetic-evidence-opponent');
    const reviewer = await createPlayer('synthetic-evidence-reviewer', true);
    const club = await insert("INSERT INTO clubs(name,owner_id,verified) VALUES('材料清理模拟馆',?,0)", [author.id]);
    await run("INSERT INTO club_details(club_id,kind) VALUES(?,'club')", [club]);
    const event = await insert(`INSERT INTO events(title,venue,starts_at,deadline,capacity,club_id)
      VALUES('材料清理模拟赛','模拟馆',NOW(3),NOW(3),2,?)`, [club]);
    await run('INSERT INTO event_control(event_id,ended_at) VALUES(?,NOW(3))', [event]);
    const games = [[11, 3], [11, 5]];
    const match = await insert(`INSERT INTO matches(event_id,a,b,starts_at,venue,status,games,confirmed_order)
      VALUES(?,?,?,NOW(3),'模拟馆','confirmed',?,99999999)`, [event, author.id, other.id, JSON.stringify(games)]);
    const proof = 'data:image/png;base64,' + 'A'.repeat(40);
    const detail = '模拟原件附注';
    const reply = '模拟含隐私的回复';
    const { id: cert } = await api('community/certify', author, { club_id: club, detail, files: [proof, proof, proof] });
    await api('community/approve', reviewer, { id: cert, reply });
    await api('official/' + match + '/appeal', author, { detail, proof });
    const { id: appeal } = await one("SELECT id FROM casework WHERE author=? AND kind='appeal'", [author.id]);
    const path = 'official/' + appeal + '/';
    await api(path + 'answer', reviewer, { reply });
    await api(path + 'escalate', author, {});
    await api(path + 'answer', reviewer, { reply },403);
    const pending=(await api('official/cases',reviewer)).find(w=>w.id===appeal);
    assert.equal(pending.canAct,false);
    assert.equal(pending.handler,undefined);
    const finalReviewer=await createPlayer('synthetic-evidence-final',true);
    await api(path + 'answer', finalReviewer, { reply:reply+'终审' });
    const resolved=(await api('official/cases',author)).find(w=>w.id===appeal);
    assert.equal(resolved.payload.firstReply,reply);
    assert.equal(resolved.reply,reply+'终审');
    const notices = () => api('community/notices', author);
    assert.ok(!JSON.stringify(await notices()).includes(reply));
    const log = await run(`SELECT detail FROM operations WHERE target IN (?,?) AND action IN ('approve','answer')`, [cert, appeal]);
    assert.equal(log.length, 3);
    assert.ok(log.every(r => !r.detail.reply));
    const lists = async () => {
      const work = (await api('community/inbox', author)).cases.find(w => w.id === cert);
      const result = (await api('official/cases', author)).find(w => w.id === appeal);
      return [work, result];
    };
    const downloads = ['community/evidence?id=' + cert, path + 'evidence'];
    const age = days => run(`UPDATE casework SET created_at=NOW(3)-INTERVAL 360 DAY,
      handled_at=NOW(3)-INTERVAL ? DAY WHERE id IN (?,?)`, [days, cert, appeal]);
    await age(29);
    await purgeExpiredEvidence(db);
    for (const w of await lists()) {
      assert.ok(w.hasProof);
      assert.equal(w.detail, detail);
      assert.equal(w.reply,w.kind==='appeal'?reply+'终审':reply);
      assert.ok(!JSON.stringify(w).includes(proof));
    }
    for (const url of downloads) {
      await api(url, other, undefined, 403);
      assert.equal((await api(url, author)).files[0], proof);
      assert.equal((await api(url, reviewer)).files[0], proof);
    }

    // Older releases wrote duplicate replies into notices and operations.
    const oldMessage = '历史答复含原始内容';
    for (const [id, kind, action, title, eventId] of [
      [cert, 'certify', 'approve', '申请已处理', null],
      [appeal, null, 'answer', '成绩工单更新', event]
    ]) {
      await run(`INSERT INTO operations(actor,action,target,detail,created_at)
        VALUES(?,?,?,?,NOW(3)-INTERVAL 30 DAY)`, [reviewer.id, action, id,
        JSON.stringify(kind ? { kind, reply: oldMessage } : { reply: oldMessage })]);
      await run(`INSERT INTO notices(player_id,event_id,title,detail,created_at)
        VALUES(?,?,?,?,NOW(3)-INTERVAL 30 DAY)`, [author.id, eventId, title, oldMessage]);
    }
    const otherLog = await insert(`INSERT INTO operations(actor,action,target,detail)
      VALUES(?,'approve',?,JSON_OBJECT('kind','move','reply',?))`, [reviewer.id, cert, oldMessage]);
    const otherNotice = await insert(`INSERT INTO notices(player_id,title,detail) VALUES(?,'申请已处理',?)`,
      [author.id, oldMessage]);
    await age(30);
    // Reads must already be private before the hourly task has run.
    for (const w of await lists()) {
      assert.ok(!w.hasProof);
      assert.equal(w.detail, '材料已到期');
      assert.equal(w.reply, null);
    }
    assert.deepEqual((await notices()).filter(n => n.detail === oldMessage).map(n => n.id), [otherNotice]);
    for (const url of downloads) {
      await api(url, author, undefined, 403);
      await api(url, reviewer, undefined, 403);
    }
    const readCase = id => one('SELECT status,handled_at,detail,payload,reply FROM casework WHERE id=?', [id]);
    assert.equal((await readCase(appeal)).payload.proof, proof);
    await startApi();
    for (const [id, status] of [[cert, 'approved'], [appeal, 'closed']]) {
      const w = await readCase(id);
      assert.ok(w.handled_at);
      assert.equal(w.status, status);
      assert.equal(w.detail, '材料已到期');
      assert.equal(w.payload, null);
      assert.equal(w.reply, null);
    }
    assert.equal((await one('SELECT verified FROM clubs WHERE id=?', [club])).verified, 1);
    assert.deepEqual((await one('SELECT games FROM matches WHERE id=?', [match])).games, games);
    assert.deepEqual(await run("SELECT id FROM operations WHERE target IN (?,?) AND detail->>'$.reply'=?",
      [cert, appeal, oldMessage]), [{ id: otherLog }]);
    assert.deepEqual(await run('SELECT id FROM notices WHERE player_id=? AND detail=?',
      [author.id, oldMessage]), [{ id: otherNotice }]);

    // Previous versions may have no reliable handling date. Do not invent one.
    const add = (kind, status, handled = true) => insert(`INSERT INTO casework
      (author,kind,object_id,detail,payload,status,reply,handled_at) VALUES(?,?,?,?,?,?,?,IF(?,NOW(3)-INTERVAL 365 DAY,NULL))`,
    [author.id, kind, club, detail, JSON.stringify({ proof }), status, reply, handled]);
    const keep = [];
    for (const state of ['pending', 'answered', 'escalated']) keep.push(await add('appeal', state));
    keep.push(await add('certify', 'pending'), await add('certify', 'approved', false),
      await add('feedback', 'rejected'), await add('correction', 'approved'));
    const erased = await add('certify', 'rejected');
    await run("UPDATE casework SET detail='资料已删除',payload=NULL,reply=NULL WHERE id=?", [erased]);
    const expired = [];
    for (let i = 0; i < 65; ++i) expired.push(await add('certify', 'rejected'));
    await purgeExpiredEvidence(db);
    await purgeExpiredEvidence(db);
    assert.equal((await readCase(erased)).detail, '资料已删除');
    for (const id of keep) assert.equal((await readCase(id)).payload.proof, proof);
    const cleared = await run(`SELECT id FROM casework WHERE author=? AND kind='certify' AND status='rejected'
      AND detail='材料已到期' AND payload IS NULL AND reply IS NULL ORDER BY id`, [author.id]);
    assert.deepEqual(cleared.map(w => w.id), expired);
  });
}
