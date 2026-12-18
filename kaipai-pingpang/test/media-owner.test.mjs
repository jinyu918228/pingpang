import test from 'node:test';
import assert from 'node:assert/strict';
import {loadWechatPages} from './wechat-pages.mjs';
import {policy} from '../cloudrun/features/public.js';

const choose=avatarUrl=>({detail:{avatarUrl}});
async function phone(){
  const storage=new Map(),writes=[],messages=[];
  let id=11;
  const wx={
    getAccountInfoSync:()=>({miniProgram:{appId:'wxbeb5aa45e6b25ae6'}}),
    getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),
    pageScrollTo(){},showToast:({title})=>messages.push(title),
    cloud:{async callContainer({path,method,data}){
      const ok=data=>({statusCode:200,data});
      if(path==='/api/privacy/version')return ok({policy});
      if(path==='/api/auth/wechat')return ok({playerId:id,sessionToken:String(id).repeat(32)});
      if(path==='/api/logout')return ok({ok:true});
      if(method==='POST')writes.push({path,data});
      return ok({ok:true});
    }}
  };
  const {profile,openManage,api,media}=loadWechatPages(wx);
  const manage=openManage();
  for(const page of [profile,manage]){
    page.data.me={id};
    page.refresh=async()=>{};
  }
  const login=async next=>{
    id=next;
    await api('auth/wechat',{agree:true,age:'adult',policy});
  };
  await login(id);
  function form(action='appeal',n=81){
    const path=action==='appeal'?'official/'+n+'/appeal':'community/'+action;
    manage.show(action,{id:n},'模拟',path);
    for(const f of manage.data.form.fields)f.value='1';
  }
  return {profile,manage,api,media,writes,login,form,messages,wx};
}
for(const next of [12,11]){
  test('头像压缩中退出，'+(next===11?'同号重登':'切换账号')+'不会代发',async()=>{
    const c=await phone(),task=Promise.withResolvers();
    c.media.upload=()=>task.promise;
    const call=c.profile.avatar(choose('first'));
    await c.api('logout',{});
    await c.login(next);
    task.resolve('private');
    await call;
    assert.deepEqual(c.writes,[]);
  });
}
test('头像选择器打开后换号，延迟的微信选图结果不进入压缩',async()=>{
  const c=await phone();
  c.profile.beginAvatar?.();
  await c.login(12);
  c.profile.data.me={id:12};
  let processed=0;
  c.media.upload=async()=>{processed++;return 'stale';};
  await c.profile.avatar(choose('before-switch'));
  assert.equal(processed,0);
  assert.equal(c.writes.length,0);
});
test('连续更换头像只发送最后一次选择，离开页面后不再上传',async()=>{
  const c=await phone(),a=Promise.withResolvers(),b=Promise.withResolvers();
  c.media.upload=file=>file==='a'?a.promise:file==='b'?b.promise:'new';
  const old=c.profile.avatar(choose('a'));
  await c.profile.avatar(choose('latest'));
  a.resolve('old');
  await old;
  const late=c.profile.avatar(choose('b'));
  c.profile.onUnload?.();
  b.resolve('after-unload');
  await late;
  assert.deepEqual(c.writes.map(x=>x.data.url),['new']);
});
test('认证材料晚到，取消后再开一份申诉不夹带证明',async()=>{
  const c=await phone(),task=Promise.withResolvers();
  c.form('certify');
  c.media.proof=()=>task.promise;
  const old=c.manage.pictures();
  c.manage.cancel();
  c.form('appeal',82);
  task.resolve(['private-cert']);
  await old;
  await c.manage.submit();
  assert.equal(c.writes[0].path,'/api/official/82/appeal');
  assert.equal(c.writes[0].data.proof,'');
});
test('编辑封面的迟到回调不附在申诉上，旧选图的报错不覆盖新单',async()=>{
  const c=await phone(),a=Promise.withResolvers(),b=Promise.withResolvers();
  c.media.upload=()=>a.promise;
  c.media.proof=()=>b.promise;
  c.form('edit');
  const old=c.manage.pictures();
  c.form('appeal');
  const stale=c.manage.pictures();
  c.form('appeal',82);
  a.resolve('old-cover');
  b.reject(Error('旧请求失败'));
  await Promise.all([old,stale]);
  assert.equal(c.manage.data.error,'');
  assert.equal(c.manage.data.form.cover,undefined);
  await c.manage.submit();
  assert.equal('cover' in c.writes[0].data,false);
});
test('已选的证明在换号时清空，不能以另一账号提交',async()=>{
  const c=await phone();
  c.form();
  c.media.proof=async()=>['old-proof'];
  await c.manage.pictures();
  await c.login(12);
  await c.manage.submit();
  assert.deepEqual(c.writes,[]);
  assert.equal(c.manage.data.form,null);
  assert.equal(c.manage.data.me,null);
});
test('选证明期间返回原页有效，重选完成前不发旧图，乱序只保留新图',async()=>{
  const c=await phone(),a=Promise.withResolvers(),b=Promise.withResolvers();
  c.form();
  c.media.proof=async()=>['initial'];
  await c.manage.pictures();
  c.media.proof=()=>a.promise;
  const old=c.manage.pictures();
  c.manage.onHide();c.manage.onShow();
  await c.manage.submit();
  assert.equal(c.writes.length,0);
  c.media.proof=()=>b.promise;
  const latest=c.manage.pictures();
  b.resolve(['new']);
  await latest;
  a.resolve(['older']);
  await old;
  await c.manage.submit();
  assert.deepEqual(c.writes.map(x=>x.data.proof),['new']);
});
test('提交裁定二次确认期间切换账号，不能代提交旧决定',async()=>{
  const c=await phone(),d=Promise.withResolvers();
  c.wx.showModal=()=>d.promise;
  c.form('approve');
  c.manage.data.form.info.drawDecision='redraw';
  const submitting=c.manage.submit();
  await c.login(12);
  d.resolve({confirm:true});
  await submitting;
  assert.equal(c.writes.length,0);
});
test('原会话选择封面及多张认证材料，分别提交到对应入口',async()=>{
  const c=await phone();
  c.manage.data.club={org_type:'club'};
  c.form('edit');
  c.media.upload=async()=>'cover';
  await c.manage.pictures();
  await c.manage.submit();
  c.form('certify');
  c.media.proof=async n=>Array.from({length:n},(_,i)=>'doc'+i);
  await c.manage.pictures();
  await c.manage.submit();
  assert.equal(c.writes[0].data.cover,'cover');
  assert.equal(c.writes[0].data.files,undefined);
  assert.equal(c.writes[1].data.cover,undefined);
  assert.deepEqual(c.writes[1].data.files,['doc0','doc1','doc2']);
});
