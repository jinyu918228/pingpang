// Run only with isolated-mysql.mjs. Every account, document and event is synthetic.
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

export async function testAdminEligibility({t,db,api,consent,first,appId,localGateway,reviewer,startApi}) {
  const query=async (sql,args=[])=>(await db.execute(sql,args))[0];
  const one=async (...args)=>(await query(...args))[0];
  const insert=async (...args)=>(await query(...args)).insertId;
  const role=p=>one('SELECT admin,role FROM players WHERE id=?',[p.id]);
  const confirm={confirm:true};
  const old='2.0.3';
  const setPolicy=(p,policy)=>query('UPDATE player_privacy SET policy=? WHERE player_id=?',[policy,p.id]);
  const change=(actor,target,action,expected=200)=>api('community/'+action+'-admin',actor,
    {number:target.number,reason:'隔离环境权限核对'},expected);
  const listed=async p=>(await api('community/inbox',reviewer)).admins.find(a=>a.id===p.id);
  async function register(p) {
    const result=await api('reapply',p,{real_name:'模拟球员',phone:String(13000800000+p.id),
      gender:'F',city:'徐州市',initial_rating:1350});
    assert.equal(result.review_status,'approved');
  }
  async function account(suffix,{teen=false,registered=true}={}) {
    const openid='synthetic-admin-eligibility-'+suffix;
    const {playerId:id,sessionToken:token}=await api('auth/wechat',{openid},{...consent,age:teen?'teen':'adult'});
    const {number}=await api('privacy',{openid,token});
    const p={id,openid,token,number};
    if(teen){
      const {code}=await api('privacy/code',p,{});
      await api('privacy/guardian',reviewer,{...confirm,code,number});
      assert.equal((await api('privacy',p)).ready,true);
    }
    if(registered)await register(p);
    return p;
  }

  await t.test('平台授权 · 只向已登记、同意现行协议的成年微信用户授予权限',async()=>{
    const incomplete=await account('incomplete',{registered:false});
    const teen=await account('guarded',{teen:true});
    const previous=await account('old');
    const withdrawn=await account('withdrawn');
    const unlinked=await account('unlinked');
    const unknown=await account('unknown-age');
    const missing=await account('missing-privacy');
    await setPolicy(previous,old);
    await api('privacy/withdraw',withdrawn,confirm);
    await query('UPDATE players SET wechat_openid=NULL WHERE id=?',[unlinked.id]);
    await query('UPDATE player_privacy SET age_band=NULL WHERE player_id=?',[unknown.id]);
    await query('DELETE FROM player_privacy WHERE player_id=?',[missing.id]);
    for(const p of [incomplete,teen,previous,withdrawn,unlinked,unknown,missing]){
      await change(reviewer,p,'add',409);
      assert.deepEqual(await role(p),{admin:0,role:'player'});
      assert.equal(await listed(p),undefined);
      assert.deepEqual(await query("SELECT id FROM operations WHERE action='add-admin' AND target=?",[p.id]),[]);
      assert.deepEqual(await query("SELECT id FROM notices WHERE title='平台权限变更' AND player_id=?",[p.id]),[]);
    }
    const adult=await account('eligible');
    await change({...reviewer,app:appId+'-other'},adult,'add',403);
    await change(reviewer,adult,'add');
    await change(reviewer,adult,'add',409);
    assert.equal((await api('me',adult)).isPlatformAdmin,true);
    assert.equal((await listed(adult)).suspended,false);
    await change(reviewer,adult,'remove');
    const me=await api('me',adult);
    assert.equal(me.isPlatformAdmin,false);
    assert.equal(me.platformAdminSuspended,false);
    await api('reviews',adult,undefined,403);
    assert.deepEqual(await query("SELECT action FROM operations WHERE target=? AND action IN ('add-admin','remove-admin') ORDER BY id",[adult.id]),
      [{action:'add-admin'},{action:'remove-admin'}]);
  });

  await t.test('平台暂停 · 受监护的青少年及未登记成人保留旧角色，不能查看他人证明、授予权限或处理审核',async()=>{
    const teen=await account('legacy-teen',{teen:true});
    const adult=await account('legacy-adult',{registered:false});
    // Both historical representations must be protected, even if only one column was set.
    await query('UPDATE players SET admin=1 WHERE id=?',[teen.id]);
    await query("UPDATE players SET role='platform_admin' WHERE id=?",[adult.id]);
    const assigned=()=>first("SELECT COUNT(*) n FROM players WHERE admin=1 OR role='platform_admin'");
    const before=await assigned();
    await startApi();
    assert.deepEqual(await assigned(),before);
    const author=await account('author'), target=await account('target');
    const club=await insert("INSERT INTO clubs(name,owner_id,verified) VALUES('权限模拟馆',?,0)",[author.id]);
    await query("INSERT INTO club_details(club_id,kind) VALUES(?,'club')",[club]);
    const event=await insert(`INSERT INTO events(title,venue,starts_at,deadline,capacity,club_id)
      VALUES('权限模拟赛','虚拟场馆',NOW(3),NOW(3),2,?)`,[club]);
    const match=await insert(`INSERT INTO matches(event_id,a,b,starts_at,venue,status,games,confirmed_order)
      VALUES(?,?,?,NOW(3),'虚拟场馆','confirmed','[[11,4],[11,6]]',100000001)`,[event,author.id,target.id]);
    const proof='data:image/png;base64,'+'B'.repeat(40);
    const {id:cert}=await api('community/certify',author,{club_id:club,detail:'模拟认证',files:[proof,proof,proof]});
    const appeal=await insert(`INSERT INTO casework(author,kind,object_id,detail,payload,status)
      VALUES(?,'appeal',?,'模拟申诉',JSON_OBJECT('proof',?),'escalated')`,[author.id,match,proof]);
    const request=await insert(`INSERT INTO club_requests(applicant_id,kind,name,details)
      VALUES(?,'create','模拟申请',?)`,[author.id,JSON.stringify({shareContact:true})]);
    await api('profile',author,{nickname:'模拟待审内容'},423);
    const [pending]=(await api('privacy',author)).checks;
    const paths=['community/evidence?id='+cert,'official/'+appeal+'/evidence'];
    const contact='club-requests/'+request+'/contact';
    const decision={id:pending.id,decision:'deny',...confirm};
    const city={number:target.number,province:'江苏省',city:'徐州市',days:1};
    const reply={id:cert,reply:'模拟处理意见'};
    for(const p of [teen,adult]){
      const me=await api('me',p);
      assert.equal(me.isPlatformAdmin,false);
      assert.equal(me.platformAdminSuspended,true);
      assert.equal((await listed(p)).suspended,true);
      const privacy=await api('privacy',p);
      assert.equal(privacy.admin,false);
      assert.deepEqual(privacy.queue,[]);
      const inbox=await api('community/inbox',p);
      assert.deepEqual(inbox.admins,[]);
      assert.deepEqual(inbox.grants,[]);
      assert.ok(!inbox.cases.some(c=>c.id===cert));
      assert.ok(!(await api('official/cases',p)).some(c=>c.id===appeal));
      assert.ok(!(await api('club-requests',p)).some(c=>c.id===request));
      for(const path of [...paths,'reviews','clubs/'+club+'/members','official/'+event])
        await api(path,p,undefined,403);
      await api(contact,p,{},403);
      await api('club-requests/'+request+'/reject',p,{reason:'模拟退回'},403);
      await api('privacy/review',p,decision,403);
      await api('reviews/flag',p,{number:target.number,reason:'模拟复核'},403);
      await api('community/approve',p,reply,403);
      await api('official/'+appeal+'/answer',p,reply,403);
      await api('community/authorize',p,city,403);
      await change(p,target,'add',403);
      await change(p,p,'remove',403);
      for(const action of ['delete','close'])
        assert.match((await api('privacy/'+action,p,confirm,409)).error,/移交平台/);
    }
    assert.deepEqual(await role(teen),{admin:1,role:'player'});
    assert.deepEqual(await role(adult),{admin:0,role:'platform_admin'});
    assert.equal((await one('SELECT decision FROM content_checks WHERE id=?',[pending.id])).decision,'pending');
    assert.equal((await one('SELECT status FROM casework WHERE id=?',[cert])).status,'pending');
    assert.equal((await one('SELECT status FROM casework WHERE id=?',[appeal])).status,'escalated');
    assert.deepEqual(await query('SELECT player_id FROM city_grants WHERE player_id=?',[target.id]),[]);
    assert.equal((await api('me',target)).review_status,'approved');
    // Same session, same role. Completing registration alone restores access.
    await register(adult);
    const me=await api('me',adult);
    assert.equal(me.isPlatformAdmin,true);
    assert.equal(me.platformAdminSuspended,false);
    assert.equal((await listed(adult)).suspended,false);
    for(const path of paths)assert.equal((await api(path,adult)).files[0],proof);
    assert.equal((await api(contact,adult,{})).phone,(await api('me',author)).phone);
    await api('privacy/review',adult,decision);
    await api('community/authorize',adult,city);
    await api('community/approve',adult,reply);
    await api('official/'+appeal+'/answer',adult,reply);
    assert.equal((await one('SELECT status FROM casework WHERE id=?',[appeal])).status,'closed');
    await change(adult,teen,'remove');
    assert.equal((await api('me',teen)).platformAdminSuspended,false);
    await change(reviewer,adult,'remove');
  });

  await t.test('服务重启不自动批准待复核的平台角色，普通历史首登仍按原条件迁移',async()=>{
    const holders=[await account('legacy-flag'),await account('legacy-role'),await account('legacy-both')];
    const player=await account('legacy-player');
    for(const [i,p] of holders.entries()){
      await query("UPDATE players SET admin=?,role=? WHERE id=?",
        [i===1?0:1,i===0?'player':'platform_admin',p.id]);
    }
    const roles=await Promise.all(holders.map(role));
    await query(`UPDATE players SET review_status='pending',review_reason=NULL,reviewed_at=NULL,reviewed_by=NULL
      WHERE id IN (?,?,?,?)`,[...holders,player].map(p=>p.id));
    for(const p of holders)await api('reviews',p,undefined,403);
    await startApi();
    const after=await Promise.all(holders.map(p=>api('me',p)));
    assert.deepEqual(after.map(m=>[m.review_status,m.isPlatformAdmin,m.platformAdminSuspended]),
      holders.map(()=>['pending',false,true]));
    assert.deepEqual(await Promise.all(holders.map(role)),roles);
    assert.equal((await api('me',player)).review_status,'approved');
    for(const p of holders){
      await api('reviews',p,undefined,403);
      assert.equal((await listed(p)).suspended,true);
      const approval='reviews/'+p.id+'/approve';
      await api(approval,reviewer,{},409);
      await api('reapply',p,{real_name:'模拟球员',phone:String(13000800000+p.id),
        gender:'F',city:'徐州市',initial_rating:1350},409);
      // A separate authorized transfer precedes a profile review. Approval
      // alone cannot give back a role that the reviewer explicitly removed.
      await change(reviewer,p,'remove');
      await api(approval,reviewer,{});
      const reviewed=await api('me',p);
      assert.equal(reviewed.review_status,'approved');
      assert.equal(reviewed.isPlatformAdmin,false);
      await api('reviews',p,undefined,403);
      await change(reviewer,p,'add');
      assert.equal((await api('me',p)).isPlatformAdmin,true);
      await change(reviewer,p,'remove');
    }
  });

  await t.test('资料待复核或已退回 · 暂停角色仍可移交，撤权后重新合格不会恢复管理权',async()=>{
    const p=await account('review');
    await change(reviewer,p,'add');
    for(const status of ['pending','rejected']){
      await query('UPDATE players SET review_status=?,review_reason=? WHERE id=?',[status,'模拟复核',p.id]);
      const me=await api('me',p);
      assert.equal(me.isPlatformAdmin,false);
      assert.equal(me.platformAdminSuspended,true);
      assert.equal((await listed(p)).suspended,true);
      await api('reviews',p,undefined,403);
    }
    await change(reviewer,p,'remove');
    await change(reviewer,p,'add',409);
    await query("UPDATE players SET review_status='approved',review_reason=NULL WHERE id=?",[p.id]);
    assert.equal((await api('me',p)).isPlatformAdmin,false);
    assert.equal(await listed(p),undefined);
    await api('reviews',p,undefined,403);
  });

  await t.test('协议变更与撤回 · 旧角色和编号不变，只有明确再次同意才恢复平台权限',async()=>{
    const adult=await account('policy');
    await change(reviewer,adult,'add');
    const original=await role(adult);
    await setPolicy(adult,old);
    assert.equal((await listed(adult)).suspended,true);
    for(const path of ['me','reviews','community/inbox','official/cases']){
      assert.equal((await api(path,adult,undefined,428)).code,'POLICY_REQUIRED');
    }
    await change(adult,adult,'remove',428);
    assert.equal((await api('privacy',adult)).admin,false);
    await api('privacy/decision',adult,{agree:true,playerId:adult.id,policy:consent.policy,previousPolicy:old});
    assert.equal((await api('me',adult)).isPlatformAdmin,true);
    await api('privacy/withdraw',adult,confirm);
    assert.equal(await api('me',adult),null);
    assert.deepEqual(await role(adult),original);
    assert.equal((await listed(adult)).suspended,true);
    adult.token=(await api('auth/wechat',{openid:adult.openid},{rightsOnly:true})).sessionToken;
    assert.equal((await api('privacy',adult)).admin,false);
    await api('reviews',adult,undefined,403);
    await api('privacy/close',adult,confirm,409);
    await api('privacy/accept',adult,consent);
    const me=await api('me',adult);
    assert.equal(me.number,adult.number);
    assert.equal(me.isPlatformAdmin,true);
    assert.equal((await listed(adult)).suspended,false);
    assert.deepEqual(await role(adult),original);
    await change(reviewer,adult,'remove');
  });

  await t.test('审核途中退出登录 · 旧会话不能决定待审内容，重登后须再次确认',async()=>{
    const actor=await account('logout'), author=await account('logout-author');
    await change(reviewer,actor,'add');
    await api('profile',author,{nickname:'审核退出演练'},423);
    const [item]=(await api('privacy',author)).checks;
    const data={confirm:true,decision:'deny',id:item.id};
    let pending, waiting=false;
    await db.beginTransaction();
    try{
      await query('SELECT id FROM players WHERE id=? FOR UPDATE',[actor.id]);
      pending=localGateway(actor.openid)({
        method:'POST',path:'/api/privacy/review',data,
        header:{'Content-Type':'application/json','X-Club-Client':'miniprogram',Authorization:'Bearer '+actor.token}
      });
      for(let i=0;i<120;i++){
        const [sessions]=await db.query('SHOW FULL PROCESSLIST');
        if(sessions.some(s=>/SELECT admin,role,review_status,wechat_openid FROM players .*FOR UPDATE/i.test(s.Info))){
          waiting=true;
          break;
        }
        await delay(5);
      }
      await api('logout',actor,{});
    }finally{
      await db.rollback();
    }
    const result=await pending;
    assert.ok(waiting,'须实际等到原会话的审核请求进入事务');
    assert.equal(result.statusCode,403);
    const read=()=>one('SELECT decision,reviewer FROM content_checks WHERE id=?',[item.id]);
    assert.deepEqual(await read(),{decision:'pending',reviewer:null});
    actor.token=(await api('auth/wechat',{openid:actor.openid},consent)).sessionToken;
    await api('privacy/review',actor,data);
    assert.deepEqual(await read(),{decision:'deny',reviewer:actor.id});
    await change(reviewer,actor,'remove');
  });

  await t.test('授权途中资格失效 · 已进入事务的城市授权、通知和操作记录一并撤销',async()=>{
    const actor=await account('in-flight'), target=await account('in-flight-target');
    await change(reviewer,actor,'add');
    // Reproduce an operation started before the new consent state becomes visible.
    // Hold only the temporary account's privacy row, then observe the final check.
    await db.beginTransaction();
    let grant, waiting=false;
    try{
      await setPolicy(actor,old);
      grant=localGateway(actor.openid)({
        method:'POST',path:'/api/community/authorize',
        data:{number:target.number,province:'江苏省',city:'徐州市',days:1},
        header:{'Content-Type':'application/json','X-Club-Client':'miniprogram',Authorization:'Bearer '+actor.token}
      });
      for(let i=0;i<120;i++){
        const [sessions]=await db.query('SHOW FULL PROCESSLIST');
        if(sessions.some(s=>/SELECT age_band,policy,closed_at FROM player_privacy .*FOR SHARE/i.test(s.Info))){
          waiting=true;
          break;
        }
        await delay(5);
      }
      await db.commit();
    }catch(error){
      await db.rollback();
      throw error;
    }
    const result=await grant;
    assert.ok(waiting,'须实际等到提交前的资格检查');
    assert.equal(result.statusCode,403);
    assert.match(result.data.error,/平台权限已变更/);
    assert.deepEqual(await query('SELECT 1 FROM city_grants WHERE player_id=?',[target.id]),[]);
    assert.deepEqual(await query("SELECT 1 FROM notices WHERE player_id=? AND title='城市赛事管理权限更新'",[target.id]),[]);
    assert.deepEqual(await query("SELECT 1 FROM operations WHERE actor=? AND action='authorize'",[actor.id]),[]);
    assert.equal((await listed(actor)).suspended,true);
    await change(reviewer,actor,'remove');
  });

  await t.test('交叉授权 · 两名平台管理员同时为对方授予独立俱乐部权限，各成功一次且不重复通知',async()=>{
    const a=await account('cross-a'), b=await account('cross-b');
    const jobs=[];
    for(const [actor,target,label] of [[a,b,'甲'],[b,a,'乙']]){
      // Neither grantor owns the club. Both grants rely on platform authority.
      const owner=await account('cross-owner-'+actor.id);
      const club=await insert('INSERT INTO clubs(name,owner_id) VALUES(?,?)',['模拟交叉授权馆'+label,owner.id]);
      await query("INSERT INTO club_details(club_id,kind) VALUES(?,'club')",[club]);
      await query('INSERT INTO club_members(club_id,player_id) VALUES(?,?),(?,?)',[club,owner.id,club,target.id]);
      jobs.push({actor,target,club,path:'clubs/'+club+'/admins/'+target.id+'/'});
    }
    await change(reviewer,a,'add');
    await change(reviewer,b,'add');
    try{
      let pending, overlap=false;
      // Hold the two consent rows until both requests reach their transaction.
      // This exposes opposite actor -> target lock orders even on a fast local DB.
      await db.beginTransaction();
      try{
        await query('SELECT player_id FROM player_privacy WHERE player_id IN (?,?) FOR UPDATE',[a.id,b.id]);
        pending=Promise.allSettled(jobs.map(j=>api(j.path+'grant',j.actor,{})));
        for(let i=0;i<120;i++){
          const [sessions]=await db.query('SHOW FULL PROCESSLIST');
          if(sessions.filter(s=>/FROM (players|player_privacy)\b.*FOR (UPDATE|SHARE)/is.test(s.Info)).length>=2){
            overlap=true;
            break;
          }
          await delay(5);
        }
      }finally{
        await db.rollback();
      }
      for(const result of await pending){
        if(result.status==='rejected')throw result.reason;
        assert.equal(result.value.ok,true);
      }
      assert.ok(overlap,'必须实际观察到双方请求同时等待');
      for(const {actor,target,club,path} of jobs){
        await api(path+'grant',actor,{},409);
        assert.deepEqual(await query('SELECT player_id,granted_by FROM club_admins WHERE club_id=?',[club]),
          [{player_id:target.id,granted_by:actor.id}]);
        assert.deepEqual(await query("SELECT actor,detail FROM operations WHERE action='grant' AND target=?",[club]),
          [{actor:actor.id,detail:{playerId:target.id}}]);
        assert.equal((await one("SELECT COUNT(*) n FROM notices WHERE player_id=? AND title='已获本馆管理权限'",[target.id])).n,1);
        assert.deepEqual((await api('me',target)).clubAdminIds,[club]);
      }
    }finally{
      for(const {actor,club,path} of jobs){
        if(await one('SELECT 1 FROM club_admins WHERE club_id=?',[club]))await api(path+'revoke',actor,{});
      }
      await change(reviewer,a,'remove');
      await change(reviewer,b,'remove');
    }
  });

  await t.test('最后有效管理员 · 暂停或无微信的角色不能接替，两名有效管理员并发自撤只允许一人成功',async()=>{
    const a=await account('last'), b=await account('second');
    const teen=await account('standby-teen',{teen:true});
    const incomplete=await account('standby-incomplete',{registered:false});
    const unlinked=await account('standby-unlinked');
    await change(reviewer,a,'add');
    // Temporarily age the consents of earlier scenarios' assigned accounts, then
    // restore their exact values before the backup-and-restore test.
    const others=await query(`SELECT p.id,v.policy FROM players p JOIN player_privacy v ON p.id=v.player_id
      WHERE (p.admin=1 OR p.role='platform_admin') AND p.id<>? AND v.policy=?`,[a.id,consent.policy]);
    assert.ok(others.length>0);
    try{
      for(const p of others)await setPolicy(p,old);
      await query("UPDATE players SET role='platform_admin' WHERE id IN (?,?)",[teen.id,incomplete.id]);
      await query('UPDATE players SET admin=1,wechat_openid=NULL WHERE id=?',[unlinked.id]);
      await change(a,a,'remove',409);
      assert.equal((await api('me',a)).isPlatformAdmin,true);
      await api('privacy/withdraw',a,confirm);
      assert.equal(await api('me',a),null);
      assert.deepEqual(await role(a),{admin:1,role:'platform_admin'});
      a.token=(await api('auth/wechat',{openid:a.openid},consent)).sessionToken;
      await change(a,b,'add');
      const leave=p=>localGateway(p.openid)({
        method:'POST',path:'/api/community/remove-admin',data:{number:p.number,reason:'模拟同时退出'},
        header:{'Content-Type':'application/json','X-Club-Client':'miniprogram',Authorization:'Bearer '+p.token}
      });
      const results=await Promise.all([leave(a),leave(b)]);
      assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
      for(const [i,p] of [a,b].entries())
        assert.equal((await api('me',p)).isPlatformAdmin,results[i].statusCode===409);
    }finally{
      for(const p of others)await setPolicy(p,p.policy);
    }
    assert.equal((await api('me',reviewer)).isPlatformAdmin,true);
  });
}
