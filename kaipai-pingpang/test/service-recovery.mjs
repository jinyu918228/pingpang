// Restart from the verified 2.0.4 pair without rolling back the database.
// The only network peer is the service child on our own loopback fixture.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {appId,host,isolatedDatabase,ready,stop} from './isolated-fixture.mjs';
import {loadWechatPages} from './wechat-pages.mjs';

test('用核对过的 2.0.4 同版服务接回现有临时库，模拟结算中断和回执丢失',async t=>{
  let child;
  const entry=fileURLToPath(new URL('../cloudrun/server.js',import.meta.url));
  const {db,info,temp,apiPort,serviceEnv}=await isolatedDatabase(t,entry,()=>stop(child));
  t.diagnostic('独立空库 MySQL '+info.version+'，仅本机虚拟用户和本机模拟微信网关');
  const baseline=fileURLToPath(new URL('recovery-baseline.py',import.meta.url));
  const stage=join(temp,'verified');
  t.diagnostic(execFileSync('python3',['-B',baseline,'--stage',stage],{encoding:'utf8'}).trim());
  const run=async()=>{
    await stop(child);
    child=spawn(process.execPath,['server.js'],{cwd:join(stage,'cloudrun'),env:serviceEnv,stdio:'pipe'});
    await ready(child,/已启动/,'本机同版服务');
  };
  const sql=async(statement,params=[])=>(await db.execute(statement,params))[0];
  const phones=new Map();
  function open(id){
    if(!phones.has(id))phones.set(id,new Map());
    const storage=phones.get(id),calls=[];
    let drop;
    const wx={
      getAccountInfoSync:()=>({miniProgram:{appId}}),
      getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),
      cloud:{callContainer:async({path,method,header,data})=>{
        const call={path,method};
        calls.push(call);
        assert.ok(path.startsWith('/api/'));
        const reply=await fetch('http://'+host+':'+apiPort+path,{
          method,body:JSON.stringify(data),signal:AbortSignal.timeout(8000),redirect:'error',
          headers:{...header,connection:'close','X-WX-APPID':appId,'X-WX-OPENID':'synthetic-recovery-'+id}
        });
        const body=await reply.json();
        call.status=reply.status;
        if(drop===path && method==='POST' && reply.status===200 && body.ok){
          drop=null;
          call.lost=true;
          throw Error('模拟已提交但回执丢失');
        }
        return {statusCode:reply.status,data:body};
      }}
    };
    const {api}=loadWechatPages(wx,setTimeout,()=>[],name=>readFileSync(join(stage,'wechat',name),'utf8'));
    return {api,calls,dropNext:path=>{drop='/api/'+path;}};
  }
  async function register(index,age='adult'){
    const client=open(index);
    await client.api('auth/wechat',{agree:true,age,policy:'2.0.4'});
    const person=await client.api('me');
    if(age==='adult'){
      const profile=await client.api('reapply',{real_name:'模拟球员',phone:'130000000'+String(index).padStart(2,'0'),
        gender:'F',city:'徐州市',initial_rating:1350});
      assert.equal(profile.review_status,'approved');
    }
    return {...client,...person};
  }
  await run();
  const admin=await register(1),a=await register(2),b=await register(3);
  const teen=await register(4,'teen'),withdrawn=await register(5),former=await register(6);
  const closed=await register(7),dependent=await register(8,'teen');
  const {code}=await teen.api('privacy/code',{});
  await admin.api('privacy/guardian',{number:teen.number,code,confirm:true});
  // Reproduce a pre-existing teen role. The new UI cannot grant one.
  await sql("UPDATE players SET admin=1,role='platform_admin',review_status='approved' WHERE id IN (?,?)",[admin.id,teen.id]);
  await admin.api('community/add-admin',{number:former.number,reason:'模拟交接'});
  assert.ok(Array.isArray(await former.api('reviews')));
  await admin.api('community/remove-admin',{number:former.number,reason:'模拟撤权'});
  await withdrawn.api('privacy/guardian',{number:dependent.number,code:(await dependent.api('privacy/code',{})).code,confirm:true});
  assert.equal((await dependent.api('privacy')).ready,true);
  await withdrawn.api('privacy/publish',{confirm:true});
  assert.equal((await withdrawn.api('privacy')).published,true);
  await withdrawn.api('privacy/withdraw',{confirm:true});
  await closed.api('privacy/close',{confirm:true});
  // Old profiles without a review decision must not become active administrators
  // simply because startup recognizes a filled-out registration form.
  const legacy=[await register(9),await register(10),await register(11)];
  await sql(`UPDATE players SET admin=(id=?),role=IF(id=?,'platform_admin','player'),
    review_status='pending',review_reason=NULL,reviewed_at=NULL,reviewed_by=NULL WHERE id IN (?,?,?)`,
    [legacy[0].id,legacy[1].id,...legacy.map(p=>p.id)]);
  const pendingRoles=()=>sql(`SELECT admin,role,review_status FROM players WHERE id IN (?,?) ORDER BY id`,
    [legacy[0].id,legacy[1].id]);
  const retained=await pendingRoles();
  assert.deepEqual(retained,[{admin:1,role:'player',review_status:'pending'},
    {admin:0,role:'platform_admin',review_status:'pending'}]);
  for(const p of legacy.slice(0,2))await assert.rejects(p.api('reviews'),e=>e.statusCode===403);
  for(const [kind,status,days] of [['certify','approved',31],['appeal','closed',31],['certify','pending',31],['appeal','closed',29]]){
    await sql("INSERT INTO casework(author,kind,status,object_id,detail,payload,handled_at) VALUES(?,?,?,1,'模拟证明',JSON_OBJECT('proof','synthetic'),NOW(3)-INTERVAL ? DAY)",
      [a.id,kind,status,days]);
  }
  const material=async()=>(await sql('SELECT payload IS NULL cleared FROM casework ORDER BY id')).map(r=>r.cleared);
  assert.deepEqual(await material(),[0,0,0,0]);
  async function verify(){
    assert.deepEqual(await pendingRoles(),retained,'重启不得放行待复核的平台管理员');
    for(const index of [9,10]){
      assert.equal((await open(index).api('me')).platformAdminSuspended,true);
      await assert.rejects(open(index).api('reviews'),e=>e.statusCode===403);
    }
    assert.equal((await open(11).api('me')).review_status,'approved');
    const live=await open(1).api('me');
    assert.equal(live.number,admin.number);
    assert.equal(live.isPlatformAdmin,true);
    assert.ok(Array.isArray(await open(1).api('reviews')));
    const guarded=await open(4).api('me');
    assert.equal(guarded.privacyReady,true);
    assert.equal(guarded.isPlatformAdmin,false);
    assert.equal(guarded.platformAdminSuspended,true);
    for(const index of [4,6])await assert.rejects(open(index).api('reviews'),e=>e.statusCode===403);
    assert.equal((await open(6).api('me')).isPlatformAdmin,false);
    assert.deepEqual(await sql('SELECT policy,published FROM player_privacy WHERE player_id=?',[withdrawn.id]),[{policy:null,published:0}]);
    assert.equal((await open(8).api('privacy')).ready,false);
    assert.deepEqual(await sql(`SELECT real_name,phone,wechat_openid,v.closed_at IS NOT NULL shut
      FROM players p JOIN player_privacy v ON p.id=v.player_id WHERE p.id=?`,[closed.id]),
      [{real_name:null,phone:null,wechat_openid:null,shut:1}]);
    assert.equal((await sql('SELECT COUNT(*) n FROM sessions WHERE player_id IN (?,?)',[withdrawn.id,closed.id]))[0].n,0);
    assert.deepEqual(await material(),[1,1,0,0]);
  }
  await run();
  await verify();
  t.diagnostic('两种历史管理员标记单独存在时，待复核角色均保留，平台权限均暂停。普通历史首次登记迁移不受影响。');
  t.diagnostic('启动时到期原件已清除，未办结与办结 29 天的原件仍在。已登记成年管理员可审核。');

  const event=(await sql("INSERT INTO events(title,venue,starts_at,deadline,capacity) VALUES('本机演练','模拟馆',NOW(3)-INTERVAL 1 HOUR,NOW(3)-INTERVAL 2 HOUR,8)")).insertId;
  await sql("INSERT INTO event_control(event_id,mode) VALUES(?,'players')",[event]);
  const match=(await sql("INSERT INTO matches(event_id,a,b,starts_at,venue,status) VALUES(?,?,?,NOW(3),'模拟馆','scheduled')",[event,a.id,b.id])).insertId;
  const path='matches/'+match+'/confirm';
  const confirm=client=>client.api(path,{expected:1});
  const writes=client=>client.calls.filter(c=>c.path==='/api/'+path && c.method==='POST');
  await admin.api('matches/'+match+'/report',{expected:0,games:[[11,8],[11,9]]});
  assert.equal((await confirm(a)).waiting,true);
  const state=async()=>({
    match:(await sql('SELECT status,games,confirmed_order,a_ok,b_ok,revision FROM matches JOIN score_state ON id=match_id WHERE id=?',[match]))[0],
    ratings:await sql('SELECT id,rating,rd FROM players WHERE id IN (?,?) ORDER BY id',[a.id,b.id]),
    ledger:await sql('SELECT * FROM rating_ledger ORDER BY player_id'),
    confirmations:await sql("SELECT actor FROM operations WHERE action='confirm' AND target=? ORDER BY id",[match]),
    order:(await sql('SELECT confirmation_order FROM rating_state WHERE id=1'))[0].confirmation_order
  });
  const before=await state();
  assert.equal(before.match.status,'reported');
  assert.equal(before.ledger.length,0);
  assert.deepEqual(before.confirmations,[{actor:a.id}]);
  // The insert happens after the service marks the match confirmed in its transaction.
  // A gap lock makes that exact point observable before terminating our own child.
  await sql('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await db.beginTransaction();
  try{
    await sql('SELECT * FROM rating_ledger WHERE match_id=? FOR UPDATE',[match]);
    const pending=confirm(b).then(()=>null,e=>e);
    let blocked=false;
    for(let i=0;i<300;i++){
      if((await db.query('SHOW FULL PROCESSLIST'))[0].some(s=>/^INSERT INTO rating_ledger/i.test(s.Info))){
        blocked=true;
        break;
      }
      await delay(10);
    }
    assert.ok(blocked,'必须观察到写积分流水的请求已进入事务');
    const exit=once(child,'exit');
    child.kill('SIGKILL');
    await exit;
    assert.equal((await pending)?.temporaryConnectionFailure,true);
    assert.equal(writes(b).length,1);
  }finally{await db.rollback();}
  await run();
  await verify();
  assert.deepEqual(await state(),before);
  t.diagnostic('写积分流水时强制中断本机子进程。恢复后首人确认保留，第二人仍待确认，比分、积分、确认顺序和操作记录无半笔写入。');
  const retry=open(3);
  retry.dropNext(path);
  await assert.rejects(confirm(retry),e=>e.temporaryConnectionFailure===true);
  assert.deepEqual(writes(retry),[{path:'/api/'+path,method:'POST',status:200,lost:true}]);
  const settled=await state();
  assert.equal(settled.match.status,'confirmed');
  assert.equal(settled.order,before.order+1);
  assert.equal(settled.match.confirmed_order,settled.order);
  assert.deepEqual(settled.confirmations,[{actor:a.id},{actor:b.id}]);
  assert.deepEqual(settled.ledger.map(r=>r.player_id),[a.id,b.id]);
  for(const [i,line] of settled.ledger.entries()){
    assert.equal(line.before_rating,before.ratings[i].rating);
    assert.equal(line.after_rating,settled.ratings[i].rating);
    assert.notEqual(line.before_rating,line.after_rating);
  }
  await run();
  await verify();
  assert.deepEqual(await state(),settled);
  await assert.rejects(confirm(open(3)),e=>e.statusCode===409 && /状态已变化/.test(e.message));
  assert.deepEqual(await state(),settled);
  t.diagnostic('用户重试后服务已提交，模拟丢掉成功回执。客户端没有自动重发。重启后再提交被拒，结算仅一次，双方各一条积分记录。');
  t.diagnostic('每次恢复都核对了管理员资格、青少年保留角色并暂停权限、已撤权限、撤回同意后的公开与监护状态、注销账号和材料清理结果。');
});
