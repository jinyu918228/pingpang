// Run from kaipai-pingpang. No network, databases, real credentials or devices.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate as tick} from 'node:timers/promises';
import {loadWechatPages} from './wechat-pages.mjs';
const imageUrl='/assets/share.png';
const policy='2.0.4';
const event=(id,elapsed=false)=>({id,title:'模拟赛'+id,city:'模拟城市',club_name:'模拟馆',venue:'一号台',starts_at:'2099-01-01T12:00:00Z',deadline:'2099-01-01T11:00:00Z',fee_yuan:0,enrolled:0,capacity:8,elapsed,scope:'public',format:'singles',division:'公开组',tier:'T1',pairing_count:0,completed_count:0,nonvoid_count:0,active_matches:[]});
function client(agree,version=policy){
 const m=new Map(),routes=[],calls=[],modals=[],scroll=[],errors=[];
 const stack=[];
 const navigate=o=>routes.push(o.url);
 let loggedIn=false; const old=typeof agree==='boolean';
 const wx={getStorageSync:k=>m.get(k),removeStorageSync:k=>m.delete(k),setStorageSync:(k,v)=>m.set(k,v),
  getAccountInfoSync:()=>({miniProgram:{appId:pages.config.appId}}),showActionSheet:async()=>({tapIndex:0}),showModal:async o=>{modals.push(o.title);return {confirm:agree??true,cancel:agree===false};},
  nextTick:queueMicrotask,pageScrollTo:o=>scroll.push(o.selector),showToast:o=>errors.push(o.title),
  navigateTo(o){
    navigate(o);
    stack.at(-1)?.onHide?.();
    stack.push({route:o.url.slice(1)});
  },
  navigateBack(o){
    assert.equal(o.delta,1);
    if (stack.length<2) return o.fail();
    stack.pop();const page=stack.at(-1);
    routes.push('/'+page.route+'?eventId='+page.id);
    page.onShow();
  },
  switchTab:navigate,reLaunch:navigate,
  cloud:{async callContainer({method,path,data,header}){
   const url=path.slice(5);calls.push({url,method,auth:Boolean(header.Authorization),agree:data?.agree});
   const ok=data=>({statusCode:200,data});
   if(url==='privacy/version')return ok({policy:version});
   if(url==='privacy/status')return ok({playerId:19,policy,previousPolicy:'2.0.3',needsConfirmation:true,age:'adult'});
   if(url==='privacy/decision')return ok({ok:true});
   if(url==='auth/wechat'){loggedIn=true;return ok({sessionToken:'f'.repeat(64),playerId:19,needsProfile:false});}
   if(url==='clubs')return ok([]);
   if(url==='me')return ok((old||loggedIn)?{id:19,review_status:'approved',privacyReady:true}:null);
   if(url==='meta')return ok({});
   if(url.startsWith('events?view=current')){const id=Number(new URLSearchParams(url.split('?')[1]).get('focus'));return ok([event(44),...(id&&id!==44?[event(id,id===72)]:[])]);}
   if(url.startsWith('events?view=history'))return ok({items:[]});
   if(url.startsWith('matches?'))return ok([]);
   if(url==='team/81')return ok({event:event(81),duels:[],teams:[],clubs:[],meId:null});
   return {statusCode:400,data:{error:'意外请求 '+url}};
  }}};
 const pages=loadWechatPages(wx,setTimeout,()=>stack);
 const {appId,cloudEnv,cloudService}=pages.config,key=['clubSession',appId,cloudEnv,cloudService].join(':');
 if(old){m.set(key,'a'.repeat(64));m.set(key+':owner',19);}
 async function open(url){
   const [path,qs]=url.split('?');
   const p=path==='/pages/team/index'?pages.openTeam():pages.openEvents();
   p.route=path.slice(1);stack.push(p);
   const set=p.setData;p.setData=(patch,cb)=>{set(patch);if(cb)queueMicrotask(cb);};
   const foreground=pages.app.onShow();p.onLoad(Object.fromEntries(new URLSearchParams(qs)));p.onShow();
   await Promise.allSettled([foreground,p.visibleRefresh]);await tick();return p;
 }
 return {pages,open,calls,routes,modals,scroll,m,errors,wx};
}
const eventPath='/pages/events/index?event=31',teamPath='/pages/team/index?eventId=81';
test('所有赛事分享只含公开标题、比赛链接和统一的本地封面',()=>{
 const {pages}=client();const events=pages.openEvents(),team=pages.openTeam();
 events.data.events=[{...event(31),nickname:'模拟参赛者',phone:'测试污染标记'}];
 events.data.history=[event(72,true)];events.data.roster=[{nickname:'私有名单'}];
 team.onLoad({eventId:'81'});team.data.event=event(81);team.data.teams=[{leader:'私有领队'}];
 for(const id of [31,72])assert.deepEqual({...events.onShareAppMessage({target:{dataset:{id:String(id)}}})},{imageUrl,title:'模拟赛'+id+' · 模拟城市',path:'/pages/events/index?event='+id});
 assert.deepEqual({...events.onShareAppMessage()},{imageUrl,title:'球台网 · 赛事',path:'/pages/events/index'});
 assert.equal(events.onShareAppMessage({target:{dataset:{id:'0'}}}).imageUrl,imageUrl);
 const picture=readFileSync(new URL('../wechat'+imageUrl,import.meta.url));
 assert.deepEqual(picture,readFileSync(new URL('../src/share.png',import.meta.url)));
 assert.equal(picture.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
 assert.equal(picture.readUInt32BE(16)*4,picture.readUInt32BE(20)*5);
 assert.deepEqual({...team.onShareAppMessage()},{imageUrl,title:'模拟赛81',path:teamPath});
});
for(const id of [31,72])test('游客打开赛事 '+id+' 并聚焦，无登录授权及写操作',async()=>{
 const c=client(), p=await c.open('/pages/events/index?event='+id);
 assert.ok(!p.data.loadError,p.data.loadError);
 assert.equal(p.data.me,null);assert.equal(p.focused,id);
 assert.equal((id===72?p.data.history:p.data.visibleEvents)[0].id,id);
 assert.ok(c.scroll.includes('#match-event-'+id));assert.ok(c.calls.every(r=>r.method==='GET'&&!r.auth));
 if(id===31){await p.act({currentTarget:{dataset:{action:'join',id}}});assert.equal(c.routes.at(-1),'/pages/auth/index');assert.equal(c.m.get('draw-focus-event'),31);}
});
test('游客可读团体赛，打开登录页时不保存额外的跳转信息',async()=>{
 const c=client(),p=await c.open(teamPath);
 assert.equal(p.data.error,'');assert.equal(p.data.event.id,81);p.login();
 assert.equal(c.routes.at(-1),'/pages/auth/index');assert.equal(c.m.size,0);
 assert.ok(c.calls.every(r=>r.method==='GET'&&!r.auth));
});
for(const path of [eventPath,teamPath])for(const agree of [true,false])test('旧授权 '+path+' 同意='+agree,async()=>{
 const c=client(agree),p=await c.open(path);
 assert.equal(c.modals.length,1);assert.deepEqual(c.calls.filter(r=>r.method==='POST').map(r=>[r.url,r.agree]),[['privacy/decision',agree]]);
 const decision=c.calls.findIndex(r=>r.url==='privacy/decision');
 assert.ok(c.calls.slice(0,decision).every(r=>r.url.startsWith('privacy/')));
 if(agree){assert.equal(p.data.event?.id||p.focused,path===teamPath?81:31);assert.equal(c.routes.length,0);}
 else{assert.equal(c.pages.api.currentPlayerId(),null);assert.equal(c.routes.at(-1),'/pages/profile/index');assert.ok(c.calls.every(r=>r.url.startsWith('privacy/')));}
});
test('协议版本不匹配，访客也不会读取赛事',async()=>{
 const c=client(undefined,'9.9.9'),p=await c.open(eventPath);
 assert.match(p.data.loadError,/版本不匹配/);assert.ok(c.calls.every(r=>r.url==='privacy/version'));
});
test('新分享优先于旧跳转，后续主动选择其他赛事仍生效',async()=>{
 const c=client();
 const keys=['draw-focus-event','my-events','publish-club-id'];
 keys.forEach(key=>c.m.set(key,44));
 const p=await c.open(eventPath);
 assert.equal(p.focused,31);assert.equal(p.invitedId,31);
 assert.equal(p.data.filter,'all');assert.ok(keys.every(key=>!c.m.has(key)));
 p.onHide();c.m.set('draw-focus-event',44);p.onShow();await p.visibleRefresh;await tick();
 assert.equal(p.focused,44);assert.equal(p.invitedId,44);
});
for(const path of [eventPath,teamPath])test('游客主动登录已登记账号，核对登录后的去向 '+path,async()=>{
 const c=client(),p=await c.open(path);
 if(path===eventPath)await p.act({currentTarget:{dataset:{action:'join',id:31}}});else p.login();
 await c.pages.auth.onLoad();await c.pages.auth.handleWechatLogin();
 assert.equal(c.pages.auth.data.error,'');
 assert.equal(c.routes.at(-1),path===teamPath?teamPath:'/pages/events/index');
 assert.deepEqual(c.calls.filter(x=>x.method==='POST').map(x=>x.url),['auth/wechat']);
 if(path===eventPath)assert.equal(c.m.get('draw-focus-event'),31);
 else {
  assert.equal(c.m.has('draw-focus-event'),false);
  await tick();
  assert.equal(p.data.event.id,81);
  assert.ok(c.calls.some(x=>x.url==='team/81' && x.auth));
 }
});

test('团体赛返回失败时回到赛事首页，不跳转到外部传入的地址',async()=>{
 const c=client(),p=await c.open(teamPath);p.login();
 c.wx.navigateBack=options=>options.fail();
 await c.pages.auth.onLoad({redirect:'untrusted'});await c.pages.auth.handleWechatLogin();
 assert.equal(c.routes.at(-1),'/pages/events/index');
});
test('从普通入口进入赛事页仍可直接看已报名列表',async()=>{
 const c=client();c.m.set('my-events',true);
 const p=await c.open('/pages/events/index');
 assert.equal(p.data.filter,'joined');assert.equal(c.m.has('my-events'),false);
});
