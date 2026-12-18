// Invoked only against a disposable copy. Every wx call is served in memory.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runInNewContext} from 'node:vm';
import {loadWechatPages,source} from '../wechat-pages.mjs';
import * as main from '../../cloudrun/guard.js';

const root = process.argv[2];
const test = JSON.parse(readFileSync(join(root,'cloudrun/target.json')));
const prod = JSON.parse(readFileSync('target.json'));
const shanghai=['--shanghai','--shanghai-trial'].includes(process.argv[3]);
const clientVersion=process.argv[3]==='--shanghai-trial'?'trial':'develop';
assert.equal(test.cloudEnv,shanghai?'qtwtest-d0g01s0jma94e8225':'qtwtest.invalid');
const address=shanghai?'10.20.30.40:3306':'mysql.qtwtest.invalid:3306';
if(shanghai){
  const client=name=>JSON.parse(readFileSync(join(root,'wechat',name)));
  for(const page of client('app.json').pages)
    assert.match(client(page+'.json').navigationBarTitleText,/^【联测】/);
}
assert.equal(test.appId,prod.appId);
let outbound=0;
globalThis.fetch=()=>{outbound++;throw Error('禁止外呼');};
const fixture = name=>import(pathToFileURL(join(root,'cloudrun',name+'.js')));
const other=await fixture('guard');
const {privacy,policy}=await fixture('features/privacy');
const {inspectText}=await fixture('features/moderation');
const {stableToken}=await fixture('features/wechat-api');
const env=t=>({
  CBR_ENV_ID:t.cloudEnv,WECHAT_APPID:t.appId,NODE_ENV:'production',COOKIE_SECURE:'true',
  WECHAT_TRUST_CLOUD_IDENTITY:'true',DEV_WECHAT_LOGIN:'false',
  MYSQL_USERNAME:t.dbUser,MYSQL_DATABASE:t.database,MYSQL_PASSWORD:'dummy',
  MYSQL_ADDRESS:t===test?address:'example.invalid:3306',QT_TEST_DB_ADDRESS:address
});
for(const [copy,yes,no] of [[main,prod,test],[other,test,prod]]){
  const good=env(yes);
  for(const guard of [copy.checkServer,copy.checkDatabase]){
    guard(good);
    for(const CBR_ENV_ID of [no.cloudEnv,'','unknown.invalid'])
      assert.throws(()=>guard({...good,CBR_ENV_ID}),/云环境/);
    const local={...good};
    delete local.CBR_ENV_ID;
    if(yes===prod)guard(local);
    else {
      if(shanghai){
        assert.throws(()=>guard({...good,QT_TEST_DB_ADDRESS:undefined}));
        assert.throws(()=>guard({...good,MYSQL_ADDRESS:'10.20.30.41:3306'}));
        for(const bad of ['127.0.0.1:3306','8.8.8.8:3306','172.32.0.1:3306','10.1.2.256:3306',
          '10.1.2.3:0','10.1.2.3:65536','10.1.2.3:3306:1','10.1.2.3','',undefined])
          assert.throws(()=>guard({...good,QT_TEST_DB_ADDRESS:bad,MYSQL_ADDRESS:bad}));
      }
      assert.throws(()=>guard(local),/云环境/);
      assert.throws(()=>guard({...good,WECHAT_SECRET:'fixture-only'}));
      assert.throws(()=>guard({...good,MYSQL_ADDRESS:env(no).MYSQL_ADDRESS}));
    }
  }
  for(const patch of [{MYSQL_USERNAME:no.dbUser},{MYSQL_DATABASE:no.database},
    {MYSQL_USERNAME:no.dbUser,MYSQL_DATABASE:no.database},{DATABASE_URL:'mysql://fixture.invalid'}])
    assert.throws(()=>copy.checkDatabase({...good,...patch}));
  for(const patch of [{WECHAT_APPID:'other'},{WECHAT_TRUST_CLOUD_IDENTITY:'false'},{DEV_WECHAT_LOGIN:'true'}])
    assert.throws(()=>copy.checkServer({...good,...patch}));
}
const loginHeaders={'x-wx-appid':test.appId,'x-wx-openid':'fixture-identity','x-qt-rehearsal':test.cloudEnv};
const fail=(status,message)=>{throw Error(status+' '+message);};
const gateway=patch=>other.checkGateway({...loginHeaders,...patch},'/api/auth/wechat',null,fail);
gateway({});
assert.throws(()=>gateway({'x-qt-rehearsal':undefined}),/403.*演练/);
assert.throws(()=>gateway({'x-qt-rehearsal':prod.cloudEnv}),/403.*演练/);
assert.throws(()=>gateway({'x-wx-openid':'  '}),/401/);
assert.throws(()=>gateway({'x-wx-appid':'other'}),/403/);
assert.throws(()=>gateway({'x-wx-from-appid':'other'}),/403/);
assert.equal(await inspectText('合成昵称','fixture-identity',1,env(test)),'review');
assert.equal(await stableToken(test.appId,env(test).WECHAT_SECRET),null);
console.log('两端拒绝错环境、混搭库名和账号。演练副本拒绝缺失环境、其他地址、密钥、无演练标记、错误来源或缺失登录身份。无密钥文字转人工。');

const store = new Map();
const files = new Map();
const requests = [];
function phone(target,letter,{version=clientVersion,appId=target.appId,mixed,wrongServer=false}={}){
  const rehearsing=target===test;
  const read=name=>rehearsing?readFileSync(join(root,'wechat',name),'utf8'):source(name);
  const actions={init:[],prompts:0,hidden:0,previews:[],relaunches:[]};
  const wx = {
    getAccountInfoSync:()=>({miniProgram:{appId,envVersion:version}}),
    setStorageSync:(k,v)=>store.set(k,v),getStorageSync:k=>store.get(k),
    removeStorageSync:k=>store.delete(k),switchTab:()=>{},
    reLaunch:({url})=>actions.relaunches.push(url),showToast(){},
    showActionSheet:async()=>{actions.prompts++;return {tapIndex:0};},
    showModal:async()=>{actions.prompts++;return {confirm:true};},
    env:{USER_DATA_PATH:'wxfile://usr'},
    getFileSystemManager:()=>({writeFile({filePath,data,encoding,success}){
      assert.equal(encoding,'base64');files.set(filePath,data);success();
    }}),
    previewImage:({urls})=>actions.previews.push(...urls),hideShareMenu:()=>actions.hidden++,
    cloud:{init:({env})=>actions.init.push(env),callContainer:async opts=>{
      requests.push({target,letter,opts});
      const server=rehearsing&&!wrongServer?other:main;
      server.checkGateway({...loginHeaders,'x-qt-rehearsal':opts.header['X-QT-Rehearsal']},
        opts.path,opts.header.Authorization,fail);
      if(opts.path==='/api/privacy/version'){
        const data=rehearsing&&!wrongServer?await privacy({method:opts.method,path:opts.path}):{policy};
        return {statusCode:200,data};
      }
      const data = {
        '/api/auth/wechat':{playerId:9,sessionToken:letter.repeat(64)},
        '/api/me':{id:9},'/api/logout':{ok:true},
        '/api/privacy/withdraw':{ok:true},'/api/privacy/close':{ok:true},
      }[opts.path];
      return {statusCode:data?200:404,data};
    }},
  };
  const client=loadWechatPages(wx,setTimeout,()=>[],name=>name==='target.js'&&mixed?
    'module.exports='+JSON.stringify({...target,...mixed})+';':read(name));
  client.app.onLaunch();
  const rankings = {};
  runInNewContext(read('pages/rankings/index.js'),{
    wx,Page:p=>Object.assign(rankings,p),require:key=>key==='../../api'?client.api:{},
  });
  rankings.setData=patch=>Object.assign(rankings.data,patch);
  rankings.load=()=>{};
  const theme={exports:{}};
  runInNewContext(read('theme.js'),{wx,module:theme});
  return {...client,actions,rankings,read,theme:theme.exports};
}

for(const options of [{version:'release'},{version:clientVersion==='trial'?'develop':'trial'},
  {version:null},{version:'unknown'},{appId:'other'},
  {mixed:{cloudEnv:prod.cloudEnv}},{mixed:{cloudService:prod.cloudService}}]){
  const blocked=phone(test,'b',options);
  await assert.rejects(blocked.api.wechatLogin(),/演练|账号不匹配/);
  assert.deepEqual(blocked.actions.init,[]);
  assert.equal(blocked.actions.prompts,0);
}
assert.equal(requests.length,0);
assert.equal(store.size,0);

// Same AppID, matching player IDs, and the same local storage.
const a=phone(prod,'a',{version:'release'}), b=phone(test,'b');
for(const client of [a,b])assert.deepEqual(client.actions.init,[client.config.cloudEnv]);
const events=a.openEvents(), team=a.openTeam();
events.data.events=[{id:51,title:'合成赛事'}];
team.onLoad({eventId:'51'});
const eventLink=events.onShareAppMessage({target:{dataset:{id:'51'}}}).path;
const teamLink=team.onShareAppMessage().path;
assert.equal(eventLink,'/pages/events/index?event=51');
assert.equal(teamLink,'/pages/team/index?eventId=51');
const query=link=>Object.fromEntries(new URLSearchParams(link.split('?')[1]));
const trialEvents=b.openEvents(),trialTeam=b.openTeam();
trialEvents.onLoad(query(eventLink));
trialTeam.onLoad(query(teamLink));
trialTeam.onShow();
await trialTeam.refresh();
assert.equal(requests.length,0);
assert.equal(trialEvents.invitedId,undefined);
assert.equal(trialTeam.path,undefined);
assert.equal(b.actions.hidden,2);
assert.equal(trialEvents.onShareAppMessage,undefined);
assert.equal(trialTeam.onShareAppMessage,undefined);
const template=b.read('pages/events/index.wxml');
assert.doesNotMatch(template,/open-type=["']share/);
assert.doesNotMatch(b.read('pages/profile/index.wxml'),/copyBattleCard/);
const internal=template.match(/url="(\/pages\/team\/index\?[^"]+)"/)[1].replace('{{item.id}}','51');
const localTeam=b.openTeam();
localTeam.onLoad(query(internal));
assert.equal(localTeam.path,'team/51');
const otherTeam=a.openTeam();
otherTeam.onLoad(query(internal));
assert.notEqual(otherTeam.id,51);
console.log('正式个人赛、团体赛分享路径保留。演练副本隐藏分享与战绩复制入口，忽略同编号正式邀请，内部团体跳转仍有效。');

function preview(page,body){
  page.previewPoster({currentTarget:{dataset:{src:'data:image/jpeg;base64,'+body}}});
}
preview(events,'YQ==');
preview(trialEvents,'Yg==');
assert.deepEqual(a.actions.previews,['wxfile://usr/event-cover.jpg']);
assert.deepEqual(b.actions.previews,['wxfile://usr/qtwtest-event-cover.jpg']);
assert.equal(files.get(a.actions.previews[0]),'YQ==');
assert.equal(files.get(b.actions.previews[0]),'Yg==');

function mark(client,id){
  client.profile.myEvents();
  client.profile.myClubs();
  const draw=client.openDraw(),manage=client.openManage();
  draw.data.page={event:{id}};
  draw.score();
  manage.pageOwner=client.api.accountGuard(9);
  manage.clubId=id+1;
  manage.visit({currentTarget:{dataset:{}}});
}
const key=(t)=>'clubSession:'+t.appId+':'+t.cloudEnv+':'+t.cloudService;
const snapshot=t=>new Map([...store].filter(([k])=>
  (k.startsWith('qtwtest:')||k.startsWith(key(test)))===(t===test)));
await a.api.wechatLogin();
assert.equal(b.api.currentPlayerId(),null);
await a.rankings.initialize();
a.rankings.saveScope('city',['甲省','甲市','甲区'],true);
mark(a,41);
a.theme.toggleFont(a.profile);
const before=new Map(store);
await b.api.wechatLogin();
await b.rankings.initialize();
assert.equal(b.rankings.data.scope,'national');
b.rankings.saveScope('city',['乙省','乙市','乙区'],true);
mark(b,51);
b.theme.applyFont(b.profile);
assert.equal(b.profile.data.largeFont,false);
b.theme.toggleFont(b.profile);
b.theme.toggleFont(b.profile);
assert.equal(store.get('qtwtest:pingpang-font'),'standard');
for(const [k,v] of Object.entries({'my-events':true,'my-clubs':true,'draw-focus-event':51,'publish-club-id':52}))
  assert.equal(store.get('qtwtest:'+k),v);
assert.deepEqual(snapshot(prod),before);
const mixed=phone(test,'b',{wrongServer:true});
const count=requests.length;
await assert.rejects(mixed.api('me'),/演练服务不匹配/);
assert.deepEqual(requests.slice(count).map(r=>r.opts.path),['/api/privacy/version']);
assert.equal(mixed.actions.prompts,0);
console.log('演练包仅允许 '+clientVersion+'，拒绝正式版、其他版本、错误 AppID 和环境或服务混搭。缺失联测标记时不发送身份。');
await b.profile.logout();
assert.equal(b.api.currentPlayerId(),null);
assert.equal(a.api.currentPlayerId(),9);
assert.deepEqual(snapshot(test),new Map([['qtwtest:pingpang-font','standard']]));
assert.deepEqual(snapshot(prod),before);
await a.rankings.initialize();
assert.equal(a.rankings.data.region[1],'甲市');
await b.api.wechatLogin({rightsOnly:true});
mark(b,53);
assert.equal(store.get(key(test)+':rights'),true);
const testBefore=snapshot(test);
await a.api('privacy/withdraw',{});
assert.deepEqual(snapshot(test),testBefore);
assert.equal(b.api.currentPlayerId(),9);
assert.deepEqual(snapshot(prod),new Map([['pingpang-font','large']]));
await b.api('privacy/close',{});
assert.deepEqual(snapshot(test),new Map([['qtwtest:pingpang-font','standard']]));
assert.deepEqual(snapshot(prod),new Map([['pingpang-font','large']]));
assert.deepEqual(b.actions.relaunches,['/pages/profile/index','/pages/profile/index']);
assert.deepEqual(a.actions.relaunches,['/pages/profile/index']);
assert.ok(requests.length>0);
for(const {target,letter,opts} of requests){
  assert.equal(opts.config.env,target.cloudEnv);
  assert.equal(opts.header['X-WX-SERVICE'],target.cloudService);
  assert.equal(opts.header['X-QT-Rehearsal'],target===test?test.cloudEnv:undefined);
  const authenticated=['/api/me','/api/logout','/api/privacy/close','/api/privacy/withdraw'].includes(opts.path);
  assert.equal(opts.header.Authorization,authenticated?'Bearer '+letter.repeat(64):undefined);
}
assert.equal(outbound,0);
console.log('同一 AppID、相同球员序号和共享手机下，地区、字号、四种跳转、海报文件及登录互不覆盖。退出、撤回和注销只清本端账号缓存。');
console.log('已核对 '+requests.length+' 次模拟请求的环境、服务及会话，实际网络请求 0 次。');
