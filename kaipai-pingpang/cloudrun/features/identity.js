import { timingSafeEqual } from 'node:crypto';
import { numberOf } from './official.js';
import { RD_INIT } from '../rules.js';

// Counters persist across instances. Rejected requests commit their audit
// records before the HTTP layer returns an error.
async function attempt(db,row,key,limit) {
  await db.execute(`INSERT INTO identity_rate(key_hash,since_at,attempts) VALUES(?,NOW(3),1)
    ON DUPLICATE KEY UPDATE
    attempts=IF(since_at<=NOW(3)-INTERVAL 15 MINUTE,1,LEAST(attempts+1,1000000)),
    since_at=IF(since_at<=NOW(3)-INTERVAL 15 MINUTE,NOW(3),since_at)`,[key]);
  return (await row(db,'SELECT attempts FROM identity_rate WHERE key_hash=?',[key])).attempts<=limit;
}

// Acquire before the transaction's first non-locking read (including attempt).
// An upsert holds a single exclusive row lock through commit, even when the
// number has never been registered. A locking read on players.phone would
// lock a whole index gap. The 4096 fixed slots have no number or activity time.
export async function lockPhoneSlot(db,digest,phone){
  const slot=digest('phone-slot:'+digest(phone).slice(0,3));
  await db.execute(`INSERT INTO identity_rate(key_hash,since_at,attempts) VALUES(?,'2000-01-01',0)
    ON DUPLICATE KEY UPDATE key_hash=key_hash`,[slot]);
}

// Leave a duplicate phone uncommitted until the user decides which account
// to keep. Bound repeated lookups per applicant, without logging the number.
export async function needsPhoneConfirmation(db,ctx,current,phone,confirmed){
  if(phone===current.phone) return false;
  const {row,me,digest,fail}=ctx;
  await lockPhoneSlot(db,digest,phone);
  if(confirmed===true) return false;
  if(!await attempt(db,row,digest('registration:'+me.id),5))
    fail(429,'登记核对次数过多，请 15 分钟后重试');
  return Boolean(await row(db,'SELECT 1 FROM players WHERE phone=? AND id<>? LIMIT 1',[phone,me.id]));
}

// A sign-in placeholder is never merged with an established player. Keep the
// placeholder itself and block the operation if any user activity is attached.
async function untouched(db,row,p) {
  if (p.review_status!=='incomplete'||p.admin||p.role!=='player'||p.email!=null||p.password_hash!=null||
    p.real_name!=null||p.phone!=null||p.club_id!=null||p.club_bound_at!=null||p.last_match_at!=null||
    p.reviewed_at!=null||p.reviewed_by!=null||p.review_reason!=null||p.initial_rating!==1100||
    p.rating!==1100||p.peak_rating_12m!==1100||p.rd!==RD_INIT||p.rating_floor!==400) return false;
  const use=await row(db,`SELECT
    EXISTS(SELECT 1 FROM registrations WHERE player_id=p.id)
    OR EXISTS(SELECT 1 FROM matches WHERE a=p.id OR b=p.id OR reporter=p.id)
    OR EXISTS(SELECT 1 FROM qp_awards WHERE player_id=p.id)
    OR EXISTS(SELECT 1 FROM rating_ledger WHERE player_id=p.id)
    OR EXISTS(SELECT 1 FROM clubs WHERE owner_id=p.id)
    OR EXISTS(SELECT 1 FROM founders WHERE player_id=p.id)
    OR EXISTS(SELECT 1 FROM club_members WHERE player_id=p.id)
    OR EXISTS(SELECT 1 FROM club_admins WHERE player_id=p.id OR granted_by=p.id)
    OR EXISTS(SELECT 1 FROM club_requests WHERE applicant_id=p.id OR reviewer_id=p.id)
    OR EXISTS(SELECT 1 FROM city_grants WHERE player_id=p.id)
    OR EXISTS(SELECT 1 FROM team_invitations WHERE player_id=p.id)
    OR EXISTS(SELECT 1 FROM team_squads WHERE leader_id=p.id)
    OR EXISTS(SELECT 1 FROM officials WHERE player_id=p.id OR granted_by=p.id)
    OR EXISTS(SELECT 1 FROM casework WHERE author=p.id OR handler=p.id)
    OR EXISTS(SELECT 1 FROM notices WHERE player_id=p.id)
    OR EXISTS(SELECT 1 FROM player_details WHERE player_id=p.id)
    OR EXISTS(SELECT 1 FROM operations WHERE actor=p.id AND action NOT LIKE 'identity-%' AND action NOT IN ('privacy-accept','privacy-decline'))
    OR EXISTS(SELECT 1 FROM identity_links WHERE placeholder_id=p.id OR player_id=p.id)
    AS occupied FROM players p WHERE p.id=?`,[p.id]);
  return use && !Number(use.occupied);
}

export async function linkIdentity(ctx) {
  const {me,tokenHash,data,openid,unionid,transaction,row,fail,digest,derive}=ctx;
  if(!me||!tokenHash||!openid) fail(401,'请先登录本人的微信账号');
  const email=typeof data.email==='string'?data.email.trim().toLowerCase():'';
  const password=data.password;
  const result=await transaction(async db=>{
    const source=await row(db,'SELECT * FROM players WHERE id=? FOR UPDATE',[me.id]);
    const session=await row(db,'SELECT player_id FROM sessions WHERE token_hash=? AND expires_at>NOW(3) FOR UPDATE',[tokenHash]);
    if (!source||session?.player_id!==me.id) fail(401,'微信会话失效，请重新登录');
    async function reject(status,reason,error) {
      await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES(?,'identity-denied',?,?)",
        [source.id,source.id,JSON.stringify({reason})]);
      return {status,error};
    }
    const throttle=()=>reject(429,'limit','尝试次数过多，请 15 分钟后重试');
    if(!await attempt(db,row,digest('source:'+source.id),5)) return throttle();
    if(source.wechat_openid!==openid || (source.wechat_unionid&&unionid&&source.wechat_unionid!==unionid)) {
      return reject(403,'identity','请使用当前登录的微信本人核验');
    }
    if(!await untouched(db,row,source)) return reject(409,'occupied','当前微信已有资料、记录或权限，无法自动关联。请联系平台核实。');
    if(data.confirm!==true||email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||
      typeof password!=='string'||password.length<8||password.length>128) {
      return reject(400,'format','请确认关联并填写原注册邮箱及 8 至 128 位密码');
    }
    if(!await attempt(db,row,digest('email:'+email),10)) return throttle();
    const original=await row(db,'SELECT id,password_hash,wechat_openid,wechat_unionid FROM players WHERE email=? FOR UPDATE',[email]);
    const stored=original?.password_hash||'';
    const valid=/^[a-f0-9]{32}:[a-f0-9]{128}$/i.test(stored);
    const [salt,hash]=valid?stored.split(':'):['unregistered-user','0'.repeat(128)];
    const actual=await derive(password,salt,64);
    if(!timingSafeEqual(actual,Buffer.from(hash,'hex'))||!valid||source.id===original?.id) {
      return reject(401,'credentials','原注册邮箱或密码有误，请核对');
    }
    const union=source.wechat_unionid||unionid||null;
    if(original.wechat_openid!=null||original.wechat_unionid!=null||
      await row(db,'SELECT 1 FROM identity_links WHERE player_id=? OR placeholder_id=?',[original.id,original.id])||
      (union&&await row(db,'SELECT 1 FROM players WHERE wechat_unionid=? AND id<>? LIMIT 1',[union,source.id]))) {
      return reject(409,'bound','原账号或微信已有绑定，无法重复关联，请联系平台核实');
    }
    await db.execute('INSERT INTO identity_links(placeholder_id,player_id) VALUES(?,?)',[source.id,original.id]);
    // Revoke the old login sessions. Only a new WeChat sign-in can enter the
    // original account through the mini-program. Never elevate a placeholder token.
    await db.execute('DELETE FROM sessions WHERE player_id IN (?,?)',[source.id,original.id]);
    await db.execute('UPDATE players SET wechat_openid=NULL,wechat_unionid=NULL WHERE id=?',[source.id]);
    await db.execute('UPDATE players SET wechat_openid=?,wechat_unionid=? WHERE id=?',[openid,union,original.id]);
    await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES(?,'identity-linked',?,?)",
      [source.id,original.id,JSON.stringify({method:'wechat-email-password'})]);
    await db.execute("INSERT INTO notices(player_id,title,detail) VALUES(?,'微信关联成功','已通过原邮箱及密码关联微信。原编号、比赛成绩和管理权限均已保留。如非本人操作请及时联系平台。')",[original.id]);
    return {ok:true,number:numberOf(original.id)};
  });
  if(result.status) fail(result.status,result.error);
  return result;
}
