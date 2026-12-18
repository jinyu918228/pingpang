import {randomBytes} from 'node:crypto';
import {numberOf,policy,acceptedPolicy,validPolicySql} from './public.js';

export {policy};
export const active=p=>acceptedPolicy(p?.policy) && (p.age_band==='adult'||(p.age_band==='teen'&&!!p.guardian));
export function validateConsent(data,fail){
  if(data.policy!==policy||data.agree!==true||!['adult','teen'].includes(data.age))
    fail(403,'请先阅读隐私政策和服务协议，未满14周岁暂不开放');
}
const log=(db,actor,action,id,age)=>db.execute(
  'INSERT INTO operations(actor,action,target,detail) VALUES(?,?,?,?)',
  [actor,'privacy-'+action,id,JSON.stringify({policy,age})]);

export async function consent(db,id,data,ctx){
  validateConsent(data,ctx.fail);
  await db.execute('INSERT IGNORE INTO player_privacy(player_id) VALUES(?)',[id]);
  const p=await ctx.row(db,'SELECT * FROM player_privacy WHERE player_id=? FOR UPDATE',[id]);
  if(p.closed_at||p.age_band && p.age_band!==data.age) ctx.fail(409,'年龄组不符，请联系隐私邮箱核实');
  if(acceptedPolicy(p.policy)){
    if(p.policy!==policy){
      await db.execute('UPDATE player_privacy SET policy=? WHERE player_id=?',[policy,id]);
      await log(db,id,'accept',id,data.age);
    }
    return;
  }
  await db.execute('UPDATE player_privacy SET policy=?,age_band=?,published=0,guardian=NULL,challenge=NULL WHERE player_id=?',[policy,data.age,id]);
  await log(db,id,'accept',id,data.age);
}

async function erase(db,id,close,{row,fail,isPlatformAdmin}){
  const player=await row(db,'SELECT admin,role FROM players WHERE id=? FOR UPDATE',[id]);
  if(isPlatformAdmin(player)||await row(db,'SELECT 1 FROM clubs WHERE owner_id=? FOR UPDATE',[id]))
    fail(409,'请先移交平台或俱乐部负责人权限，无法移交请联系隐私邮箱');
  if(await row(db,`SELECT 1 FROM events e LEFT JOIN event_control ec ON ec.event_id=e.id LEFT JOIN live_sessions ls ON ls.event_id=e.id
    WHERE ec.cancelled_at IS NULL AND COALESCE(ec.ended_at,ls.ended_at) IS NULL AND (
    EXISTS(SELECT 1 FROM registrations WHERE event_id=e.id AND player_id=?) OR
    EXISTS(SELECT 1 FROM event_duty WHERE event_id=e.id AND player_id=?) OR
    EXISTS(SELECT 1 FROM officials WHERE event_id=e.id AND player_id=?) OR
    EXISTS(SELECT 1 FROM team_squads WHERE event_id=e.id AND leader_id=? AND state<>'out'))
    LIMIT 1 FOR UPDATE`,[id,id,id,id]))
    fail(409,'请先退出未结束赛事或移交职责，历史赛事未结请联系隐私邮箱');
  if(await row(db,"SELECT 1 FROM casework WHERE author=? AND status IN ('pending','answered','escalated') LIMIT 1 FOR UPDATE",[id]))
    fail(409,'请先办结申请或申诉，也可直接联系隐私邮箱');
  for(const table of ['notices','club_members','club_admins','city_grants','event_waitlist','content_checks'])
    await db.execute('DELETE FROM '+table+' WHERE player_id=?',[id]);
  await db.execute("UPDATE casework SET detail='资料已删除',payload=NULL,reply=NULL WHERE author=?",[id]);
  await db.execute("UPDATE club_requests SET details=NULL,reason=NULL,name='资料已删除',status=IF(status='pending','cancelled',status) WHERE applicant_id=?",[id]);
  await db.execute('UPDATE player_details SET avatar_url=NULL,province=NULL,city=NULL,district=NULL WHERE player_id=?',[id]);
  await db.execute(`UPDATE players SET nickname=CONCAT('球友',id),real_name=NULL,phone=NULL,email=NULL,password_hash=NULL,
    gender='M',city='未填写',club_id=NULL,club_bound_at=NULL,role='player',review_status='incomplete',review_reason=NULL,
    wechat_openid=IF(?,NULL,wechat_openid),wechat_unionid=NULL WHERE id=?`,[close,id]);
}

export async function privacy(ctx,data){
  const {me,method,path,row,rows,pool,fail,digest,transaction,isPlatformAdmin,integer}=ctx;
  if(path==='/api/privacy/version'&&method==='GET')return {policy};
  if(!me)fail(401,'请先登录');
  const id=me.id;
  if(method==='GET'&&path==='/api/privacy'){
    const p=await row(pool,'SELECT * FROM player_privacy WHERE player_id=?',[id]);
    const admin=active(p)&&p.age_band==='adult'&&isPlatformAdmin(me)&&me.review_status==='approved';
    return {number:numberOf(id),age:p?.age_band,acceptedVersion:p?.policy,accepted:acceptedPolicy(p?.policy),ready:active(p),
      published:!!p?.published,admin,
      children:(await rows(pool,'SELECT player_id FROM player_privacy WHERE guardian=?',[id])).map(r=>numberOf(r.player_id)),
      checks:await rows(pool,'SELECT id,scope,decision FROM content_checks WHERE player_id=? AND created_at>NOW()-INTERVAL 7 DAY ORDER BY id DESC LIMIT 10',[id]),
      queue:admin?await rows(pool,"SELECT id,scope,sample FROM content_checks WHERE decision='pending' AND player_id<>? AND created_at>NOW()-INTERVAL 7 DAY ORDER BY id LIMIT 5",[id]):[]};
  }
  if(method!=='POST') fail(404,'未找到操作');
  const action=path.slice('/api/privacy/'.length);
  return transaction(async db=>{
    const user=await row(db,'SELECT admin,role,review_status,wechat_openid FROM players WHERE id=? FOR UPDATE',[id]);
    await db.execute('INSERT IGNORE INTO player_privacy(player_id) VALUES(?)',[id]);
    const p=await row(db,'SELECT * FROM player_privacy WHERE player_id=? FOR UPDATE',[id]);
    if(p.closed_at) fail(401,'账号已注销');
    if(action==='accept'){
      await consent(db,id,data,ctx);
      return {ok:true};
    }
    if(action==='code'){
      if(!acceptedPolicy(p.policy)||p.age_band!=='teen'||p.guardian||!user.wechat_openid)fail(403,'仅限待确认的青少年账号');
      const code=randomBytes(8).toString('hex');
      await db.execute('UPDATE player_privacy SET challenge=?,expires_at=NOW(3)+INTERVAL 10 MINUTE WHERE player_id=?',[digest(code),id]);
      return {code};
    }
    if(data.confirm!==true) fail(400,'请确认操作');
    if(action==='guardian'||action==='release'){
      if(!active(p)||p.age_band!=='adult'||!user.wechat_openid)fail(403,'请监护人用本人成人微信账号确认');
      const child=Number(String(data.number).replace(/^QT-/,''));
      if(!Number.isSafeInteger(child)||child<=0||child===id)fail(400,'请核对球员编号');
      const [r]=action==='guardian'
        ?await db.execute(`UPDATE player_privacy SET guardian=?,challenge=NULL,expires_at=NULL
          WHERE player_id=? AND ${validPolicySql('policy')} AND age_band='teen' AND guardian IS NULL AND challenge=? AND expires_at>NOW(3)`,
          [id,child,digest(String(data.code))])
        :await db.execute('UPDATE player_privacy SET guardian=NULL,published=0 WHERE player_id=? AND guardian=?',[child,id]);
      if(!r.affectedRows)fail(409,'编号、确认码或监护状态有误');
      await log(db,id,action,child,'teen');
      return {ok:true};
    }
    if(action==='review'){
      if(!active(p)||p.age_band!=='adult'||!isPlatformAdmin(user)||user.review_status!=='approved')fail(403,'仅平台审核人员可操作');
      if(!['allow','deny'].includes(data.decision))fail(400,'请选择审核结果');
      const [r]=await db.execute(`UPDATE content_checks SET decision=?,reviewer=?,sample=NULL
        WHERE id=? AND player_id<>? AND decision='pending' AND created_at>NOW()-INTERVAL 7 DAY`,[data.decision,id,integer(data.id),id]);
      if(!r.affectedRows)fail(409,'待审内容已变化或不能自审');
      return {ok:true};
    }
    if(action==='publish'||action==='hide'){
      if(action==='publish'&&(!active(p)||p.age_band!=='adult'))fail(403,'仅已确认的成人账号可公开');
      await db.execute('UPDATE player_privacy SET published=? WHERE player_id=?',[action==='publish',id]);
    }else if(['withdraw','delete','close'].includes(action)){
      const close=action==='close';
      if(action!=='withdraw')await erase(db,id,close,ctx);
      await db.execute('UPDATE player_privacy SET published=0,guardian=NULL WHERE guardian=?',[id]);
      await db.execute(`UPDATE player_privacy SET published=0,policy=NULL,guardian=NULL,challenge=NULL,expires_at=NULL,
        age_band=IF(?,NULL,age_band),closed_at=IF(?,NOW(3),NULL) WHERE player_id=?`,[close,close,id]);
      await db.execute('DELETE FROM content_checks WHERE player_id=?',[id]);
      await db.execute("UPDATE club_requests SET details=JSON_REMOVE(details,'$.shareContact') WHERE applicant_id=? AND status='pending'",[id]);
      await db.execute('DELETE FROM sessions WHERE player_id=?',[id]);
    }else fail(404,'未找到操作');
    await log(db,id,action,id,p.age_band);
    return {ok:true};
  });
}
