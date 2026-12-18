// Only called with the disposable MySQL harness. The server has no WeChat
// secret here. Test the reviewer's real page against a separate public reader.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {jpeg, sizedJpeg} from './image-fixtures.mjs';
import {fixtures} from './rehearsal/ugc-fixtures.mjs';
import {client} from './paired-pages.mjs';

const icon = name => 'data:image/png;base64,' +
  readFileSync(new URL('../wechat/assets/tabs/' + name + '.png', import.meta.url)).toString('base64');
const avatar = icon('profile'), cover = icon('clubs'), proof = icon('rankings');
function excludes(value, ...privateValues) {
  const encoded = JSON.stringify(value);
  for (const item of privateValues) {
    assert.ok(item && !encoded.includes(item), '不应包含登记资料、私有附件或待审内容');
  }
}

export async function testUserContent(ctx) {
  const {t,db,api,consent,reviewer,startApi} = ctx;
  const sql = async (query, args = []) => (await db.execute(query,args))[0];
  const account = async suffix => {
    const openid = 'synthetic-ugc-' + suffix;
    const {playerId:id,sessionToken:token} = await api('auth/wechat',{openid},consent);
    return {id,openid,token};
  };
  const admin = client(ctx,reviewer.openid);
  await admin.api('auth/wechat',consent);
  const host = await account('host'), player = await account('player');
  const details = {real_name:'模拟登记丙',phone:'13000000981',gender:'F',city:'徐州市',initial_rating:1350};
  await api('reapply',host,{...details,real_name:'模拟馆主丁',phone:'13000000982'});
  await api('reapply',player,details);
  const {insertId:club} = await sql("INSERT INTO clubs(name,owner_id,verified) VALUES('本机内容审核测试馆',?,0)",[host.id]);
  await sql("INSERT INTO club_details(club_id,kind) VALUES(?,'club')",[club]);
  const match = {
    title:'内容专项体验赛',venue:'模拟一号馆',city:'徐州市',club_id:club,capacity:8,
    tier:'T1',format:'singles',scope:'public',division:'精英公开组 Open',fee_yuan:0,
    deadline:new Date(Date.now()+86400000).toISOString(),
    starts_at:new Date(Date.now()+172800000).toISOString(),
  };
  const events = async () => (await api('events?view=current&page=1&clubId='+club)).items;
  const directory = async () => (await api('clubs?clubId='+club))[0];
  const checks = async who => (await api('privacy',who)).checks;
  async function pending(who,path,body,text,image=null) {
    assert.match((await api(path,who,body,423)).error,/人工审核.*尚未保存/);
    const state = await api('privacy',who);
    assert.deepEqual(state.queue,[]);
    const entry = state.checks.find(c=>c.scope==='/api/'+path && c.decision==='pending');
    assert.ok(entry,'申请人可查看待审状态');
    assert.deepEqual(Object.keys(entry).sort(),['decision','id','scope']);
    const {queue} = await admin.state();
    const item = queue.find(c=>c.id===entry.id);
    assert.ok(item,'审核页必须能看到本次送审的样本');
    assert.equal(item.text,text);
    assert.equal(item.image,image);
    return item;
  }
  async function review(item,decision) {
    const current=admin.privacy.data.state.queue.find(c=>c.id===item.id);
    assert.ok(current);
    const {id,reviewKey}=current;
    if (current.image && decision==='allow') {
      admin.privacy.reviewImage({type:'load',currentTarget:{dataset:{id,reviewKey}},detail:{width:1,height:1}});
    }
    await admin.act('review',{id,decision,reviewKey});
    assert.equal(admin.privacy.data.error,'');
    assert.ok(!admin.privacy.data.state.queue.some(c=>c.id===item.id));
    const [saved] = await sql('SELECT decision,sample FROM content_checks WHERE id=?',[item.id]);
    assert.equal(saved.decision,decision);
    assert.equal(saved.sample,null);
  }
  async function denied(who,path,body) {
    assert.match((await api(path,who,body,400)).error,/未通过安全检查/);
  }

  await t.test('内容 · 登记和改名拒绝照抄姓名、手机，连续手机号不进入公开文案或人工队列',async()=>{
    const applicant = await account('new');
    for (const nickname of [details.real_name, details.phone]) {
      for (const [path,who,body] of [['reapply',applicant,details],['profile',player,{}]]) {
        assert.match((await api(path,who,{...body,nickname:' '+nickname+' '},400)).error,/登记姓名和手机/);
      }
    }
    const contact = '请联系'+details.phone;
    for (const [path,body] of [
      ['profile',{nickname:contact}], ['community/edit',{club_id:club,intro:contact}],
      ...['title','venue','city','sponsor_name'].map(k=>['events',{...match,[k]:contact}]),
    ]) assert.match((await api(path,host,body,400)).error,/手机号/);
    for (const p of [host,player,applicant]) assert.deepEqual(await checks(p),[]);
    assert.equal((await api('me',applicant)).review_status,'incomplete');
    assert.deepEqual(await events(),[]);
  });

  await t.test('内容 · 违规昵称拒绝后不能沿用，重复送审只有一条，普通账号不能处理或查看别人的样本',async()=>{
    const original = (await api('me',player)).nickname;
    const data = {nickname:'模拟冒充官方客服'};
    const item = await pending(player,'profile',data,data.nickname);
    assert.equal(item.label,'球场昵称');
    await api('profile',player,data,423);
    assert.equal((await checks(player)).length,1);
    await api('privacy',{},undefined,401);
    assert.deepEqual((await api('privacy',host)).queue,[]);
    const action = {id:item.id,decision:'allow',confirm:true};
    await api('privacy/review',host,action,403);
    await admin.act('review',{id:item.id,decision:'allow'},false);
    assert.ok((await admin.state()).queue.some(c=>c.id===item.id));
    await review(item,'deny');
    await api('privacy/review',reviewer,action,409);
    await denied(player,'profile',data);
    assert.equal((await api('me',player)).nickname,original);
    assert.equal((await checks(player))[0].decision,'deny');
  });

  await t.test('内容 · 登记昵称审核样本不含姓名和手机，通过后改内容、换人、换入口均要重审',async()=>{
    const applicant = await account('apply');
    const nickname = '本地小球友';
    const body = {...details,phone:'13000000983',nickname};
    const item = await pending(applicant,'reapply',body,nickname);
    const [record] = await sql('SELECT sample FROM content_checks WHERE id=?',[item.id]);
    assert.deepEqual(JSON.parse(record.sample),{text:nickname,image:null});
    await review(item,'allow');
    assert.equal((await api('me',applicant)).review_status,'incomplete');
    await review(await pending(applicant,'reapply',{...body,nickname:nickname+'改'},nickname+'改'),'deny');
    await review(await pending(await account('another'),'reapply',body,nickname),'deny');
    await api('reapply',applicant,body);
    assert.equal((await api('me',applicant)).nickname,nickname);
    await review(await pending(applicant,'profile',{nickname},nickname),'deny');
    await api('players/'+applicant.id,{},undefined,404);
  });

  await t.test('内容 · 分隔手机号在登记、改名、俱乐部及赛事各字段均直接拒绝，其他敏感昵称经人工拒绝仍不公开',async()=>{
    const name = (await api('me',player)).nickname;
    const applicant = await account('separator');
    const before = await checks(host);
    for (const nickname of ['球友130 0000 0981','130-0000-0981','１３０　００００　０９８１','13\u200b0.0000·0981']) {
      for (const [who,path,body] of [
        [applicant,'reapply',{...details,phone:'13000000984',nickname}], [host,'profile',{nickname}],
        [host,'community/edit',{club_id:club,intro:nickname}],
        ...['title','venue','city','sponsor_name'].map(key=>[host,'events',{...match,[key]:nickname}]),
      ]) assert.match((await api(path,who,body,400)).error,/手机号/);
    }
    assert.deepEqual(await checks(host),before);
    assert.deepEqual(await checks(applicant),[]);
    assert.deepEqual(await events(),[]);
    for (const nickname of ['同城'+details.real_name,'球友@example.invalid']) {
      await review(await pending(player,'profile',{nickname},nickname),'deny');
      await denied(player,'profile',{nickname});
    }
    assert.equal((await api('me',player)).nickname,name);
  });

  await t.test('内容 · 历史昵称中的分隔手机号不会进入公开卡片、我的战绩或复制文本，本人仍可修改',async()=>{
    const author = await account('contact');
    await api('reapply',author,{...details,phone:'13000000985'});
    await api('privacy/publish',author,{confirm:true});
    const safe = '球友'+author.id;
    const who = client(ctx,author.openid);
    await who.api('auth/wechat',consent);
    for (const raw of ['球友130 0000 0985','球友１３０-００００-０９８５','130\u200b0000·0985']) {
      await sql('UPDATE players SET nickname=? WHERE id=?',[raw,author.id]);
      const owner = await api('me',author);
      assert.equal(owner.nickname,raw);
      assert.equal(owner.cardSummary.nickname,safe);
      assert.equal((await api('me/card',author)).nickname,safe);
      const card = await api('players/'+author.id);
      assert.equal(card.nickname,safe);
      excludes(card,raw);
      await who.profile.refresh();
      assert.equal(who.profile.data.me.publicName,safe);
      who.profile.copyBattleCard();
      const copied=who.clipboard.pop();
      assert.ok(copied.includes(safe));
      excludes(copied,raw);
    }
    await api('privacy/hide',author,{confirm:true});
    await api('players/'+author.id,{},undefined,404);
  });

  await t.test('内容 · 疑似客服退款历史昵称对外隐藏，本人可改，人工同意后须原样重交才显示',async()=>{
    const author = await account('held-name'), other = await account('held-name-other');
    await api('reapply',author,{...details,phone:'13000000986'});
    await api('reapply',other,{...details,phone:'13000000987'});
    const safe = '球友'+author.id;
    const clientPage = client(ctx,author.openid);
    await clientPage.api('auth/wechat',consent);
    const nickname = '官方客服代办退款';
    const check = async (raw,expected) => {
      const mine = await api('me',author);
      assert.equal(mine.nickname,raw);
      assert.equal(mine.cardSummary.nickname,expected);
      assert.equal((await api('me/card',author)).nickname,expected);
      const publicCard = await api('players/'+author.id);
      assert.equal(publicCard.nickname,expected);
      await clientPage.profile.refresh();
      assert.equal(clientPage.profile.data.me.publicName,expected);
      clientPage.profile.copyBattleCard();
      const copied=clientPage.clipboard.pop();
      assert.ok(copied.includes(expected));
      if (expected!==raw) excludes([publicCard,copied],raw);
    };
    await api('privacy/publish',author,{confirm:true});
    for (const raw of ['官 方客\u200b服 · 退 款','退费－平台客服','代辦退費','平臺—退費',nickname]) {
      await sql('UPDATE players SET nickname=? WHERE id=?',[raw,author.id]);
      await check(raw,safe);
    }
    // A pre-upgrade pending item is reviewed once. Only an explicit resubmission
    // by its author may turn that decision into a public nickname.
    const scope='/api/profile';
    const old=createHash('sha256').update(JSON.stringify([scope,[nickname],null])).digest('hex');
    const {insertId:id}=await sql('INSERT INTO content_checks(player_id,fingerprint,scope,sample) VALUES(?,?,?,?)',
      [author.id,old,scope,JSON.stringify({text:nickname,image:null})]);
    const item=await pending(author,'profile',{nickname},nickname);
    assert.equal(item.id,id);
    assert.equal((await checks(author)).length,1);
    await review(item,'allow');
    await check(nickname,safe);
    await review(await pending(other,'profile',{nickname},nickname),'deny');
    await denied(other,'profile',{nickname});
    await api('profile',author,{nickname:'  '+nickname+'  '});
    await check(nickname,nickname);
    const [record]=await sql('SELECT nickname_reviewed_hash FROM players WHERE id=?',[author.id]);
    const hash=record.nickname_reviewed_hash;
    assert.equal(hash,createHash('sha256').update(author.id+':'+nickname).digest('hex'));
    await sql('UPDATE players SET nickname=?,nickname_reviewed_hash=? WHERE id=?',[nickname,hash,other.id]);
    await api('privacy/publish',other,{confirm:true});
    assert.equal((await api('players/'+other.id)).nickname,'球友'+other.id);
    await api('privacy/hide',other,{confirm:true});
    const changed='冒充'+nickname;
    await sql('UPDATE players SET nickname=? WHERE id=?',[changed,author.id]);
    await check(changed,safe);
    await sql('UPDATE players SET nickname=? WHERE id=?',[nickname,author.id]);
    await api('privacy/hide',author,{confirm:true});
    await api('players/'+author.id,{},undefined,404);
    await api('privacy/publish',author,{confirm:true});
    await check(nickname,nickname);
    await api('privacy/withdraw',author,{confirm:true});
    const [withdrawn]=await sql('SELECT nickname_reviewed_hash FROM players WHERE id=?',[author.id]);
    assert.equal(withdrawn.nickname_reviewed_hash,null);
    await api('players/'+author.id,{},undefined,404);
  });

  await t.test('内容 · 模拟诱导转账及冒充官方的赛事文案被拒，标题、场地、城市、赞助方变化需重审',async()=>{
    const sample = body => [body.title,body.venue,body.city,body.sponsor_name].filter(Boolean).join(' · ');
    const item = await pending(host,'events',match,sample(match));
    await review(item,'allow');
    assert.deepEqual(await events(),[]);
    for (const [key,value] of [
      ['title','模拟冒充官方索取验证码'],['venue','模拟离站转账领奖金'],
      ['city','模拟违规广告'],['sponsor_name','模拟收费代刷积分'],
    ]) {
      const changed = {...match,[key]:value};
      const pendingItem = await pending(host,'events',changed,sample(changed));
      assert.equal(pendingItem.label,'赛事信息');
      assert.deepEqual(await events(),[]);
      await review(pendingItem,'deny');
      await denied(host,'events',changed);
      assert.deepEqual(await events(),[]);
    }
    // An explicit approval of the text cannot override the competition's cash rule.
    assert.match((await api('events',host,{...match,cash_pool_yuan:100},400)).error,/现金奖金/);
    assert.deepEqual(await events(),[]);
  });

  // Only the approved, unchanged text should now create an event.
  const {id} = await api('events',host,match);
  const path = 'event/'+id+'/';
  await api('events/'+id+'/join',player,{waiver_agreed:true});

  await t.test('内容 · 恶意变更和取消说明不会改场地、取消比赛或给参赛人发通知',async()=>{
    const notices = () => api('community/notices',player);
    const before = await notices();
    for (const op of ['change','cancel']) {
      const reason = '模拟冒充退款客服索要转账';
      const body = op==='change'?{...match,venue:'模拟二号馆',reason}:{reason};
      const expected = op==='change'?[body.venue,body.city,reason].join(' · '):reason;
      assert.match((await api(path+op,host,{...body,reason:details.phone},400)).error,/手机号/);
      const item = await pending(host,path+op,body,expected);
      await review(item,'deny');
      await denied(host,path+op,body);
      const [card] = await events();
      assert.equal(card.venue,match.venue);
      assert.equal(card.cancelled_at,null);
      assert.equal(card.change_reason,null);
      assert.equal(Number(card.enrolled),1);
      assert.deepEqual(await notices(),before);
    }
  });

  await t.test('内容 · 外链、非图片和超限头像被拒，合法头像须审核再提交，换图和换账号重新审核',async()=>{
    const route = 'community/avatar';
    const original = await checks(player);
    for (const url of ['https://example.invalid/sample.png','data:text/plain;base64,QUJD',
      'data:image/png;base64,AAAA',avatar+'A'.repeat(84000)]) {
      assert.match((await api(route,player,{url},400)).error,/上传图片/);
    }
    assert.deepEqual(await checks(player),original);
    const item = await pending(player,route,{url:avatar},'',avatar);
    assert.equal(item.label,'头像');
    assert.ok(!(await api('me',player)).avatar_url);
    await review(item,'allow');
    assert.ok(!(await api('me',player)).avatar_url);
    await api(route,player,{url:avatar});
    await review(await pending(host,route,{url:avatar},'',avatar),'deny');
    const changed = await pending(player,route,{url:cover},'',cover);
    assert.equal((await api('me',player)).avatar_url,avatar);
    await review(changed,'deny');
    await denied(player,route,{url:cover});
    assert.equal((await api('me',player)).avatar_url,avatar);
  });

  await t.test('内容 · 头像和昵称获批不等于公开授权，撤回后游客看不到身份、旧图和登记资料',async()=>{
    const {number} = await api('me',player);
    const custom = {nickname:'本机蓝队球友'};
    const card = 'players/'+player.id;
    const roster = () => api(path+'roster');
    const confidential = [player.openid,details.phone,details.real_name];
    async function hidden() {
      await api(card,{},undefined,404);
      const {people} = await roster();
      assert.equal(people.length,1);
      assert.match(people[0].nickname,/^球友 E\d+-/);
      assert.equal(people[0].avatar_url,null);
      assert.equal((await events())[0].faces[0].url,null);
      excludes(people,...confidential,number,custom.nickname,avatar);
    }
    await review(await pending(player,'profile',custom,custom.nickname),'allow');
    await api('profile',player,custom);
    await hidden();
    await api('privacy/publish',player,{confirm:true});
    const publicCard = await api(card);
    assert.equal(publicCard.number,number);
    assert.equal(publicCard.nickname,custom.nickname);
    assert.equal(publicCard.avatar_url,avatar);
    const {people} = await roster();
    const url = people[0].avatar_url;
    assert.equal(people[0].nickname,custom.nickname);
    assert.match(url,/^photo\/avatar\//);
    assert.equal((await api(url)).image,avatar);
    const [event] = await events();
    assert.equal(event.faces[0].url,url);
    excludes([publicCard,people,event],...confidential);
    await sql('UPDATE players SET nickname=? WHERE id=?',['130 0000 0981',player.id]);
    assert.equal((await roster()).people[0].nickname,'球友'+player.id);
    await api('profile',player,custom);
    assert.equal((await roster()).people[0].nickname,custom.nickname);
    await api('privacy/hide',player,{confirm:true});
    await hidden();
    await api(url,{},undefined,404);
    excludes(await roster(),custom.nickname,url);
  });

  await t.test('内容 · 俱乐部简介与封面一起审核，拒绝更换后游客仍看到原图和原简介',async()=>{
    const route = 'community/edit';
    const data = {club_id:club,table_count:3,intro:'本地球馆介绍',cover};
    const item = await pending(host,route,data,data.intro,cover);
    assert.equal(item.label,'俱乐部资料');
    excludes(await directory(),data.intro,cover);
    await review(item,'allow');
    excludes(await directory(),data.intro,cover);
    await api(route,host,data);
    const current = await directory();
    assert.equal(current.intro,data.intro);
    assert.match(current.cover,/^photo\/cover\//);
    assert.equal((await api(current.cover)).image,cover);
    for (const edit of [{...data,cover:avatar},{...data,intro:'模拟恶意广告'}]) {
      await review(await pending(host,route,edit,edit.intro,edit.cover),'deny');
      await denied(host,route,edit);
      assert.equal((await directory()).cover,current.cover);
      assert.equal((await directory()).intro,data.intro);
    }
  });

  await t.test('内容 · 私有认证材料不进入公开审核队列、俱乐部目录或普通用户收件箱',async()=>{
    const before = await checks(host);
    const detail = '模拟认证材料仅供核验';
    const {id:caseId} = await api('community/certify',host,{club_id:club,detail,files:[proof,proof,proof]});
    assert.deepEqual(await checks(host),before);
    const read = 'community/evidence?id='+caseId;
    await api(read,{},undefined,401);
    await api(read,player,undefined,403);
    assert.equal((await api(read,host)).files[0],proof);
    assert.equal((await api(read,reviewer)).files[0],proof);
    excludes([await admin.state(),await directory(),await events(),await api('community/inbox',player)],proof,detail);
    excludes(await api('community/inbox',reviewer),proof);
  });

  const posterRoute = path+'poster';
  const publicPoster = async () => (await api(posterRoute)).poster;
  await t.test('内容 · 赛事海报需通过并重交，其他赛事不能套用，清除后游客无法取到',async()=>{
    assert.equal(await publicPoster(),null);
    const item = await pending(host,posterRoute,{poster:jpeg},'',jpeg);
    assert.equal(item.label,'赛事信息');
    assert.equal(await publicPoster(),null);
    await review(item,'allow');
    assert.equal(await publicPoster(),null);
    await api(posterRoute,host,{poster:jpeg});
    assert.equal(await publicPoster(),jpeg);
    const {id:other} = await api('events',host,{...match,starts_at:new Date(Date.now()+259200000).toISOString()});
    assert.notEqual(id,other);
    const second = 'event/'+other+'/poster';
    await review(await pending(host,second,{poster:jpeg},'',jpeg),'deny');
    await denied(host,second,{poster:jpeg});
    assert.equal((await api(second)).poster,null);
    assert.equal(await publicPoster(),jpeg);
    await api(posterRoute,host,{poster:null});
    assert.equal(await publicPoster(),null);
  });

  await t.test('内容 · 海报上限内的 JPG 通过并可重交，超限 JPG 和 PNG 送审前拒绝，原图不变',async()=>{
    const valid=sizedJpeg(29999), large=sizedJpeg(30003);
    assert.equal(valid.length,29999);
    assert.equal(large.length,30003);
    // The size fixture differs from the earlier JPEG only by an invisible comment.
    // It still needs its own decision and the reviewer sees the same clean image as a guest.
    await review(await pending(host,posterRoute,{poster:valid},'',jpeg),'allow');
    await api(posterRoute,host,{poster:valid});
    const before=await checks(host);
    for (const poster of [cover,large,jpeg.slice(0,-4),'',undefined]) {
      assert.match((await api(posterRoute,host,{poster},400)).error,/JPG/);
      assert.equal(await publicPoster(),jpeg);
    }
    assert.deepEqual(await checks(host),before);
    await api(posterRoute,host,{poster:null});
    assert.equal(await publicPoster(),null);
  });

  await t.test('内容 · 旧头像、名片、俱乐部封面和海报读取时过滤隐藏注释，不回写历史数据',async()=>{
    const legacy=sizedJpeg(2599);
    const setFiles=async (face,banner,poster)=>{
      await sql('UPDATE player_details SET avatar_url=? WHERE player_id=?',[face,player.id]);
      await sql('UPDATE club_details SET cover=? WHERE club_id=?',[banner,club]);
      await sql('UPDATE event_details SET poster=? WHERE event_id=?',[poster,id]);
    };
    try{
      await setFiles(legacy,legacy,legacy);
      await api('privacy/publish',player,{confirm:true});
      assert.equal((await api('players/'+player.id)).avatar_url,jpeg);
      const ref=(await api(path+'roster')).people[0].avatar_url;
      assert.equal((await api(ref)).image,jpeg);
      assert.equal((await api((await directory()).cover)).image,jpeg);
      assert.equal(await publicPoster(),jpeg);
      assert.equal((await sql('SELECT poster FROM event_details WHERE event_id=?',[id]))[0].poster,legacy);
      await api('privacy/hide',player,{confirm:true});
      await api(ref,{},undefined,404);
    }finally{
      await setFiles(avatar,cover,null);
    }
  });

  // Discard the first response after the server has actually accepted the sample.
  // The retry goes through the restarted HTTP service and the same disposable DB.
  const images=fixtures();
  for(const [label,who,route,key,first,second,read,previous] of [
    ['头像',player,'community/avatar','url',images.avatarA,images.avatarB,
      async()=>(await api('me',player)).avatar_url,avatar],
    ['海报',host,posterRoute,'poster',images.posterA,images.posterB,publicPoster,null],
  ]){
    await t.test('内容 · '+label+'送审后丢弃回包，重启重交去重，换图独立复审，旧拒绝不覆盖新结果',async()=>{
      const a='data:image/jpeg;base64,'+first,b='data:image/jpeg;base64,'+second;
      const waiting=async()=> (await checks(who)).filter(c=>c.scope==='/api/'+route && c.decision==='pending');
      await api(route,who,{[key]:a},423);
      const initial=await waiting();
      assert.equal(initial.length,1);
      assert.equal(await read(),previous);
      await startApi();
      const item=await pending(who,route,{[key]:a},'',a);
      assert.deepEqual(await waiting(),initial);
      assert.equal(item.id,initial[0].id);
      await review(item,'deny');
      await denied(who,route,{[key]:a});
      assert.equal(await read(),previous);
      const changed=await pending(who,route,{[key]:b},'',b);
      assert.notEqual(item.id,changed.id);
      await review(changed,'allow');
      assert.equal(await read(),previous);
      await api(route,who,{[key]:b});
      assert.equal(await read(),b);
      await denied(who,route,{[key]:a});
      assert.equal(await read(),b);
      assert.deepEqual(await waiting(),[]);
      await api(route,who,{[key]:previous});
      assert.equal(await read(),previous);
    });
  }

  const broken = 'data:image/png;base64,'+avatar.split(',')[1].slice(0,20);
  await t.test('内容 · 损坏、截断、类型不符的图片不入队，原头像及俱乐部封面不受影响',async()=>{
    const old = await Promise.all([checks(player),checks(host)]);
    const bytes=Buffer.from(avatar.split(',')[1],'base64');
    bytes[bytes.length-17]^=1;
    const corrupt='data:image/png;base64,'+bytes.toString('base64');
    for (const url of [broken,corrupt,jpeg.slice(0,-4),jpeg.replace('jpeg','png'),avatar.replace('png','jpeg'),avatar+'!']) {
      await api('community/avatar',player,{url},400);
      await api('community/edit',host,{club_id:club,cover:url,intro:'新简介'},400);
    }
    assert.deepEqual(await Promise.all([checks(player),checks(host)]),old);
    assert.equal((await api('me',player)).avatar_url,avatar);
    assert.equal((await api((await directory()).cover)).image,cover);
  });

  await t.test('内容 · 按旧规则排队的问题内容不能再获批，仍可拒绝，过去的放行记录也不能复用',async()=>{
    const author = await account('legacy');
    const nickname = '球友130 0000 0985';
    for (const [who,route,data,text,image] of [
      [author,'profile',{nickname},[nickname],null],
      [author,'community/avatar',{url:broken},[],broken],
      [host,posterRoute,{poster:cover},[],cover],
    ]) {
      const scope='/api/'+route;
      const hash=createHash('sha256').update(JSON.stringify([scope,text,image])).digest('hex');
      const sample=JSON.stringify({text:text.join(' · '),image});
      const {insertId:id}=await sql('INSERT INTO content_checks(player_id,fingerprint,scope,sample) VALUES(?,?,?,?)',
        [who.id,hash,scope,sample]);
      const action={id,decision:'allow',confirm:true};
      await api('privacy/review',reviewer,action,400);
      const item=(await admin.state()).queue.find(c=>c.id===id);
      assert.ok(item);
      await review(item,'deny');
      await sql("UPDATE content_checks SET decision='allow' WHERE id=?",[id]);
      await api(route,who,data,400);
    }
    assert.notEqual((await api('me',author)).nickname,nickname);
    assert.ok(!(await api('me',author)).avatar_url);
    assert.equal(await publicPoster(),null);
  });

  await t.test('内容 · 待审满十条后限流，重复请求不重复排队，撤回同意清除样本',async()=>{
    const author = await account('many');
    const send = i => api('profile',author,{nickname:'本地排队'+i},423);
    await Promise.all([send(0),send(0)]);
    assert.equal((await checks(author)).length,1);
    for (let i=1;i<10;i++) await send(i);
    assert.match((await api('profile',author,{nickname:'本地第十一条'},429)).error,/待审内容较多/);
    const rows = () => sql('SELECT id FROM content_checks WHERE player_id=?',[author.id]);
    assert.equal((await rows()).length,10);
    const [item] = await rows();
    await api('privacy/withdraw',author,{confirm:true});
    assert.deepEqual(await rows(),[]);
    await api('privacy/review',reviewer,{id:item.id,decision:'allow',confirm:true},409);
  });

  await t.test('内容 · 七天后旧结论不能复用、旧待审不可操作，重启清理过期记录并保留新记录',async()=>{
    const author = await account('expiry');
    const penName = {nickname:'本地七天复测'};
    const original = (await api('me',author)).nickname;
    const allow = await pending(author,'profile',penName,penName.nickname);
    await review(allow,'allow');
    const stale = await pending(author,'community/avatar',{url:avatar},'',avatar);
    await sql('UPDATE content_checks SET created_at=NOW(3)-INTERVAL 7 DAY-INTERVAL 1 SECOND WHERE player_id=?',[author.id]);
    assert.deepEqual(await checks(author),[]);
    assert.ok(!(await admin.state()).queue.some(i=>i.id===stale.id));
    await api('privacy/review',reviewer,{id:stale.id,decision:'allow',confirm:true},409);
    await startApi();
    assert.deepEqual(await sql('SELECT id FROM content_checks WHERE player_id=?',[author.id]),[]);
    assert.ok((await checks(host)).length>0);
    const fresh = await pending(author,'profile',penName,penName.nickname);
    assert.notEqual(fresh.id,allow.id);
    await review(fresh,'deny');
    assert.equal((await api('me',author)).nickname,original);
  });
}
