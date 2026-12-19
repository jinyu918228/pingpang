import {numberOf,playerNo} from './official.js';
import {publicName,playerCity,eligibleAdult,hasPlatformRole} from './public.js';
import {lockPhoneSlot} from './identity.js';
import {caseText,evidenceExpired,noticeDetail} from './retention.js';
import {removeFromWaitlists} from './event.js';
// Resolve pending requests at the same time as a membership ends.
export async function retireCandidates(db,player,club=null){
  const [pending]=await db.execute(`SELECT id,author FROM casework WHERE kind IN ('handover','nominate')
    AND status='pending' AND payload->>'$.target'=? AND (? IS NULL OR object_id=?) FOR UPDATE`,[String(player),club,club]);
  for(const item of pending){
    const reason='候选人已不在本馆，请重新指定';
    await db.execute("UPDATE casework SET status='rejected',reply=?,handled_at=NOW(3) WHERE id=?",[reason,item.id]);
    await db.execute('INSERT INTO notices(player_id,title,detail) VALUES (?,?,?)',[item.author,'管理申请已退回',reason]);
  }
}
const fields=(d,clean)=>['province','city','district'].map((k,i)=>clean(d[i],['省份','城市','区县'][i],30));

// Use the player's stable number for the final action. Search results contain
// only the information needed to distinguish candidates, never their contacts.
export async function reviewPlayers(ctx, query = null) {
  const {isPlatformAdmin,me,pool,rows,fail,clean}=ctx;
  if(!isPlatformAdmin(me)) fail(403,'需要平台管理员权限');
  const pending=query===null;
  const term=pending?'':clean(query,'完整球员编号或昵称',128);
  const byNumber=/^QT-\d+$/i.test(term);
  const selection=pending?"p.review_status='pending'":byNumber?'p.id=?':'p.nickname=?';
  const found=await rows(pool,`SELECT p.id, ${publicName('p')} nickname, ${playerCity('p')}, p.initial_rating,
    ${pending?'p.real_name,p.phone,p.gender,p.club_id,c.name AS club_name,p.review_reason,':''}
    EXISTS(SELECT 1 FROM clubs WHERE owner_id=p.id) AS owner,
    EXISTS(SELECT 1 FROM club_admins WHERE player_id=p.id) AS delegated,
    EXISTS(SELECT 1 FROM city_grants WHERE player_id=p.id AND expires_at>NOW(3)) AS city_manager,
    EXISTS(SELECT 1 FROM rating_ledger WHERE player_id=p.id AND qr_weight>0) AS has_played
    FROM players p LEFT JOIN clubs c ON c.id=p.club_id
    WHERE ${selection} AND p.admin=0 AND p.role<>'platform_admin' AND p.id<>?
    ${pending?'':"AND p.review_status='approved'"} ORDER BY p.id ${pending?'':'LIMIT 21'}`,
    pending?[me.id]:[byNumber?playerNo(term,fail):term,me.id]);
  if(!pending && found.length>20) fail(409,'同名球友较多，请用完整 QT 编号查询');
  return found.map(p=>({...p,number:numberOf(p.id),has_played:Boolean(p.has_played),
    duties:[p.owner&&'负责人',p.delegated&&'本馆管理员',p.city_manager&&'城市协办'].filter(Boolean).join('、')||'球友'}));
}

export async function flagReview(ctx,data) {
  const {me,isPlatformAdmin,transaction,row,rows,fail,clean}=ctx;
  if(!isPlatformAdmin(me)) fail(403,'需要平台管理员权限');
  const byNumber=data.number!=null;
  const reason=byNumber?clean(data.reason,'复核原因',300):'登记资料待核实';
  return transaction(async db=>{
    let target;
    if(byNumber) {
      target=await row(db,'SELECT id,admin,role,review_status FROM players WHERE id=? FOR UPDATE',[playerNo(data.number,fail)]);
    } else {
      // Existing clients used a nickname and phone. Do not pick between duplicates.
      const nickname=clean(data.nickname,'球场昵称',30),phone=clean(data.phone,'手机号',11);
      if(!/^1[3-9]\d{9}$/.test(phone)) fail(400,'请输入 11 位手机号');
      const matches=await rows(db,'SELECT id,admin,role,review_status FROM players WHERE nickname=? AND phone=? LIMIT 2 FOR UPDATE',[nickname,phone]);
      if(matches.length===1) target=matches[0];
    }
    if(!target) fail(409,'无法唯一匹配球友，请核对球员编号');
    if(hasPlatformRole(target)||target.id===me.id) fail(403,'不能对本人或平台管理员发起复核');
    if(target.review_status!=='approved') fail(409,'请先查看球友当前的登记状态');
    await db.execute("UPDATE players SET review_status='pending',review_reason=?,reviewed_by=?,reviewed_at=NOW(3) WHERE id=?",[reason,me.id,target.id]);
    await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES (?,'review-flag',?,?)",[me.id,target.id,JSON.stringify({role:target.role})]);
    await db.execute("INSERT INTO notices(player_id,title,detail) VALUES (?,'登记资料复核中',?)",[target.id,reason]);
    return {ok:true};
  });
}

async function transferOwner(db,club,target) {
  await db.execute('UPDATE clubs SET owner_id=? WHERE id=?',[target,club.id]);
  await db.execute('DELETE FROM club_admins WHERE club_id=? AND player_id IN (?,?)',[club.id,target,club.owner_id]);
  if(club.owner_id) await db.execute(`UPDATE players SET role='player' WHERE id=? AND role='club_admin'
    AND NOT EXISTS(SELECT 1 FROM clubs WHERE owner_id=?) AND NOT EXISTS(SELECT 1 FROM club_admins WHERE player_id=?)`,
    [club.owner_id,club.owner_id,club.owner_id]);
}

export async function communityApi(ctx) {
  const {path,me,data,method,pool,integer,clean,fail,transaction,row,rows,isPlatformAdmin,clubAuthority,removeDelegate,hasTeamLock}=ctx;
  if(!me) fail(401,'请先登录');
  if(path.split('/').length!==4)fail(404,'页面不存在');
  const action=path.split('/')[3], admin=isPlatformAdmin(me);
  if(method==='GET') {
    if(action==='notices') return rows(pool,`SELECT n.id,n.player_id,n.event_id,n.title,${noticeDetail},n.created_at,n.seen
      FROM notices n WHERE n.player_id=? ORDER BY n.id DESC LIMIT 100`,[me.id]);
    if(action==='inbox') {
      const cases=await rows(pool,`SELECT w.id,w.kind,w.author,w.object_id,${caseText},w.status,w.created_at,w.handled_at,
        (w.kind='certify' AND NOT ${evidenceExpired} AND COALESCE(JSON_LENGTH(w.payload,'$.files'),0)>0) hasProof,
        ${publicName('p')} nickname, IF(w.kind IN ('identity','feedback'),NULL,c.name) name,
        IF(w.kind='certify',NULL,CAST(w.payload AS CHAR)) payload FROM casework w JOIN players p ON p.id=w.author LEFT JOIN clubs c ON c.id=w.object_id
        WHERE w.kind IN ('certify','handover','nominate','feedback','identity','move','close','reopen') AND
         (? OR w.author=? OR w.kind='handover' AND w.payload->>'$.target'=? OR w.kind='nominate' AND c.owner_id=?)
         ORDER BY w.id DESC`,[admin,me.id,String(me.id),me.review_status==='approved'?me.id:null]);
      const grants=admin?await rows(pool,`SELECT g.*,${publicName('p')} nickname FROM city_grants g JOIN players p ON p.id=g.player_id WHERE g.expires_at>NOW(3)`):[];
      const admins=admin?await rows(pool,`SELECT p.id,${publicName('p')} nickname,p.admin,p.role,p.review_status,v.age_band,v.policy,v.closed_at
        FROM players p LEFT JOIN player_privacy v ON v.player_id=p.id WHERE p.admin=1 OR p.role='platform_admin'`):[];
      return {admins:admins.map(p=>({id:p.id,nickname:p.nickname,number:numberOf(p.id),suspended:!isPlatformAdmin(p)})),cases:cases.map(w=>{w.payload=w.payload?JSON.parse(w.payload):{};return ({...w,number:numberOf(w.author),canAct:w.status==='pending'&&w.author!==me.id&&
        (w.kind==='handover'?w.payload.target===me.id&&me.review_status==='approved':admin||w.kind==='nominate')})}),grants:grants.map(g=>({...g,number:numberOf(g.player_id)}))};
    }
    if(action==='evidence') {
      const w=await row(pool,`SELECT w.author,w.payload FROM casework w WHERE w.kind='certify' AND w.id=?
        AND w.payload IS NOT NULL AND NOT ${evidenceExpired}`,[integer(ctx.urlObj.searchParams.get('id'))]);
      if(!w||(!admin&&w.author!==me.id)) fail(403,'无权查看材料');
      return {files:w.payload.files};
    }
    fail(404,'页面不存在');
  }
  return transaction(async db=>{
    const record=async(target,detail={},operation=action)=>db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',
      [me.id,operation,target,JSON.stringify(detail)]);
    const venueVersion=club=>ctx.digest(JSON.stringify([club.name,club.province,club.city,club.district,club.address]));
    const tell=async(to,title,detail)=>db.execute('INSERT INTO notices(player_id,title,detail) VALUES (?,?,?)',[to,title,detail.slice(0,500)]);
    const submit=async(kind,id,detail,payload={})=>{
      if(kind!=='feedback' && await row(db,"SELECT 1 FROM casework WHERE kind=? AND object_id=? AND status='pending' FOR UPDATE",[kind,id])) fail(409,'已有申请，请先查看进度');
      const [r]=await db.execute('INSERT INTO casework(author,kind,object_id,detail,payload) VALUES (?,?,?,?,?)',[me.id,kind,id,clean(detail,'说明',500),JSON.stringify(payload)]);
      return {ok:true,id:r.insertId};
    };
    if(action==='add-admin'||action==='remove-admin'){
      if(!admin) fail(403,'仅平台管理员可操作');
      const id=playerNo(data.number,fail),add=action==='add-admin';
      // Serialize transfers, including simultaneous resignations, before counting replacements.
      const locked=await rows(db,`SELECT p.id,p.admin,p.role,p.review_status,
        (p.wechat_openid IS NOT NULL AND p.wechat_openid<>'') linked,v.age_band,v.policy,v.closed_at
        FROM players p LEFT JOIN player_privacy v ON v.player_id=p.id
        WHERE p.admin=1 OR p.role='platform_admin' OR p.id=? ORDER BY p.id FOR UPDATE`,[id]);
      if(!isPlatformAdmin(locked.find(p=>p.id===me.id)) ||
          !await row(db,'SELECT 1 FROM sessions WHERE player_id=? AND token_hash=? AND expires_at>NOW(3) FOR SHARE',[me.id,ctx.sessionHash]))
        fail(403,'权限已变更');
      const target=locked.find(p=>p.id===id);
      if(!target||add&&(!target.linked||!eligibleAdult(target))) fail(409,'请使用已完成登记、同意当前协议的成年微信账号');
      if(add===hasPlatformRole(target)) fail(409,'管理员名单已变更，请刷新');
      if(!add&&!locked.some(p=>p.id!==id&&p.linked&&isPlatformAdmin(p))) fail(409,'请先设置另一位有效的微信管理员');
      const reason=clean(data.reason,'原因',200);
      await db.execute(`UPDATE players SET admin=?,role=IF(?,'platform_admin',IF(
        EXISTS(SELECT 1 FROM clubs WHERE owner_id=?) OR EXISTS(SELECT 1 FROM club_admins WHERE player_id=?),'club_admin','player')) WHERE id=?`,
        [add,add,id,id,id]);
      await record(id,{reason});
      await tell(id,'平台权限变更',add?'已设为平台管理员':'已撤销平台管理权限');
      return {ok:true};
    }
    if(action==='seen') {
      await db.execute('UPDATE notices SET seen=1 WHERE player_id=? AND id<=?',[me.id,integer(data.id)]);
      return {ok:true};
    }
    if(action==='feedback') return submit('feedback',me.id,data.detail);
    if(action==='identity') return submit('identity',me.id,data.detail);
    if(!admin && me.review_status!=='approved' && !['region','avatar','resign','leave'].includes(action))
      fail(403,'请先完成参赛登记或处理复核');
    if(['approve','reject'].includes(action)) {
      const w=await row(db,"SELECT * FROM casework WHERE id=? AND kind IN ('certify','handover','nominate','feedback','identity','move','close','reopen') FOR UPDATE",[integer(data.id)]);
      if(!w||w.status!=='pending') fail(409,w?.kind==='certify'?'认证申请已处理，请刷新后核对是否需要重新申请':'申请已处理');
      const ok=action==='approve', clubId=w.object_id, target=w.payload?.target;
      const club=await row(db,'SELECT * FROM clubs WHERE id=? FOR UPDATE',[clubId]);
      const reply=clean(data.reply,'处理说明',500);
      if(w.author===me.id) fail(403,'不能审核自己的申请');
      if(w.kind==='handover' ? target!==me.id : !admin && !(w.kind==='nominate'&&club.owner_id===me.id)) fail(403,'无审核权限');
      if(ok && ['certify','nominate'].includes(w.kind)&&club.suspended_until>Date.now()) fail(409,'停赛期间不可增加授权或认证');
      if(ok && ['move','close','reopen'].includes(w.kind)) {
        if(club.owner_id!==w.author) fail(409,'负责人已更换，请现任负责人重新申请');
        if(w.kind==='reopen') await db.execute('DELETE FROM club_closures WHERE club_id=?',[clubId]);
        else {
          if(await row(db,`SELECT 1 FROM events e LEFT JOIN event_control ec ON ec.event_id=e.id
            LEFT JOIN live_sessions l ON l.event_id=e.id WHERE e.club_id=? AND ec.cancelled_at IS NULL
            AND COALESCE(ec.ended_at,l.ended_at) IS NULL AND (e.starts_at>=NOW(3) OR l.opened_at IS NOT NULL
            OR EXISTS(SELECT 1 FROM registrations r WHERE r.event_id=e.id)
            OR EXISTS(SELECT 1 FROM matches m WHERE m.event_id=e.id AND m.status IN ('scheduled','reported'))) LIMIT 1 FOR UPDATE`,[clubId])) fail(409,'请先处理未结束的赛事');
          if(w.kind==='close') await db.execute('INSERT INTO club_closures(club_id,reason) VALUES (?,?)',[clubId,w.detail.slice(0,300)]);
          if(w.kind==='move'){
            const v=w.payload;
            await db.execute('UPDATE clubs SET name=?,province=?,city=?,district=?,address=?,verified=0 WHERE id=?',[v.name,v.province,v.city,v.district,v.address,clubId]);
            await db.execute('UPDATE club_details SET certified=0 WHERE club_id=?',[clubId]);
            // Close the old request under the same club lock as the move.
            // Keep its evidence on the normal post-decision retention clock.
            const previous=await rows(db,`SELECT id,author FROM casework
              WHERE kind='certify' AND object_id=? AND status='pending' FOR UPDATE`,[clubId]);
            for (const cert of previous) {
              const explanation='俱乐部已更名或迁址，请按最新资料重新申请认证';
              await db.execute("UPDATE casework SET status='rejected',reply=?,handler=?,handled_at=NOW(3) WHERE id=?",
                [explanation,me.id,cert.id]);
              await tell(cert.author,'认证申请已退回',explanation);
              await record(cert.id,{kind:'certify',status:'rejected',move:w.id},'reject');
            }
          }
        }
      }
      if(ok && w.kind==='certify') {
        // Older requests have no venue fingerprint. Check their move history.
        const changed=w.payload?.venueVersion ? w.payload.venueVersion!==venueVersion(club) :
          await row(db,`SELECT 1 FROM casework WHERE kind='move' AND object_id=? AND status='approved'
            AND handled_at>=? LIMIT 1 FOR SHARE`,[clubId,w.created_at]);
        if(changed)fail(409,'提交后俱乐部已更名或迁址，请退回并重新申请认证');
        await db.execute('UPDATE club_details SET certified=1 WHERE club_id=?',[clubId]);
        await db.execute('UPDATE clubs SET verified=1 WHERE id=?',[clubId]);
      }
      if(ok && w.kind==='identity') {
        const name=clean(data.real_name,'核验后的姓名',40), phone=clean(data.phone,'核验后的手机号',11);
        if(!/^1[3-9]\d{9}$/.test(phone)) fail(400,'手机号码格式不正确');
        const player=await row(db,'SELECT phone,gender FROM players WHERE id=? FOR UPDATE',[w.author]);
        const gender=data.gender??player.gender;
        if(!['M','F'].includes(gender)) fail(400,'请核实登记性别');
        if(player.phone!==phone){
          await lockPhoneSlot(db,ctx.digest,phone);
          if(await row(db,'SELECT 1 FROM players WHERE phone=? AND id<>? LIMIT 1',[phone,w.author]))
            fail(409,'已有其他账号使用该手机，请核实身份');
        }
        await db.execute('UPDATE players SET real_name=?,phone=?,gender=? WHERE id=?',[name,phone,gender,w.author]);
      }
      if(ok && ['handover','nominate'].includes(w.kind)) {
        if(!await row(db,"SELECT 1 FROM club_members m JOIN players p ON p.id=m.player_id WHERE m.club_id=? AND m.player_id=? AND p.review_status='approved' FOR UPDATE",[clubId,target])) fail(409,'候选人已不在本馆');
        if(w.kind==='handover'){
          if(club.owner_id!==w.author) fail(409,'负责人已经变动');
          await transferOwner(db,club,target);
        } else {
          if(!await row(db,"SELECT 1 FROM club_admins a JOIN players p ON p.id=a.player_id WHERE a.club_id=? AND a.player_id=? AND p.review_status='approved' FOR SHARE",[clubId,w.author])) fail(409,'提名人当前无管理权限');
          if(!await row(db,'SELECT 1 FROM club_admins WHERE club_id=? AND player_id=? FOR UPDATE',[clubId,target]))
            await db.execute('INSERT INTO club_admins(club_id,player_id,granted_by) VALUES (?,?,?)',[clubId,target,me.id]);
        }
        await db.execute("UPDATE players SET role='club_admin' WHERE id=? AND role='player' AND admin=0",[target]);
        await tell(target,'俱乐部权限更新',club.name);
      }
      await db.execute('UPDATE casework SET reply=?,handler=?,status=?,handled_at=NOW(3) WHERE id=?',[reply,me.id,ok?'approved':'rejected',w.id]);
      const certification=w.kind==='certify';
      await tell(w.author,ok?'申请已处理':'申请退回',certification?'请在官方认证申请记录中查看处理意见。':reply);
      await record(w.id,certification?{kind:w.kind,status:ok?'approved':'rejected'}:{kind:w.kind,reply}); return {ok:true};
    }
    if(['authorize','revoke-city'].includes(action)){
      if(!admin) fail(403,'仅平台管理员可授权');
      const player=playerNo(data.number,fail);
      const target=await row(db,'SELECT review_status FROM players WHERE id=? FOR SHARE',[player]);
      if(!target || (action==='authorize'&&target.review_status!=='approved')) fail(404,'请核实球员编号');
      const province=clean(data.province,'省份',30), city=clean(data.city,'城市',30);
      if(action==='authorize'){
        const days=integer(data.days);
        if(days>365) fail(400,'单次授权不超过一年');
        await db.execute('INSERT INTO city_grants(player_id,province,city,expires_at) VALUES (?,?,?,DATE_ADD(NOW(3),INTERVAL ? DAY)) ON DUPLICATE KEY UPDATE expires_at=DATE_ADD(NOW(3),INTERVAL ? DAY)',[player,province,city,days,days]);
      } else await db.execute('DELETE FROM city_grants WHERE player_id=? AND province=? AND city=?',[player,province,city]);
      await tell(player,'城市赛事管理权限更新',province+' '+city+(action==='authorize'?' · 有效 '+data.days+' 天':' · 已收回'));
      await record(player,{province,city,days:data.days}); return {ok:true};
    }
    const player=await row(db,'SELECT * FROM players WHERE id=? FOR UPDATE',[me.id]);
    await db.execute('INSERT IGNORE INTO player_details(player_id) VALUES (?)',[me.id]);
    const d=await row(db,'SELECT * FROM player_details WHERE player_id=? FOR UPDATE',[me.id]);
    if(action==='region'){
      if(!Array.isArray(data.region)) fail(400,'请选择地区');
      const region=fields(data.region,clean);
      if([d.province,d.city,d.district].every((v,i)=>v===region[i])) return {ok:true};
      const official=await row(db,'SELECT 1 FROM rating_ledger WHERE player_id=? AND qr_weight>0 LIMIT 1',[me.id]);
      if(official&&d.moved_at&&Date.now()-new Date(d.moved_at).getTime()<90*86400000) fail(409,'修改常住地区未满 90 天');
      await db.execute('UPDATE player_details SET province=?,city=?,district=?,moved_at=IF(?,NOW(3),NULL) WHERE player_id=?',[...region,Boolean(official&&d.district),me.id]);
      await db.execute('UPDATE players SET city=? WHERE id=?',[region[1],me.id]);
      return {ok:true};
    }
    if(action==='avatar'){
      await db.execute('UPDATE player_details SET avatar_url=? WHERE player_id=?',[ctx.publicImage,me.id]);return {ok:true};
    }
    const id=integer(data.club_id);
    const club=await row(db,'SELECT * FROM clubs WHERE id=? FOR UPDATE',[id]);
    const auth=await clubAuthority(db,id,me,true);
    if(['primary','leave'].includes(action)){
      if(!await row(db,'SELECT 1 FROM club_members WHERE club_id=? AND player_id=? FOR UPDATE',[id,me.id])) fail(409,'请先入会');
      if(action==='leave'&&auth.assigned) fail(409,'请先完成管理交接或解除管理员身份');
      if(action==='primary' && await row(db,'SELECT 1 FROM club_closures WHERE club_id=?',[id])) fail(409,'组织已停业');
      if(action==='primary' && player.club_id===id) return {ok:true};
      if(action==='primary'||player.club_id===id) {
        if(await hasTeamLock(db,me.id))
          fail(409,'有团体报名，请在截止前退队或等待结赛');
        if(d.team_lock_until && Date.now()<new Date(d.team_lock_until).getTime()) fail(409,'团体出场或上次换队未满 90 天');
        await db.execute('UPDATE players SET club_id=?,club_bound_at=NOW(3) WHERE id=?',[action==='primary'?id:null,me.id]);
        if(d.team_lock_until && action==='primary') await db.execute('UPDATE player_details SET team_lock_until=NOW(3)+INTERVAL 90 DAY WHERE player_id=?',[me.id]);
      }
      if(action==='leave') {
        await db.execute('DELETE FROM club_members WHERE club_id=? AND player_id=?',[id,me.id]);
        await retireCandidates(db,me.id,id);
        await removeFromWaitlists(db,me.id,id);
      }
      await record(id,{previous:player.club_id});return {ok:true};
    }
    if(action==='resign') {
      if(auth.ownerId===me.id || !await removeDelegate(db,id,me.id)) fail(409,'负责人请先交接');
      await record(id);return {ok:true};
    }
    if(!auth.manager&&!admin) fail(403,'仅本馆管理员可操作');
    if(['certify','nominate'].includes(action)&&club.suspended_until>Date.now()) fail(409,'停赛期间不可增加授权或认证');
    if(['move','close','reopen'].includes(action)){
      if(club.owner_id!==me.id) fail(403,'仅现任负责人可提交');
      const closed=await row(db,'SELECT 1 FROM club_closures WHERE club_id=?',[id]);
      if((action==='reopen')!==Boolean(closed)) fail(409,'营业状态已变更，请刷新');
      const before={name:club.name,province:club.province,city:club.city,district:club.district,address:club.address};
      const after=action==='move'?{name:clean(data.name,'名称',60),province:clean(data.province,'省份',30),city:clean(data.city,'城市',30),district:clean(data.district,'区县',30),address:clean(data.address,'详细地址',120)}:{};
      return submit(action,id,data.detail,{...after,before});
    }
    if(action==='remove'){
      if(!auth.canRevoke) fail(403,'仅负责人或平台可清退会员');
      const target=playerNo(data.number,fail);
      if((await clubAuthority(db,id,{id:target},true)).assigned) fail(409,'先解除管理权限');
      const p=await row(db,'SELECT club_id FROM players WHERE id=? FOR UPDATE',[target]);
      if(p?.club_id===id) {
        if(await hasTeamLock(db,target)||await row(db,'SELECT 1 FROM player_details WHERE player_id=? AND team_lock_until>NOW(3)',[target])) fail(409,'球员仍在团体锁定期');
        await db.execute('UPDATE players SET club_id=NULL WHERE id=?',[target]);
      }
      const [deleted]=await db.execute('DELETE FROM club_members WHERE club_id=? AND player_id=?',[id,target]);
      if(!deleted.affectedRows) fail(409,'该球员已不在本馆');
      await retireCandidates(db,target,id);
      await removeFromWaitlists(db,target,id);
      await tell(target,'会员关系已解除',club.name+' · '+clean(data.reason,'清退说明',200));
    } else if(action==='edit') {
      if(club.org_type==='venue'&&!data.table_count)fail(400,'实体球馆请填写实际可用球台数');
      await db.execute('UPDATE clubs SET table_count=? WHERE id=?',[data.table_count===0?0:integer(data.table_count),id]);
      await db.execute('UPDATE club_details SET intro=?,cover=COALESCE(?,cover) WHERE club_id=?',[clean(data.intro,'简介',240),ctx.publicImage??null,id]);
    } else if(action==='certify') {
      if(await row(db,'SELECT 1 FROM club_closures WHERE club_id=?',[id])) fail(409,'组织已停业');
      const files=data.files;
      const {kind}=await row(db,'SELECT kind FROM club_details WHERE club_id=?',[id]);
      if(!Array.isArray(files)||files.length!==(['company','association'].includes(kind)?2:3)||files.some(f=>!/^data:image\/(jpeg|png);base64,[\w+/=]{30,230000}$/.test(f))) fail(400,'请按组织类型提交压缩后的材料');
      return submit('certify',id,data.detail,{files,venueVersion:venueVersion(club)});
    } else if(action==='uncertify'&&admin) {
      const reason=clean(data.reason,'原因',300);
      await db.execute('UPDATE club_details SET certified=0 WHERE club_id=?',[id]);
      await db.execute('UPDATE clubs SET verified=0 WHERE id=?',[id]);
      if(club.owner_id) await tell(club.owner_id,'认证已撤销',reason);
    } else if(['handover','nominate','takeover'].includes(action)) {
      const target=playerNo(data.number,fail);
      if(!await row(db,"SELECT 1 FROM club_members m JOIN players p ON p.id=m.player_id WHERE m.club_id=? AND m.player_id=? AND p.review_status='approved' FOR SHARE",[id,target])||target===club.owner_id||target===me.id) fail(409,'请指定其他已登记会员');
      if(action==='nominate' && await row(db,'SELECT 1 FROM club_admins WHERE club_id=? AND player_id=? FOR SHARE',[id,target]))
        fail(409,'该成员已是管理员');
      if(action==='takeover'){
        if(!admin) fail(403,'仅平台核实后可接管');
        clean(data.reason,'核实说明',300);
        await transferOwner(db,club,target);
        await db.execute(`UPDATE casework SET status='rejected',handler=?,handled_at=NOW(3),reply='平台已核实并办理交接'
          WHERE kind='handover' AND object_id=? AND status='pending'`,[me.id,id]);
        await db.execute("UPDATE players SET role='club_admin' WHERE id=? AND role='player'",[target]);
        if(club.owner_id) await tell(club.owner_id,'负责人已变更',club.name+' '+data.reason);
        await tell(target,'已接管俱乐部',club.name);
      } else {
        if(action==='handover' && me.id!==club.owner_id) fail(403,'仅现任负责人可以发起交接');
        // Old versions could leave an invitation pending after its target left.
        const stale=await row(db,`SELECT w.payload->>'$.target' former FROM casework w
          WHERE w.kind=? AND w.object_id=? AND w.status='pending'
          AND NOT EXISTS(SELECT 1 FROM club_members m WHERE m.club_id=w.object_id
            AND m.player_id=w.payload->>'$.target') LIMIT 1 FOR UPDATE`,[action,id]);
        if(stale?.former)await retireCandidates(db,stale.former,id);
        await tell(action==='handover'?target:club.owner_id||target,'俱乐部管理申请',club.name+' · 请在我的查看');
        return submit(action,id,data.detail,{target});
      }
    } else fail(404,'操作不存在');
    await record(id,{number:data.number,reason:data.reason,previous:club.owner_id,priorTableCount:club.table_count,newTableCount:data.table_count});return {ok:true};
  });
}
