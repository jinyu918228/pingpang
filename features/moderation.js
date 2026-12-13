// Never forward registration, guardian, identity or private evidence fields.
export async function inspectText(content,openid,scene,config=process.env,send=fetch){
  const {WECHAT_APPID:appid,WECHAT_SECRET:secret}=config;
  if(!appid||!secret||!openid)return 'review';
  const post=async(path,body)=>{
    const response=await send('https://api.weixin.qq.com/'+path,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(4000)
    });
    if(!response.ok)throw Error('接口暂不可用');
    return response.json();
  };
  try{
    const token=await post('cgi-bin/stable_token',{appid,secret,grant_type:'client_credential',force_refresh:false});
    if(!token.access_token)return 'review';
    const result=await post('wxa/msg_sec_check?access_token='+encodeURIComponent(token.access_token),{content,openid,version:2,scene});
    if(result.errcode===0 && result.result?.suggest==='pass')return 'allow';
    if(result.errcode===0 && result.result?.suggest==='risky')return 'deny';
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
export async function moderate({me,path,pool,row,digest,fail},data){
  const route=path.replace(/\/\d+\//,'/#/');
  const keys=fields[route];
  if(!keys)return;
  const image=({'/api/community/avatar':data.url,'/api/community/edit':data.cover,'/api/event/#/poster':data.poster})[route];
  if(image && (typeof image!=='string'||image.length>84000||!/^data:image\/(?:jpeg;base64,\/9j\/|png;base64,iVBORw0KGgo)[A-Za-z0-9+/]{8,}={0,2}$/.test(image)))
    fail(400,'请上传图片，使用本机 JPG 或 PNG 文件');
  const text=keys.map(key=>typeof data[key]==='string'?data[key].trim():'');
  if(!text.some(Boolean)&&!image)return;
  if(text.join('').length>1600||path.length>120)fail(400,'内容过长');
  if(text[0]&&keys[0]==='nickname'&&[me.phone,me.real_name,typeof data.phone==='string'&&data.phone.trim(),typeof data.real_name==='string'&&data.real_name.trim()].includes(text[0]))
    fail(400,'请使用与登记姓名和手机不同的昵称');
  if(text.some(value=>/1[3-9]\d{9}/.test(value)))fail(400,'请勿在公开内容中填写个人手机号');
  const sample=JSON.stringify({text:text.filter(Boolean).join(' · '),image:image||null});
  const hash=digest(JSON.stringify([path,text,image||null]));
  const args=[me.id,hash];
  const past=await row(pool,'SELECT decision FROM content_checks WHERE player_id=? AND fingerprint=? AND created_at>NOW()-INTERVAL 7 DAY',args);
  let decision=past?.decision;
  if(!decision){
    const owner=await row(pool,'SELECT wechat_openid FROM players WHERE id=?',[me.id]);
    decision=text.some(Boolean)?await inspectText(text.join('\n'),owner.wechat_openid,keys[0]==='nickname'?1:3):'review';
    if(decision==='allow'&&image)decision='review';
    if(decision==='review'){
      await pool.execute('DELETE FROM content_checks WHERE player_id=? AND created_at<=NOW()-INTERVAL 7 DAY',[me.id]);
      const {n}=await row(pool,"SELECT COUNT(*) n FROM content_checks WHERE player_id=? AND decision='pending'",[me.id]);
      if(n>=10)fail(429,'待审内容较多，请等待平台处理');
      await pool.execute('INSERT IGNORE INTO content_checks(player_id,fingerprint,scope,sample) VALUES(?,?,?,?)',[...args,path,sample]);
    }
  }
  if(decision==='deny')fail(400,'内容未通过安全检查，请修改后提交');
  if(decision!=='allow')fail(423,'内容已送人工审核，尚未保存。请在「我的 → 隐私中心」查看，通过后重新提交相同内容。');
}
