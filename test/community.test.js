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
    const response=await fetch('http://127.0.0.1:'+port+'/api/'+path,{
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

  const avatar='cloud://example-test/portrait/u.png';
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
