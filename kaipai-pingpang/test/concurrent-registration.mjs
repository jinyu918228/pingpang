// Two independent business processes, one disposable database and simulated WeChat sessions.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {appId,freePort,host,isolatedDatabase,ready,stop} from './isolated-fixture.mjs';
import {loadWechatPages} from './wechat-pages.mjs';

test('首次登记并发与同号确认',async t=>{
  const servers=[];
  const entry=fileURLToPath(new URL('../cloudrun/server.js',import.meta.url));
  const {db,serviceEnv,apiPort,info,temp}=await isolatedDatabase(t,entry,()=>Promise.all(servers.map(stop)));
  const sql=async(q,args=[])=>(await db.execute(q,args))[0];
  const first=async(...args)=>(await sql(...args))[0];
  const ports=[apiPort];
  for(let i=0;i<2;i++){
    if(i)ports.push(await freePort());
    const child=spawn(process.execPath,[entry],{cwd:temp,env:{...serviceEnv,PORT:String(ports[i])},stdio:'pipe'});
    servers.push(child);
    await ready(child,/已启动/,'本机业务服务');
  }
  t.diagnostic('临时 MySQL '+info.version+'，两个本机服务，虚构手机号和独立会话');
  const consent={age:'adult',agree:true,policy:'2.0.4'};
  let serial=0;
  async function account(showModal){
    const n=++serial,uid='synthetic-registration-'+n;
    const memory=new Map(),routes=[];
    let writes=0;
    const callContainer=async({path,method,header,data})=>{
      assert.ok(path.startsWith('/api/'));
      if(path==='/api/reapply')writes++;
      const res=await fetch('http://'+host+':'+ports[n%2]+path,{
        method,body:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(8000),
        headers:{...header,connection:'close','X-WX-APPID':appId,'X-WX-OPENID':uid},
      });
      return {statusCode:res.status,data:await res.json()};
    };
    const {api,auth}=loadWechatPages({
      getAccountInfoSync:()=>({miniProgram:{appId}}),cloud:{callContainer},showModal,
      getStorageSync:k=>memory.get(k),setStorageSync:(k,v)=>memory.set(k,v),removeStorageSync:k=>memory.delete(k),
      showToast(){},switchTab:({url})=>routes.push(url),
    });
    const login=async()=>api('auth/wechat',consent);
    const {playerId:id}=await login();
    const profile={real_name:'模拟球员'+n,phone:String(13000004000+n),gender:'F',city:'徐州市',initial_rating:1350};
    const submit=(overrides={})=>api('reapply',{...profile,...overrides});
    const check=async(status,expected)=>{
      const me=await api('me');
      assert.equal(me.id,id);
      assert.equal(me.number,'QT-'+String(id).padStart(8,'0'));
      assert.equal(me.review_status,status);
      assert.equal(me.phone,expected);
      assert.equal(me.real_name,expected===null?null:profile.real_name);
    };
    const relogin=async(expected)=>{
      await api('logout',{});
      assert.equal((await login()).playerId,id);
      await check('approved',expected);
    };
    return {api,auth,routes,id,profile,submit,check,relogin,writes:()=>writes};
  }
  const group=()=>Promise.all(Array.from({length:5},account));
  const approved={ok:true,review_status:'approved'},prompt={needsPhoneConfirmation:true};

  for(const sync of [false,true]){
    await t.test((sync?'先登录再并发提交':'并发登录后立即提交')+'，60 人各提交一次且重登保留原编号',async()=>{
      for(let i=0;i<12;i++){
        const batch=Array.from({length:5},account);
        if(sync)await Promise.all(batch);
        await Promise.all(batch.map(async pending=>{
          const p=await pending;
          assert.deepEqual(await p.submit(),approved);
          assert.equal(p.writes(),1);
          await p.relogin(p.profile.phone);
        }));
      }
      const counts=await first("SELECT COUNT(*) n, COUNT(DISTINCT phone) phones FROM players WHERE review_status='approved'");
      assert.deepEqual(counts,{n:serial,phones:serial});
    });
  }

  await t.test('两个服务同时收到五个同号账号，只有一个直接登记，其余未确认不落资料',async()=>{
    const batch=await group(),shared={phone:'13000100001'};
    const result=await Promise.all(batch.map(p=>p.submit(shared)));
    const direct=batch.filter((_,i)=>result[i].ok);
    assert.equal(direct.length,1);
    const others=batch.filter(p=>p!==direct[0]);
    for(const p of others){
      assert.deepEqual(result[batch.indexOf(p)],prompt);
      await p.check('incomplete',null);
    }
    for(const flag of [false,'true',1,null])assert.deepEqual(await others[0].submit({...shared,confirm_separate:flag}),prompt);
    await assert.rejects(others[0].submit(shared),{statusCode:429});
    await others[0].check('incomplete',null);
    for(const p of others.slice(1))assert.deepEqual(await p.submit({...shared,confirm_separate:true}),approved);
    for(const p of [direct[0],...others.slice(1)])await p.relogin(shared.phone);
    assert.equal((await first('SELECT COUNT(*) n FROM players WHERE phone=?',[shared.phone])).n,4);
  });

  await t.test('同号登记页先选返回核对，不保存，再选独立登记后两人保留各自编号',async()=>{
    const owner=await account(),dialogs=[];
    const other=await account(async opts=>{
      dialogs.push(opts);
      return {confirm:dialogs.length===2};
    });
    assert.deepEqual(await owner.submit(),approved);
    await other.auth.onLoad();
    other.auth.setData({...other.profile,phone:owner.profile.phone,nickname:''});
    await other.auth.submitProfile();
    assert.equal(other.auth.data.error,'');
    assert.equal(dialogs[0].title,'请核对登记手机号');
    assert.equal(dialogs[0].cancelText,'返回核对');
    assert.equal(other.writes(),1);
    assert.equal(other.routes.length,0);
    await other.check('incomplete',null);
    await other.auth.submitProfile();
    assert.equal(dialogs[1].confirmText,'独立登记');
    assert.equal(other.writes(),3);
    assert.deepEqual(other.routes,['/pages/events/index']);
    assert.notEqual(other.id,owner.id);
    await other.relogin(owner.profile.phone);
    await owner.relogin(owner.profile.phone);
  });

  await t.test('同一账号连续提交两套资料，仅首次成功，第二次不能覆盖',async()=>{
    const p=await account();
    const numbers=[p.profile.phone,'13000100002'];
    const results=await Promise.allSettled(numbers.map(phone=>p.submit({phone})));
    const winner=results.findIndex(r=>r.status==='fulfilled');
    assert.ok(winner>=0);
    assert.deepEqual(results[winner].value,approved);
    assert.equal(results[1-winner].reason?.statusCode,409);
    assert.match(results[1-winner].reason.message,/当前状态无法修改申请/);
    await p.relogin(numbers[winner]);
  });

  await t.test('退回重报换成已用号码须确认，保留待复核和原球员编号',async()=>{
    const p=await account();
    assert.deepEqual(await p.submit(),approved);
    await sql("UPDATE players SET review_status='rejected' WHERE id=?",[p.id]);
    const shared={phone:'13000100001'};
    assert.deepEqual(await p.submit(shared),prompt);
    await p.check('rejected',p.profile.phone);
    assert.deepEqual(await p.submit({...shared,confirm_separate:true}),{ok:true,review_status:'pending'});
    await p.check('pending',shared.phone);
  });

  await t.test('管理员改号与另一人首次登记并发，不能静默写入两个同号账号',async()=>{
    const [admin,owner,newcomer]=await Promise.all([account(),account(),account()]);
    for(const p of [admin,owner])assert.deepEqual(await p.submit(),approved);
    await sql("UPDATE players SET admin=1,role='platform_admin' WHERE id=?",[admin.id]);
    const {id}=await owner.api('community/identity',{detail:'演练更正电话'});
    const change=phone=>admin.api('community/approve',{id,reply:'已核实',real_name:owner.profile.real_name,phone});
    const number=newcomer.profile.phone;
    const [edited,registered]=await Promise.allSettled([change(number),newcomer.submit()]);
    assert.equal(registered.status,'fulfilled');
    if(edited.status==='fulfilled'){
      assert.deepEqual(registered.value,prompt);
      await newcomer.check('incomplete',null);
      await owner.relogin(number);
    }else{
      assert.equal(edited.reason.statusCode,409);
      assert.match(edited.reason.message,/已有其他账号使用/);
      assert.deepEqual(registered.value,approved);
      await newcomer.relogin(number);
      await owner.check('approved',owner.profile.phone);
      assert.equal((await change('13000100003')).ok,true);
      await owner.relogin('13000100003');
    }
    assert.equal((await first('SELECT COUNT(*) n FROM players WHERE phone=?',[number])).n,1);
  });

  await t.test('不同号码即使共用同一把锁，也不会误报同号',async()=>{
    const [a,b]=await Promise.all([account(),account()]);
    const slots=new Map();
    for(let i=0;i<=4096;i++){
      const phone=String(13000200000+i);
      const key=createHash('sha256').update(phone).digest('hex').slice(0,3);
      if(slots.has(key)){
        const other=slots.get(key);
        assert.deepEqual(await Promise.all([a.submit({phone}),b.submit({phone:other})]),[approved,approved]);
        await a.relogin(phone);
        await b.relogin(other);
        return;
      }
      slots.set(key,phone);
    }
    assert.fail('未构造出锁冲突样本');
  });

  await t.test('申请排队期间退出登录，旧请求不落资料，重登可提交',async()=>{
    const p=await account();
    let pending,waiting=false;
    await db.beginTransaction();
    try{
      await sql('SELECT id FROM players WHERE id=? FOR UPDATE',[p.id]);
      pending=Promise.allSettled([p.submit()]);
      for(let i=0;i<200;i++){
        const [sessions]=await db.query('SHOW FULL PROCESSLIST');
        if(sessions.some(s=>/SELECT review_status,phone FROM players .*FOR UPDATE/i.test(s.Info))){
          waiting=true;
          break;
        }
        await delay(5);
      }
      await p.api('logout',{});
    }finally{await db.rollback();}
    const [outcome]=await pending;
    assert.ok(waiting,'须先观察到申请在等待锁');
    assert.equal(outcome.reason?.statusCode,403);
    assert.equal((await p.api('auth/wechat',consent)).playerId,p.id);
    await p.check('incomplete',null);
    assert.deepEqual(await p.submit(),approved);
    await p.relogin(p.profile.phone);
  });
});
