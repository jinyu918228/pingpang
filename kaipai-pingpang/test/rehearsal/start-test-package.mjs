// Rehearse the exact reviewed ZIPs with a fresh local MySQL, never a cloud database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {appId,host,isolatedDatabase,ready,stop} from '../isolated-fixture.mjs';
import {loadWechatPages} from '../wechat-pages.mjs';
import {playInvitational} from './pair-match.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const recovery=process.env.QT_RECOVERY_CANDIDATE==='1';
const packageLabel=recovery?'连接恢复候选包':'联测原包';
const hashes=recovery ? {
  api:'bc5a53c5923539ea9d660b96570b50a6d52affeaec326a8f17c1a1e9b08ee85f',
  preview:'293284d96bc2ab3fa09a1ba57bf2e7dbec21e1277123b5dca78442167f2dd333',
  trial:'e8ae7f2e56d43c0a3795793629306e42a6a4c39a2ee9c7b0efbbc8e4903123d7'
} : {
  api:'032f205281bae4a1b3862d94024b5e72219578181fefa4ce43214b1daaa92b36',
  preview:'35d977948448427862087ff0fa0909f5cba040a3afdc00d06ae425ac13cc4e15',
  trial:'acdd26dbbc3db1ee38ab88f426e4da2e3ebd5a47f1970280cb4c38be0607f439'
};
const bundle=name=>join(root,'output/qtwtest-'+hashes[name].slice(0,8)+'-'+hashes.api.slice(0,8));
const pair=bundle('preview'), trialPair=bundle('trial');
const envId='qtwtest-d0g01s0jma94e8225';
const json=path=>JSON.parse(readFileSync(path));
function extract(name,hash,dir){
  const zip=join(name==='trial'?trialPair:pair,'qtw-test-'+name+'-2.0.4.zip');
  const bytes=readFileSync(zip);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),hash);
  execFileSync('/usr/bin/unzip',['-q',zip,'-d',dir],{stdio:'pipe'});
}

test((recovery?'上海连接恢复候选包':'上海联测原包')+'在临时库首次启动、模拟双账号和重启',async t=>{
  let child;
  const {db,first,temp,apiPort,serviceEnv,port,info}=await isolatedDatabase(t,
    join(root,'cloudrun/server.js'),()=>stop(child),'qtwtest');
  const server=join(temp,'server'), client=join(temp,'client'), trial=join(temp,'trial');
  extract('api',hashes.api,server);
  extract('preview',hashes.preview,client);
  extract('trial',hashes.trial,trial);
  assert.ok(readFileSync(join(pair,'qtw-test-api-2.0.4.zip')).equals(
    readFileSync(join(trialPair,'qtw-test-api-2.0.4.zip'))));
  const modules=join(root,'cloudrun/node_modules');
  for(const [path,meta] of Object.entries(json(join(server,'package-lock.json')).packages)){
    if(path)assert.equal(json(join(root,'cloudrun',path,'package.json')).version,meta.version);
  }
  symlinkSync(modules,join(server,'node_modules'),'dir');
  const target=json(join(server,'target.json'));
  assert.equal(target.cloudEnv,envId);
  assert.equal(target.cloudService,'qtw-test-api');
  const template=json(join(pair,'env.example.json'));
  assert.equal(template.HOST,'0.0.0.0');
  assert.equal(template.PORT,'3000');
  for(const [key,value] of Object.entries(template)){
    if(!['HOST','PORT'].includes(key))assert.equal(serviceEnv[key],value);
  }
  await assert.rejects(db.query('SELECT * FROM qtxacceptance.other_data'),e=>[1044,1142].includes(e.errno));
  t.diagnostic('服务、开发预览与体验包摘要、依赖与部署模板核对通过。临时 MySQL '+info.version+'，同名测试账号无法读取相似库名的表。');
  const fake='192.168.250.254:'+port;
  const env={...serviceEnv,CBR_ENV_ID:envId,MYSQL_ADDRESS:fake,QT_TEST_DB_ADDRESS:fake,LOCAL_DB_PORT:String(port)};
  delete env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL;
  const url='http://'+host+':'+apiPort;
  const call=(path,headers={},method='GET',data)=>fetch(url+path,{headers,method,
    body:JSON.stringify(data),signal:AbortSignal.timeout(5000),redirect:'error'});
  const start=async()=>{
    await stop(child);
    child=spawn(process.execPath,['--import',new URL('./loopback-pool.mjs',import.meta.url).href,join(server,'server.js')],
      {env,cwd:server,stdio:['ignore','pipe','pipe','ipc']});
    await ready(child,/已启动/,packageLabel);
    assert.equal((await call('/')).status,200);
    assert.equal((await db.query("SHOW FULL TABLES WHERE Table_type='BASE TABLE'"))[0].length,58);
    assert.equal((await call('/api/privacy/version',{'X-WX-APPID':appId})).status,403);
    assert.equal((await call('/api/privacy/version',{'X-QT-Rehearsal':envId})).status,403);
  };
  function phone(id,version='develop'){
    const store=new Map(), routes=[], dialogs=[];
    let interruption;
    const interruptPost=async(path,stage,action)=>{
      const probe={path,stage,calls:0};
      interruption=probe;
      try { await action(); } finally { interruption=null; }
      assert.equal(probe.calls,1,'连接失败时不应自动重发写入');
    };
    const route=({url})=>routes.push(url);
    const wx={
      getAccountInfoSync:()=>({miniProgram:{appId,envVersion:version}}),
      navigateTo:route,switchTab:route,reLaunch:route,showToast(){},pageScrollTo(){},hideShareMenu(){},
      showActionSheet:async()=>({tapIndex:0}),
      showModal:async({title})=>{dialogs.push(title);return {confirm:true};},
      setStorageSync:(key,v)=>store.set(key,v),getStorageSync:key=>store.get(key),removeStorageSync:key=>store.delete(key),
      cloud:{init:({env})=>assert.equal(env,envId),callContainer:async({config,path,header,method,data})=>{
        assert.equal(config.env,envId);
        assert.equal(header['X-WX-SERVICE'],target.cloudService);
        assert.equal(header['X-QT-Rehearsal'],envId);
        const probe=method==='POST' && interruption?.path===path ? interruption : null;
        if(probe)probe.calls++;
        if(probe?.stage==='before')throw Error('模拟请求未送达');
        const response=await call(path,{...header,'X-WX-APPID':appId,'X-WX-OPENID':'local-acceptance-'+id},method,data);
        if(probe?.stage==='after'){
          await response.text();
          throw Error('模拟保存后回包丢失');
        }
        return {statusCode:response.status,data:await response.json()};
      }}
    };
    const dir=version==='trial'?trial:client;
    const page=loadWechatPages(wx,setTimeout,()=>[],name=>readFileSync(join(dir,name),'utf8'));
    page.app.onLaunch();
    return {...page,routes,dialogs,interruptPost};
  }
  await start();
  const a=phone('a').api, b=phone('b').api;
  const version=await a('privacy/version');
  assert.equal(version.policy,'2.0.4');
  assert.equal(version.rehearsal,envId);
  const clubs=await a('clubs?view=directory&page=1&filter=verified');
  assert.equal(clubs.total,1);
  assert.equal(clubs.items[0].table_count,12);
  assert.equal((await first('SELECT COUNT(*) n FROM players')).n,0);
  t.diagnostic(packageLabel+'空库建表 58 张。健康检查、2.0.4 联测标记和 12 台认证馆通过。缺少联测标记或微信应用身份均返回 403。');
  const login=async api=>{
    await api('auth/wechat',{agree:true,age:'adult',policy:'2.0.4'});
    const me=await api('me');
    assert.ok(me.number && !me.isPlatformAdmin);
    return me.number;
  };
  const [left,right]=await Promise.all([login(a),login(b)]);
  assert.notEqual(left,right);
  const trialQuery=readFileSync(new URL('./check-trial.sql',import.meta.url),'utf8');
  const inviteQuery=readFileSync(new URL('./check-invitation.sql',import.meta.url),'utf8');
  const scopeQuery=readFileSync(new URL('./check-event-scope.sql',import.meta.url),'utf8');
  const summary=number=>first(trialQuery.replace('QT-待填',number));
  await t.test('联测库只读核对：仅返回计数和资格标记，错库无结果，未登记和错误编号不通过',async()=>{
    const expected={当前库:'qt_acceptance',微信账号:2,已登记:0,有效登录人数:2,平台角色数:0,
      赛事数:0,编号匹配:0,具备资格:0,已有角色:0};
    await db.query('START TRANSACTION READ ONLY');
    try{
      assert.deepEqual(await first(trialQuery),expected);
      assert.deepEqual(await summary(left.toLowerCase()),expected);
      assert.deepEqual(await summary(left),{...expected,编号匹配:1});
      await db.query('USE information_schema');
      assert.equal(await summary(left),undefined);
      assert.equal(await first(inviteQuery),undefined);
      assert.equal(await first(scopeQuery),undefined);
    }finally{
      await db.rollback();
      await db.query('USE qt_acceptance');
    }
  });
  await a('logout',{});
  assert.equal(await a('me'),null);
  await start();
  assert.equal((await b('me')).number,right);
  assert.equal(await login(a),left);
  assert.equal((await first('SELECT COUNT(*) n FROM players')).n,2);
  t.diagnostic('两名模拟球员编号不同，退出和服务重启后原编号保留，登录和登记不自动授权。未连接真实微信或云端数据库。');

  const people=[phone('a','trial'),phone('b','trial')];
  await t.test('两个体验客户端沿用原微信身份，同时登记并分别退出重登',async()=>{
    // The new trial has empty client storage. Only the simulated gateway identity is reused.
    await Promise.all([a('logout',{}),b('logout',{})]);
    const expected=[left,right];
    await Promise.all(people.map(async({profile,auth,routes,dialogs},i)=>{
      await profile.refresh();
      assert.equal(profile.data.me,null);
      await profile.wechatLogin();
      assert.equal(routes.at(-1),'/pages/auth/index');
      await auth.onLoad();
      assert.equal(auth.data.me?.number,expected[i]);
      assert.equal(auth.data.me.review_status,'incomplete');
      assert.deepEqual(dialogs,['隐私政策与服务协议']);
      auth.setData({real_name:'合成球员'+i,phone:'1300000000'+i});
    }));
    await Promise.all(people.map(({auth})=>auth.submitProfile()));
    async function registered(person,i){
      await person.profile.refresh();
      const {me,loadError}=person.profile.data;
      assert.equal(loadError,'');
      assert.equal(me.number,expected[i]);
      assert.equal(me.reviewActionText,'已登记，可报名');
      assert.equal(me.real_name,'合成球员'+i);
      assert.equal(me.phone,'1300000000'+i);
      assert.ok(!me.isPlatformAdmin && !me.published);
      assert.equal(me.managedClubIds.length,0);
    }
    for(const [i,person] of people.entries()){
      assert.equal(person.auth.data.error,'');
      assert.equal(person.routes.at(-1),'/pages/events/index');
      await registered(person,i);
    }
    for(const [i,person] of people.entries()){
      await person.profile.logout();
      assert.equal(await person.api('me'),null);
      await registered(people[1-i],1-i);
      person.profile=person.openProfile();
      await person.profile.refresh();
      await person.profile.wechatLogin();
      assert.equal(person.profile.data.me?.number,expected[i]);
      await registered(person,i);
    }
    assert.equal((await first('SELECT COUNT(*) n FROM players')).n,2);
    assert.equal((await first('SELECT COUNT(DISTINCT player_id) n FROM sessions WHERE expires_at>NOW()')).n,2);
    assert.equal((await first('SELECT COUNT(*) n FROM events')).n,0);
  });

  await t.test(packageLabel+'双人邀请赛分开审核和发布，同时报名，交替退出并核对名额',async t=>{
    const [reviewer,organizer]=people;
    const event=(dataset,value)=>({currentTarget:{dataset},detail:{value}});
    const before=await summary(left);
    assert.deepEqual(before,{当前库:'qt_acceptance',微信账号:2,已登记:2,有效登录人数:2,
      平台角色数:0,赛事数:0,编号匹配:1,具备资格:1,已有角色:0});
    // Use the archive's own bootstrap against the disposable loopback server only.
    const grant=spawn(process.execPath,['--import',new URL('./loopback-pool.mjs',import.meta.url).href,
      join(server,'scripts/grant-admin.js'),left],{env,cwd:server,stdio:['ignore','pipe','pipe','ipc'],timeout:15000});
    const [code]=await once(grant,'close');
    assert.equal(code,0,'临时库首位审核员开通失败');
    assert.deepEqual(await summary(left),{...before,平台角色数:1,已有角色:1});
    assert.deepEqual(await summary(right),{...before,平台角色数:1});
    const manage=reviewer.openManage();
    manage.onLoad({});
    await manage.refresh();
    assert.equal(manage.data.admins.length,1);
    assert.equal(manage.data.admins[0].number,left);
    const venue=await first('SELECT id,province,city,district FROM clubs WHERE verified=1');
    manage.open(event({action:'authorize'}));
    manage.input(event({index:0},right));
    manage.region(event({},[venue.province,venue.city,venue.district]));
    manage.input(event({index:3},'1'));
    await manage.submit();
    assert.equal(manage.data.error,'');
    const screens=people.map(person=>person.openEvents());
    for(const screen of screens)screen.onLoad();
    const refresh=()=>Promise.all(screens.map(screen=>screen.refresh()));
    await refresh();
    const host=screens[1];
    assert.ok(!host.data.me.isPlatformAdmin && host.data.me.canPublish);
    function fill(key,value){
      const fields=host.data.editor.fields;
      const index=fields.findIndex(f=>f.key===key);
      const field=fields[index];
      assert.ok(field && !field.hidden,key);
      if(field.options)host.pick(event({index},field.options.findIndex(o=>o.id===value)));
      else host.change(event({index},value));
    }
    const field=key=>host.data.editor.fields.find(f=>f.key===key);
    async function newForm(title,invited){
      await host.act(event({action:'publish'}));
      fill('title',title);
      fill('club_id',venue.id);
      assert.equal(field('scope').value,'public');
      assert.equal(field('invitees').hidden,true);
      if(invited){
        fill('scope','invited');
        fill('invitees',left+'，'+right);
      }
      fill('drawMode','league');
      fill('capacity','2');
      fill('fee_yuan','0');
    }
    async function review(prefix){
      await reviewer.privacy.refresh();
      const item=reviewer.privacy.data.state.queue.find(x=>x.text?.startsWith(prefix));
      assert.ok(item,'未找到独立审核任务');
      assert.equal((await organizer.api('privacy')).queue.length,0);
      await reviewer.privacy.act(event({action:'review',id:item.id,decision:'allow'}));
      assert.equal(reviewer.privacy.data.error,'');
    }
    const pending={admins:1,hosts:1,pending:1,reviewed:0,events_total:0,paired:0,invites:0,enrolled:0,matches_total:0};
    await t.test('同一文案获批后另开表单默认为公开，取消原因须单独送审，保留往期',async()=>{
      const title='本机重新填表';
      await newForm(title,true);
      await host.submit();
      assert.match(host.data.error,/人工审核/);
      assert.deepEqual(await first(inviteQuery),pending);
      await review(title+' · ');
      assert.deepEqual(await first(inviteQuery),{...pending,pending:0,reviewed:1});
      host.cancel();
      await newForm(title,false);
      await host.submit();
      assert.equal(host.data.error,'');
      await refresh();
      for(const screen of screens)assert.match(screen.data.events[0].groupFeeText,/公开单打/);
      const {id}=host.data.events[0];
      const original=await first(scopeQuery);
      assert.equal(original.signup_scope,'public');
      assert.equal(original.invited,0);
      assert.equal(original.cancelled,0);
      await host.act(event({action:'cancel-event',id}));
      const reason='报名范围有误，改为邀请赛';
      fill('reason',reason);
      await host.submit();
      assert.match(host.data.error,/人工审核/);
      await review(reason);
      assert.deepEqual(await first(scopeQuery),original);
      await host.submit();
      assert.equal(host.data.error,'');
      assert.deepEqual(await first(scopeQuery),{...original,cancelled:1});
      assert.ok(host.data.history.some(item=>item.id===id && item.cancelled_at));
    });
    const title='本机双人邀请赛';
    await newForm(title,true);
    await host.submit();
    assert.match(host.data.error,/人工审核/);
    assert.deepEqual(await first(inviteQuery),{...pending,events_total:1,reviewed:1});
    await review(title+' · ');
    const approved={...pending,pending:0,reviewed:2,events_total:1};
    assert.deepEqual(await first(inviteQuery),approved);
    assert.equal(field('scope').value,'invited');
    assert.equal(field('invitees').value,left+'，'+right);
    await Promise.all([host.submit(),host.submit()]);
    assert.equal(host.data.error,'');
    assert.equal((await first('SELECT COUNT(*) n FROM events')).n,2);
    const assigned=new Map();
    const check=async members=>{
      await refresh();
      const bibs=new Set();
      for(const [i,screen] of screens.entries()){
        assert.equal(screen.data.me.number,[left,right][i]);
        assert.equal(screen.data.events.length,1);
        const card=screen.data.events[0];
        assert.equal(card.title,title);
        assert.equal(card.scope,'invited');
        assert.match(card.groupFeeText,/邀请赛/);
        assert.equal(card.tier,'T1');
        assert.equal(Number(card.fee_yuan),0);
        assert.equal(card.capacity,2);
        assert.equal(Number(card.enrolled),members.length);
        assert.equal(card.action,members.includes(i)?'leave':'join');
        if(members.includes(i)){
          assert.ok(card.bib && ![left,right].includes(card.bib));
          if(assigned.has(i))assert.equal(card.bib,assigned.get(i));
          else assigned.set(i,card.bib);
          bibs.add(card.bib);
        }else assert.equal(card.bib,'');
      }
      assert.equal(bibs.size,members.length);
      assert.deepEqual(await first(inviteQuery),{...approved,events_total:2,paired:1,invites:2,enrolled:members.length});
      const [rows]=await db.query(scopeQuery);
      assert.equal(rows.length,2);
      assert.equal(rows[0].cancelled,1);
      assert.equal(rows[0].enrolled,0);
      assert.equal(rows[1].signup_scope,'invited');
      assert.equal(rows[1].invited,2);
      assert.equal(rows[1].enrolled,members.length);
      assert.equal(rows[1].invited_enrolled,members.length);
      assert.equal(rows[1].waiting,0);
      if(members.length===2)assert.ok(Number.isInteger(rows[1].gap_ms) && rows[1].gap_ms>=0);
      else assert.equal(rows[1].gap_ms,null);
    };
    async function changeSeat(screen,action){
      await screen.act(event({id:screen.data.events[0].id,action}));
      assert.equal(screen.data.editor?.action,action);
      if(action==='join'){
        await screen.submit();
        assert.match(screen.data.error,/健康安全声明/);
        screen.toggleWaiver();
      }
      await Promise.all([screen.submit(),screen.submit()]);
      assert.equal(screen.data.error,'');
      assert.equal(screen.data.editor,null);
    }
    // A third identity exists only in this disposable database, never on the two phones.
    const spectator=phone('c','trial');
    await spectator.profile.refresh();
    await spectator.profile.wechatLogin();
    await spectator.auth.onLoad();
    spectator.auth.setData({real_name:'合成球员2',phone:'13000000002'});
    await spectator.auth.submitProfile();
    const outside=spectator.openEvents();
    outside.onLoad();
    async function restricted(action){
      await outside.refresh();
      assert.equal(outside.data.me.review_status,'approved');
      const card=outside.data.events.find(c=>c.title===title);
      assert.equal(card.action,'');
      assert.equal(card.eligibilityNote,'本场仅限受邀球友报名');
      const data=action==='join'?{waiver_agreed:true}:{};
      if(card.revision)data.revision=card.revision;
      await assert.rejects(spectator.api('events/'+card.id+'/'+action,data),
        {statusCode:403,message:'本场仅限受邀球友报名'});
      assert.equal((await first('SELECT COUNT(*) n FROM event_waitlist')).n,0);
    }
    await t.test('未受邀的模拟球员可以看到赛事，空位时不能报名',()=>restricted('join'));
    await check([]);
    await Promise.all(screens.map(screen=>changeSeat(screen,'join')));
    await t.test('两人满额后未受邀的模拟球员也不能候补',()=>restricted('waitlist'));
    await check([0,1]);
    await changeSeat(screens[0],'leave');
    await check([1]);
    await t.test('退出后仅刷新不占位，手动重报需再次确认，双方原参赛号均保留',async()=>{
      await check([1]);
      await changeSeat(screens[0],'join');
      await check([0,1]);
      await changeSeat(screens[0],'leave');
      await check([1]);
    });
    await changeSeat(screens[1],'leave');
    await check([]);
    assert.equal((await first('SELECT COUNT(*) n FROM matches')).n,0);
    const elapseEmptyEvent=async id=>{
      assert.equal(db.connection.config.host,'127.0.0.1');
      assert.equal(db.connection.config.port,port);
      const [result]=await db.execute(`UPDATE events SET starts_at=UTC_TIMESTAMP(3)-INTERVAL 5 MINUTE,
        deadline=UTC_TIMESTAMP(3)-INTERVAL 20 MINUTE WHERE id=?
        AND NOT EXISTS (SELECT 1 FROM registrations WHERE event_id=?)`,[id,id]);
      assert.equal(result.affectedRows,1);
    };
    const readPoints=async sql=>(await db.query(sql))[0];
    await playInvitational(t,{people,screens,review,fill,changeSeat,event,first,refresh,elapseEmptyEvent,restricted,readPoints,packageLabel});
    const index=manage.data.grants.findIndex(g=>g.number===right&&g.city===venue.city);
    assert.ok(index>=0);
    manage.open(event({action:'revoke-city',area:'grant',index}));
    await manage.submit();
    assert.equal(manage.data.error,'');
    await refresh();
    assert.equal(host.data.me.canPublish,false);
    assert.equal(screens[0].data.me.isPlatformAdmin,true);
    assert.deepEqual(await first(inviteQuery),{...approved,hosts:0,events_total:2,paired:0,invites:2,enrolled:2,matches_total:1});
    t.diagnostic('仅本机模拟。原公开场已取消，原页重交只产生一场邀请赛，未确认声明均拦截。两页刷新及临时库人数均为 0 → 2 → 1 → 2 → 1 → 0。另一人退出后留场者参赛号不变。重报开赛并结赛后，收回协办后刷新不再显示发布入口，管理员保留。');
  });
});
