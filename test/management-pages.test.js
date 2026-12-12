import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync, readdirSync} from 'node:fs';
import {posix} from 'node:path';
import {runInNewContext} from 'node:vm';

const root = new URL('../wechat/', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const manifest = JSON.parse(read('app.json'));
const tabPaths = manifest.tabBar.list.map(t => t.pagePath);
const event = (dataset, value) => ({currentTarget:{dataset}, detail:{value}});
const plain = value => JSON.parse(JSON.stringify(value));

function route(url, method, from) {
  const page = url.split('?')[0].replace(/^\//,'');
  assert.ok(manifest.pages.includes(page), from+' 未注册 '+url);
  if (['navigateTo','redirectTo','switchTab'].includes(method)) {
    assert.equal(tabPaths.includes(page), method==='switchTab', from+' '+method+' '+url);
  }
}

// Only replace the platform and network boundary. Execute each actual Page and its helpers.
function app(fixtures = {}) {
  const calls = [], storage = new Map(), navigation = [], copied = [];
  const wx = {
    setStorageSync:(k,v)=>storage.set(k,v), getStorageSync:k=>storage.get(k), removeStorageSync:k=>storage.delete(k),
    showToast(){}, pageScrollTo(){}, setNavigationBarColor(){}, setBackgroundColor(){},
    setClipboardData({data,success}) {copied.push(data);success?.();},
    async showModal(){return {confirm:true};},
  };
  for (const method of ['navigateTo','switchTab']) {
    wx[method] = ({url}) => {route(url,method,'wx');navigation.push(url);};
  }
  const api = async (path,data) => {
    calls.push(plain({path,data}));
    const key = path.split('?')[0];
    if (fixtures[key] instanceof Error) throw fixtures[key];
    if (data) return {};
    assert.ok(Object.hasOwn(fixtures,key),'缺少模拟数据 '+key);
    return structuredClone(fixtures[key]);
  };
  const modules = new Map([['api',api]]);
  function load(path) {
    if (modules.has(path)) return modules.get(path);
    const module = {exports:{}};
    let definition;
    const filename = path+'.js';
    runInNewContext(read(filename), {
      module, wx, clearTimeout, setTimeout, clearInterval(){}, setInterval(){},
      Page(value) {definition=value;},
      require:request=>load(posix.join(posix.dirname(path),request)),
    }, {filename});
    if (!path.startsWith('pages/')) {
      modules.set(path,module.exports);
      return module.exports;
    }
    assert.ok(definition?.data, filename+' 未定义 Page');
    definition.setData = (patch,done) => {
      for (const [name,value] of Object.entries(patch)) {
        const keys=name.replace(/\[(\d+)\]/g,'.$1').split('.');
        const key=keys.pop();
        keys.reduce((obj,k)=>obj[k],definition.data)[key]=value;
      }
      done?.();
    };
    return definition;
  }
  return {load, page:name=>load('pages/'+name+'/index'), calls, navigation, copied, storage, wx};
}

test('手动赛名次预览同时提交冠亚军与成绩版本，确认前不产生变更',async()=>{
  const {page,calls,wx}=app({'awards/41':{version:'v41',title:'申请更正',
    people:[{id:1,nickname:'甲',number:'QT-00000001',placement:'champion'},{id:2,nickname:'乙',number:'QT-00000002',placement:'runner_up'}],
    options:[{code:'champion',label:'冠军',points:40},{code:'runner_up',label:'亚军',points:28}]}});
  const p=page('awards');
  p.id=41;
  await p.load();
  p.pick(event({index:0},'2'));p.pick(event({index:1},'1'));
  p.note(event({},'裁判记录已核对'));
  wx.showModal=async()=>({confirm:false});
  await p.submit();
  assert.equal(calls.length,1);
  wx.showModal=async opts=>({confirm:opts.content.includes('QT-00000002')});
  await p.submit();
  assert.deepEqual(calls[1],{path:'events/41/award-qp',data:{version:'v41',reason:'裁判记录已核对',
    awards:[{player_id:1,placement:'runner_up'},{player_id:2,placement:'champion'}]}});
});

test('小程序导航、图标、页面注册与实际文件一致',()=>{
  const folders = readdirSync(new URL('pages/',root),{withFileTypes:true}).filter(d=>d.isDirectory());
  assert.deepEqual([...manifest.pages].sort(),folders.map(d=>'pages/'+d.name+'/index').sort());
  assert.deepEqual(manifest.tabBar.list.map(t=>t.text),['赛事','排行榜','俱乐部','我的']);
  assert.deepEqual(tabPaths,['events','rankings','clubs','profile'].map(k=>'pages/'+k+'/index'));
  for (const tab of manifest.tabBar.list) {
    for (const icon of [tab.iconPath,tab.selectedIconPath]) assert.ok(readFileSync(new URL(icon,root)).length);
  }
  for (const path of manifest.pages) {
    JSON.parse(read(path+'.json'));
    read(path+'.wxss');
    const links=read(path+'.js').matchAll(/wx\.(switchTab|navigateTo|redirectTo)\s*\(\s*\{\s*url\s*:\s*(['"])(\/pages\/[\w/-]+\/index)(?:\?[^'"]*)?\2/g);
    for (const [,method,,url] of links) route(url,method,path);
  }
});

test('所有页面及共用记分模板的事件均有对应方法，navigator 指向正确页面',()=>{
  const problems=[];
  for (const path of manifest.pages) {
    const page = app().load(path);
    const checked = new Set();
    function inspect(filename) {
      if (checked.has(filename)) return;
      checked.add(filename);
      const source=read(filename).replace(/<!--[\s\S]*?-->/g,'');
      // Restrict matching to attributes. An expression inside quotes may itself contain >.
      for (const [,tag,body] of source.matchAll(/<([a-zA-Z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
        const attrs=Object.fromEntries(Array.from(body.matchAll(/(?:^|\s)([\w:.-]+)\s*=\s*(["'])(.*?)\2/gs),m=>[m[1],m[3]]));
        if (tag==='include' || tag==='import') inspect(posix.join(posix.dirname(filename),attrs.src));
        for (const [name,handler] of Object.entries(attrs)) {
          if (!/^(?:capture-)?(?:mut-bind|bind|catch):?[\w-]+$/.test(name) || !handler.trim()) continue;
          const fn=handler.trim();
          if (!Object.hasOwn(page,fn) || typeof page[fn]!=='function') problems.push(path+' '+filename+' '+name+'='+fn);
        }
        if (tag==='navigator' && attrs.url) {
          const binding=attrs.url.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
          const url=binding ? binding[1].split('.').reduce((obj,k)=>obj?.[k],page.data) : attrs.url;
          if (!url && binding && !page.data[binding[1].split('.')[0]]) continue; // optional promotion
          route(url,attrs['open-type']==='switchTab'?'switchTab':'navigateTo',filename);
        }
      }
    }
    inspect(path+'.wxml');
    if (['profile','events','team'].includes(path.split('/')[1])) assert.ok(checked.has('score.wxml'),path);
  }
  assert.deepEqual(problems,[]);
});

const player={id:7,review_status:'approved',nickname:'旧昵称',real_name:'测试实名',phone:'13800000009',
  number:'QT-00000007',created_at:'2026-12-31T16:00:00.000Z',rating:1510,seasonQp:20};
const profile={me:player,'me/card':{nickname:'弧圈球',played:3,wins:2,winRate:67},matches:[],'club-requests':[]};
const clubData={clubs:[{id:1,name:'甲馆',owner_id:7},{id:2,name:'乙馆',owner_id:11}],
  'club-requests':[{id:5,club_id:1,canReview:true,applicant_id:2},{id:6,club_id:1,mine:true},{id:8,club_id:2,canReview:true}],
  'clubs/1/members':{members:[{id:3,nickname:'小球',number:'QT-00000003'}],canRevoke:true},'clubs/1/penalties':[]};

test('个人卡片使用北京时间，分享仅复制公开信息，大字偏好和我的两个入口跨页生效',async()=>{
  const client=app({...profile,...clubData,me:{...player,memberClubIds:[2]}});
  const p=client.page('profile');
  await p.refresh();
  assert.equal(p.data.loadError,'');
  assert.equal(p.data.me.joinedDate,'2027-01-01');
  assert.equal(p.data.me.masked,'138****0009');
  assert.equal(p.data.me.losses,1);
  assert.equal(p.data.me.rankHint,'再打 2 场正式赛上榜');
  assert.equal(p.data.me.canScore,false);
  p.copyBattleCard();
  assert.match(client.copied[0],/弧圈球.*2胜1负/);
  assert.doesNotMatch(client.copied[0],/旧昵称|测试实名|138|QT-/);
  p.toggleFont();
  p.myClubs();
  const clubs=client.page('clubs');
  clubs.onShow();
  await clubs.refresh();
  assert.equal(clubs.data.largeFont,true);
  assert.deepEqual(plain(clubs.data.visibleClubs.map(c=>c.id)),[2]);
  p.myEvents();
  const events=client.page('events');
  events.refresh=async()=>{};
  events.onShow();
  assert.equal(events.data.filter,'joined');
  assert.equal(events.data.showHistory,true);
  assert.deepEqual(client.navigation,['/pages/clubs/index','/pages/events/index']);
  assert.equal(client.storage.has('my-events')||client.storage.has('my-clubs'),false);
});

test('个人中心访客不加载私有接口，退回资料指向补填，战绩失败不伪造零场数据',async()=>{
  const data={...profile,me:null};
  const client=app(data), p=client.page('profile');
  await p.refresh();
  assert.deepEqual(client.calls,[{path:'me'}]);
  assert.equal(p.data.me,null);
  data.me={...player,review_status:'rejected'};
  await p.refresh();
  p.handleReviewTap();
  assert.deepEqual(client.navigation,['/pages/auth/index']);
  data['me/card']=new Error('不可用');
  await p.refresh();
  assert.match(p.data.loadError,/战绩未加载/);
  assert.equal(p.data.loading,false);
});

test('城市协办权限不会自动获得馆务管理，平台管理员可处理全部俱乐部与登记复核',async()=>{
  for (const isPlatformAdmin of [false,true]) {
    const client=app({...profile,...clubData,me:{...player,isPlatformAdmin,managedClubIds:[1,2],clubAdminIds:[2]},reviews:[{id:20}]});
    const p=client.page('profile'), clubs=client.page('clubs');
    await Promise.all([p.refresh(),clubs.refresh()]);
    const expected=isPlatformAdmin?[1,2]:[2];
    assert.deepEqual(plain(p.data.managedClubs.map(c=>c.id)),expected);
    assert.deepEqual(plain(clubs.data.clubs.filter(c=>c.manage).map(c=>c.id).sort()),expected);
    assert.equal(client.calls.some(c=>c.path==='reviews'),isPlatformAdmin);
    assert.equal(p.data.reviews.length,isPlatformAdmin?1:0);
    assert.deepEqual(plain(p.data.outbox.map(r=>r.id)),[6]);
  }
});

test('本馆负责人、受托管理员、平台管理操作区分，退回申请须填写原因并指定本馆申请',async()=>{
  for (const [id,canRevoke,isPlatformAdmin] of [[7,true,false],[8,false,false],[9,true,true]]) {
    const client=app({...clubData,me:{id,isPlatformAdmin},'clubs/1/members':{...clubData['clubs/1/members'],canRevoke}});
    const p=client.page('manage');
    p.onLoad({club:'1'});
    await p.refresh();
    assert.equal(p.data.error,'');
    const commands=p.data.buttons.map(x=>x.key);
    assert.equal(commands.includes('handover'),id===7);
    assert.equal(commands.includes('nominate'),!canRevoke);
    assert.equal(commands.includes('remove'),canRevoke);
    assert.equal(commands.includes('takeover'),isPlatformAdmin);
    assert.equal(commands.includes('penalize'),isPlatformAdmin);
    assert.deepEqual(plain(p.data.requests.map(r=>r.id)),[5]);
    p.open(event({area:'request',id:5,index:0,action:'reject'}));
    await p.submit();
    assert.match(p.data.error,/请填写/);
    assert.equal(client.calls.some(c=>c.data),false);
    p.input(event({index:0},'  登记资料待补  '));
    await p.submit();
    assert.deepEqual(client.calls.find(c=>c.data),{path:'club-requests/5/reject',data:{club_id:1,reply:'登记资料待补',reason:'登记资料待补'}});
    p.visit(event({}));
    assert.equal(client.storage.get('publish-club-id'),1);
  }
});

test('消息只标记到当前最新一条，回到对应赛事，成绩申诉使用对局编号',async()=>{
  const client=app({me:player,'community/notices':[{id:55,event_id:4,created_at:player.created_at},{id:41,created_at:player.created_at}]});
  const p=client.page('manage');
  p.onLoad({tab:'notices'});
  await p.refresh();
  assert.equal(p.data.notices[0].when,'2027-01-01 00:00');
  assert.deepEqual(client.calls.at(-1),{path:'community/seen',data:{id:55}});
  p.visit(event({id:p.data.notices[0].event_id}));
  assert.equal(client.storage.get('draw-focus-event'),4);
  assert.equal(client.navigation.at(-1),'/pages/events/index');
  const appeal=client.page('manage');
  appeal.onLoad({match:'42'});
  await appeal.refresh();
  assert.equal(appeal.data.form.url,'official/42/appeal');
});

test('授权范围选择映射到指定球台、指定对局，撤销确认与拒绝访问均生效',async()=>{
  const data={'official/12':{title:'跨年赛',mode:'admin',double_check:false,staff:[{id:8,duty:'score',scope:'table',target:4}]}};
  const client=app(data), p=client.page('official');
  p.onLoad({eventId:'12'});
  await p.refresh();
  assert.equal(p.data.staff[0].role,'记分员');
  assert.equal(p.data.staff[0].range,'4 号台');
  for (const [duty,scope,target] of [['0','1','4'],['1','2','35']]) {
    for (const [key,value] of Object.entries({duty,scope,target,number:player.number})) p.input(event({key},value));
    await p.save(event({action:'grant'}));
    assert.equal(p.data.number,'');
    assert.equal(p.data.busy,false);
  }
  assert.deepEqual(client.calls.filter(c=>c.data),[
    {path:'official/12/grant',data:{number:player.number,duty:'score',scope:'table',target:'4'}},
    {path:'official/12/grant',data:{number:player.number,duty:'ref',scope:'match',target:'35'}},
  ]);
  const revoke=event({action:'revoke',id:8});
  client.wx.showModal=async()=>({confirm:false});
  await p.save(revoke);
  assert.equal(client.calls.some(c=>c.path.endsWith('/revoke')),false);
  client.wx.showModal=async()=>({confirm:true});
  await p.save(revoke);
  assert.deepEqual(client.calls.find(c=>c.path.endsWith('/revoke')),{path:'official/12/revoke',data:{staffId:8}});
  data['official/12']=new Error('权限不足');
  await p.refresh();
  assert.equal(p.data.error,'权限不足');
});

test('临时记分人仅看到有操作权的任务，分页、搜索和退回均保留对局及版本',async()=>{
  const game={event_id:2,event_title:'周赛',a:1,b:2,a_name:'甲',b_name:'乙',status:'reported',games:[[11,2],[11,9]],revision:4};
  const matches=Array.from({length:42},(_,i)=>({...game,id:i+1,actions:['return-score']}));
  matches.push({...game,id:43,actions:[]},{...game,id:44,status:'confirmed',actions:['correct']});
  const client=app({...profile,matches}), p=client.page('profile');
  await p.refresh();
  assert.equal(p.data.taskError,'');
  assert.equal(p.data.me.canScore,true);
  assert.equal(p.data.managedClubs.length,0);
  assert.equal(p.data.todoCount,42);
  assert.equal(p.data.scoreRows.length,40);
  p.moreTasks();
  assert.equal(p.data.scoreRows.length,42);
  p.taskSearch(event({},'42'));
  assert.deepEqual(plain(p.data.scoreRows.map(m=>m.id)),[42]);
  const row=p.data.scoreRows[0];
  p.editScore(event({id:row.id,action:row.buttons[0].key}));
  assert.equal(p.data.editor.games,null);
  await p.submitEditor();
  assert.deepEqual(client.calls.find(c=>c.data),{path:'matches/42/return-score',data:{expected:4}});
  p.taskSearch(event({},''));
  p.taskToggle(event({key:'done'}));
  assert.deepEqual(plain(p.data.scoreRows.map(m=>m.id)),[44]);
  assert.equal(p.data.records.length,0);
});

test('记分时先检查比分是否完整，只提交实际录入的局及对应版本',async()=>{
  const game={event_id:2,event_title:'周赛',id:30,a:1,b:2,a_name:'甲',b_name:'乙',status:'scheduled',actions:['report'],revision:0};
  const client=app({...profile,matches:[game]}), p=client.page('profile');
  await p.refresh();
  p.editScore(event({id:30,action:'report'}));
  p.changeScore(event({game:0,side:0},'11'));
  await p.submitEditor();
  assert.match(p.data.error,/第 1 局/);
  assert.equal(client.calls.some(c=>c.data),false);
  p.changeScore(event({game:0,side:1},'9'));
  p.changeScore(event({game:1,side:0},'13'));
  p.changeScore(event({game:1,side:1},'11'));
  await p.submitEditor();
  assert.deepEqual(client.calls.find(c=>c.data),{path:'matches/30/report',data:{games:[[11,9],[13,11]],expected:0}});
});

test('排行榜动态入口按上榜条件、主战俱乐部和个人战绩跳转',async()=>{
  const season={code:'2027-S1',name:'2027 春夏赛季'};
  const data={me:player,rankings:{qr:[],qp:[],season,seasons:[season],totals:{qr:0,qp:0},own:{included:true,played:3,remaining:2}}};
  const client=app(data), p=client.page('rankings');
  await p.initialize();
  assert.equal(p.data.loadError,'');
  assert.equal(p.data.seasonName,season.name);
  p.visitOwn();
  p.setData({scope:'club'});
  await p.load();
  p.visitOwn();
  p.setData({scope:'national'});
  data.rankings.own.qr={rank:3,rating:1560};
  await p.load();
  p.visitOwn();
  assert.deepEqual(client.navigation,['/pages/events/index','/pages/clubs/index','/pages/player/index']);
});

test('北京时间年末与元旦的发赛录入、列表展示和编辑回填往返一致',()=>{
  const {instant,stamp,schedule,shortWhen}=app().load('utils');
  for (const [day,time,iso] of [
    ['2026-12-31','23:59','2026-12-31T15:59:00.000Z'],
    ['2027-01-01','00:00','2026-12-31T16:00:00.000Z'],
    ['2027-01-01','08:00','2027-01-01T00:00:00.000Z'],
  ]) {
    assert.equal(instant({startDay:day,startTime:time},'start'),iso);
    assert.equal(stamp(iso),day+' '+time);
    const fields=schedule('start','比赛',iso);
    assert.deepEqual(plain(fields.map(f=>f.value)),[day,time]);
    assert.equal(instant(Object.fromEntries(fields.map(f=>[f.key,f.value])),'start'),iso);
  }
  assert.match(shortWhen('2026-12-31T16:00:00.000Z'),/^1月1日 .*五.*00:00$/);
});
