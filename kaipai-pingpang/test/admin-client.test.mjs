import test from 'node:test';
import assert from 'node:assert/strict';
import {loadWechatPages,source} from './wechat-pages.mjs';
import {policy} from '../cloudrun/features/public.js';

const tap=(action,extra={})=>({currentTarget:{dataset:{action,...extra}}});
const held={admin:1,role:'platform_admin',platformAdminSuspended:true,isPlatformAdmin:false};
const active={...held,platformAdminSuspended:false,isPlatformAdmin:true};
const venues=[{id:8,name:'本馆',owner_id:9,org_type:'venue'},{id:12,name:'其他馆'}];
async function phone(){
  const storage=new Map(),reads=[],writes=[],wait=new Map();
  const me={id:9,...active,nickname:'本地球员',review_status:'approved',privacyReady:true,
    cardSummary:{},managedClubIds:[],clubAdminIds:[]};
  const wx={
    getAccountInfoSync:()=>({miniProgram:{appId:config.appId}}),
    getStorageSync:key=>storage.get(key),setStorageSync:(key,v)=>storage.set(key,v),removeStorageSync:key=>storage.delete(key),
    pageScrollTo(){},showToast(){},stopPullDownRefresh(){},showModal:async()=>({confirm:true}),
    cloud:{async callContainer({path,method}){
      const ok=data=>({statusCode:200,data});
      if(path==='/api/auth/wechat')return ok({playerId:me.id,sessionToken:'a'.repeat(64)});
      if(method==='POST'){
        writes.push(path);
        if(!me.isPlatformAdmin && ['/api/privacy/review','/api/community/add-admin'].includes(path))
          return {statusCode:403,data:{error:'平台权限已暂停'}};
        return ok({ok:true});
      }
      reads.push(path);
      const rows={
        '/api/privacy/version':{policy},
        '/api/me':{...me},
        '/api/privacy':{admin:me.isPlatformAdmin,checks:[],queue:me.isPlatformAdmin?
          [{id:21,scope:'/api/profile',sample:JSON.stringify({text:'模拟审核'})}]:[]},
        '/api/meta':{eventTiers:[{code:'T1'}],divisions:[{name:'公开组'}]},
        '/api/events?view=current':[],
        '/api/community/inbox':{admins:me.isPlatformAdmin?[{number:'QT-00000002',suspended:true}]:[],grants:[],
          cases:me.isPlatformAdmin?[{id:14,kind:'certify',hasProof:true,canAct:true}]:[]},
        '/api/community/evidence?id=14':{files:['模拟材料']},
        '/api/official/cases':[],
        '/api/reviews':[{id:77,number:'QT-00000077'}],
        '/api/matches?view=profile&page=1':{pending:[],items:[]},
        '/api/club-requests?view=profile&page=1':{pending:[],items:[]},
        '/api/clubs':venues,'/api/clubs?view=management':venues,'/api/clubs?clubId=8':venues,
        '/api/clubs/8/members':{canRevoke:true,members:[]},'/api/clubs/8/penalties':[],
        '/api/club-requests?status=pending&clubId=8':[],
      };
      if(!Object.hasOwn(rows,path))throw Error('未模拟 '+path);
      const gate=wait.get(path);
      if(gate){wait.delete(path);gate.started.resolve();await gate.response.promise;}
      return ok(rows[path]);
    }}
  };
  const {config,api,profile,privacy,openManage,openEvents}=loadWechatPages(wx);
  const manage=openManage(),events=openEvents();
  manage.onLoad({});events.onLoad({});
  async function login(id){
    me.id=id;
    await api('auth/wechat',{policy,agree:true,age:'adult'});
  }
  await login(me.id);
  return {profile,privacy,manage,events,reads,writes,login,me,wait,wx};
}

test('管理授权页说明资格、暂停状态和保留有效管理员的要求',async()=>{
  const {profile,manage}=await phone();
  await profile.refresh();
  assert.equal(profile.data.reviews.length,1);
  profile.openFlagEditor();
  assert.equal(profile.data.editor.path,'reviews/search');
  await manage.refresh();
  assert.equal(manage.data.admins[0].suspended,true);
  manage.open(tap('add-admin'));
  assert.match(manage.data.form.hint,/参赛登记.*18周岁.*同意当前协议/);
  const view=source('pages/manage/index.wxml');
  assert.match(view,/wx:if="{{me\.isPlatformAdmin}}"[\s\S]*保留一名[\s\S]*item\.suspended/);
  assert.match(source('pages/profile/index.wxml'),/me\.platformAdminSuspended.*角色已保留/);
});

test('角色保留但暂停时不能查资料、授权、处罚或发赛，仍可反馈和编辑球员昵称',async()=>{
  const {profile,privacy,manage,events,reads,writes,me}=await phone();
  Object.assign(me,held);
  await Promise.all([profile.refresh(),privacy.refresh(),manage.refresh(),events.refresh()]);
  assert.equal(profile.data.me.platformAdminSuspended,true);
  assert.equal(privacy.data.state.admin,false);
  assert.equal(profile.data.me.canScore,false);
  assert.equal(events.data.me.canPublish,false);
  profile.openFlagEditor();
  profile.openReviewEditor(tap('approve',{id:77}));
  assert.equal(profile.data.editor,null);
  for(const key of ['add-admin','remove-admin','authorize','revoke-city','takeover','penalize','uncertify','undo']){
    manage.open(tap(key));
    assert.equal(manage.data.form,null);
  }
  await events.act(tap('publish'));
  assert.equal(events.data.editor,null);
  assert.ok(!reads.includes('/api/reviews')&&!reads.includes('/api/clubs'));
  manage.open(tap('feedback'));
  profile.openProfileEditor();
  assert.equal(manage.data.form.action,'feedback');
  assert.equal(profile.data.editor.path,'profile');
  assert.deepEqual(writes,[]);
});

test('平台权限暂停后，独立的俱乐部负责人仍能管理本馆、记分和发赛',async()=>{
  const {profile,manage,events,me}=await phone();
  Object.assign(me,held,{managedClubIds:[8],clubAdminIds:[8]});
  manage.onLoad({club:'8'});
  await Promise.all([profile.refresh(),manage.refresh(),events.refresh()]);
  assert.equal(profile.data.me.canScore,true);
  assert.deepEqual(Array.from(profile.data.managedClubs,x=>x.id),[8]);
  assert.ok(manage.data.buttons.some(x=>x.key==='handover'));
  assert.ok(!manage.data.buttons.some(x=>['takeover','penalize','uncertify'].includes(x.key)));
  await events.act(tap('publish'));
  assert.deepEqual(Array.from(events.data.editor.fields.find(f=>f.key==='club_id').options,c=>c.id),[8]);
});

test('同账号失去平台权限，刷新清除旧审核表单、发赛草稿和授权名单',async()=>{
  const {profile,manage,events,me,writes}=await phone();
  await Promise.all([profile.refresh(),manage.refresh(),events.refresh()]);
  profile.openReviewEditor(tap('approve',{id:77}));
  manage.open(tap('authorize'));
  await events.act(tap('publish'));
  assert.ok(profile.data.editor&&manage.data.form&&events.data.editor);
  Object.assign(me,held);
  await Promise.all([profile.refresh(),manage.onShow(),events.refresh()]);
  assert.equal(profile.data.reviews.length,0);
  assert.equal(profile.data.editor,null);
  assert.equal(manage.data.form,null);
  assert.equal(manage.data.admins.length,0);
  assert.equal(events.data.editor,null);
  assert.equal(events.data.me.canPublish,false);
  await Promise.all([profile.submitEditor(),manage.submit(),events.submit()]);
  assert.deepEqual(writes,[]);
});

test('管理员名单延迟返回，换号或同号重登都不能还原旧权限或提交旧审核表单',async()=>{
  for(const id of [9,12]){
    const {profile,manage,events,me,wait,login,writes}=await phone();
    await Promise.all([profile.refresh(),events.refresh()]);
    await events.act(tap('publish'));
    assert.ok(events.data.editor);
    profile.openReviewEditor(tap('approve',{id:77}));
    const gate={started:Promise.withResolvers(),response:Promise.withResolvers()};
    wait.set('/api/community/inbox',gate);
    const old=manage.refresh();
    await gate.started.promise;
    Object.assign(me,held);
    await login(id);
    await Promise.all([profile.submitEditor(),events.submit()]);
    assert.equal(events.data.editor,null);
    await Promise.all([profile.refresh(),manage.refresh()]);
    gate.response.resolve();
    await old;
    assert.equal(profile.data.me.id,id);
    assert.equal(profile.data.editor,null);
    assert.equal(manage.data.me.id,id);
    assert.equal(manage.data.admins.length,0);
    assert.equal(manage.data.error,'');
    assert.deepEqual(writes,[]);
  }
});

test('确认内容审核期间，同号重登或换号均清除旧样本，不发送旧决定',async()=>{
  for(const id of [9,12]){
    const {wx,privacy,login,writes}=await phone();
    await privacy.refresh();
    const gate=Promise.withResolvers();
    wx.showModal=()=>gate.promise;
    const old=privacy.act(tap('review',{...privacy.data.state.queue[0],decision:'allow'}));
    assert.equal(privacy.data.busy,true);
    await login(id);
    gate.resolve({confirm:true});
    await old;
    assert.equal(privacy.data.state,null);
    assert.equal(privacy.data.busy,false);
    assert.deepEqual(writes,[]);
  }
});

test('同一会话刷新保留监护表单，同号重登或换号清空旧编号与确认码',async()=>{
  for(const id of [9,12]){
    const {privacy,login}=await phone();
    await privacy.refresh();
    privacy.setData({number:'QT-00000015',challenge:'模拟确认码'});
    await privacy.refresh();
    assert.equal(privacy.data.number,'QT-00000015');
    assert.equal(privacy.data.challenge,'模拟确认码');
    await login(id);
    await privacy.refresh();
    assert.equal(privacy.data.number,'');
    assert.equal(privacy.data.challenge,'');
  }
});

function fillAdmin(manage){
  manage.open(tap('add-admin'));
  for(const f of manage.data.form.fields)f.value=f.key==='number'?'QT-00000012':'模拟原因';
}

test('下拉刷新先暂停提交，权限仍有效时保留原表单，权限暂停时清空',async()=>{
  const {manage,wait,me,writes}=await phone();
  await manage.refresh();
  fillAdmin(manage);
  const gate={started:Promise.withResolvers(),response:Promise.withResolvers()};
  wait.set('/api/me',gate);
  const checking=manage.onPullDownRefresh();
  await gate.started.promise;
  await manage.submit();
  gate.response.resolve();
  await checking;
  assert.equal(manage.data.form.fields[1].value,'模拟原因');
  Object.assign(me,held);
  await manage.onPullDownRefresh();
  assert.equal(manage.data.form,null);
  assert.equal(manage.data.admins.length,0);
  await manage.submit();
  assert.deepEqual(writes,[]);
});

test('停权后首次审核和授权被拒，立即清除旧入口，重复点击不再发请求',async()=>{
  const {privacy,manage,me,writes}=await phone();
  await Promise.all([privacy.refresh(),manage.refresh()]);
  fillAdmin(manage);
  const review=tap('review',{...privacy.data.state.queue[0],decision:'allow'});
  Object.assign(me,held);
  await Promise.all([privacy.act(review),manage.submit()]);
  assert.equal(privacy.data.state.admin,false);
  assert.equal(privacy.data.state.queue.length,0);
  assert.equal(manage.data.form,null);
  assert.equal(manage.data.admins.length,0);
  await Promise.all([privacy.act(review),manage.submit()]);
  assert.deepEqual(writes.sort(),['/api/community/add-admin','/api/privacy/review']);
});

test('旧工单不能用新会话请求材料，已在途的回包也不能展示',async()=>{
  for(const id of [9,12])for(const pending of [false,true]){
    const {manage,reads,login,wait}=await phone();
    await manage.refresh();
    const path='/api/community/evidence?id=14',open=()=>manage.evidence(tap('',{index:0}));
    const gate={started:Promise.withResolvers(),response:Promise.withResolvers()};
    if(pending)wait.set(path,gate);
    const before=pending?open():null;
    if(pending)await gate.started.promise;
    await login(id);
    gate.response.resolve();
    await before;
    await open();
    assert.equal(reads.filter(p=>p===path).length,Number(pending));
    assert.equal(manage.data.images,null);
    assert.equal(manage.data.items.length,0);
    assert.equal(manage.data.admins.length,0);
  }
});
