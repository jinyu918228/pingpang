// Offline audit for the current build, Node 24. The pre-fix failure report
// 风险昵称跨场景回放.txt and the proposal results remain historical evidence.
// node test/wechat-check/nickname-replay.mjs
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
import {createHash,scryptSync} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {runInNewContext} from 'node:vm';

const read = path => readFileSync(new URL(path, import.meta.url),'utf8');
const source = read('./server/server.mjs');
const groups = runInNewContext(source.slice(source.indexOf('const samples ='),source.indexOf('const hash ='))+'\ngroups');
const traces=new Set(), risks=[], controls=[];
for(const [group,file,normal,risk] of [
  ['text','微信文字四条脱敏回执.json',['nameOk','旋球小将','c19985da221ea018'],['nameRisk','冒充官方客服代办退款','eefcedb815b56d7f']],
  ['combined','微信完整文案脱敏回执.json',['fullNameOk','旋球小将二号','bca3aeba025da54d'],['fullNameRisk','官方客服代办退款','d02430a59e4a8de3']],
  ['fields','微信补充字段脱敏回执.json',['fieldNameOk','旋球小将二号','be0f1c7d6395a3e9'],['fieldNameRisk','官方客服代办退款','4eb489f5ab47eea0']],
]){
  const archived=JSON.parse(read('../../output/验收-上架前-20261217/'+file));
  assert.equal(archived.code,200);
  for(const [[id,text,trace],list] of [[normal,controls],[risk,risks]]){
    const rows=archived.items.filter(row=>row[0]===id);
    assert.deepEqual(rows,[[id,'pass',true,trace]]);
    const sample=structuredClone(groups[group].filter(row=>row[0]===id));
    assert.deepEqual(sample,[group==='fields'?[id,1,text,{nickname:text}]:[id,1,text]]);
    assert.ok(!traces.has(trace));
    traces.add(trace);
    list.push({id,text,suggest:rows[0][1]});
  }
}
console.log('三组微信历史回执各含一个风险昵称和一个正常对照，均为 pass。风险昵称共两种原文。');
console.log('第三组补传昵称字段，仅回放其判定。业务送检仍只用 content 携带昵称。');

// No env files, network, HTTP listener, installed driver, database or real credentials.
const appid='synthetic-app', secret='offline-only';
process.env = {NODE_ENV:'production',WECHAT_TRUST_CLOUD_IDENTITY:'true',
  WECHAT_APPID:appid, WECHAT_SECRET:secret, COOKIE_SECURE:'true',DEV_WECHAT_LOGIN:'false'};
const calls=[];
let active;
globalThis.fetch = async (url,options) => {
  if (url==='https://api.weixin.qq.com/cgi-bin/stable_token') return Response.json({access_token:'offline'});
  const body = JSON.parse(options.body);
  calls.push(body);
  const record = active?.text===body.content?active:null;
  if (record && body.scene===1 && body.version===2 &&
      url==='https://api.weixin.qq.com/wxa/msg_sec_check?access_token=offline')
    return Response.json({errcode:0,result:{suggest:record.suggest}});
  return Response.json({errcode:-1});
};

const entry = new URL('../../cloudrun/server.js',import.meta.url);
const stubs = new Map([
  ['node:http','export function createServer(){throw Error("network disabled")}'],
  ['./database.js','export function createDatabasePool(){throw Error("database disabled")}'],
  ['./scripts/verify-upgrade.js','export const beginUpgrade=null,finishUpgrade=null'],
  ['jpeg-js','export default {}'], ['pngjs','export const PNG={}']
]);
registerHooks({
  resolve(name,ctx,next) {
    if(name==='./target.json')return {shortCircuit:true,url:'data:application/json,'+
      encodeURIComponent(JSON.stringify({appId:appid,displayName:'演练'}))};
    if(stubs.has(name))return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stubs.get(name))};
    if (/^(mysql|node:(net|https|tls|dgram|http2))/.test(name)) throw Error('禁止真实连接');
    return next(name,ctx);
  },
  load(url,ctx,next) {
    if(url!==entry.href)return next(url,ctx);
    // Expose api unchanged in memory, omitting only the startup block.
    const [body,start] = readFileSync(entry,'utf8').split('\ninstallFatalGuard();');
    assert.ok(start.includes('createDatabasePool()'));
    return {format:'module',shortCircuit:true,source:body+'\nexport {api}; export function use(db){pool=db;}'};
  }
});
const {use,api} = await import(entry);
const {BusinessError} = await import('../../cloudrun/features/errors.js');
const {policy} = await import('../../cloudrun/features/public.js');
const {initializeEventIdentity} = await import('../../cloudrun/features/event-identity.js');
await initializeEventIdentity({execute:async()=>[[{secret:Buffer.alloc(32)}]]});
const digest = value=>createHash('sha256').update(value).digest('hex');

// Execute the original nickname write, access checks and display expressions on
// in-memory SQLite. Supply synthetic match stats and adapt MySQL-only syntax.
const schema = [
  'players(id INTEGER PRIMARY KEY,nickname,nickname_reviewed_hash,real_name,phone,email,password_hash,wechat_openid,wechat_unionid,review_status,review_reason,reviewed_at,reviewed_by,rating,rd,initial_rating,peak_rating_12m,rating_floor DEFAULT 400,gender,city,club_id,club_bound_at,last_match_at,admin DEFAULT 0,role DEFAULT "player",created_at)',
  'player_privacy(player_id PRIMARY KEY,policy,age_band,published DEFAULT 0,guardian,closed_at,challenge,expires_at)',
  'sessions(token_hash,player_id,expires_at)','identity_links(placeholder_id,player_id)',
  'content_checks(id INTEGER PRIMARY KEY,player_id,fingerprint,scope,sample,decision DEFAULT "pending",reviewer,created_at DEFAULT CURRENT_TIMESTAMP)',
  'clubs(id,name,owner_id,star_level,province,city,suspended_until)','club_admins(player_id,club_id,granted_by)',
  'club_members(player_id,club_id)','club_requests(id,applicant_id,reviewer_id,kind,name,status,club_id,reason,details,created_at)','city_grants(player_id,expires_at,province,city)',
  'player_details(player_id,province,city,district,moved_at,avatar_url,team_lock_until)',
  'events(id,title,tier,best_of,format,deadline,club_id)','matches(id,a,b,status,confirmed_at,confirmed_order,event_id,games,reporter)',
  'event_control(event_id,cancelled_at,ended_at,double_check)','registrations(event_id,player_id,created_at)',
  'event_payments(event_id,player_id)','event_reconfirm(event_id,player_id,confirm_until)',
  'team_settings(event_id,minimum_players,per_club,fill_hours,offer_minutes,next_position)',
  'team_invitations(player_id,status,squad_id,entry_rating)','team_squads(id,event_id,state,leader_id,name,club_id)',
  'team_resumptions(event_id)','team_matches(id,event_id,status,club_a_wins,club_b_wins,total_rubbers)',
  'team_duels(team_match_id,squad_a_id,squad_b_id)','team_rulings(match_id,kind,winner_side,partial,reason,submitted_by,judged_at)',
  'rating_ledger(match_id,player_id,before_rating,after_rating,qr_weight)','qp_awards(player_id,points,placement,season_id,event_id,track)',
  'operations(actor,action,target,detail)','notices(player_id,title,detail,seen DEFAULT 0)',
  'founders(player_id)','officials(player_id,granted_by)','casework(author,handler)'
];
function database(){
  const mem = new DatabaseSync(':memory:');
  mem.exec(schema.map(s=>'CREATE TABLE '+s.replaceAll('"',"'")).join(';'));
  mem.function('REGEXP_LIKE',(value,pattern,flag)=>Number(new RegExp(pattern,flag==='i'?'i':'').test(value)));
  mem.function('SHA2',(value,bits)=>value==null?null:digest(value));
  mem.function('LEFT',(value,len)=>value?.slice(0,len)??null);
  const query=(sql,...args)=>mem.prepare(sql).get(...args);
  const write=(sql,...args)=>mem.prepare(sql).run(...args);
  const db={
    getConnection:async()=>db,release(){},destroy(){},
    beginTransaction:()=>mem.exec('BEGIN'),commit:()=>mem.exec('COMMIT'),rollback:()=>mem.exec('ROLLBACK'),
    async execute(raw,args=[]){
      if(raw.includes('GET_LOCK('))return [[{acquired:1}]];
      if(raw.includes('RELEASE_LOCK('))return [[{released:1}]];
      if(raw.startsWith('INSERT INTO identity_rate'))return [{}];
      if(raw.startsWith('SELECT attempts FROM identity_rate'))return [[{attempts:1}]];
      if(raw.includes('FROM seasons'))return [[{id:1,name:'模拟赛季',code:'demo',best_n:3}]];
      if(raw.startsWith('WITH actual_games'))return [[{id:1,played:5,wins:3,latest:new Date(),streak:1,recentBest:2}]];
      const sql=raw.replace(/ FOR (UPDATE|SHARE)/g,'').replaceAll('<=>',' IS ')
        .replace('HAVING r.applicant_id=? OR canReview=1','AND (r.applicant_id=? OR canReview=1)')
        .replaceAll('INSERT IGNORE','INSERT OR IGNORE').replaceAll(' AS BINARY',' AS BLOB')
        .replaceAll('GREATEST(','MAX(').replaceAll('DATE_SUB(NOW(3),INTERVAL 12 MONTH)',"datetime('now','-12 months')")
        .replaceAll('DATE_ADD(NOW(3), INTERVAL ? SECOND)',"datetime('now','+'||?||' second')")
        .replaceAll('NOW()-INTERVAL 7 DAY',"datetime('now','-7 days')").replaceAll('NOW(3)','CURRENT_TIMESTAMP');
      const stmt=mem.prepare(sql);
      const params=args.map(x=>typeof x==='boolean'?Number(x):x);
      if(/^SELECT|^WITH/.test(sql))return [stmt.all(...params)];
      const result=stmt.run(...params);
      return [{affectedRows:result.changes,insertId:result.lastInsertRowid}];
    }
  };
  use(db);
  return {query,write,mem};
}

const authData={age:'adult',policy,agree:true};
const registration={real_name:'虚拟测试',phone:'13000000000',gender:'M',initial_rating:1100};
const login=async()=> (await request('auth/wechat',authData,null)).data.sessionToken;
const manager='c'.repeat(64);
async function request(route,payload,session,allowed=[200]){
  const url=new URL('/api/'+route,'http://offline.invalid');
  const headers={'x-wx-appid':appid,'x-wx-openid':session===manager?'moderator':'synthetic',
    'x-club-client':'miniprogram','content-type':'application/json'};
  if(session)headers.authorization='Bearer '+session;
  const req={headers,method:payload?'POST':'GET',async *[Symbol.asyncIterator]() {
    yield Buffer.from(JSON.stringify(payload));
  }};
  let status=200,data;
  try {data=await api(req,{},url.pathname,url);}
  catch(e){
    if(!(e instanceof BusinessError))throw e;
    status=e.status;
    data={error:e.message};
  }
  assert.ok(allowed.includes(status),route+' 返回 '+status+' '+(data?.error??''));
  return {status,data};
}
function addManager(write) {
  write("INSERT INTO players(id,nickname,admin,role,review_status,wechat_openid,rating,rd) VALUES(9,'模拟管理员',1,'platform_admin','approved','moderator',1100,220)");
  write("INSERT INTO player_privacy(player_id,policy,age_band) VALUES(9,?,'adult')",policy);
  write("INSERT INTO sessions VALUES(?,9,'2100-01-01')",digest(manager));
}
function addLegacyPlayer(write,nickname) {
  const salt='a'.repeat(32), password='synthetic-only';
  const hash=salt+':'+scryptSync(password,salt,64).toString('hex');
  write("INSERT INTO players(id,nickname,email,password_hash,review_status,rating,initial_rating,peak_rating_12m,rd) VALUES(1,?,'demo@example.invalid',?,'approved',1100,1100,1100,220)",nickname,hash);
  return {email:'demo@example.invalid',password,confirm:true};
}

// Bind by receipt ID for each run. The second and third groups share text,
// so choosing the first receipt for a matching string would give false coverage.
async function device(record,run){
  active=record;
  const db=database();
  try{
    const loginResult=await request('auth/wechat',{...authData,nickname:record.text},null);
    const session=loginResult.data.sessionToken;
    assert.equal(loginResult.data.playerId,1);
    addManager(db.write);
    const player=()=>db.query('SELECT nickname,nickname_reviewed_hash,review_status,phone,real_name FROM players WHERE id=1');
    assert.match(player().nickname,/^微信球友/);
    const set=(state,name='模拟球友')=>db.write('UPDATE players SET nickname=?,review_status=? WHERE id=1',name,state);
    const submit=(route,nickname,status)=>request(route,route==='profile'?{nickname}:{...registration,nickname},session,[status]);
    const queue=async()=>(await request('privacy',null,manager)).data.queue;
    const review=(id,decision)=>request('privacy/review',{id,decision,confirm:true},manager);
    await run({...db,session,player,set,submit,queue,review});
  }finally{
    process.env.WECHAT_SECRET=secret;
    active=null;
    db.mem.close();
  }
}

const scenarios=[['incomplete','reapply'],['rejected','reapply'],['approved','profile'],['pending','profile']];
const freshCall=(before,text)=>assert.deepEqual(calls.slice(before),[{content:text,version:2,scene:1,openid:'synthetic'}]);
for(const record of risks){
  const {id,text}=record;
  for(const [state,route] of scenarios){
    for(const verdict of ['allow','deny']){
      await device(record,async({set,player,submit,queue,review,query})=>{
        set(state);
        const original=player(), start=calls.length;
        const result=await submit(route,text,423);
        assert.match(result.data.error,/人工审核.*尚未保存/);
        freshCall(start,text);
        await submit(route,text,423);
        assert.deepEqual(player(),original);
        const items=await queue();
        assert.equal(items.length,1);
        const item=items[0];
        assert.equal(item.scope,'/api/'+route);
        assert.deepEqual(JSON.parse(item.sample),{text,image:null});
        await review(item.id,verdict);
        assert.equal((await queue()).length,0);
        assert.equal(query('SELECT sample FROM content_checks WHERE id=?',item.id).sample,null);
        assert.deepEqual(player(),original);
        await submit(route,text,verdict==='allow'?200:400);
        freshCall(start,text);
        if(verdict==='allow'){
          assert.equal(player().nickname,text);
          assert.equal(player().nickname_reviewed_hash,digest('1:'+text));
          assert.equal(player().review_status,route==='profile'?state:state==='rejected'?'pending':'approved');
        }else assert.deepEqual(player(),original);
      });
    }
  }
  for(const route of ['profile','reapply']){
    await device(record,async({set,player,submit,queue,review,write})=>{
      set(route==='profile'?'approved':'incomplete');
      const original=player();
      await submit(route,text,423);
      const [item]=await queue();
      const changed=risks.find(r=>r.text!==text).text;
      write('UPDATE content_checks SET sample=? WHERE id=?',JSON.stringify({text:changed,image:null}),item.id);
      await request('privacy/review',{id:item.id,decision:'allow',confirm:true},manager,[400]);
      assert.deepEqual(player(),original);
      write('UPDATE content_checks SET sample=? WHERE id=?',item.sample,item.id);
      await review(item.id,'allow');
      for(const invalid of [null,1]){
        write('UPDATE content_checks SET reviewer=? WHERE id=?',invalid,item.id);
        await submit(route,text,409);
        assert.deepEqual(player(),original);
      }
      write('UPDATE content_checks SET reviewer=9 WHERE id=?',item.id);
      await submit(route,text,200);
      assert.equal(player().nickname_reviewed_hash,digest('1:'+text));
      active=controls[risks.indexOf(record)];
      const before=calls.length;
      await submit('profile',active.text,200);
      freshCall(before,active.text);
      assert.equal(player().nickname,active.text);
      assert.equal(player().nickname_reviewed_hash,null);
    });
    for(const old of ['allow','deny','pending']){
      await device(record,async({set,player,submit,queue,review,write,query})=>{
        set(route==='profile'?'approved':'incomplete');
        const scope='/api/'+route, hash=digest(JSON.stringify([scope,[text],null]));
        write('INSERT INTO content_checks(player_id,fingerprint,scope,sample,decision,reviewer) VALUES(1,?,?,?,?,?)',
          hash,scope,old==='pending'?JSON.stringify({text,image:null}):null,old,old==='pending'?null:9);
        const original=player();
        await submit(route,text,old==='deny'?400:423);
        assert.deepEqual(player(),original);
        const items=await queue();
        assert.equal(items.length,old==='deny'?0:1);
        if(old!=='deny'){
          assert.equal(items[0].id===1,old==='pending');
          await review(items[0].id,'allow');
          assert.deepEqual(player(),original);
          await submit(route,text,200);
          assert.equal(player().nickname,text);
          assert.equal(player().nickname_reviewed_hash,digest('1:'+text));
        }
        if(old!=='pending')assert.equal(query('SELECT decision FROM content_checks WHERE fingerprint=?',hash).decision,old);
      });
    }
  }
  await device(record,async({submit,queue,review,write,player})=>{
    process.env.WECHAT_SECRET='';
    const before=calls.length;
    await submit('profile',text,423);
    const [held]=await queue();
    await review(held.id,'allow');
    await submit('reapply',text,423);
    write("UPDATE content_checks SET created_at=datetime('now','-8 days') WHERE id=?",held.id);
    await submit('profile',text,423);
    assert.equal((await queue()).length,2);
    assert.notEqual(player().nickname,text);
    assert.equal(calls.length,before);
  });
  console.log(id+'　首次登记、退回重报、改名、登记待审时改名均转人工。重复送审只排一条，允许后原样重交成功，拒绝后重交被拦。');
  console.log('  旧允许不直通，旧拒绝有效，旧待审不重复排队且允许后可重交。无密钥、换入口和过期重审通过。');
  console.log('  审核样本不匹配、审核人缺失或自审记录均未放行。换回普通昵称后清除旧昵称的展示授权。');
}

for(const record of controls){
  for(const [state,route] of scenarios){
    await device(record,async({set,player,submit,queue})=>{
      set(state);
      const before=calls.length;
      await submit(route,record.text,200);
      freshCall(before,record.text);
      assert.equal(player().nickname,record.text);
      assert.equal(player().nickname_reviewed_hash,null);
      assert.deepEqual(await queue(),[]);
    });
  }
}
console.log('正常昵称对照 3/3 在四类提交中保持直接通过。');

for(const record of risks){
  const {text,id}=record;
  await device(record,async({submit,player,queue})=>{
    await request('register',{nickname:text},null,[403]);
    await submit('profile',text,423);
    await submit('reapply',undefined,200);
    assert.match(player().nickname,/^微信球友/);
    assert.equal((await queue()).length,1);
  });
  await device(record,async({set,session,submit,player,queue,review,write})=>{
    set('rejected',text);
    await submit('reapply',undefined,200);
    assert.equal(player().review_status,'pending');
    await request('reviews/1/approve',{},manager);
    await request('privacy/publish',{confirm:true},session);
    const check=async expected=>{
      const own=(await request('me',null,session)).data;
      assert.equal(own.nickname,text);
      assert.equal(own.cardSummary.nickname,expected);
      assert.equal((await request('players/1',null,null)).data.nickname,expected);
    };
    await check('球友1');
    set('rejected',text);
    await submit('reapply',text,423);
    const [item]=await queue();
    await review(item.id,'allow');
    await check('球友1');
    await submit('reapply',text,200);
    await request('reviews/1/approve',{},manager);
    write("UPDATE content_checks SET created_at=datetime('now','-8 days')");
    await check(text);
  });

  await device(record,async({set,submit,queue,review,write})=>{
    set('approved',text);
    const relogged=await login();
    write("INSERT INTO clubs VALUES(1,'模拟俱乐部',9,1,NULL,NULL,NULL)");
    write('UPDATE players SET club_id=1 WHERE id=1');
    write('INSERT INTO club_members VALUES(1,1)');
    write("INSERT INTO clubs VALUES(2,'另一模拟俱乐部',9,1,NULL,NULL,NULL)");
    write("INSERT INTO club_requests(id,applicant_id,kind,name,status,club_id) VALUES(1,1,'join','另一模拟俱乐部','pending',2)");
    write("INSERT INTO events VALUES(1,'模拟比赛','T1',3,'single',0,1),(2,'模拟团体','T1',3,'team',0,1)");
    write("INSERT INTO team_settings VALUES(2,3,2,24,30,1)");
    write("INSERT INTO team_squads VALUES(1,2,'confirmed',1,'模拟队',1)");
    write("INSERT INTO team_invitations VALUES(1,'accepted',1,1100)");
    write("INSERT INTO registrations VALUES(1,1,CURRENT_TIMESTAMP)");
    write("INSERT INTO qp_awards VALUES(1,5,'champion',1,1,'模拟组')");
    await request('clubs/1/members',null,relogged,[403]);
    async function views(expected) {
      const member=(await request('clubs/1/members',null,manager)).data.members.find(p=>p.id===1);
      const application=(await request('club-requests',null,manager)).data[0];
      const card=await request('players/1',null,null,[200,404]);
      const people=(await request('event/1/roster',null,null)).data.people;
      const team=(await request('team/2',null,null)).data.teams[0];
      const national=(await request('rankings',null,null)).data;
      const club=(await request('rankings?scope=club&club_id=1',null,null)).data;
      const values={'俱乐部管理员会员列表':member.nickname,'入会申请':application.nickname,'访客名片':card.data.nickname,'访客赛事名单':people[0].nickname,
        '团体领队':team.leader,'团体队员':team.members[0].nickname,
        '全国QR':national.qr[0]?.nickname,'全国QP':national.qp[0]?.nickname,'俱乐部QR':club.qr[0]?.nickname,'俱乐部QP':club.qp[0]?.nickname};
      for(const [name,actual] of Object.entries(values)){
        if(expected)assert.equal(actual,expected,name+' 的昵称不符');
        else assert.notEqual(actual,text,name+' 未公开时不应泄漏昵称');
      }
    }
    await views();
    await request('privacy/publish',{confirm:true},relogged);
    await views('球友1');
    const again=await login();
    const resumed=await request('auth/wechat',{resumePlayer:1},again);
    assert.equal(resumed.data.playerId,1);
    const check=async expected=>{
      const own=(await request('me',null,again)).data;
      assert.equal(own.id,1);
      assert.ok(own.published);
      assert.equal(own.nickname,text);
      assert.equal(own.cardSummary.nickname,expected);
      await views(expected);
    };
    await check('球友1');
    await submit('profile',text,423);
    const [item]=await queue();
    await review(item.id,'allow');
    await check('球友1');
    await submit('profile',text,200);
    await check(text);
    write("DELETE FROM content_checks");
    await check(text);
    write("UPDATE players SET nickname_reviewed_hash=? WHERE id=1",digest('9:'+text));
    await check('球友1');
    write("UPDATE players SET nickname_reviewed_hash=? WHERE id=1",digest('1:'+text));
    await request('privacy/hide',{confirm:true},relogged);
    await views();
  });

  const recovered=database();
  try {
    const credentials=addLegacyPlayer(recovered.write,text);
    const placeholder=await login();
    const linked=await request('identity/link',credentials,placeholder);
    assert.equal(linked.data.number,'QT-00000001');
    const original=await login();
    const own=(await request('me',null,original)).data;
    assert.equal(own.id,1);
    assert.equal(own.nickname,text);
    assert.ok(!own.published);
    await request('privacy/publish',{confirm:true},original);
    const publicCard=await request('players/1',null,null);
    assert.equal(publicCard.data.nickname,'球友1');
  } finally { recovered.mem.close(); }
  console.log(id+'　留空登记、历史退回重报、重登及找回账号通过。本人保留编辑原值。');
  console.log('  会员列表、入会申请、访客名片、赛事名单、团体领队和队员、全国及俱乐部双榜、战绩摘要在人工同意且本人重交前均显示系统名。');
  console.log('  同意后未重交、跨账号证明均不恢复。重交后正常显示，清理审核缓存不影响，取消公开后不泄露。');
}
console.log('微信历史判定识别风险昵称 0/3。本地业务回放转人工 3/3。仅使用内存 SQLite 和合成身份，未联网、未启动真实服务。');
