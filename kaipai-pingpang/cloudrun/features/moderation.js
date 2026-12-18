import {stableToken,wechatPost} from './wechat-api.js';
import {mobileNumber,refundNickname} from './public.js';
import {validatePublicImage,cleanPublicImage} from './public-image.js';

// Never forward registration, guardian, identity or private evidence fields.
export async function inspectText(content,openid,scene,config=process.env,send=fetch,canSend=()=>true){
  const {WECHAT_APPID:appid,WECHAT_SECRET:secret}=config;
  if(!appid||!secret||!openid)return 'review';
  try{
    const access=await stableToken(appid,secret,send);
    if(!access || !await canSend())return 'review';
    const result=await wechatPost('wxa/msg_sec_check?access_token='+encodeURIComponent(access),{content,openid,version:2,scene},send);
    if(result?.errcode===0 && result.result?.suggest==='pass')return 'allow';
    if(result?.errcode===0 && result.result?.suggest==='risky')return 'deny';
  }catch{ /* Do not log request URLs or bodies. */ }
  return 'review';
}

const fields={
  '/api/profile':['nickname'],'/api/reapply':['nickname'],
  '/api/clubs':['name','address','province','city','district'],
  '/api/events':['title','venue','city','sponsor_name'],
  '/api/community/edit':['intro'],'/api/community/move':['name','address','province','city','district'],
  '/api/community/avatar':[], '/api/event/#/poster':[],
  '/api/event/#/change':['venue','city','reason'],'/api/event/#/cancel':['reason'],
  '/api/team/#/create':['name']
};
// Recheck both new submissions and pending samples created under older rules.
export function checkSample(path,sample,fail) {
  if (!sample || typeof sample.text!=='string') fail(400,'审核内容不完整，请拒绝后重新提交');
  if (mobileNumber.test(sample.text)) fail(400,'请勿在公开内容中填写个人手机号');
  const poster=path.endsWith('/poster');
  if (sample.image!=null || poster || path==='/api/community/avatar')
    validatePublicImage(sample.image,poster,fail);
}

// The connection stays pinned only for the two bounded WeChat requests. No
// transaction or player lock spans an external request, so withdrawal can proceed.
async function withCheckLock({pool,row,fail},key,run){
  const db=await pool.getConnection();
  let reusable=false;
  try{
    const lock=await row(db,'SELECT GET_LOCK(?,0) AS acquired',[key]);
    if(lock?.acquired===0){
      reusable=true;
      fail(409,'内容正在检测，请勿重复提交');
    }
    if(lock?.acquired!==1)throw Error('审核锁不可用');
    // On failure discard this session and its named lock. A second query on
    // a broken connection would hide the transaction's original error.
    const value=await run(db);
    const result=await row(db,'SELECT RELEASE_LOCK(?) AS released',[key]);
    reusable=result?.released===1;
    return value;
  }finally{
    // Never return a connection with an uncertain lock state to the pool.
    if(reusable)db.release(); else db.destroy();
  }
}

const nicknameScope=path=>path==='/api/profile'||path==='/api/reapply';
const manualKey=(digest,original)=>digest('refund-review-v1:'+original);
const nameKey=(digest,path,name)=>digest(JSON.stringify([path,[name],null]));

// A legacy pending record can be approved under today's rules. Bind that
// decision to the exact reviewed sample. Older approvals are never upgraded.
export async function bindNicknameReview(db,{digest,fail},entry,sample,id){
  if(!nicknameScope(entry.scope))return;
  const original=nameKey(digest,entry.scope,sample.text);
  const key=refundNickname(sample.text)?manualKey(digest,original):original;
  if(sample.image!=null || ![original,key].includes(entry.fingerprint))
    fail(400,'审核内容与提交记录不符，请拒绝后重新提交');
  if(entry.fingerprint!==key)
    await db.execute('UPDATE content_checks SET fingerprint=? WHERE id=?',[key,id]);
}

// Re-check under the same transaction that writes the nickname. The durable
// display permission holds only for this account and its current exact name.
export async function nicknameApproval(db,{me,path,digest,row,fail,sessionHash,active},name){
  if(!name || !refundNickname(name))return null;
  await row(db,'SELECT id FROM players WHERE id=? FOR UPDATE',[me.id]);
  const privacy=await row(db,'SELECT policy,age_band,guardian FROM player_privacy WHERE player_id=? FOR UPDATE',[me.id]);
  if(!active(privacy)||!await row(db,'SELECT 1 FROM sessions WHERE player_id=? AND token_hash=? AND expires_at>NOW(3) FOR UPDATE',[me.id,sessionHash]))
    fail(403,'授权已变更，请刷新隐私中心');
  const key=manualKey(digest,nameKey(digest,path,name));
  if(!await row(db,`SELECT 1 FROM content_checks WHERE player_id=? AND fingerprint=? AND scope=?
    AND decision='allow' AND reviewer IS NOT NULL AND reviewer<>player_id
    AND created_at>NOW()-INTERVAL 7 DAY FOR UPDATE`,[me.id,key,path]))
    fail(409,'昵称审核已变化，请重新提交');
  return digest(me.id+':'+name);
}

async function resolveCheck(ctx,args,sample,content,scene){
  const {me,path,row,digest,fail,active,sessionHash,openid,transaction}=ctx;
  const previous='SELECT decision FROM content_checks WHERE player_id=? AND fingerprint=? AND created_at>NOW()-INTERVAL 7 DAY';
  const manual=nicknameScope(path) && refundNickname(content);
  const original=args;
  if(manual)args=[me.id,manualKey(digest,args[1])];
  const prior=async(db,lock='')=>{
    if(manual){
      const old=await row(db,previous+lock,original);
      if(old && old.decision!=='allow')return old;
    }
    return row(db,previous+lock,args);
  };
  const authorized=async db=>active(await row(db,`SELECT v.policy,v.age_band,v.guardian
    FROM player_privacy v JOIN sessions s ON s.player_id=v.player_id
    WHERE v.player_id=? AND s.token_hash=? AND s.expires_at>NOW(3)`,[me.id,sessionHash]));
  // Use the same lock order as withdrawal and account deletion. Committing the
  // queue entry must precede throwing the "pending" response to the client.
  const finish=(decision,connection)=>transaction(async db=>{
    await row(db,'SELECT id FROM players WHERE id=? FOR UPDATE',[me.id]);
    const privacy=await row(db,'SELECT policy,age_band,guardian FROM player_privacy WHERE player_id=? FOR UPDATE',[me.id]);
    if(!active(privacy)||!await row(db,'SELECT 1 FROM sessions WHERE player_id=? AND token_hash=? AND expires_at>NOW(3) FOR UPDATE',[me.id,sessionHash]))
      fail(403,'授权已变更，请刷新隐私中心');
    const past=await prior(db,' FOR UPDATE');
    if(decision==='deny')return 'deny';
    if(past)return past.decision;
    if(decision==='allow'&&!manual&&!sample.image)return 'allow';
    await db.execute('DELETE FROM content_checks WHERE player_id=? AND created_at<=NOW()-INTERVAL 7 DAY',[me.id]);
    const {n}=await row(db,"SELECT COUNT(*) n FROM content_checks WHERE player_id=? AND decision='pending'",[me.id]);
    if(n>=10)fail(429,'待审内容较多，请等待平台处理');
    await db.execute('INSERT INTO content_checks(player_id,fingerprint,scope,sample) VALUES(?,?,?,?)',[...args,path,JSON.stringify(sample)]);
    return 'pending';
  },connection);

  if(!sample.text || !openid || !process.env.WECHAT_SECRET?.trim())return finish('review');
  // One check per author and payload across service instances. A later request
  // must observe an existing human decision before contacting WeChat again.
  return withCheckLock(ctx,digest('ugc:'+args.join(':')),async db=>{
    const past=await prior(db);
    if(past)return past.decision;
    const verdict=await inspectText(content,openid,scene,process.env,fetch,()=>authorized(db));
    return finish(verdict,db);
  });
}

export async function moderate(ctx,data){
  const {me,path,digest,fail}=ctx;
  const route=path.replace(/\/\d+\//,'/#/');
  const keys=fields[route];
  if(!keys)return;
  const image=({'/api/community/avatar':data.url,'/api/community/edit':data.cover,'/api/event/#/poster':data.poster})[route];
  if(route==='/api/event/#/poster' && image===null)return null; // Explicit removal.
  const text=keys.map(key=>typeof data[key]==='string'?data[key].trim():'');
  if(!text.some(Boolean)&&image==null&&keys.length)return;
  if(text.join('').length>1600||path.length>120)fail(400,'内容过长');
  if(text[0]&&keys[0]==='nickname'&&[me.phone,me.real_name,typeof data.phone==='string'&&data.phone.trim(),typeof data.real_name==='string'&&data.real_name.trim()].includes(text[0]))
    fail(400,'请使用与登记姓名和手机不同的昵称');
  const sample={text:text.filter(Boolean).join(' · '),image:image??null};
  checkSample(path,sample,fail);
  // Review and publish the same cleaned image. Keep deduplication scoped to
  // the exact original upload, even if two cleaned versions look identical.
  if (sample.image!=null) {
    sample.image=cleanPublicImage(image);
    if (!sample.image) fail(400,'请使用可读取的 JPG 或 PNG 图片');
    if (sample.image!==image)checkSample(path,sample,fail);
  }
  const hash=digest(JSON.stringify([path,text,image||null]));
  const decision=await resolveCheck(ctx,[me.id,hash],sample,text.join('\n'),keys[0]==='nickname'?1:3);
  if(decision==='deny')fail(400,'内容未通过安全检查，请修改后提交');
  if(decision!=='allow')fail(423,'内容已送人工审核，尚未保存。请在「我的 → 隐私中心」查看，通过后重新提交相同内容。');
  return sample.image;
}
