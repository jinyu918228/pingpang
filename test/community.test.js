import {publicFixtures,reviewedFetch} from './fixtures-privacy.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {createDatabasePool} from '../database.js';
import {eventReminders} from '../features/event.js';

const database=process.env.TEST_DATABASE_URL;
async function startIsolatedClub(t) {
  const schema='qiutai_community_test_'+randomBytes(8).toString('hex');
  const url=new URL(database);
  if (!url.pathname || url.pathname==='/') url.pathname='/information_schema';
  const admin=createDatabasePool({...process.env,DATABASE_URL:url.href});
  let created=false,pool,child;
  t.after(async()=>{
    try {
      if(child && child.exitCode===null && child.signalCode===null){
        const done=once(child,'exit');
        child.kill();await done;
      }
      if(pool) await pool.end();
      if(created) await admin.query('DROP DATABASE '+schema);
    } finally {await admin.end();}
  });
  await admin.query('CREATE DATABASE '+schema+' CHARACTER SET utf8mb4');
  created=true;
  url.pathname='/'+schema;
  pool=createDatabasePool({...process.env,DATABASE_URL:url.href});
  const query=async(sql,args=[])=>(await pool.execute(sql,args))[0];
  const probe=createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  child=spawn(process.execPath,['server.js'],{
    env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATABASE_URL:url.href,WECHAT_TRUST_CLOUD_IDENTITY:'false'},
    stdio:['ignore','pipe','inherit'],
  });
  const [message]=await Promise.race([once(child.stdout,'data'),once(child,'exit')]);
  assert.match(String(message),/已启动/);
  await publicFixtures(pool);

  // Bind isolated sessions to synthetic accounts so each assertion uses the real HTTP routing and policy.
  const sessions=new Map();
  const platform=1,host=2,visitor=3,delegate=4,candidate=5,other=6,cityManager=7;
  for(let id=1;id<=7;id++){
    const token=randomBytes(32).toString('hex');
    const name=id===visitor?'不对外展示姓名':'球友'+id;
    await query("INSERT INTO players(id,nickname,real_name,phone,admin,review_status) VALUES(?,?,?,?,?,'approved')",
      [id,name,'不对外展示姓名','1391234567'+id,id===platform]);
    await query('INSERT INTO sessions VALUES(?,?,DATE_ADD(NOW(3),INTERVAL 1 HOUR))',[createHash('sha256').update(token).digest('hex'),id]);
    sessions.set(id,token);
  }
  const api=async(id,path,data,expected=200)=>{
    const response=await reviewedFetch(pool,'http://127.0.0.1:'+port+'/api/'+path,{
      method:data===undefined?'GET':'POST',
      headers:{'Content-Type':'application/json',...(id?{Authorization:'Bearer '+sessions.get(id)}:{})},
      body:data===undefined?undefined:JSON.stringify(data),
    });
    const body=await response.json();
    assert.equal(response.status,expected,path+' '+(body.error||''));
    return body;
  };
  return {query,api,pool,platform,host,visitor,delegate,candidate,other,cityManager};
}

test('MySQL 8 社区接口 · 跨馆会员、权限交接、常住地区和材料隐私',{skip:!database,timeout:45000},async t=>{
  const {query,api,platform,host,visitor,delegate,candidate,other,cityManager}=await startIsolatedClub(t);
  const num=id=>'QT-'+String(id).padStart(8,'0');
  const me=id=>api(id,'me');
  const submit=(id,op,data,status)=>api(id,'community/'+op,data,status);
  const approve=(actor,req,status)=>api(actor,'club-requests/'+req.id+'/approve',{},status);
  const approveCase=(actor,req,status)=>submit(actor,'approve',{id:req.id,reply:'已核对'},status);
  const noPrivate=value=>assert.doesNotMatch(JSON.stringify(value),/1391234567[1-7]|不对外展示姓名|"(?:phone|real_name)"\s*:/);
  const clubForm=(type,city,name)=>({name,org_type:type,province:'江苏省',city,district:'测试区',table_count:4,address:'市民中心一楼'});
  const create=async(actor,type,city,name)=>{
    const req=await api(actor,'clubs',clubForm(type,city,name));
    await approve(visitor,req,403);
    const saved=await approve(platform,req);
    await approve(platform,req,409);
    return saved.club_id;
  };
  const join=async(actor,approver,club_id)=>{
    const req=await api(actor,'me/club',{club_id});
    await approve(actor,req,403);
    await approve(approver,req);
  };
  const first=await create(host,'association','南京市','同名球馆');
  const second=await create(other,'company','苏州市','同名球馆');
  const school=await create(other,'training','南通市','培训机构');
  const hall=await create(other,'venue','扬州市','实体球馆');
  const social=await create(other,'club','常州市','民间俱乐部');
  await api(other,'clubs',{...clubForm('venue','扬州市','缺地址球馆'),address:''},400);
  await api(other,'clubs',{...clubForm('venue','扬州市','缺球台球馆'),table_count:0},400);
  await api(other,'clubs',clubForm('company','苏州市','同名球馆'),409);
  const clubs=await api(null,'clubs');
  for(const [id,kind] of [[first,'association'],[second,'company'],[school,'training'],[hall,'venue'],[social,'club']]){
    const c=clubs.find(x=>x.id===id);
    assert.equal(c.org_type,kind);
    assert.equal(c.verified,false);
  }
  const self=await api(platform,'clubs',clubForm('club','盐城市','独立审核'));
  await approve(platform,self,403);
  await api(platform,'club-requests/'+self.id+'/cancel',{});
  const vacant=clubs.find(c=>!c.owner_id);
  const ownRequest=await api(platform,'me/club',{club_id:vacant.id});
  await approve(platform,ownRequest,403);
  await api(platform,'club-requests/'+ownRequest.id+'/cancel',{});

  for (const who of [visitor,delegate,candidate]) await join(who,host,first);
  await join(visitor,other,second);
  assert.equal((await me(visitor)).club_id,null);
  assert.deepEqual((await me(visitor)).memberClubIds.slice().sort((a,b)=>a-b),[first,second]);
  await submit(visitor,'primary',{club_id:hall},409);
  for(const club_id of [first,second,first]) await submit(visitor,'primary',{club_id});
  await submit(visitor,'leave',{club_id:second});
  assert.equal((await me(visitor)).club_id,first);
  await join(visitor,other,second);
  await submit(host,'leave',{club_id:first},409);
  await query('UPDATE player_details SET team_lock_until=DATE_ADD(NOW(3),INTERVAL 1 DAY) WHERE player_id=?',[visitor]);
  await submit(visitor,'leave',{club_id:first},409);
  await submit(visitor,'primary',{club_id:second},409);
  await query('UPDATE player_details SET team_lock_until=DATE_SUB(NOW(3),INTERVAL 1 DAY) WHERE player_id=?',[visitor]);
  await submit(visitor,'primary',{club_id:second});
  await submit(visitor,'primary',{club_id:first},409);

  const nominate={club_id:first,number:num(candidate),detail:'协助现场事务'};
  const list='clubs/'+first+'/members';
  await api(visitor,list,undefined,403);
  await submit(visitor,'nominate',nominate,403);
  await api(host,'clubs/'+first+'/admins/'+delegate+'/grant',{});
  noPrivate(await api(delegate,list));
  await api(delegate,'clubs/'+first+'/admins/'+candidate+'/grant',{},403);
  const pending=await submit(delegate,'nominate',nominate);
  await approveCase(delegate,pending,403);
  await approveCase(other,pending,403);
  assert.equal((await me(candidate)).managedClubIds.includes(first),false);
  await approveCase(host,pending);
  assert.equal((await me(candidate)).managedClubIds.includes(first),true);
  assert.equal((await me(candidate)).club_id,null);
  await submit(delegate,'handover',nominate,403);
  const transfer=await submit(host,'handover',nominate);
  await approveCase(platform,transfer,403);
  await approveCase(host,transfer,403);
  await approveCase(candidate,transfer);
  assert.equal((await me(host)).managedClubIds.includes(first),false);
  assert.equal((await api(candidate,list)).canRevoke,true);
  await api(host,list,undefined,403);
  await api(candidate,'clubs/'+first+'/admins/'+delegate+'/revoke',{});
  await api(delegate,list,undefined,403);
  await api(candidate,'clubs/'+first+'/admins/'+delegate+'/grant',{});
  await submit(delegate,'resign',{club_id:first});
  await submit(candidate,'remove',{club_id:first,number:num(delegate),reason:'离开本馆'});
  assert.equal((await me(delegate)).memberClubIds.includes(first),false);

  const avatar='data:image/jpeg;base64,/9j/AAAAAAAAAAAA';
  await submit(visitor,'avatar',{url:'https://example.org/photo.png'},400);
  await submit(visitor,'avatar',{url:avatar});
  const card=await api(null,'players/'+visitor);
  assert.equal(card.avatar_url,avatar);
  assert.equal(card.number,num(visitor));
  noPrivate(card);
  const files=Array.from({length:3},()=> 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aVQAAAAASUVORK5CYII=');
  await submit(candidate,'certify',{club_id:first,files,detail:'材料数量不对'},400);
  const cert=await submit(candidate,'certify',{club_id:first,files:files.slice(0,2),detail:'协会证明材料'});
  await submit(visitor,'evidence?id='+cert.id,undefined,403);
  assert.equal((await submit(platform,'evidence?id='+cert.id)).files.length,2);
  assert.doesNotMatch(JSON.stringify(await api(null,'clubs')),/data:image/);
  assert.doesNotMatch(JSON.stringify(await submit(other,'inbox')),/data:image/);
  await submit(candidate,'edit',{club_id:first,intro:'球馆',table_count:4,cover:files[0]});
  const photo=(await api(null,'clubs')).find(c=>c.id===first).cover;
  assert.match(photo,/^photo\/cover\/\d+\/[0-9a-f]{16}$/);
  assert.deepEqual(await api(null,photo),{image:files[0]});
  await api(null,photo.replace('cover','certify'),undefined,404);
  await submit(visitor,'avatar',{url:files[0]});
  assert.equal((await api(null,'players/'+visitor)).avatar_url,files[0]);
  await submit(visitor,'avatar',{url:avatar});
  await approveCase(candidate,cert,403);
  await approveCase(platform,cert);
  assert.equal((await api(null,'clubs')).find(c=>c.id===first).verified,true);
  await submit(platform,'uncertify',{club_id:first,reason:'资质到期'});
  assert.equal((await api(null,'clubs')).find(c=>c.id===first).verified,false);

  const grant={number:num(cityManager),province:'江苏省',city:'南京市',days:30};
  await submit(visitor,'authorize',grant,403);
  await submit(platform,'authorize',{...grant,days:366},400);
  await submit(platform,'authorize',grant);
  assert.deepEqual((await me(cityManager)).managedClubIds,[first]);
  await api(cityManager,list,undefined,403);
  const event={title:'分区发赛',tier:'T0',fee_yuan:0,venue:'一楼',capacity:8,
    starts_at:new Date(Date.now()+86400000).toISOString(),deadline:new Date(Date.now()+43200000).toISOString()};
  await api(cityManager,'events',{...event,club_id:second},403);
  const createdEvent=await api(cityManager,'events',{...event,club_id:first,drawMode:'group'});
  const inList=(await api(null,'events')).find(e=>e.id===createdEvent.id);
  assert.equal(inList.draw_phase,'open');
  assert.equal(inList.draw_config.mode,'group');
  const publish={...event,club_id:first,scope:'members',publish_key:'test-publish-identical'};
  const [membersEvent,retried]=await Promise.all([api(cityManager,'events',publish),api(cityManager,'events',publish)]);
  assert.equal(membersEvent.id,retried.id);
  await api(cityManager,'events',{...publish,title:'改名再交'},409);
  const joinEvent=(playerId,ev,status)=>api(playerId,'events/'+ev.id+'/join',{waiver_agreed:true},status);
  await joinEvent(visitor,membersEvent);
  await joinEvent(cityManager,membersEvent,403);
  const duty=(who,payload,status)=>api(who,'event/'+membersEvent.id+'/duty',payload,status);
  const roster=who=>api(who,'event/'+membersEvent.id+'/roster');
  const assignment=await roster(cityManager);
  assert.equal(assignment.assignments.find(a=>a.duty==='publisher').player_id,cityManager);
  await duty(candidate,{duty:'lead',number:num(visitor),previous:cityManager},403);
  await duty(candidate,{duty:'backup',number:num(candidate)});
  await duty(candidate,{duty:'lead',number:num(candidate),previous:cityManager});
  assert.equal((await roster(candidate)).assignments.find(a=>a.duty==='lead').player_id,candidate);
  await duty(delegate,{duty:'desk',number:num(host)},403);
  await duty(candidate,{duty:'desk',number:num(delegate)});
  const deskView=await roster(delegate);
  assert.equal(deskView.internal,true);
  assert.equal(deskView.manager,false);
  assert.equal(deskView.people.some(p=>'payment' in p),false);
  noPrivate(deskView);
  const roll=(id,status)=>api(delegate,'event/'+id+'/roll',{player_id:visitor,checked:true},status);
  await roll(createdEvent.id,403);
  await roll(membersEvent.id);
  assert.equal(Number((await roster(delegate)).people[0].verified),1);
  assert.equal(Number((await roster(delegate)).people[0].checked_in),0);
  await api(delegate,'event/'+membersEvent.id+'/payment',{player_id:visitor,payment:'paid'},403);
  await duty(candidate,{duty:'desk',previous:delegate,remove:true});
  await roll(membersEvent.id,403);
  assert.equal((await roster(delegate)).internal,false);
  assert.equal('verified' in (await roster(delegate)).people[0],false);
  const invited=await api(cityManager,'events',{...event,club_id:first,scope:'invited',invitees:num(delegate)+'，'+num(other)});
  await joinEvent(candidate,invited,403);
  await joinEvent(delegate,invited);
  assert.equal(Number((await api(candidate,'events')).find(e=>e.id===invited.id).scope_allowed),0);
  assert.equal(Number((await api(other,'events')).find(e=>e.id===invited.id).scope_allowed),1);
  assert.ok((await submit(other,'notices')).some(n=>n.event_id===invited.id));
  await submit(platform,'revoke-city',grant);
  assert.deepEqual((await me(cityManager)).managedClubIds,[]);
  await api(cityManager,'events',{...event,club_id:first},403);

  const update=async(city,status)=>submit(visitor,'region',{region:['江苏省',city,'测试区']},status);
  await update('徐州市');
  await update('南京市');
  assert.equal((await me(visitor)).moved_at,null);
  const match=await query(`INSERT INTO matches(event_id,a,b,starts_at,venue,status,games,confirmed_order,confirmed_at)
    VALUES(?,?,?,NOW(3),'球馆','confirmed','[[11,5],[11,6]]',1,NOW(3))`,[createdEvent.id,visitor,host]);
  await query("UPDATE events SET tier='T1' WHERE id=?",[createdEvent.id]);
  await query('INSERT INTO rating_ledger(match_id,player_id,before_rating,after_rating) VALUES(?,?,1100,1110)',[match.insertId,visitor]);
  await update('苏州市');
  await update('苏州市');
  await update('南通市',409);
  await query('UPDATE player_details SET moved_at=DATE_SUB(NOW(3),INTERVAL 91 DAY) WHERE player_id=?',[visitor]);
  await update('南通市');
  const profile=await me(visitor);
  assert.equal(profile.city,'南通市');
  assert.equal(profile.club_id,second);
  noPrivate(await api(null,'matches'));
  const notices=await submit(host,'notices');
  assert.ok(notices.length>0);
  await submit(other,'seen',{id:notices[0].id});
  assert.equal(Number((await submit(host,'notices'))[0].seen),0);
  await submit(host,'seen',{id:notices[0].id});
  assert.equal(Number((await submit(host,'notices'))[0].seen),1);

  const changeAdmin=id=>({number:num(id),reason:'平台交接'});
  await submit(visitor,'add-admin',changeAdmin(host),403);
  await submit(platform,'add-admin',changeAdmin(host),409);
  await query("UPDATE players SET wechat_openid=CONCAT('test-',id) WHERE id IN (?,?)",[host,platform]);
  await submit(platform,'remove-admin',changeAdmin(platform),409);
  await submit(platform,'add-admin',changeAdmin(host));
  assert.equal((await me(host)).isPlatformAdmin,true);
  await submit(host,'remove-admin',changeAdmin(platform));
  assert.equal((await me(platform)).isPlatformAdmin,false);
  await submit(platform,'add-admin',changeAdmin(candidate),403);
  await submit(host,'remove-admin',changeAdmin(host),409);
  const eventBeforeMove=await api(other,'events',{...event,club_id:school});
  await api(other,'event/'+eventBeforeMove.id+'/cancel',{reason:'核对历史',revision:0});
  const moving=await submit(other,'move',{club_id:school,name:'新名称',province:'江苏省',city:'徐州市',district:'睢宁县',address:'新场地',detail:'迁移校区'});
  await approveCase(host,moving);
  await submit(host,'authorize',{...grant,city:'徐州市'});
  const oldRoster='events/'+eventBeforeMove.id+'/roster';
  await api(cityManager,oldRoster,undefined,403);
  await api(cityManager,'official/'+eventBeforeMove.id,undefined,403);
  const oldCard=async()=>(await api(cityManager,'events?view=history')).find(e=>e.id===eventBeforeMove.id);
  assert.equal((await oldCard()).can_organize,false);
  await submit(host,'authorize',{...grant,city:'南通市'});
  await api(cityManager,oldRoster);
  await api(cityManager,'official/'+eventBeforeMove.id);
  assert.equal((await oldCard()).can_organize,true);
  assert.equal((await api(null,'clubs')).find(c=>c.id===school).name,'新名称');
  assert.equal((await api(null,'events')).find(e=>e.id===eventBeforeMove.id).club_name,'培训机构');
  const closing=await submit(other,'close',{club_id:school,detail:'停业'});
  await approveCase(host,closing);
  await api(other,'events',{...event,club_id:school},409);
  await api(visitor,'me/club',{club_id:school},409);
  const open=await submit(other,'reopen',{club_id:school,detail:'恢复营业'});
  await approveCase(host,open);
  await api(visitor,'me/club',{club_id:school});
});

test('MySQL 8 个人赛候补 · 顺序与超时、资格复核、截止停发和改期重开',{skip:!database,timeout:45000},async t=>{
  const {query,api,pool,platform}=await startIsolatedClub(t);
  const [club]=await api(null,'clubs');
  const time=hours=>new Date(Date.now()+hours*3600000).toISOString();
  const fields={club_id:club.id,format:'singles',tier:'T1',division:'新秀组 U1300',capacity:2,fee_yuan:10,
    title:'顺序候补赛',city:'徐州市',venue:'东门',drawMode:'group',offer_minutes:30,starts_at:time(48),deadline:time(24)};
  const {id}=await api(platform,'events',fields);
  const card=async who=>(await api(who,'events')).find(c=>c.id===id);
  const act=(who,op,payload={},status=200)=>api(who,'events/'+id+'/'+op,payload,status);
  const waiver={waiver_agreed:true};
  await act(2,'join',waiver);
  await act(3,'waitlist',{},409);
  await act(3,'join',waiver);
  for (const who of [4,4,5,6,7]) await act(who,'waitlist');
  assert.equal((await card(4)).waiting,4);
  assert.equal((await card(5)).wait_position,2);
  assert.deepEqual((await api(null,'event/'+id+'/roster')).waitlist,[]);
  await act(2,'leave');
  const first=await card(4);
  assert.equal(first.held,1);
  assert.ok(Date.parse(first.offer_until)<=Date.now()+1800000 && Date.parse(first.offer_until)>Date.now());
  await act(5,'accept-seat',waiver,409);
  await act(2,'join',waiver,409);
  await act(4,'accept-seat',{},400);
  await query('UPDATE players SET rating=1600 WHERE id=4');
  await act(4,'accept-seat',waiver,409);
  await act(4,'drop-seat');
  assert.ok((await card(5)).offer_until);
  await query('UPDATE event_waitlist SET offer_until=NOW(3)-INTERVAL 1 SECOND WHERE event_id=? AND player_id=5',[id]);
  await eventReminders(pool);
  assert.equal(Number((await card(5)).on_waitlist),0);
  assert.ok((await card(6)).offer_until);
  await Promise.all([act(6,'accept-seat',waiver),act(6,'accept-seat',waiver)]);
  assert.equal((await card(6)).enrolled,2);
  await query('UPDATE events SET deadline=NOW(3)-INTERVAL 1 SECOND WHERE id=?',[id]);
  await act(7,'accept-seat',waiver,409);
  const update=(op,data,status)=>api(platform,'event/'+id+'/'+op,data,status);
  await update('change',{...fields,venue:'西门',revision:0,reason:'场地维修',hours:6});
  await api(3,'event/'+id+'/leave',{revision:1});
  await update('reopen',{revision:1,deadline:time(1)},409);
  await api(6,'event/'+id+'/confirm',{revision:1});
  await eventReminders(pool);
  assert.equal((await card(7)).offer_until,null);
  const close=time(0.25);
  await update('reopen',{revision:1,deadline:close});
  assert.equal(Date.parse((await card(7)).offer_until),Date.parse(close));
  await act(7,'accept-seat',waiver,409);
  await act(7,'accept-seat',{...waiver,revision:2});
  const final=await card(7);
  assert.equal(final.joined,true);
  assert.equal(final.enrolled,2);
  assert.equal(final.waiting,0);
  assert.equal(final.held,0);
});

test('MySQL 8 按编号复核馆方人员、暂停及恢复授权、平台交接和登记重号',{skip:!database,timeout:45000},async t=>{
  const {query,api,platform,host,visitor,delegate,candidate,other,cityManager}=await startIsolatedClub(t);
  const num=id=>'QT-'+String(id).padStart(8,'0');
  const me=id=>api(id,'me');
  const flag=(actor,target,status)=>api(actor,'reviews/flag',{number:num(target),reason:'核对登记信息'},status);
  const approve=(actor,id,status)=>api(actor,'club-requests/'+id+'/approve',{},status);
  const profile=await me(host);
  const form={name:'核对场馆',org_type:'venue',province:'浙江省',city:'杭州市',district:'测试区',table_count:2,address:'测试台'};
  await api(host,'clubs',{...form,province:''},400);
  const create=await api(host,'clubs',{...form,share_contact:true});
  await api(host,'clubs',{...form,name:'同一人另申请一馆'},409);
  await api(other,'clubs',form,409);
  const contactPath=id=>'club-requests/'+id+'/contact';
  const pending=await api(platform,'club-requests?view=profile&page=1');
  assert.equal(pending.pending.find(r=>r.id===create.id).canContact,true);
  assert.ok(!JSON.stringify(pending).includes(profile.real_name));
  assert.ok(!JSON.stringify(pending).includes(profile.phone));
  await api(visitor,contactPath(create.id),{},403);
  await api(host,contactPath(create.id),{},403);
  assert.deepEqual(await api(platform,contactPath(create.id),{}),{phone:profile.phone,real_name:profile.real_name});
  const {club_id}=await approve(platform,create.id);
  await api(platform,contactPath(create.id),{},403);
  const audit=await query("SELECT actor,detail FROM operations WHERE action='club-request-contact' AND target=?",[create.id]);
  assert.deepEqual(audit,[{actor:platform,detail:null}]);
  for (const share_contact of [undefined,'true',true]) {
    const another=await api(host,'clubs',{...form,name:'撤回测试',share_contact});
    if (share_contact!==true) await api(platform,contactPath(another.id),{},403);
    await api(host,'club-requests/'+another.id+'/cancel',{});
    await api(platform,contactPath(another.id),{},403);
  }
  const members='clubs/'+club_id+'/members';
  const grant='clubs/'+club_id+'/admins/'+delegate+'/grant';
  await approve(host,(await api(delegate,'me/club',{club_id})).id);
  await api(host,grant,{});
  const join=await api(candidate,'me/club',{club_id});
  const event={title:'复核测试赛',tier:'T0',venue:'一楼',club_id,capacity:4,fee_yuan:0,
    starts_at:new Date(Date.now()+86400000).toISOString(),deadline:new Date(Date.now()+3600000).toISOString()};
  const created=await api(host,'events',event);
  assert.equal((await query('SELECT city FROM events WHERE id=?',[created.id]))[0].city,form.city);
  const match=await query(`INSERT INTO matches(event_id,a,b,starts_at,venue,status,games,confirmed_order,confirmed_at)
    VALUES(?,?,?,NOW(3),'球馆','confirmed','[[11,5],[11,6]]',1,NOW(3))`,[created.id,visitor,host]);
  await query("UPDATE events SET tier='T1' WHERE id=?",[created.id]);
  await query('INSERT INTO rating_ledger(match_id,player_id,before_rating,after_rating) VALUES(?,?,1100,1110)',[match.insertId,host]);
  await query("UPDATE players SET nickname='同名球员' WHERE id IN (?,?)",[host,delegate]);
  await api(delegate,'reviews/search',{query:num(host)},403);
  const found=await api(platform,'reviews/search',{query:'同名球员'});
  assert.equal(found.length,2);
  assert.ok(found.every(r=>!('phone' in r)&&!('real_name' in r)));
  assert.equal(found.find(r=>r.id===host).duties,'负责人');
  assert.equal(found.find(r=>r.id===host).has_played,true);
  assert.deepEqual((await api(platform,'reviews/search',{query:num(delegate)})).map(r=>r.id),[delegate]);
  await flag(platform,platform,403);
  await flag(delegate,host,403);
  await flag(platform,host);
  await flag(platform,host,409);
  const [review]=await api(platform,'reviews');
  assert.equal(review.number,num(host));
  assert.equal(review.has_played,true);
  assert.equal(review.review_reason,'核对登记信息');
  assert.deepEqual((await me(host)).managedClubIds,[]);
  assert.deepEqual((await me(host)).clubAdminIds,[]);
  await api(host,members,undefined,403);
  await api(host,'community/leave',{club_id},409);
  await api(host,'community/edit',{club_id,table_count:3,intro:'操作'},403);
  assert.ok(!(await api(host,'club-requests')).some(r=>r.id===join.id));
  await approve(host,join.id,403);
  await api(host,'events',event,403);
  await api(host,'official/'+created.id,undefined,403);
  assert.equal((await api(host,'events')).find(e=>e.id===created.id).can_organize,false);
  await api(host,'matches/'+match.insertId+'/correct',{games:[[11,2],[11,3]],reason:'复核中'},403);
  await api(host,grant,{},403);
  await api(platform,'reviews/'+host+'/approve',{override_rating:1350},409);
  await api(platform,'reviews/'+host+'/reject',{reason:'请核对资料'});
  await approve(host,join.id,403);
  await api(host,'reapply',{real_name:profile.real_name,phone:profile.phone,initial_rating:1350,gender:'F',city:profile.city});
  assert.equal((await me(host)).initial_rating,profile.initial_rating);
  await approve(host,join.id,403);
  await api(platform,'reviews/'+host+'/approve',{});
  assert.equal((await api(host,members)).canRevoke,true);
  await approve(host,join.id);
  await flag(platform,delegate);
  await api(host,'clubs/'+club_id+'/admins/'+delegate+'/revoke',{});
  await api(platform,'reviews/'+delegate+'/approve',{});
  await api(delegate,members,undefined,403);
  const cityGrant={number:num(cityManager),province:form.province,city:form.city,days:5};
  await api(platform,'community/authorize',cityGrant);
  await api(cityManager,'official/'+created.id);
  await flag(platform,cityManager);
  await api(cityManager,'official/'+created.id,undefined,403);
  await api(cityManager,'matches/'+match.insertId+'/correct',{games:[[11,2],[11,3]],reason:'复核中'},403);
  await api(platform,'community/revoke-city',cityGrant);
  await api(platform,'reviews/'+cityManager+'/approve',{});
  await api(cityManager,'official/'+created.id,undefined,403);
  const handover=await api(host,'community/handover',{club_id,number:num(candidate),detail:'待接任'});
  await api(platform,'community/takeover',{club_id,number:num(delegate),reason:'原负责人已失联'});
  await api(candidate,'community/approve',{id:handover.id,reply:'过期交接'},409);
  assert.equal((await me(host)).role,'player');
  assert.equal((await api(delegate,members)).canRevoke,true);
  assert.equal((await query('SELECT player_id FROM founders WHERE club_id=?',[club_id]))[0].player_id,host);
  await query("UPDATE players SET review_status='incomplete',phone=NULL,real_name=NULL WHERE id=?",[other]);
  const details={phone:profile.phone,real_name:'测试球友',initial_rating:1100,gender:'M',city:'杭州市'};
  assert.deepEqual(await api(other,'reapply',details),{needsPhoneConfirmation:true});
  assert.equal((await me(other)).review_status,'incomplete');
  for(let i=1;i<5;i++) assert.equal((await api(other,'reapply',details)).needsPhoneConfirmation,true);
  await api(other,'reapply',details,429);
  await api(other,'reapply',{...details,confirm_separate:true});
  assert.equal((await me(other)).id,other);
  assert.equal((await me(other)).role,'player');
  const correction=await api(other,'community/identity',{detail:'更正性别'});
  await api(platform,'community/approve',{id:correction.id,reply:'已核实',phone:details.phone,real_name:details.real_name,gender:'F'});
  assert.equal((await me(other)).gender,'F');
  assert.equal((await me(other)).phone,profile.phone);
});

test('MySQL 8 社区接口 · 旧团体赛报名保护主战馆，其他馆仍可清退',{skip:!database,timeout:45000},async t=>{
  const {query,api,platform,host,visitor,other}=await startIsolatedClub(t);
  const primary=(await query("INSERT INTO clubs(name,owner_id) VALUES ('主战馆',?)",[host])).insertId;
  const secondary=(await query("INSERT INTO clubs(name,owner_id) VALUES ('第二馆',?)",[other])).insertId;
  await query('INSERT INTO club_members(club_id,player_id) VALUES (?,?),(?,?)',[primary,visitor,secondary,visitor]);
  await api(visitor,'community/primary',{club_id:primary});
  const register=async format=>{
    const {insertId}=await query(`INSERT INTO events(title,format,venue,starts_at,deadline,capacity,club_id)
      VALUES ('按人报名',?,'测试馆',NOW(3)+INTERVAL 1 DAY,NOW(3)+INTERVAL 1 HOUR,8,?)`,[format,secondary]);
    await query('INSERT INTO registrations(event_id,player_id,club_id) VALUES (?,?,?)',[insertId,visitor,primary]);
    return insertId;
  };
  const first=await register('team'),second=await register('team');
  await register('singles');
  const remove=(actor,club_id,status)=>api(actor,'community/remove',{
    club_id,number:'QT-'+String(visitor).padStart(8,'0'),reason:'解除会员关系',
  },status);
  await api(visitor,'community/leave',{club_id:primary},409);
  await api(visitor,'community/primary',{club_id:secondary},409);
  await remove(host,primary,409);
  await remove(platform,primary,409);
  await remove(other,secondary,200);
  const player=await api(visitor,'me');
  assert.equal(player.club_id,primary);
  assert.deepEqual(player.memberClubIds,[primary]);
  await query('INSERT INTO event_control(event_id,cancelled_at) VALUES (?,NOW(3))',[first]);
  await remove(host,primary,409);
  await query('INSERT INTO event_control(event_id,ended_at) VALUES (?,NOW(3))',[second]);
  await remove(host,primary,200);
  const released=await api(visitor,'me');
  assert.equal(released.club_id,null);
  assert.deepEqual(released.memberClubIds,[]);
});
