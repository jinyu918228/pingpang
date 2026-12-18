// Called only by the disposable database fixture. Every client has an
// independent session, UI and simulated WeChat identity on the same local API.
import assert from 'node:assert/strict';
import {loadWechatPages} from './wechat-pages.mjs';

const event=(dataset,value)=>({currentTarget:{dataset},detail:{value}});
export function client({appId,localGateway},openid,ageIndex=0){
  const local=localGateway(openid), memory=new Map(), requests=[], dialogs=[], routes=[], clipboard=[];
  const route=({url})=>routes.push(url);
  let answer=true;
  const pages=loadWechatPages({
    getAccountInfoSync:()=>({miniProgram:{appId}}),
    getStorageSync:key=>memory.get(key), setStorageSync:(key,v)=>memory.set(key,v),
    removeStorageSync:key=>memory.delete(key),
    showActionSheet:async()=>({tapIndex:ageIndex}),
    showModal:async opts=>{
      dialogs.push(opts);
      const confirm=answer;
      answer=true;
      return {confirm,cancel:!confirm};
    },
    setClipboardData:({data})=>clipboard.push(data),
    showToast(){}, pageScrollTo(){}, switchTab:route, reLaunch:route, navigateTo:route,
    cloud:{async callContainer(args){
      const result=await local(args);
      requests.push([args.method,args.path,result.statusCode]);
      return result;
    }},
  });
  const privacy=pages.privacy;
  return {...pages,routes,dialogs,requests,clipboard,
    async state(){
      await privacy.refresh();
      assert.equal(privacy.data.error,'');
      return privacy.data.state;
    },
    async act(action,params={},confirm=true){
      answer=confirm;
      try{await privacy.act(event({action,...params}));}finally{answer=true;}
      assert.equal(privacy.data.busy,false);
    },
    async login(){
      await pages.auth.onLoad();
      await pages.auth.handleWechatLogin();
      assert.equal(pages.auth.data.error,'');
      assert.ok(pages.auth.data.me?.id);
      return pages.auth.data.me;
    },
  };
}

export async function testPairedPages(ctx){
  const {t,db,reviewer,consent}=ctx;
  const query=async(sql,params)=>(await db.execute(sql,params))[0];

  await t.test('协议升级后需重新监护确认，撤回立即阻止另一端已打开的登记表，重授后才可提交',async()=>{
    const child=client(ctx,'pair-child',1);
    const adult=client(ctx,'pair-guardian');
    const teen=await child.login(),parent=await adult.login();
    assert.notEqual(teen.id,parent.id);
    assert.equal(teen.privacyReady,false);
    assert.equal(child.routes.at(-1),'/pages/privacy/index');
    assert.equal((await child.state()).age,'teen');
    assert.equal((await adult.state()).age,'adult');
    const issue=async()=>{
      await child.act('code');
      assert.equal(child.privacy.data.error,'');
      const code=child.privacy.data.code;
      assert.ok(code);
      return code;
    };
    const authorize=async(code,confirm=true)=>{
      adult.privacy.field(event({key:'number'},teen.number));
      adult.privacy.field(event({key:'challenge'},code));
      await adult.act('guardian',{},confirm);
      assert.ok(adult.dialogs.at(-1).content.endsWith(teen.number));
    };
    const original=await issue();
    await authorize(original);
    assert.equal((await child.state()).ready,true);
    // Simulate a consent stored before the local policy upgrade.
    await db.execute("UPDATE player_privacy SET policy='2.0.3' WHERE player_id=?",[teen.id]);
    await child.app.onShow();
    assert.match(child.dialogs.at(-1).content,/监护人重新确认/);
    assert.equal((await child.state()).ready,false);
    assert.equal((await adult.state()).children.length,0);
    const fresh=await issue();
    await authorize(original);
    assert.match(adult.privacy.data.error,/确认码/);
    const before=adult.requests.length;
    await authorize(fresh,false);
    assert.equal(adult.requests.length,before);
    assert.equal((await child.state()).ready,false);
    await authorize(fresh);
    assert.equal(adult.privacy.data.error,'');
    assert.equal(adult.privacy.data.challenge,'');
    assert.equal((await child.state()).ready,true);
    assert.equal(adult.privacy.data.state.children[0],teen.number);
    await child.auth.onShow();
    assert.equal(child.auth.canEditProfile(),true);
    child.auth.onInput(event({key:'real_name'},'双端演练'));
    child.auth.onInput(event({key:'phone'},'13000000993'));
    await adult.act('withdraw');
    assert.equal(adult.api.currentPlayerId(),null);
    assert.equal(adult.routes.at(-1),'/pages/profile/index');
    // The other device has not refreshed. The server must still refuse the write.
    await child.auth.submitProfile();
    assert.match(child.auth.data.error,/监护授权/);
    assert.deepEqual(child.requests.at(-1),['POST','/api/reapply',403]);
    assert.equal((await child.api('me')).review_status,'incomplete');
    assert.equal((await child.state()).ready,false);
    await adult.act('rights');
    assert.equal(adult.api.currentPlayerId(),parent.id);
    assert.equal(adult.privacy.data.state.accepted,false);
    const next=await issue();
    await adult.act('accept');
    assert.equal(adult.privacy.data.state.accepted,true);
    assert.equal((await child.state()).ready,false);
    await authorize(next);
    assert.equal((await child.state()).ready,true);
    await child.auth.submitProfile();
    assert.equal(child.auth.data.error,'');
    assert.equal(child.routes.at(-1),'/pages/events/index');
    assert.equal((await child.api('me')).review_status,'approved');
    assert.equal((await child.state()).published,false);
    await adult.act('close',{},false);
    assert.equal(adult.api.currentPlayerId(),parent.id);
    assert.equal((await child.state()).ready,true);
    await adult.act('close');
    assert.equal(adult.api.currentPlayerId(),null);
    assert.equal((await child.state()).ready,false);
    await adult.act('rights');
    assert.match(adult.privacy.data.error,/没有已登记账号/);
    assert.equal(child.api.currentPlayerId(),teen.id);
    assert.equal((await child.api('me')).number,teen.number);
  });

  await t.test('单管理员审核城市协办提交的文案，修改后重审，协办权限被收回或过期时不能发布',async()=>{
    const admin=client(ctx,reviewer.openid),host=client(ctx,'pair-city');
    await admin.api('auth/wechat',consent);
    const person=await host.login();
    await host.api('reapply',{real_name:'模拟协办',phone:'13000000992',gender:'M',initial_rating:1350,city:'徐州市'});
    const manage=admin.openManage();
    manage.onLoad({});
    await manage.refresh();
    assert.equal(manage.data.error,'');
    assert.equal(manage.data.admins.length,1);
    assert.equal(manage.data.admins[0].number,manage.data.me.number);
    const [venue]=await query("SELECT id,province,city,district FROM clubs WHERE verified=1 ORDER BY id LIMIT 1",[]);
    const events=host.openEvents();
    events.onLoad();
    await events.refresh();
    assert.equal(events.data.me.canPublish,false);
    async function grant(){
      manage.open(event({action:'authorize'}));
      manage.input(event({index:0},person.number));
      manage.region(event({},[venue.province,venue.city,venue.district]));
      manage.input(event({index:3},'1'));
      await manage.submit();
      assert.equal(manage.data.error,'');
      const index=manage.data.grants.findIndex(g=>g.number===person.number&&g.city===venue.city);
      assert.ok(index>=0);
      return index;
    }
    const grantIndex=await grant();
    await events.refresh();
    assert.equal(events.data.me.isPlatformAdmin,false);
    assert.equal(events.data.me.canPublish,true);
    assert.ok(events.data.me.managedClubIds.includes(venue.id));
    assert.equal((await host.state()).admin,false);
    const name='双端演练周赛';
    const count=async()=>Number((await query('SELECT COUNT(*) n FROM events WHERE title LIKE ?',[name+'%']))[0].n);
    const stillBlocked=async()=>{
      await events.submit();
      assert.match(events.data.error,/赛事管理员权限/);
      assert.deepEqual(host.requests.at(-1),['POST','/api/events',403]);
      assert.equal(await count(),1);
      await events.refresh();
      assert.equal(events.data.me.canPublish,false);
      assert.equal(manage.data.admins.length,1);
    };
    function edit(key,value){
      const fields=events.data.editor.fields,index=fields.findIndex(f=>f.key===key);
      assert.ok(index>=0);
      events.change(event({index},value));
    }
    async function prepare(title){
      await events.act(event({action:'publish',clubId:venue.id}));
      assert.equal(events.data.editor?.action,'publish',events.data.error);
      edit('title',title);
      edit('fee_yuan','0');
      edit('venue','本地演练馆');
    }
    async function review(title,decision){
      const {queue}=await admin.state();
      const item=queue.find(x=>x.text?.startsWith(title+' · '));
      assert.ok(item);
      assert.equal(item.label,'赛事信息');
      assert.equal((await host.state()).queue.length,0);
      assert.equal(host.privacy.data.state.checks.find(c=>c.id===item.id).status,'待审核');
      await admin.act('review',{id:item.id,decision});
      assert.equal(admin.privacy.data.error,'');
      assert.equal(admin.privacy.data.state.queue.some(c=>c.id===item.id),false);
      const checked=(await host.state()).checks.find(c=>c.id===item.id);
      assert.match(checked.status,decision==='allow'?/已通过/:/未通过/);
      assert.equal((await query('SELECT sample FROM content_checks WHERE id=?',[item.id]))[0].sample,null);
    }
    const pending=async()=>{
      await events.submit();
      assert.match(events.data.error,/人工审核/,events.data.fieldError?.message);
      assert.equal(events.data.busy,false);
      assert.equal(events.data.editor?.action,'publish');
    };
    await prepare(name);
    await pending();
    await review(name,'deny');
    await events.submit();
    assert.match(events.data.error,/未通过/);
    assert.equal(await count(),0);
    edit('title',name+'修改稿');
    await pending();
    await review(name+'修改稿','allow');
    assert.equal(await count(),0);
    edit('title',name+'再次修改');
    await pending();
    assert.equal(await count(),0);
    edit('title',name+'修改稿');
    await Promise.all([events.submit(),events.submit()]);
    assert.equal(events.data.error,'');
    assert.equal(events.data.editor,null);
    assert.equal(await count(),1);
    await prepare(name+'收权检查');
    await pending();
    await review(name+'收权检查','allow');
    manage.open(event({action:'revoke-city',area:'grant',index:grantIndex}));
    await manage.submit();
    assert.equal(manage.data.error,'');
    assert.equal(manage.data.grants.some(g=>g.number===person.number),false);
    await stillBlocked();
    events.cancel();
    await grant();
    await events.refresh();
    assert.equal(events.data.me.canPublish,true);
    await prepare(name+'到期检查');
    await pending();
    await review(name+'到期检查','allow');
    // Advance just this grant to expiry without changing either device's clock.
    const change=await query('UPDATE city_grants SET expires_at=NOW(3) WHERE player_id=? AND province=? AND city=?',
      [person.id,venue.province,venue.city]);
    assert.equal(change.affectedRows,1);
    await manage.refresh();
    assert.equal(manage.data.error,'');
    assert.equal(manage.data.grants.some(g=>g.number===person.number),false);
    await stillBlocked();
  });
}
