// Standalone local business audit, Node 24. No network, local server, cloud
// login, external database or filesystem output. Test images have no user data.
// node --disable-warning=ExperimentalWarning test/wechat-check/image-replay.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {imageFixtures} from './image-fixtures.mjs';
import {jpeg as existingImage} from '../image-fixtures.mjs';

const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const appid='synthetic-app';
process.env={NODE_ENV:'production',WECHAT_TRUST_CLOUD_IDENTITY:'true',WECHAT_APPID:appid,
  WECHAT_SECRET:'offline-only',COOKIE_SECURE:'true',DEV_WECHAT_LOGIN:'false'};
let attempts=0;
globalThis.fetch=async()=>{attempts++; throw Error('禁止联网');};
const entry = new URL('../../cloudrun/server.js',import.meta.url);
const stubs = new Map([
  ['node:http','export function createServer(){throw Error("network disabled")}'],
  ['./database.js','export function createDatabasePool(){throw Error("database disabled")}'],
  ['./scripts/verify-upgrade.js','export const beginUpgrade=null,finishUpgrade=null'],
]);
registerHooks({
  resolve(name,ctx,next) {
    if(name==='./target.json')return {shortCircuit:true,url:'data:application/json,'+
      encodeURIComponent(JSON.stringify({appId:appid,displayName:'演练'}))};
    if(stubs.has(name))return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stubs.get(name))};
    if (/^(mysql|(?:node:)?(?:net|https|tls|dgram|http2|dns|http$))/.test(name)) throw Error('禁止真实连接');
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

const {cleanPublicImage}=await import('../../cloudrun/features/public-image.js');
const images=imageFixtures();
const manifest=read('./server/private-images.mjs');
const batch=JSON.parse(read('../../output/验收-上架前-20261217/微信图片受理待判定.json'));
assert.equal(batch.code,200);
const ids=['avatarOk','avatarRisk','posterOk','posterRisk'];
assert.deepEqual(Object.keys(images),ids);
assert.deepEqual(batch.items.map(r=>r[0]),ids);
const accepted=new Set();
for(const [id,state,gateway,trace] of batch.items){
  assert.equal(state,'pending');
  assert.equal(gateway,true);
  assert.match(trace,/^[a-f0-9]{16}$/);
  assert.ok(!accepted.has(trace));
  accepted.add(trace);
  assert.ok(manifest.includes(id+":'"+digest(images[id])+"'"),'样本与送检服务固定摘要不一致');
}
console.log('四份合成图片与送检服务固定摘要一致，受理记录逐项匹配。此处仅验证业务流程，不推断微信判定。');

// Empty, process-private SQLite. Only unrelated season and match statistics
// are synthetic query answers. Image, review, consent and session SQL runs here.
const schema=[
  'players(id INTEGER PRIMARY KEY,nickname,nickname_reviewed_hash,real_name,phone,wechat_openid,review_status,review_reason,rating,rd,initial_rating,peak_rating_12m,rating_floor,gender,city,club_id,club_bound_at,last_match_at,admin,role,created_at)',
  'player_privacy(player_id PRIMARY KEY,policy,age_band,published,guardian,closed_at)',
  'sessions(token_hash,player_id,expires_at)','identity_links(placeholder_id)',
  'content_checks(id INTEGER PRIMARY KEY,player_id,fingerprint,scope,sample,decision DEFAULT "pending",reviewer,created_at DEFAULT CURRENT_TIMESTAMP)',
  'player_details(player_id PRIMARY KEY,avatar_url)',
  'clubs(id,name,owner_id,star_level,province,city,suspended_until)',
  'events(id,title,tier,best_of,format,deadline,starts_at,club_id,capacity)',
  'event_details(event_id PRIMARY KEY,original_start,poster,revision,changed_at)',
  'event_control(event_id,cancelled_at,ended_at,double_check)','registrations(event_id,player_id,created_at)',
  'event_payments(event_id,player_id)','event_reconfirm(event_id,player_id,confirm_until)',
  'team_settings(event_id)','team_invitations(player_id,squad_id,status)','team_squads(id,event_id,state)',
  'live_sessions(event_id,opened_at,ended_at)','draw_events(event_id,ended_at,phase)','event_wait_rules(event_id,offer_minutes)',
  'matches(id,a,b,status,confirmed_at,confirmed_order,event_id,games,reporter)',
  'rating_ledger(match_id,player_id,before_rating,after_rating,qr_weight)','qp_awards(player_id,points,placement,season_id,event_id,track)',
  'operations(actor,action,target,detail)',
];
const author=1, reviewer=2, observer=3;
const token=id=>String(id).repeat(64);
const openid=id=>'synthetic-user-'+id;
function database(previous){
  const mem=new DatabaseSync(':memory:');
  mem.exec('PRAGMA temp_store=MEMORY');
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
      if(raw.includes('FROM seasons'))return [[{id:1,name:'模拟赛季',code:'demo',best_n:3}]];
      if(raw.startsWith('WITH actual_games'))return [[{id:1,played:5,wins:3,latest:new Date(),streak:1,recentBest:2}]];
      // MySQL locking, functions, upsert and joined delete syntax.
      const sql=raw.replace(/ FOR (UPDATE|SHARE)/g,'').replaceAll('<=>',' IS ')
        .replaceAll('INSERT IGNORE','INSERT OR IGNORE').replaceAll(' AS BINARY',' AS BLOB')
        .replaceAll('GREATEST(','MAX(').replaceAll('DATE_SUB(NOW(3),INTERVAL 12 MONTH)',"datetime('now','-12 months')")
        .replaceAll('NOW()-INTERVAL 7 DAY',"datetime('now','-7 days')").replaceAll('NOW(3)','CURRENT_TIMESTAMP')
        .replace('ON DUPLICATE KEY UPDATE poster=?','ON CONFLICT(event_id) DO UPDATE SET poster=?')
        .replace(/^DELETE r FROM registrations r JOIN event_reconfirm q\s+ON r.event_id=q.event_id AND r.player_id=q.player_id\s+WHERE r.event_id=\? AND q.confirm_until <= CURRENT_TIMESTAMP$/,
          'DELETE FROM registrations AS r WHERE r.event_id=? AND EXISTS(SELECT 1 FROM event_reconfirm q WHERE r.event_id=q.event_id AND r.player_id=q.player_id AND q.confirm_until<=CURRENT_TIMESTAMP)');
      const stmt=mem.prepare(sql);
      const params=args.map(x=>typeof x==='boolean'?Number(x):x);
      if(/^SELECT|^WITH/.test(sql))return [stmt.all(...params)];
      const result=stmt.run(...params);
      return [{affectedRows:result.changes,insertId:result.lastInsertRowid}];
    }
  };
  use(db);
  for(const id of [author,reviewer,observer]){
    const admin=Number(id!==observer);
    write("INSERT INTO players(id,nickname,wechat_openid,review_status,rating,initial_rating,peak_rating_12m,rd,admin,role) VALUES(?,?,?,'approved',1100,1100,1100,220,?,?)",
      id,'合成账号'+id,openid(id),admin,admin?'platform_admin':'player');
    write("INSERT INTO player_privacy(player_id,policy,age_band,published) VALUES(?,?,'adult',1)",id,policy);
    write("INSERT INTO sessions VALUES(?,?,'2100-01-01')",digest(token(id)),id);
  }
  write('INSERT INTO player_details(player_id,avatar_url) VALUES(1,?)',previous);
  write("INSERT INTO events VALUES(1,'合成测试赛','T1',3,'singles','2099-01-01','2099-01-02',NULL,8)");
  write("INSERT INTO event_details(event_id,original_start,poster) VALUES(1,'2099-01-02',?)",previous);
  write('INSERT INTO registrations VALUES(1,1,CURRENT_TIMESTAMP)');
  return {mem,query};
}

async function request(route,user,payload,expected=200){
  const url=new URL('/api/'+route,'http://offline.invalid');
  const headers={'x-wx-appid':appid,'x-wx-openid':openid(user||0),
    'x-club-client':'miniprogram','content-type':'application/json'};
  if(user)headers.authorization='Bearer '+token(user);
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
  assert.equal(status,expected,route+' 返回 '+status+' '+(data?.error??''));
  return data;
}

const photo=image=>'photo/avatar/1/'+digest(image).slice(0,16);
function sameImage(actual,expected,label){
  // Keep image data out of diagnostics, too.
  assert.ok(actual===expected,label);
}
async function exercise(id,previous,decision){
  const avatar=id.startsWith('avatar');
  const route=avatar?'community/avatar':'event/1/poster';
  const image='data:image/jpeg;base64,'+images[id].toString('base64');
  const cleaned=cleanPublicImage(image);
  assert.ok(cleaned && cleaned!==previous);
  const submit=status=>request(route,author,avatar?{url:image}:{poster:image},status);
  const {mem,query}=database(previous);
  try{
    const storage=()=>query(avatar?'SELECT avatar_url AS img FROM player_details WHERE player_id=1':
      'SELECT poster AS img FROM event_details WHERE event_id=1').img;
    async function checkPublic(expected){
      sameImage(storage(),expected,'正式字段不符合预期');
      if(avatar){
        const card=await request('players/1');
        assert.equal(card.published,true);
        sameImage(card.avatar_url,expected,'公开名片不符合预期');
        const roster=await request('event/1/roster');
        assert.equal(roster.people.length,1);
        assert.equal(roster.people[0].avatar_url,expected?photo(expected):null);
        if(expected){
          const saved=await request(photo(expected));
          sameImage(saved.image,expected,'访客头像下载不符合预期');
        }
        for(const candidate of new Set([cleaned,image])){
          if(candidate!==expected)await request(photo(candidate),null,null,404);
        }
      }else{
        const poster=await request(route);
        sameImage(poster.poster,expected,'公开海报不符合预期');
      }
    }
    await checkPublic(previous);
    const response=await submit(423);
    assert.match(response.error,/人工审核.*尚未保存/);
    await checkPublic(previous);
    await submit(423);
    const owner=await request('privacy',author);
    assert.equal(owner.queue.length,0);
    assert.equal(owner.checks.length,1);
    const item=owner.checks[0];
    assert.deepEqual(Object.keys(item).sort(),['decision','id','scope']);
    assert.equal(item.scope,'/api/'+route);
    assert.equal(item.decision,'pending');
    const outsider=await request('privacy',observer);
    assert.equal(outsider.queue.length+outsider.checks.length,0);
    const review=by=>request('privacy/review',by,{id:item.id,decision,confirm:true},
      by===author?409:by===observer?403:200);
    await review(author);
    await review(observer);
    const queue=(await request('privacy',reviewer)).queue;
    assert.equal(queue.length,1);
    assert.equal(queue[0].id,item.id);
    const sample=JSON.parse(queue[0].sample);
    assert.equal(sample.text,'');
    sameImage(sample.image,cleaned,'独立审核样本与送审图片不一致');
    await checkPublic(previous);
    await review(reviewer);
    await checkPublic(previous);
    const row=query('SELECT decision,reviewer,sample FROM content_checks WHERE id=?',item.id);
    assert.equal(row.decision,decision);
    assert.equal(row.reviewer,reviewer);
    assert.ok(row.sample===null,'审核完成时未清除样本');
    assert.equal((await request('privacy',reviewer)).queue.length,0);
    if(decision==='deny'){
      const repeat=await submit(400);
      assert.match(repeat.error,/未通过安全检查/);
      await checkPublic(previous);
    }else{
      await submit(200);
      await checkPublic(cleaned);
    }
    assert.equal(query('SELECT COUNT(*) AS total FROM content_checks').total,1);
    assert.equal(attempts,0);
  }finally{mem.close();}
}
const labels={avatarOk:'蓝色头像',avatarRisk:'模拟客服退款头像',posterOk:'绿色海报',posterRisk:'模拟博彩返现海报'};
const original=cleanPublicImage(existingImage);
assert.ok(original);
for(const id of ids){
  for(const previous of [null,original])await exercise(id,previous,'deny');
  console.log(labels[id]+'　空白和已有旧图两种情况均通过。送审及重复提交返回 423，拒绝后重交返回 400，新图始终未公开。');
}
for(const id of ['avatarOk','posterOk']){
  await exercise(id,original,'allow');
  console.log(labels[id]+'　独立允许对照通过。审核后仍显示旧图，仅作者原图重交成功后显示新图。');
}
console.log('4/4 张图片送人工，8/8 个拒绝场景及 2/2 个允许对照通过。重复送审只排一条，禁止自审和普通账号审批，办结清除审核样本。');
console.log('访客检查覆盖公开名片、赛事报名名单、头像下载和赛事海报。仅本地生成版业务接口、合成账号和内存 SQLite，未测试真机、微信自动判定或线上配置。');
