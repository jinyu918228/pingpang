// Exercise the two actual archived backend packages, never the production service.
// The legacy reader is only the reconstructed 2.0.3 request adapter, not an old phone build.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {appId,database,host,user,isolatedDatabase,ready,stop} from './isolated-fixture.mjs';
import {loadWechatPages,source} from './wechat-pages.mjs';

// Only the two fresh, empty-at-creation fixtures below may be source and destination.
// The dump never leaves memory. Neither a password nor the dump goes into test output.
function snapshotCommand(fixture, input){
  const {home,options,password,port,temp}=fixture;
  const config=join(temp,'cutover.cnf');
  writeFileSync(config,`[client]\nhost=${host}\nport=${port}\nprotocol=TCP\nuser=${user}\npassword=${password}\n`,{mode:0o600,flag:'wx'});
  try{
    const args=input?['--binary-mode']:['--single-transaction','--quick','--hex-blob','--no-tablespaces',
      '--skip-lock-tables','--skip-add-locks','--skip-add-drop-table','--set-gtid-purged=OFF'];
    return execFileSync(join(home,'bin',input?'mysql':'mysqldump'),
      ['--defaults-file='+config,'--no-login-paths','--default-character-set=utf8mb4',...args,database],
      {...options,timeout:30000,input,stdio:['pipe','pipe','ignore'],maxBuffer:32*1024*1024});
  }finally{unlinkSync(config);}
}

test('两版服务包在同一台临时 MySQL 上升级、回退、再升级', async t=>{
  assert.ok(process.env.MYSQL_HOME, '须指定本机 MySQL 8.4');
  let apiServer;
  const entry=fileURLToPath(new URL('../cloudrun/server.js',import.meta.url));
  const initial=await isolatedDatabase(t,entry,()=>stop(apiServer));
  const {temp,info}=initial;
  let {db,apiPort,serviceEnv}=initial;
  const stage=join(temp,'packages');
  const prepare=fileURLToPath(new URL('./prepare-transition.py',import.meta.url));
  t.diagnostic('临时库 MySQL '+info.version);
  t.diagnostic(execFileSync('python3',['-B',prepare,stage],{encoding:'utf8'}).trim());
  const old='2.0.3', current='2.0.4';
  const adapter=readFileSync(join(stage,'wechat/api.js'),'utf8');
  const query=async(sql,params=[])=>(await db.execute(sql,params))[0];
  const connect=async version=>{
    await stop(apiServer);
    const cwd=join(stage,version);
    apiServer=spawn(process.execPath,['server.js'],{cwd,env:serviceEnv,stdio:'pipe'});
    await ready(apiServer,/已启动/,'本地服务 '+version);
    const {data,statusCode}=await localCall('version',{path:'/api/privacy/version',method:'GET'});
    assert.equal(statusCode,200);
    assert.equal(data.policy,version);
  };
  const localCall=async (id,{path,header,method,data})=>{
    assert.ok(path.startsWith('/api/'));
    const reply=await fetch('http://'+host+':'+apiPort+path,{
      headers:{...header,'X-WX-APPID':appId,'X-WX-OPENID':'synthetic-cutover-'+id,connection:'close'},
      body:JSON.stringify(data),method,redirect:'error',signal:AbortSignal.timeout(5000)
    });
    return {statusCode:reply.status,data:await reply.json()};
  };
  const phones=new Map();
  function open(id,version,agree=true){
    const calls=[],dialogs=[];
    if(!phones.has(id)) phones.set(id,new Map());
    const memory=phones.get(id);
    const wx={
      getAccountInfoSync:()=>({miniProgram:{appId}}),
      setStorageSync:(k,v)=>memory.set(k,v),getStorageSync:k=>memory.get(k),removeStorageSync:k=>memory.delete(k),
      showModal:async d=>{dialogs.push(d.title);return {confirm:agree,cancel:!agree}},
      cloud:{callContainer:args=>{calls.push(args.path);return localCall(id,args)}}
    };
    const {api}=loadWechatPages(wx,setTimeout,()=>[],name=>
      version===old && name==='api.js'?adapter:source(name));
    return {api,calls,dialogs};
  }
  const mismatch=async (id,version)=>{
    const client=open(id,version);
    for(const path of ['events?view=current','me','auth/wechat']){
      const data=path==='auth/wechat'?{agree:true,age:'adult',policy:version}:undefined;
      await assert.rejects(client.api(path,data),/协议版本不匹配/);
    }
    assert.deepEqual(client.calls,Array(3).fill('/api/privacy/version'));
    assert.equal(client.dialogs.length,0);
  };
  const login=async (id,version,age='adult')=>{
    const {api}=open(id,version);
    await api('auth/wechat',{age,agree:true,policy:version});
    return api('me');
  };
  const evidence=async()=>query("SELECT kind,status,payload IS NULL cleared,detail='材料已到期' redacted FROM casework ORDER BY id");
  const expected=[
    ['certify','approved',1],['appeal','closed',1],['certify','pending',0],['appeal','answered',0],['certify','rejected',0]
  ];
  async function verifyRecords(){
    const rows=await evidence();
    assert.deepEqual(rows.map(r=>[r.kind,r.status,r.cleared]),expected);
    assert.ok(rows.every(r=>r.redacted===r.cleared));
    const accounts=await query('SELECT id,admin,review_status FROM players ORDER BY id');
    assert.deepEqual(accounts.map(r=>[r.id,Number(r.admin),r.review_status]),[[1,1,'approved'],[2,0,'approved'],[3,1,'approved']]);
  }
  await connect(old);
  const adult=await login('agree',old);
  const decline=await login('decline',old);
  const teen=await login('teen',old,'teen');
  assert.equal(adult.id,1);
  assert.equal(decline.id,2);
  assert.equal(teen.id,3);
  await query("UPDATE players SET review_status='approved',admin=(id<>2),role=IF(id<>2,'platform_admin','player')");
  const original=open('agree',old);
  const oldTeen=open('teen',old);
  const {code}=await oldTeen.api('privacy/code',{});
  await original.api('privacy/guardian',{confirm:true,number:teen.number,code});
  assert.equal((await oldTeen.api('me')).isPlatformAdmin,true);
  assert.equal((await original.api('me')).isPlatformAdmin,true);
  await original.api('privacy/publish',{confirm:true});
  // Keep the same pending application and synthetic registration details through
  // restore. Only the separate permission to disclose them should disappear.
  const contact={real_name:'模拟申请人',phone:'13000000002'};
  await query('UPDATE players SET real_name=?,phone=? WHERE id=?',[contact.real_name,contact.phone,decline.id]);
  const {insertId:requestId}=await query(`INSERT INTO club_requests(applicant_id,kind,name,details)
    VALUES(?,'create','模拟还原申请',?)`,[decline.id,JSON.stringify({shareContact:true})]);
  const contactPath='club-requests/'+requestId+'/contact';
  const verifyRequest=async shared=>{
    const [record]=await query(`SELECT r.status,JSON_CONTAINS_PATH(r.details,'one','$.shareContact') shared,
      p.real_name,p.phone FROM club_requests r JOIN players p ON p.id=r.applicant_id
      WHERE r.id=? AND r.applicant_id=? AND r.kind='create'`,[requestId,decline.id]);
    assert.deepEqual(record,{status:'pending',shared:Number(shared),...contact});
  };
  const verifyDenied=async admin=>{
    await verifyRequest(false);
    assert.equal((await admin.api('me')).isPlatformAdmin,true);
    await assert.rejects(admin.api(contactPath,{}),error=>error.statusCode===403);
  };
  await verifyRequest(true);
  assert.deepEqual(await original.api(contactPath,{}),contact);
  for(const [index,[kind,status]] of expected.entries()){
    await query("INSERT INTO casework(kind,status,author,object_id,detail,payload,handled_at) VALUES(?,?,2,1,'合成工单',JSON_OBJECT('files', JSON_ARRAY('synthetic')),NOW(3)-INTERVAL ? DAY)",
      [kind,status,index===4?29:31]);
  }
  assert.ok((await evidence()).every(r=>!r.cleared));
  const snapshot=snapshotCommand(initial);
  assert.ok(snapshot.byteLength>0);
  t.after(()=>snapshot.fill(0));
  await mismatch('agree',current);
  assert.equal((await query('SELECT COUNT(*) n FROM players'))[0].n,3);
  assert.equal((await query("SELECT COUNT(*) n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='players' AND column_name='nickname_reviewed_hash'"))[0].n,0);
  t.diagnostic('旧服务与旧接口可用。新版客户端对旧服务的赛事、本人资料和登录均止于版本核对。');
  await connect(current);
  await verifyRecords();
  assert.equal((await query("SELECT COUNT(*) n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='players' AND column_name='nickname_reviewed_hash'"))[0].n,1);
  await mismatch('agree',old);
  // An already-open previous client has cached the old version. Its next business write must fail.
  await assert.rejects(original.api('community/feedback',{detail:'旧客户端在版本切换后的写入'}));
  assert.equal((await evidence()).length,5);
  const accepted=open('agree',current);
  const [me,state]=await Promise.all([accepted.api('me'),accepted.api('me')]);
  assert.equal(me.number,adult.number);
  assert.equal(state.isPlatformAdmin,true);
  assert.equal(accepted.dialogs.length,1);
  assert.equal(accepted.calls.filter(p=>p==='/api/privacy/decision').length,1);
  assert.equal((await accepted.api('privacy')).published,false);
  const refused=open('decline',current,false);
  await assert.rejects(refused.api('me'),/暂不同意/);
  assert.equal(refused.dialogs.length,1);
  assert.equal(refused.api.currentPlayerId(),null);
  assert.equal((await query('SELECT COUNT(*) n FROM sessions WHERE player_id=2'))[0].n,0);
  assert.deepEqual((await query('SELECT policy FROM player_privacy ORDER BY player_id')).map(p=>p.policy),[current,old,old]);
  t.diagnostic('升级保留编号与登记。并发请求只确认一次，原公开开关已关闭。拒绝方已退出。旧客户端新开受阻，旧页面写入未落库。');
  const youth=open('teen',current);
  const awaiting=await youth.api('me');
  assert.equal(awaiting.privacyReady,false);
  assert.equal(awaiting.isPlatformAdmin,false);
  const refreshed=await youth.api('privacy/code',{});
  await accepted.api('privacy/guardian',{confirm:true,number:teen.number,code:refreshed.code});
  const guarded=await youth.api('me');
  assert.equal(guarded.number,teen.number);
  assert.equal(guarded.privacyReady,true);
  assert.equal(guarded.isPlatformAdmin,false);
  assert.equal(guarded.platformAdminSuspended,true);
  await assert.rejects(youth.api('reviews'),/平台|无权/);
  t.diagnostic('旧版有权限的青少年保留角色，重新同意并获得监护确认后可参赛，平台权限仍暂停。');
  await connect(old);
  await mismatch('agree',current);
  await verifyRecords();
  const back=await open('agree',old).api('privacy');
  assert.equal(back.acceptedVersion,current);
  assert.equal(back.accepted,false);
  assert.equal(back.admin,false);
  t.diagnostic('旧服务能启动，仍不认可新版同意，不能用作无损回退。已清理的两份原件未恢复。');
  // Document the specific risk of the pinned legacy package. Do not re-enable it in production.
  const revertedTeen=open('teen',old);
  assert.equal((await revertedTeen.api('me')).isPlatformAdmin,true);
  assert.ok(Array.isArray(await revertedTeen.api('reviews')));
  t.diagnostic('回退风险已复现。旧版重新允许原有青少年管理员读取登记审核列表，不能沿用该版作为安全回退。');
  await connect(current);
  await verifyRecords();
  const reboot=open('agree',current);
  const restored=await reboot.api('me');
  assert.equal(restored.number,adult.number);
  assert.equal(restored.isPlatformAdmin,true);
  assert.equal(reboot.dialogs.length,0);
  assert.equal((await login('decline',current)).number,decline.number);
  assert.equal((await query('SELECT COUNT(*) n FROM players'))[0].n,3);
  const protectedAgain=open('teen',current);
  assert.equal((await protectedAgain.api('me')).platformAdminSuspended,true);
  await assert.rejects(protectedAgain.api('reviews'),/平台|无权/);
  assert.equal((await query("SELECT COUNT(*) n FROM operations WHERE actor=1 AND action='privacy-accept'"))[0].n,2);
  t.diagnostic('再次升级成功。同意方无重复弹窗，拒绝方随后同意并重新登录沿用原编号。未办结和未到期的三份材料均保留。');

  await t.test('首次升级前的备份还原到独立空实例，检查恢复服务前的风险',async sub=>{
    // A change made after the snapshot cannot be deduced from the older database.
    assert.deepEqual(await reboot.api(contactPath,{}),contact);
    await open('decline',current).api('privacy/withdraw',{confirm:true});
    assert.equal((await query('SELECT policy FROM player_privacy WHERE player_id=2'))[0].policy,null);
    assert.equal((await query('SELECT COUNT(*) n FROM sessions WHERE player_id=2'))[0].n,0);
    await verifyDenied(reboot);
    await stop(apiServer);
    const recovery=await isolatedDatabase(sub,entry,()=>stop(apiServer));
    assert.notEqual(recovery.info.dir,info.dir);
    assert.notEqual((await recovery.first('SELECT @@server_uuid id')).id,(await initial.first('SELECT @@server_uuid id')).id);
    assert.deepEqual((await recovery.db.query('SHOW TABLES'))[0],[]);
    snapshotCommand(recovery,snapshot);
    snapshot.fill(0);
    ({db,apiPort,serviceEnv}=recovery);
    assert.equal((await evidence()).filter(r=>!r.cleared).length,5);
    assert.equal((await query('SELECT policy FROM player_privacy WHERE player_id=2'))[0].policy,old);
    assert.ok((await query('SELECT COUNT(*) n FROM sessions WHERE player_id=2'))[0].n>0);
    await verifyRequest(true);
    sub.diagnostic('旧快照包含两份到期原件、旧同意、旧会话和入驻联系方式授权，不包含备份之后的撤回。');
    // Invalidate all recovered sessions before boot. Only this isolated fixture
    // may replay the known withdrawal as the same synthetic WeChat identity.
    await query('DELETE FROM sessions');
    await connect(current);
    await verifyRecords();
    assert.equal((await query('SELECT COUNT(*) n FROM sessions'))[0].n,0);
    const rights=open('decline',current,false);
    assert.equal((await rights.api('auth/wechat',{rightsOnly:true})).playerId,decline.id);
    assert.equal((await rights.api('privacy')).acceptedVersion,old);
    assert.equal((await rights.api('privacy/withdraw',{confirm:true})).ok,true);
    assert.equal(rights.dialogs.length,0);
    assert.equal(rights.api.currentPlayerId(),null);
    assert.equal((await query('SELECT COUNT(*) n FROM sessions'))[0].n,0);
    assert.equal((await query("SELECT COUNT(*) n FROM operations WHERE actor=2 AND action='privacy-withdraw' AND target=2"))[0].n,1);
    assert.equal((await query('SELECT policy FROM player_privacy WHERE player_id=2'))[0].policy,null);
    assert.equal((await login('agree',current)).number,adult.number);
    const reviewer=open('agree',current);
    await verifyDenied(reviewer);
    assert.equal((await login('decline',current)).number,decline.number);
    assert.equal((await query('SELECT policy FROM player_privacy WHERE player_id=2'))[0].policy,current);
    await verifyDenied(reviewer);
    sub.diagnostic('清空旧会话后，通过本人权益入口重演已知撤回，未补签新版。待审申请和登记资料保留，申请人重新同意并登录前后，合格管理员查询联系方式均返回 403。');
    const recoveredTeen=await login('teen',current,'teen');
    assert.equal(recoveredTeen.platformAdminSuspended,true);
    assert.equal(recoveredTeen.privacyReady,false);
    sub.diagnostic('新版启动后两份到期原件已清理，三份仍保留。成人重登编号不变，青少年须重新取得监护确认且平台权限暂停。');
  });
});
