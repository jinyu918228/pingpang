// Rebuild the timeline from the original issue dates. Revoking an earlier
// suspension must not start a later suspension anew on the day of review.
export function penaltyTimeline(records) {
  let points=0,stars=0,until=0;
  const entries=records.slice().sort((a,b)=>+new Date(a.created_at)-new Date(b.created_at)||a.id-b.id)
    .map(p=>{
      let effective_until=null;
      if (!p.revoked_at) {
        points+=p.penalty_points;
        stars+=p.star_deduction;
        if (p.suspend_days>0) {
          until=Math.max(until,+new Date(p.created_at))+p.suspend_days*86400000;
          effective_until=new Date(until);
        }
      }
      return {...p,effective_until};
    });
  return {points,stars,until:until ? new Date(until) : null,entries:entries.reverse()};
}

async function timeline(db,clubId) {
  const [entries]=await db.execute(`SELECT p.id,p.club_id,p.reason,p.penalty_points,p.star_deduction,p.suspend_days,p.created_at,
       r.revoked_at,r.revoke_reason FROM club_penalties p LEFT JOIN club_penalty_review r ON r.penalty_id=p.id
       WHERE p.club_id=? ORDER BY p.created_at,p.id`,[clubId]);
  return penaltyTimeline(entries);
}

export async function penaltyList(db,clubId,ctx) {
  const {me,isPlatformAdmin,clubAuthority,fail}=ctx;
  if (!me) fail(401,'请先登录');
  const admin=isPlatformAdmin(me);
  if (!admin && !(await clubAuthority(db,clubId,me)).manager) fail(403,'仅本馆管理员或平台可查看处罚明细');
  return (await timeline(db,clubId)).entries.map(p=>({...p,canRevoke:admin&&!p.revoked_at}));
}

export async function changePenalty(ctx,clubId,revokeId) {
  const {me,isPlatformAdmin,clean,fail,transaction,nonNegInt,data,syncClubStars}=ctx;
  if (!isPlatformAdmin(me)) fail(403,'需要平台管理员权限');
  const reason=clean(data.reason,revokeId?'撤销原因':'处罚原因',300);
  return transaction(async db=>{
    const [clubs]=await db.execute('SELECT id,name FROM clubs WHERE id=? FOR UPDATE',[clubId]);
    if (!clubs.length) fail(404,'俱乐部不存在');
    let penaltyId=revokeId;
    if (revokeId) {
      const [records]=await db.execute(`SELECT p.id,r.revoked_at FROM club_penalties p
        LEFT JOIN club_penalty_review r ON r.penalty_id=p.id WHERE p.club_id=? AND p.id=? FOR UPDATE`,[clubId,revokeId]);
      if (!records.length) fail(404,'没有找到本馆对应的处罚记录');
      if (records[0].revoked_at) return {ok:true,id:revokeId,repeated:true};
      await db.execute(`INSERT INTO club_penalty_review(penalty_id,club_id,revoked_at,revoked_by,revoke_reason)
        VALUES (?,?,NOW(3),?,?) ON DUPLICATE KEY UPDATE revoked_at=NOW(3),revoked_by=?,revoke_reason=?`,
        [revokeId,clubId,me.id,reason,me.id,reason]);
    } else {
      const points=nonNegInt(data.penalty_points,50);
      const stars=nonNegInt(data.star_deduction,1);
      const days=nonNegInt(data.suspend_days,30);
      if (!points && !stars && !days) fail(400,'请设置有效的处罚内容');
      const requestId=data.request_id==null ? null : clean(data.request_id,'处罚请求编号',96);
      const [previous]=requestId ? await db.execute(`SELECT p.* FROM club_penalties p JOIN club_penalty_review r ON r.penalty_id=p.id
        WHERE r.club_id=? AND r.request_id=?`,[clubId,requestId]) :
        await db.execute(`SELECT * FROM club_penalties WHERE club_id=? AND admin_id=? AND reason=? AND penalty_points=?
          AND star_deduction=? AND suspend_days=? AND created_at>=NOW(3)-INTERVAL 90 SECOND LIMIT 1`,
          [clubId,me.id,reason,points,stars,days]);
      if (previous.length) {
        const p=previous[0];
        if (p.reason!==reason || p.penalty_points!==points || p.star_deduction!==stars || p.suspend_days!==days)
          fail(409,'该请求已提交，请核对原处罚记录');
        return {ok:true,id:p.id,repeated:true};
      }
      const [saved]=await db.execute(`INSERT INTO club_penalties(club_id,admin_id,reason,penalty_points,star_deduction,suspend_days)
        VALUES (?,?,?,?,?,?)`,[clubId,me.id,reason,points,stars,days]);
      penaltyId=saved.insertId;
      await db.execute('INSERT INTO club_penalty_review(penalty_id,club_id,request_id) VALUES (?,?,?)',[penaltyId,clubId,requestId]);
    }
    const updated=await timeline(db,clubId);
    if (updated.points>2147483647 || updated.stars>2147483647 ||
        (updated.until && !(updated.until.getUTCFullYear()<=9999))) fail(400,'累计处罚超出可记录范围，请核对');
    await db.execute('UPDATE clubs SET penalty_points=?,star_deduction=?,suspended_until=? WHERE id=?',
      [updated.points,updated.stars,updated.until,clubId]);
    await db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',
      [me.id,revokeId?'penalty-revoke':'penalty',clubId,JSON.stringify({penaltyId,reason})]);
    await db.execute(`INSERT INTO notices(player_id,title,detail)
      SELECT u.player_id,?,? FROM (SELECT owner_id AS player_id FROM clubs WHERE id=? AND owner_id IS NOT NULL
        UNION SELECT player_id FROM club_admins WHERE club_id=?) u`,
      [revokeId?'俱乐部处罚已撤销':'俱乐部收到处罚',(clubs[0].name+' · '+reason).slice(0,500),clubId,clubId]);
    await syncClubStars(db,[clubId]);
    return {ok:true,id:penaltyId};
  });
}
