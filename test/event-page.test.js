import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {changePolicy} from '../features/event.js';

const original={city:'徐州',venue:'甲馆',fee_yuan:20,starts_at:new Date('2026-03-01T09:00+08:00'),deadline:new Date('2026-02-28T22:00+08:00')};
test('同日提前或推迟两小时保留，超过两小时、跨北京时间零点、更换场地或涨价需确认',()=>{
  const change=(patch,before=original)=>changePolicy(before,{...before,...patch},24,new Date('2026-02-28T18:00+08:00'));
  for(const h of [7,11]) assert.equal(change({starts_at:new Date('2026-03-01T'+String(h).padStart(2,'0')+':00+08:00')}).major,false);
  assert.equal(change({starts_at:new Date('2026-03-01T11:01+08:00')}).major,true);
  assert.equal(change({starts_at:new Date('2026-03-01T00:01+08:00')},{...original,starts_at:new Date('2026-02-28T23:58+08:00')}).major,true);
  assert.equal(change({venue:'乙馆'}).major,true);
  assert.equal(change({city:'宿迁'}).major,true);
  assert.equal(change({fee_yuan:21}).major,true);
  assert.equal(change({fee_yuan:0}).major,false);
  assert.equal(+change({venue:'乙馆'}).until,+original.deadline);
});
test('延期以首发为准，超过30天验资，已截止场次确认时限不晚于开赛',()=>{
  const now=new Date('2026-03-01T01:00+08:00');
  const before={...original,original_start:original.starts_at,starts_at:new Date('2026-03-10T09:00+08:00')};
  const move=date=>changePolicy(before,{...before,starts_at:new Date(date+'T10:00+08:00')},24,now);
  assert.equal(move('2026-03-31').recheck,false);
  assert.equal(move('2026-04-01').recheck,true);
  assert.equal(move('2026-03-05').locked,true);
  assert.equal(+move('2026-03-05').until,+now+86400000);
  assert.equal(+move('2026-03-01').until,+new Date('2026-03-01T10:00+08:00'));
});

const utils={exports:{}};
runInNewContext(await readFile('wechat/utils.js','utf8'),{module:utils});
const source=await readFile('wechat/pages/events/index.js','utf8');
const sample={id:12,tier:'T1',format:'singles',club_id:1,title:'周赛',city:'徐州',club_name:'东方球馆',capacity:16,enrolled:4,venue:'东门',fee_yuan:0,
  starts_at:new Date(Date.now()+86400000).toISOString(),deadline:new Date(Date.now()+43200000).toISOString()};
const manager={id:8,review_status:'approved',managedClubIds:[1,2],role:'city_partner',city:'徐州'};
const tap=(action,id=12)=>({currentTarget:{dataset:{action,id}}});
async function app({events=[sample],me=manager,matches=[],invited,answers={}}={}) {
  const calls=[],dest=[],reads=[];
  async function api(path,data) {
    if(data) {calls.push([path,JSON.parse(JSON.stringify(data))]);return answers.onSubmit ? answers.onSubmit() : {id:111};}
    reads.push(path);
    if (answers[path]) return answers[path]();
    if (path.startsWith('matches?eventId=')) return matches.filter(m=>m.event_id===Number(path.split('=')[1]));
    if (path.startsWith('events?view=')) {
      const params=new URLSearchParams(path.split('?')[1]);
      const current=params.get('view')==='current';
      const allEvents=events.map(ev=>{
        const all=matches.filter(m=>m.event_id===ev.id);
        const active=all.filter(m=>['scheduled','reported','disputed'].includes(m.status));
        const elapsed=Boolean(ev.ended_at||ev.cancelled_at||(!ev.opened_at && !active.length &&
          ev.draw_phase!=='playing' && Date.parse(ev.starts_at)<Date.now()-86400000));
        return {elapsed,pairing_count:all.length,completed_count:all.filter(m=>m.status==='confirmed').length,
          nonvoid_count:all.filter(m=>m.status!=='void').length,active_matches:active,...ev};
      }).filter(ev=>current?(!ev.elapsed || ev.id===Number(params.get('focus'))):ev.elapsed);
      if(current)return allEvents;
      const offset=(Number(params.get('page'))-1)*12;
      const rows=allEvents.filter(ev=>(!params.has('q')||[ev.title,ev.club_name,ev.city,ev.venue].join(' ').includes(params.get('q')))&&
        (params.get('filter')!=='joined'||ev.joined));
      return {items:rows.slice(offset,offset+12),more:rows.length>offset+12};
    }
    return {me,clubs:[{id:1,name:'甲',city:'徐州',address:'东门'},{id:2,name:'乙',city:'宿迁',address:'西门'},{id:3,name:'无权'}],
      meta:{eventTiers:[{code:'T1',minStar:1,label:'周赛'}],divisions:[{name:'公开组'}]}}[path];
  }
  api.currentPlayerId=answers.currentPlayerId;
  let page;
  runInNewContext(source,{Page(def){page=def;},require:k=>k.endsWith('/utils')?utils.exports:k.endsWith('/api')?api:{apply(){}},
    setInterval(){},clearInterval(){},
    wx:{showToast(){},showModal:answers.showModal,pageScrollTo(){},nextTick:f=>f(),navigateTo:o=>dest.push(o.url),getStorageSync(){},
      setStorageSync:(...args)=>dest.push(args),...answers.wx}});
  page.setData=(patch,done)=>{
    for(const [path,v] of Object.entries(patch)){
      const keys=path.replace(/\[(\d+)\]/g,'.$1').split('.');
      const key=keys.pop();
      keys.reduce((obj,k)=>obj[k],page.data)[key]=v;
    }
    done?.();
  };
  const field=k=>page.data.editor.fields.find(f=>f.key===k);
  const pick=(k,value)=>page.pick({currentTarget:{dataset:{index:page.data.editor.fields.indexOf(field(k))}},detail:{value}});
  page.onLoad({event:invited});
  await page.refresh();
  assert.equal(page.data.loadError,'');
  return {page,calls,dest,field,pick,reads};
}
test('直接换号和经游客换号都清除报名声明及发布草稿',async()=>{
  for(const action of ['join','publish'])for(const throughGuest of [false,true]){
    let me=manager;
    const answers={me:()=>me};
    const {page,calls,field}=await app({answers});
    await page.act(tap(action));
    if(action==='join'){
      page.toggleWaiver();
      assert.equal(page.data.waiverAgreed,true);
    }else field('title').value='甲的比赛';
    me=throughGuest?null:{...manager,id:9};
    if(!throughGuest)answers['events?view=current']=()=>{throw Error('比赛列表未加载');};
    await page.refresh();
    assert.equal(page.data.editor,null);
    assert.equal(page.data.waiverAgreed,false);
    delete answers['events?view=current'];
    me={...manager,id:9};
    await page.refresh();
    await page.submit();
    assert.equal(calls.length,0);
    await page.act(tap(action));
    if(action==='join'){
      await page.submit();
      assert.match(page.data.error,/健康安全/);
    }else assert.equal(field('title').value,'');
    assert.equal(calls.length,0);
  }
});

test('报名和发布在账号核验期间暂停，同号网络恢复可继续，提交前失效则清空',async()=>{
  for(const action of ['join','publish']){
    let id=manager.id,reject;
    const answers={currentPlayerId:()=>id};
    const {page,calls,field}=await app({answers});
    await page.act(tap(action));
    if(action==='join')page.toggleWaiver();
    else field('title').value='待发布赛事';
    answers.me=()=>new Promise((_,fail)=>{reject=fail;});
    const pending=page.refresh();
    await page.submit();
    reject(Error('临时断网'));
    await pending;
    await page.submit();
    assert.equal(calls.length,0);
    answers.me=()=>({...manager});
    await page.refresh();
    if(action==='join'){
      assert.equal(page.data.waiverAgreed,true);
      await page.submit();
      assert.deepEqual(calls.pop(),['events/12/join',{waiver_agreed:true}]);
      assert.equal(page.data.waiverAgreed,false);
      await page.act(tap('join'));
      page.toggleWaiver();
    }else assert.equal(field('title').value,'待发布赛事');
    id=null;
    await page.submit();
    assert.equal(calls.length,0);
    assert.equal(page.data.editor,null);
    assert.equal(page.data.waiverAgreed,false);
  }
});

test('旧账号发赛选项、报名返回和签到确认不会覆盖新账号的操作',async()=>{
  for(const action of ['publish','join','check-in']){
    let me=manager,release;
    const delayed=()=>new Promise(resolve=>{release=resolve;});
    const answers={me:()=>me,clubs:delayed,onSubmit:delayed,showModal:({success})=>{release=()=>success({confirm:true});}};
    const {page,calls}=await app({answers});
    let pending=page.act(tap(action));
    if(action==='join'){
      await pending;
      page.toggleWaiver();
      pending=page.submit();
    }
    me={...manager,id:9};
    await page.refresh();
    await page.act(tap('join'));
    assert.equal(page.data.editor.action,'join');
    release([{id:1,name:'甲馆'}]);
    await pending;
    assert.equal(page.data.editor.action,'join');
    assert.equal(page.data.waiverAgreed,false);
    assert.equal(page.data.me.id,9);
    assert.equal(calls.length,action==='join'?1:0);
  }
});

test('选图返回时等身份刷新完成再上传赛事封面，换号则放弃提交',async()=>{
  for(const id of [manager.id,9]){
    let release,compressed;
    const selected=new Promise(resolve=>{compressed=resolve;});
    const answers={wx:{
      showActionSheet({success}){success({tapIndex:0});},
      chooseMedia({success}){
        answers.me=()=>new Promise(resolve=>{release=resolve;});
        page.onShow();
        success({tempFiles:[{tempFilePath:'test'}]});
      },
      compressImage({success}){success({tempFilePath:'small'});},
      getFileSystemManager(){return {readFileSync(){compressed();return '/9j/test';}};},
    }};
    const {page,calls}=await app({answers});
    const pending=page.replacePoster(tap(''));
    await selected;
    assert.equal(calls.length,0);
    answers.me=()=>({...manager,id});
    release(answers.me());
    await pending;
    assert.equal(calls.length,id===manager.id?1:0);
    assert.equal(page.data.busy,false);
  }
});

test('普通赛状态不依赖是否已过开赛时刻，已结束移至往期，主办馆和场地可检索',async()=>{
  const past=new Date(Date.now()-86400000*3).toISOString();
  const {page}=await app({events:[{...sample,starts_at:past,deadline:past,draw_phase:'playing'},
    {...sample,id:13,starts_at:past,deadline:past,ended_at:past},{...sample,id:14,starts_at:past,deadline:past}],
    matches:[{event_id:14,id:3,a:1,b:2,status:'scheduled',actions:[]}]});
  assert.equal(page.data.history.length,0);
  await page.toggleHistory();
  assert.equal(page.data.history.length,1);
  assert.equal(page.data.history[0].id,13);
  assert.equal(page.data.events.length,2);
  for(const q of ['东方','东门','徐州','周赛']) {
    page.searchEvents({detail:{value:q}});
    assert.equal(page.data.visibleEvents.length,2);
  }
  page.searchEvents({detail:{value:'宿迁'}});
  assert.equal(page.data.visibleEvents.length,0);
});
test('发赛只列授权球馆，切馆清费用，团体赛按队传参，直接确认不能强制双人复核',async()=>{
  const {page,calls,field,pick}=await app();
  await page.act(tap('publish'));
  assert.equal(field('club_id').options.length,2);
  field('title').value='周赛';
  field('fee_yuan').value='42';
  pick('club_id',1);
  assert.equal(field('venue').value,'西门');
  assert.equal(field('city').value,'宿迁');
  assert.equal(field('fee_yuan').value,'');
  field('fee_yuan').value='0';
  pick('format',1);pick('mode',2);pick('double_check',1);
  assert.equal(field('team_min').hidden,false);
  assert.equal(field('capacity').label,'队伍上限');
  await page.submit();
  assert.match(page.data.error,/双人复核/);
  assert.equal(calls.length,0);
  pick('mode',1);
  await page.submit();
  assert.equal(calls.length,1);
  const [path,d]=calls.pop();
  assert.equal(path,'events');
  assert.equal(d.team_mode,true);
  assert.equal(d.team_min,3);
  assert.equal(d.team_offer_minutes,120);
  assert.equal(d.team_fill_hours,6);
  assert.equal(d.double_check,true);
  assert.equal(d.mode,'players');
  assert.equal(d.drawMode,undefined);
});
test('发赛单打保存赛制，成功后进入对应配置页',async()=>{
  const {page,calls,field,dest,pick}=await app();
  await page.act(tap('publish'));
  field('title').value='个人赛';
  assert.equal(field('club_id').value,'');
  await page.submit();
  assert.match(page.data.fieldError.message,/请选择主办俱乐部/);
  assert.equal(calls.length,0);
  pick('club_id',0);
  field('fee_yuan').value='0';
  pick('drawMode',2);
  await page.submit();
  const [path,d]=calls.pop();
  assert.equal(path,'events');
  assert.equal(d.drawMode,'knockout');
  assert.ok(d.publish_key.length>=12);
  assert.equal(d.team_min,undefined);
  assert.equal(dest[0],'/pages/draw/index?eventId=111&mode=knockout');
});
test('已报名筛选同步应用于往期与检索结果',async()=>{
  const {page}=await app({events:[
    sample,{...sample,id:13,joined:true,ended_at:'2025-02-01'},{...sample,id:14,ended_at:'2025-02-02'}
  ]});
  page.switchFilter({currentTarget:{dataset:{filter:'joined'}}});
  await page.toggleHistory();
  assert.equal(page.data.visibleEvents.length,0);
  assert.equal(page.data.history.length,1);
  assert.equal(page.data.history[0].id,13);
  page.searchEvents({detail:{value:'其他场馆'}});
  assert.equal(page.data.history.length,0);
});
test('单打邀请和同一时段报名提醒，报名回执显示本场参赛号',async()=>{
  const {page,field,pick}=await app({events:[
    sample,{...sample,id:13,title:'受邀比赛',scope:'invited',scope_allowed:0},
    {...sample,id:14,title:'同期开赛',joined:true}
  ]});
  assert.equal(page.data.events.find(e=>e.id===14).bib,'14-008');
  assert.match(page.data.events.find(e=>e.id===13).eligibilityNote,/受邀/);
  await page.act(tap('join'));
  assert.match(page.data.editor.summary.join(' '),/同期开赛/);
  await page.act(tap('publish'));
  pick('scope',2);
  assert.equal(field('invitees').hidden,false);
  pick('format',1);
  assert.equal(field('invitees').hidden,true);
  pick('format',0);
  assert.equal(field('invitees').hidden,false);
});
test('改期后重确认携带赛事版本，退回记分携带比分版本',async()=>{
  const {page,calls}=await app({events:[{...sample,joined:true,revision:2,changed_at:'2026-01-01',confirm_until:sample.deadline},{...sample,id:20}],
    matches:[{event_id:20,id:99,a:1,b:2,status:'reported',games:[[11,7],[11,8]],actions:['return-score'],revision:8}]});
  assert.equal(page.data.events[0].canWithdraw,true);
  assert.equal(page.data.events[0].action,'reconfirm');
  await page.act(tap('reconfirm'));
  await page.submit();
  assert.deepEqual(calls.pop(),['event/12/confirm',{revision:2}]);
  await page.togglePairings(tap('',20));
  await page.act(tap('return-score',99));
  await page.submit();
  assert.deepEqual(calls.pop(),['matches/99/return-score',{expected:8}]);
});
test('游客从指定赛事去登录保留赛事编号',async()=>{
  const {page,dest}=await app({me:null});
  await page.act(tap('join'));
  assert.deepEqual(dest,[['draw-focus-event',12],'/pages/auth/index']);
});
test('新用户登记留空不公开姓名，选择省市区后同步常住地区',async()=>{
  const sent=[];
  let page;
  const api=async(path,data)=>{sent.push([path,JSON.parse(JSON.stringify(data))]);return {review_status:'approved'};};
  runInNewContext(await readFile('wechat/pages/auth/index.js','utf8'),{Page:def=>page=def,require:key=>key.endsWith('/api')?api:{},wx:{showToast(){},switchTab(){}}});
  page.setData=patch=>Object.assign(page.data,patch);
  page.setData({me:{},real_name:'测试姓名',phone:'13900000001'});
  const region=['江苏省','宿迁市','宿城区'];
  page.pickRegion({detail:{value:region}});
  await page.submitProfile();
  assert.equal(sent[0][1].nickname,undefined);
  assert.equal(sent[0][1].city,'宿迁市');
  assert.deepEqual(sent[1],['community/region',{region}]);
});

test('候补保留名额不可抢占，轮到本人后确认报名仍须健康声明',async()=>{
  const event={...sample,enrolled:15,held:1,offer_minutes:30,offer_until:null};
  const {page,calls}=await app({events:[event]});
  assert.equal(page.data.events[0].action,'waitlist');
  await page.act(tap('waitlist'));
  await page.submit();
  assert.deepEqual(calls.pop(),['events/12/waitlist',{}]);
  event.on_waitlist=1;
  event.offer_until=sample.deadline;
  await page.refresh();
  assert.equal(page.data.events[0].action,'accept-seat');
  await page.act(tap('accept-seat'));
  await page.submit();
  assert.equal(calls.length,0);
  page.toggleWaiver();
  await page.submit();
  assert.deepEqual(calls.pop(),['events/12/accept-seat',{waiver_agreed:true}]);
});

const game={id:101,event_id:12,a:8,b:5,a_name:'我',b_name:'球友',table_no:2,status:'scheduled',actions:['report'],revision:3};
test('首页只取近期摘要，待办和本人对手正确，15 秒刷新仅查询当前列表和展开场次',async()=>{
  const {page,reads}=await app({events:[{...sample,joined:true,draw_phase:'playing',can_organize:false},
    {...sample,id:13,club_id:99,can_organize:true}],matches:[game,{...game,id:102,event_id:13,actions:[]}]});
  assert.deepEqual(reads,['me','events?view=current','meta']);
  assert.match(page.data.featured.info,/2 号台.*球友 12-005/);
  assert.equal(page.data.managerCount,1);
  assert.equal(page.data.managedEventId,12);
  assert.equal(page.data.events.find(e=>e.id===12).canManage,false);
  assert.equal(page.data.events.find(e=>e.id===13).canManage,true);
  reads.length=0;
  await page.pollCurrent();
  assert.deepEqual(reads,['events?view=current']);
  reads.length=0;
  await page.focusGame(tap(''));
  assert.equal(page.data.matchRows[0].id,101);
  await page.pollCurrent();
  assert.deepEqual(reads,['matches?eventId=12','events?view=current&focus=12','matches?eventId=12']);
  reads.length=0;
  await page.act(tap('report',101));
  assert.equal(page.data.editor.expected,3);
  await page.pollCurrent();
  assert.equal(reads.length,0);
  page.cancel();
  await page.togglePairings(tap(''));
  await page.pollCurrent();
  assert.deepEqual(reads,['events?view=current']);
  await page.act(tap('publish'));
  assert.deepEqual(reads.slice(-2),['meta','clubs']);
});

test('往期仅主动查看时取摘要，分页、检索覆盖末条，自动刷新不重复读取往期对阵',async()=>{
  const past=Array.from({length:25},(_,i)=>({...sample,id:i+20,title:'往期'+i,ended_at:'2026-01-01',joined:i===24}));
  const matches=Array.from({length:65},(_,i)=>({...game,id:100+i,event_id:44,status:'confirmed',games:[[11,8],[11,7]],actions:[]}));
  const {page,reads}=await app({events:[{...sample,draw_phase:'playing'},...past],matches});
  assert.equal(page.data.history.length,0);
  await page.toggleHistory();
  assert.ok(reads.includes('events?view=history&page=1'));
  assert.ok(!reads.some(path=>path.startsWith('matches')));
  assert.equal(page.data.history.length,12);
  await page.moreHistory();
  await page.moreHistory();
  assert.deepEqual(reads.slice(-2),['events?view=history&page=2','events?view=history&page=3']);
  assert.equal(page.data.history.length,25);
  assert.equal(page.data.historyMore,false);
  await page.searchEvents({detail:{value:'往期24'}});
  assert.equal(page.data.history[0].id,44);
  await page.togglePairings(tap('',44));
  assert.equal(page.data.history[0].totals[0].wins,65);
  assert.equal(page.data.matchRows.length,30);
  page.morePairings();
  page.morePairings();
  assert.equal(page.data.matchRows.at(-1).id,164);
  assert.equal(page.data.matchMore,false);
  reads.length=0;
  await page.pollCurrent();
  assert.deepEqual(reads,['events?view=current']);
  assert.equal(page.data.matchRows.length,65);
  await page.toggleHistory();
  assert.equal(page.data.expandedEvent,null);
  assert.equal(page.data.history.length,0);
  assert.equal(page.data.matchRows.length,0);
});

test('分享直达已结束比赛，仅请求分享场次的详情，仍可查看全部历史',async()=>{
  const past={...sample,ended_at:'2026-01-01'};
  const {page,reads}=await app({events:[past,{...past,id:13}],invited:'12',
    matches:[{...game,status:'confirmed',games:[[11,7],[11,8]],actions:[]}]});
  assert.deepEqual(reads,['me','events?view=current&focus=12','meta','matches?eventId=12']);
  assert.equal(page.data.history.length,1);
  assert.equal(page.data.historyLoaded,false);
  assert.equal(page.data.history[0].totals[1].losses,1);
  assert.equal(page.onShareAppMessage({target:{dataset:{id:12}}}).path,'/pages/events/index?event=12');
  await page.refresh();
  assert.equal(page.data.history.length,2);
  assert.equal(page.data.historyLoaded,true);
});

test('跨场切换时过期响应无法覆盖新对阵，单场失败后可原地重试',async()=>{
  let release;
  const answers={'matches?eventId=12':()=>new Promise(resolve=>{release=resolve;})};
  const {page}=await app({events:[sample,{...sample,id:13}],matches:[game,{...game,id:102,event_id:13}],answers});
  const pending=page.togglePairings(tap(''));
  await page.togglePairings(tap('',13));
  release([game]);
  await pending;
  assert.equal(page.data.matchRows[0].id,102);
  answers['matches?eventId=13']=()=>{throw new Error('单场信息未返回');};
  await page.loadPairings();
  assert.equal(page.data.matchRows.length,0);
  assert.match(page.data.matchError,/未返回/);
  assert.equal(page.data.visibleEvents.length,2);
  delete answers['matches?eventId=13'];
  await page.loadPairings();
  assert.equal(page.data.matchRows[0].id,102);
  assert.equal(page.data.matchError,'');
});

test('摘要缺失不能当成零场；往期查询失败仍可操作近期场次',async()=>{
  const answers={'events?view=history&page=1':()=>{throw new Error('往期暂时不可用');}};
  const {page}=await app({events:[{...sample,ready_count:0}],matches:[game],answers});
  await page.toggleHistory();
  assert.match(page.data.historyError,/不可用/);
  assert.equal(page.data.events[0].pairingCount,1);
  assert.equal(page.data.events[0].canOpen,false);
  answers['events?view=current']=()=>[sample];
  await page.refresh();
  assert.match(page.data.loadError,/未核清/);
  assert.equal(page.data.events[0].canOpen,false);
});

test('同名手动排赛显示分值与场次，反向重复要明确确认最近有效场次',async()=>{
  let confirm=false;
  const answers={'events/12/roster':()=>[8,5].map(id=>({id,nickname:'球友',rating:1200,paired_count:2})),
    showModal:({success,content})=>{assert.match(content,/已排 2 场.*#42/);success({confirm});},
    'matches?eventId=12':()=>[42,34,48].map(id=>({id,a:5,b:8,status:id===48?'void':'confirmed'}))};
  const {page,calls,field,pick}=await app({events:[{...sample,deadline:'2026-01-01'}],answers});
  await page.act(tap('pair'));
  assert.match(field('a').options[0].nickname,/QT-00000008.*1200 分.*已排 2 场/);
  pick('a',0);
  pick('b',1);
  await page.submit();
  assert.equal(calls.length,0);
  confirm=true;
  await page.submit();
  assert.deepEqual(calls[0],['events/12/pair',{a:8,b:5,allow_rematch:true,rematch_after:42}]);
});

test('手动排赛先核对该场现有对阵，出错不能重复排赛',async()=>{
  const answers={'events/12/roster':()=>[{id:8,nickname:'甲'},{id:5,nickname:'乙'}],
    'matches?eventId=12':()=>{throw new Error('对阵加载失败');}};
  const {page,reads,calls,field}=await app({events:[{...sample,deadline:'2026-01-01'}],matches:[game],answers});
  await page.act(tap('pair'));
  field('a').value=8;
  field('b').value=5;
  await page.submit();
  assert.equal(calls.length,0);
  assert.equal(reads.at(-1),'matches?eventId=12');
  assert.match(page.data.error,/加载失败/);
});

test('旧版手动团体与手动单打从同一赛事卡结赛，结赛后才出现颁分入口',async()=>{
  for (const format of ['team','singles']) {
    const e={...sample,format,starts_at:'2026-01-02',deadline:'2026-01-01',revision:3};
    const {page,calls}=await app({events:[e],matches:[{...game,status:'confirmed',games:[[11,7],[11,7]],actions:[]}]});
    await page.toggleHistory();
    assert.equal(page.data.history[0].hasExtra,true);
    await page.act(tap('finish'));
    e.ended_at='2026-01-02';
    await page.submit();
    assert.deepEqual(calls.pop(),['event/12/finish',{revision:3}]);
    assert.equal(page.data.history[0].ended_at,e.ended_at);
  }
  const wxml=await readFile('wechat/pages/events/index.wxml','utf8');
  assert.match(wxml,/item\.ended_at && item\.tier !== 'T0'.*\/pages\/awards\/index\?eventId=.*复核赛季分.*颁发赛季分/);
  assert.doesNotMatch(wxml,/data-action="awardQp"/);
});

test('发赛必须主动选馆，来自指定馆时保留选择；星级和认证不符即时提示',async()=>{
  const {page,calls,field,pick}=await app({answers:{
    clubs:()=>[{id:1,name:'甲',starLevel:1,city:'甲市',address:'甲馆'},{id:2,name:'乙',starLevel:3,city:'乙市',address:'乙馆'}],
    meta:()=>({eventTiers:[{code:'T1',minStar:1},{code:'T3',minStar:3}],divisions:[{name:'公开组'}]})
  }});
  await page.act({currentTarget:{dataset:{action:'publish',clubId:2}}});
  assert.equal(field('club_id').value,2);
  assert.equal(field('venue').value,'乙馆');
  pick('tier',1);
  assert.match(page.data.editor.warning,/认证/);
  pick('club_id',0);
  assert.match(page.data.editor.warning,/1 星/);
  field('title').value='试赛';field('fee_yuan').value='0';
  await page.submit();
  assert.match(page.data.error,/星/);
  assert.equal(calls.length,0);
  pick('tier',0);
  assert.equal(page.data.editor.warning,'');
});
test('提前截止与开赛分两次办理，移出缺席者时核对参赛号、原因和赛事版本',async()=>{
  const {page,calls,field}=await app({events:[{...sample,revision:7}]});
  await page.act(tap('close'));
  field('reason').value='名额已满';
  await page.submit();
  assert.deepEqual(calls.pop(),['event/12/close',{reason:'名额已满',revision:7}]);
  page.data.roster=[{id:3,nickname:'甲',bib:'12-003'}];
  await page.act({currentTarget:{dataset:{id:12,action:'absent',player:3}}});
  assert.match(page.data.editor.summary[0],/12-003/);
  field('reason').value='已核实';
  await page.submit();
  assert.deepEqual(calls.pop(),['event/12/absent',{player_id:3,reason:'已核实',revision:7}]);
  await page.act(tap('start-now'));
  field('reason').value='全员同意';
  await page.submit();
  assert.deepEqual(calls.pop(),['event/12/start-now',{reason:'全员同意',revision:7}]);
});

test('固定赛程在开赛前锁定后，保留提前开赛入口，不允许变更名单',async()=>{
  const {page}=await app({events:[{...sample,draw_phase:'playing',joined:true,changed_at:new Date().toISOString(),
    starts_at:new Date(Date.now()+1800000).toISOString(),deadline:new Date(Date.now()-60000).toISOString()}]});
  const [event]=page.data.events;
  assert.equal(event.closed,true);
  assert.equal(event.started,false);
  assert.equal(event.canManage,true);
  assert.equal(event.canChange,false);
  assert.equal(event.canWithdraw,false);
  const wxml=await readFile('wechat/pages/events/index.wxml','utf8');
  assert.match(wxml,/item\.closed && !item\.started.*data-action="start-now"/);
  const draw=await readFile('wechat/pages/draw/index.wxml','utf8');
  assert.match(draw,/page\.early\?'已锁定 · 待开赛':'进行中'/);
  assert.match(draw,/page\.early\?'返回赛事页':'去赛事页记分或核对'/);
});
