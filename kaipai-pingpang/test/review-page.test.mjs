import test from 'node:test';
import assert from 'node:assert/strict';
import {policy} from '../cloudrun/features/public.js';
import {loadWechatPages, source} from './wechat-pages.mjs';

// Exercise the generated page and client. Simulate image events, not image decoding.
async function reviewer(checks=[]) {
  const storage=new Map(), writes=[], dialogs=[];
  const sample=(id,scope,text,image=null)=>({id,scope,sample:JSON.stringify({text,image})});
  const queue=[
    sample(1,'/api/community/avatar','','mock-avatar'),
    sample(2,'/api/community/edit','球馆简介','mock-cover'),
    sample(3,'/api/events','模拟赛事'),
  ];
  const wx={
    getAccountInfoSync:()=>({miniProgram:{appId:config.appId}}),
    getStorageSync:key=>storage.get(key),
    showModal:async opts=>{dialogs.push(opts);return {confirm:true};},
    cloud:{async callContainer({path,data}) {
      if(path==='/api/privacy/version')return {statusCode:200,data:{policy}};
      if(path==='/api/privacy')return {statusCode:200,data:{admin:true,checks,queue}};
      writes.push({path,...data});
      return {statusCode:200,data:{ok:true}};
    }}
  };
  const {privacy:page,config}=loadWechatPages(wx);
  const key=['clubSession',config.appId,config.cloudEnv,config.cloudService].join(':');
  function switchTo(id) {
    storage.set(key,String(id).repeat(64));
    storage.set(key+':owner',id);
  }
  switchTo(1);
  await page.onShow();
  assert.equal(page.data.error,'');
  const item=id=>page.data.state.queue.find(row=>row.id===id);
  const event=dataset=>({currentTarget:{dataset}});
  const image=({id,reviewKey},type='load',width=40)=>
    page.reviewImage({...event({id,reviewKey}),type,detail:{width,height:20}});
  const act=({id,reviewKey},decision='allow')=>page.act(event({action:'review',id,reviewKey,decision}));
  return {page,wx,writes,dialogs,switchTo,item,image,act};
}

test('登记和退回重报共用的表单区分原页重交和留空后改名',()=>{
  const form=source('pages/auth/index.wxml');
  const field=form.slice(form.indexOf('data-key="nickname"'),form.indexOf('data-key="real_name"'));
  assert.match(field,/<view class="sub-text">昵称如需审核，通过后请回本页重新提交相同昵称。也可先留空提交资料，之后若要使用该昵称，请在「我的」点击昵称重新送审。<\/view>/);
  assert.match(source('pages/privacy/index.wxml'),/wx:if="{{state.registrationHint}}"[^>]*>登记页的审核结果只在该页有效。若登记时没填昵称，[^<]*「我的」点击昵称重新送审/);
});

test('隐私中心按提交入口指引重交，登记待审和已通过时都提示留空后的处理办法',async()=>{
  const checks=[
    {id:7,scope:'/api/reapply',decision:'allow'},
    {id:6,scope:'/api/profile',decision:'allow'},
    {id:5,scope:'/api/events',decision:'allow'},
  ];
  const {page,writes}=await reviewer(checks);
  const state=()=>page.data.state;
  const entry=id=>state().checks.find(item=>item.id===id);
  assert.equal(state().registrationHint,true);
  assert.equal(entry(7).label,'参赛登记昵称');
  assert.match(entry(7).status,/登记表仍可编辑.*参赛登记页重新提交相同昵称/);
  assert.equal(entry(6).label,'「我的」修改昵称');
  assert.match(entry(6).status,/在「我的」点击昵称，重新提交相同昵称/);
  assert.equal(entry(5).status,'已通过，请回原页重新提交相同内容');
  checks[0].decision='pending';
  await page.refresh();
  assert.equal(state().registrationHint,true);
  assert.equal(entry(7).status,'待审核');
  checks[0].decision='deny';
  await page.refresh();
  assert.equal(state().registrationHint,false);
  assert.equal(entry(7).status,'未通过，请修改');
  checks.shift();
  await page.refresh();
  assert.equal(state().registrationHint,false);
  assert.equal(writes.length,0);
});

test('审核模板绑定加载结果，每次刷新换图片节点，只有通过按钮受加载状态限制',()=>{
  const template=source('pages/privacy/index.wxml');
  assert.match(template,/wx:for="{{state.queue}}" wx:key="reviewKey"/);
  const [image]=template.match(/<image\b[^>]*>/g);
  assert.match(image,/bindload="reviewImage"/);
  assert.match(image,/binderror="reviewImage"/);
  const buttons=template.match(/<button\b[^>]*data-action="review"[^>]*>/g);
  assert.equal(buttons.length,2);
  for(const element of [image,...buttons]){
    assert.ok(element.includes('data-id="{{item.id}}"'));
    assert.ok(element.includes('data-review-key="{{item.reviewKey}}"'));
  }
  assert.match(buttons.find(x=>x.includes('"allow"')),/disabled="[^"]*item.imageState!=='ready'/);
  assert.match(buttons.find(x=>x.includes('"deny"')),/disabled="{{busy}}"/);
  assert.match(template,/图片加载失败/);
});

test('未加载和损坏图片不能通过，加载其他图片不能解锁，本条仍可拒绝',async()=>{
  const {page,item,image,act,writes,dialogs}=await reviewer();
  const avatar=item(1), cover=item(2);
  image(avatar);
  assert.equal(item(1).imageState,'ready');
  assert.equal(item(2).imageState,'loading');
  await act(cover);
  image(cover,'error');
  image(cover); // A late success cannot undo a failure without a fresh view.
  assert.equal(item(2).imageState,'failed');
  await act(cover);
  assert.match(page.data.error,/图片/);
  assert.equal(dialogs.length,0);
  assert.equal(writes.length,0);
  await act(cover,'deny');
  assert.deepEqual(writes,[{path:'/api/privacy/review',id:2,decision:'deny',confirm:true}]);
});

test('刷新后旧回调及旧按钮失效，只有本次加载成功才可通过，取消后不写入',async()=>{
  const {page,wx,item,image,act,writes,dialogs}=await reviewer();
  const old=item(1);
  image(old,'load',0);
  assert.equal(item(1).imageState,'failed');
  await page.refresh();
  const current=item(1);
  image(old);
  assert.equal(current.imageState,'loading');
  image(current);
  image(old,'error');
  assert.equal(current.imageState,'ready');
  await act(old);
  await act({id:1});
  assert.equal(dialogs.length,0);
  const show=wx.showModal;
  wx.showModal=async()=>({confirm:false});
  await act(current);
  assert.equal(writes.length,0);
  wx.showModal=show;
  await act(current);
  assert.deepEqual(writes,[{path:'/api/privacy/review',id:1,decision:'allow',confirm:true}]);
});

test('图片加载期间仍能拒绝，纯文字不需图片事件',async()=>{
  const {item,act,writes}=await reviewer();
  await act(item(1),'deny');
  await act(item(3));
  assert.deepEqual(writes.map(({id,decision})=>[id,decision]),[[1,'deny'],[3,'allow']]);
});

test('换账号后旧页面不能接收加载事件或继续审批',async()=>{
  const {page,item,image,act,writes,dialogs,switchTo}=await reviewer();
  const avatar=item(1), text=item(3);
  switchTo(2);
  image(avatar);
  assert.equal(avatar.imageState,'loading');
  await act(avatar,'deny');
  await act(text);
  assert.ok(!page.data.state?.queue?.length);
  assert.equal(dialogs.length,0);
  assert.equal(writes.length,0);
});

for(const change of ['图片加载失败','切换账号','离开再返回']){
  test('二次确认期间'+change+'，不提交旧决定',async()=>{
    const {page,wx,item,image,act,writes,switchTo}=await reviewer();
    const avatar=item(1);
    image(avatar);
    let finish;
    wx.showModal=()=>new Promise(resolve=>{finish=resolve;});
    const pending=act(avatar);
    assert.equal(page.data.busy,true);
    if(change==='图片加载失败')image(avatar,'error');
    if(change==='切换账号')switchTo(2);
    if(change==='离开再返回'){
      page.onHide();
      await page.onShow();
      image(item(1));
    }
    finish({confirm:true});
    await pending;
    assert.equal(writes.length,0);
    assert.equal(page.data.busy,false);
  });
}
