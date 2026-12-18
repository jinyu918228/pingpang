import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {source} from '../wechat-pages.mjs';

function load(script) {
  const module = {exports:{}};
  runInNewContext(script,{module});
  return module.exports;
}

async function publish(override={},pendingReview=false) {
  const api = load(readFileSync(new URL('./api.js',import.meta.url),'utf8'));
  const writes = [];
  async function request(path,data) {
    if (data !== undefined) writes.push({path,data});
    if (pendingReview && path==='events' && writes.length===1) {
      throw Object.assign(Error('内容已送人工审核，尚未保存'),{statusCode:423});
    }
    const result = await api(path,data);
    if (path.startsWith('events?view=current') && result.length) Object.assign(result[0],override);
    return result;
  }
  request.currentPlayerId = api.currentPlayerId;
  const deps = {'../../api':request, '../../utils':load(source('utils.js')), '../../config':{}};
  let page;
  runInNewContext(source('pages/events/index.js'),{
    wx:{pageScrollTo(){},showToast(){}}, require:key=>deps[key],
    Page(p) {
      page = p;
      page.setData = (change,done) => { Object.assign(page.data,change); done?.(); };
    },
  });
  const act = action => page.act({currentTarget:{dataset:action === 'publish' ? {action,clubId:1} : {action,id:1}}});
  await page.refresh();
  assert.equal(page.data.me?.canPublish,true);
  assert.equal(page.data.events.length,0);
  await act('publish');
  const values = {title:'手机演练赛',scope:'invited',invitees:'QT-90000001',drawMode:'manual',offer_minutes:0,capacity:'2',fee_yuan:'0'};
  for (const field of page.data.editor.fields) {
    if (Object.hasOwn(values,field.key)) Object.assign(field,{value:values[field.key],hidden:false});
  }
  await page.submit();
  if (pendingReview) {
    assert.match(page.data.error,/保留本页.*核对报名范围.*发布比赛/);
    assert.equal(page.data.events.length,0);
    assert.equal(page.data.editor.fields.find(f=>f.key==='invitees').value,values.invitees);
    await page.submit();
    assert.deepEqual(writes[1],writes[0]);
  }
  assert.equal(page.data.error,'');
  assert.equal(page.data.events.length,1);
  return {page,api,act,writes};
}

test('发赛待审提示保留表单，重交仍使用同一发布凭据、邀请范围与编号',async()=>{
  const {page,writes}=await publish({},true);
  assert.equal(writes[1].data.scope,'invited');
  assert.equal(page.data.events[0].scope,'invited');
  const template=source('pages/events/index.wxml');
  assert.ok(template.includes("item.key === 'scope' && !item.hidden"));
  assert.ok(template.indexOf('单打报名范围 · {{item.display}}')>0);
  assert.ok(template.indexOf('单打报名范围 · {{item.display}}')<template.indexOf('bindtap="submit"'));
});

test('单打未获邀或非会员时，卡片状态与报名限制一致，满额也不提示可候补',async()=>{
  for (const [scope,text] of [['invited','仅限受邀'],['members','仅限会员']]) {
    for(const enrolled of [0,2]){
      const {page}=await publish({scope,scope_allowed:0,enrolled,offer_minutes:120});
      const card=page.data.events[0];
      assert.equal(card.action,'');
      assert.equal(card.statusText,text);
    }
  }
  const {page}=await publish({scope:'invited',scope_allowed:1,offer_minutes:120,enrolled:2});
  assert.equal(page.data.events[0].statusText,'可候补');
  assert.equal(page.data.events[0].action,'waitlist');
});

test('已截止的空场改期提示单独重开，重开表单按原报名范围说明补位条件',async()=>{
  for(const [scope,label] of [['invited','仅限受邀'],['members','仅限会员'],['public','公开报名']]){
    const {page,act}=await publish({scope,deadline:new Date(Date.now()-60000).toISOString()});
    await act('change');
    assert.match(page.data.editor.summary.join(''),/重开报名/);
    page.setData({editor:null});
    await act('reopen');
    const text=page.data.editor.summary.join('');
    assert.ok(text.includes(label),text);
    if(scope!=='public')assert.doesNotMatch(text,/公开/);
  }
});

test('本机演练从发布到报名、查看匿名名单和退出，连续点击只占一个名额',async()=>{
  const {page,api,act,writes} = await publish();
  assert.equal(page.data.events[0].action,'join');
  await act('join');
  await page.submit();
  assert.match(page.data.error,/健康安全声明/);
  assert.equal(writes.length,1);
  page.toggleWaiver();
  await Promise.all([page.submit(),page.submit()]);
  assert.deepEqual(writes.map(w=>w.path),['events','events/1/join']);
  assert.equal(page.data.events[0].statusText,'已报名');
  await api('events/1/join',writes[1].data);
  await page.refresh();
  assert.equal(page.data.events[0].enrolled,1);
  await page.loadRoster(1);
  assert.equal(page.data.roster.length,1);
  assert.match(page.data.roster[0].bib,/^E1-[A-V0-9]{12}$/);
  assert.equal(page.data.roster[0].bib,page.data.events[0].bib);
  assert.doesNotMatch(JSON.stringify(page.data.roster),/90000001|演练球友/);
  await act('leave');
  page.cancel();
  await page.refresh();
  assert.equal(page.data.events[0].enrolled,1);
  await act('leave');
  await page.submit();
  assert.equal(page.data.events[0].enrolled,0);
  assert.equal(page.data.events[0].action,'join');
  await page.loadRoster(1);
  assert.equal(page.data.roster.length,0);
  api.reset();
  await page.refresh();
  assert.equal(page.data.events.length,0);
});

test('本机接口限制一场免费邀请赛，拒绝跳过声明和开赛',async()=>{
  const {api,writes} = await publish();
  const posted = writes[0].data;
  assert.equal((await api('events',posted)).id,1);
  await assert.rejects(api('events',{...posted,title:'另一场'}));
  await assert.rejects(api('events/1/join',{waiver_agreed:1}),/健康安全声明/);
  await assert.rejects(api('events/1/open-live',{}));
  api.reset();
  for (const change of [{capacity:4},{scope:'public'},{invitees:'QT-11111111'},{tier:'T3'},{drawMode:'live'},{fee_yuan:4},{format:'team'}]) {
    await assert.rejects(api('events',{...posted,...change}));
  }
  assert.equal((await api('events?view=current')).length,0);
});
