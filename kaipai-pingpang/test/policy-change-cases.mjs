import assert from 'node:assert/strict';
import {loadWechatPages} from './wechat-pages.mjs';

// All requests go to the isolated fixture's loopback service. Backdate only
// the consent of the synthetic players created here, never their account IDs.
export async function testPolicyChanges({t,db,api,consent,localGateway,appId}){
  const query=async(sql,args)=>(await db.execute(sql,args))[0];
  const seed=async(suffix,age='adult')=>{
    const openid='local-privacy-'+suffix;
    const {playerId:id,sessionToken:token}=await api('auth/wechat',{openid},{...consent,age});
    return {id,openid,token};
  };
  const old=(p,version='2.0.3')=>query('UPDATE player_privacy SET policy=? WHERE player_id=?',[version,p.id]);
  const decisions=p=>query("SELECT action,detail FROM operations WHERE actor=? AND action IN ('privacy-accept','privacy-decline') ORDER BY id",[p.id]);
  const phone=(p,confirm)=>{
    const call=localGateway(p.openid),storage=new Map(),prompts=[],paths=[],routes=[],errors=[];
    const wx={
      getAccountInfoSync:()=>({miniProgram:{appId}}),
      getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),
      showModal:async dialog=>{prompts.push(dialog);return {confirm,cancel:!confirm};},
      showToast:({title})=>errors.push(title),
      reLaunch:({url})=>routes.push(url),
      cloud:{callContainer:args=>{paths.push(args.path);return call(args);}}
    };
    const pages=loadWechatPages(wx);
    const {cloudEnv,cloudService}=pages.config;
    const key=['clubSession',appId,cloudEnv,cloudService].join(':');
    storage.set(key,p.token);
    storage.set(key+':owner',p.id);
    return {...pages,paths,prompts,routes,errors};
  };
  await t.test('旧授权不返回本人资料或审核数据，错误版本、串号、缺少明确同意均不生效',async()=>{
    const p=await seed('check');
    await query("UPDATE players SET admin=1,review_status='approved',city='模拟用途城市' WHERE id=?",[p.id]);
    await api('privacy/publish',p,{confirm:true});
    await old(p);
    const includesCity=async()=>(await api('calibration')).some(c=>c.city==='模拟用途城市');
    assert.equal(await includesCity(),false);
    for(const path of ['me','reviews','community/inbox','official/cases','events?view=current']){
      const response=await api(path,p,undefined,428);
      assert.equal(response.code,'POLICY_REQUIRED');
      assert.equal(response.phone,undefined);
      assert.equal(response.isPlatformAdmin,undefined);
    }
    await api('community/feedback',p,{detail:'必须拦截'},428);
    await api('privacy/publish',p,{confirm:true},403);
    const state=await api('privacy',p);
    assert.equal(state.published,false);
    assert.equal(state.accepted,false);
    assert.equal(state.admin,false);
    const choice={policy:consent.policy,previousPolicy:'2.0.3',playerId:p.id,agree:true};
    for(const invalid of [{policy:'2.0.3'},{previousPolicy:'2.0.2'},{playerId:p.id+1},{agree:1},{agree:null}]){
      await api('privacy/decision',p,{...choice,...invalid},409);
    }
    assert.equal((await decisions(p)).length,1);
    assert.equal((await query('SELECT id FROM casework WHERE author=?',[p.id])).length,0);
    const client=phone(p,true);
    const [,,me]=await Promise.all([client.app.onShow(),client.app.onShow(),client.api('me'),client.privacy.onShow()]);
    assert.equal(client.privacy.data.state.accepted,true);
    assert.equal(await includesCity(),true);
    assert.equal(me.id,p.id);
    assert.equal(me.isPlatformAdmin,true);
    assert.equal(!!me.published,false);
    await client.app.onShow();
    assert.equal(client.prompts.length,1);
    assert.equal(client.paths.filter(x=>x==='/api/privacy/decision').length,1);
    assert.deepEqual(client.errors,[]);
    assert.match(client.prompts[0].content,/地区.*搜索词.*30天/);
    await api('privacy/decision',p,choice,409);
    const rows=await decisions(p);
    assert.equal(rows.length,2);
    assert.deepEqual(rows[1].detail,{policy:consent.policy,previousPolicy:'2.0.3',age:'adult'});
    await api('privacy/publish',p,{confirm:true});
    assert.equal((await api('privacy',p)).published,true);
  });
  await t.test('拒绝更新只退出当前会话，游客可浏览，仍可核验原资料、撤回及删除',async()=>{
    const p=await seed('decline');
    await old(p,'2.0.2');
    const client=phone(p,false);
    await client.app.onShow();
    assert.equal(client.prompts.length,1);
    assert.equal(client.api.currentPlayerId(),null);
    assert.deepEqual(client.routes,['/pages/profile/index']);
    assert.equal(await client.api('me'),null);
    await client.api('events?view=current');
    await api('privacy',p,undefined,401);
    const rows=await decisions(p);
    assert.equal(rows.at(-1).action,'privacy-decline');
    assert.equal(rows.at(-1).detail.previousPolicy,'2.0.2');
    await client.api.wechatLogin({rightsOnly:true});
    await client.app.onShow();
    assert.equal(client.prompts.length,1);
    assert.equal((await client.api('privacy')).acceptedVersion,'2.0.2');
    await client.api('privacy/withdraw',{confirm:true});
    await client.api.wechatLogin({rightsOnly:true});
    const privacy=await client.api('privacy');
    assert.equal(privacy.accepted,false);
    await client.api('privacy/delete',{confirm:true});
    assert.equal(client.api.currentPlayerId(),null);
  });
  await t.test('过期会话先核实同一账号和变更，再读取资料。静默续期不能代替同意',async()=>{
    const p=await seed('renew');
    await old(p);
    await query('UPDATE sessions SET expires_at=NOW(3)-INTERVAL 1 DAY WHERE player_id=?',[p.id]);
    const client=phone(p,true);
    await client.app.onShow();
    assert.deepEqual(client.errors,[]);
    assert.equal(client.prompts.length,1);
    assert.equal(client.paths.filter(x=>x==='/api/auth/wechat').length,1);
    assert.equal((await client.api('me')).id,p.id);
    assert.equal((await decisions(p)).length,2);
  });
  await t.test('青少年确认新版沿用年龄，监护人须重新独立确认，旧码失效',async()=>{
    const teen=await seed('minor','teen'),adult=await seed('adult');
    const {number}=await api('privacy',teen);
    const {code}=await api('privacy/code',teen,{});
    const claim={number,code,confirm:true};
    await api('privacy/guardian',adult,claim);
    await old(teen);
    const client=phone(teen,true);
    await client.app.onShow();
    assert.match(client.prompts[0].content,/监护人/);
    const state=await api('privacy',teen);
    assert.equal(state.age,'teen');
    assert.equal(state.ready,false);
    await api('reapply',teen,{},403);
    await api('privacy/guardian',adult,claim,409);
    const fresh=await api('privacy/code',teen,{});
    await api('privacy/guardian',adult,{...claim,code:fresh.code});
    assert.equal((await api('privacy',teen)).ready,true);
    await old(adult);
    await api('privacy/release',adult,{number,confirm:true});
    assert.equal((await api('privacy',teen)).ready,false);
  });
}
