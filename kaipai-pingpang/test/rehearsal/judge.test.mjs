import assert from 'node:assert/strict';
import {readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {runInNewContext} from 'node:vm';
import {buildJudge} from './build-judge.mjs';

async function phone(t,options) {
  const root=buildJudge(options);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const read=path=>readFileSync(join(root,path),'utf8');
  function load(name) {
    const module={exports:{}};
    runInNewContext(read(name),{module});
    return module.exports;
  }
  const api=load('api.js'), dialogs=[], submissions=[];
  function request(path,data) {
    if (data!==undefined) submissions.push(structuredClone(data));
    return api(path,data);
  }
  request.reset=api.reset;
  const deps={'../../api':request,'../../utils':load('utils.js')};
  let page,hidden=false;
  runInNewContext(read('pages/draw/index.js'),{
    wx:{hideShareMenu(){hidden=true;},showModal(opt){dialogs.push(opt);},showToast(){}},
    require:key=>deps[key],
    Page(definition) {
      page=definition;
      page.setData=update=>{
        for(const [path,value] of Object.entries(update)) {
          const keys=path.split('.'), key=keys.pop();
          keys.reduce((item,k)=>item[k],page.data)[key]=value;
        }
      };
    },
  });
  page.onLoad();
  await page.onShow();
  assert.ok(hidden && page.data.page?.active && !page.data.page.early,page.data.error);
  const open=side=>{
    const {completed:index,games}=page.data.page;
    page.openJudge({currentTarget:{dataset:{index,id:games[index][side]}}});
  };
  async function submit(confirm=true) {
    page.submitJudge();
    const modal=dialogs.shift();
    assert.equal(modal.title,page.data.judge.title);
    modal.success({confirm});
    await setImmediate();
    assert.equal(page.data.busy,false);
  }
  return {read,page,api,open,submit,submissions,dialogs};
}

test('自动演练只运行两场，切回前台不重复，只有主动重置才重跑',async t=>{
  const {read,page,submissions,dialogs}=await phone(t,{auto:true});
  assert.equal(JSON.parse(read('app.json')).window.navigationBarTitleText,'球台网 · 自动演练');
  assert.equal(page.data.error,'');
  assert.equal(page.data.page.completed,2);
  assert.deepEqual(submissions.map(s=>[s.matchId,s.playerId,s.partial]),[[101,11,[[11,8],[3,5]]],[102,14,undefined]]);
  await page.onShow();
  assert.equal(submissions.length,2);
  await page.restart();
  assert.equal(submissions.length,4);
  assert.equal(dialogs.length,0);
  assert.equal(page.data.page.completed,2);
});

test('生成手机专用工程，只有本机退赛页，绑定原弃权按钮、输入与确认回调',async t=>{
  const {read}=await phone(t);
  const app=JSON.parse(read('app.json'));
  assert.deepEqual(app.pages,['pages/draw/index']);
  assert.equal(app.window.navigationBarTitleText,'球台网 · 退赛演练');
  assert.equal(JSON.parse(read('project.config.json')).appid,'wxbeb5aa45e6b25ae6');
  assert.deepEqual(JSON.parse(read('pages/draw/index.json')),{enableShareAppMessage:false,enableShareTimeline:false});
  const html=read('pages/draw/index.wxml');
  for(const [id,method] of Object.entries({left:'openJudge',right:'openJudge',reason:'judgeInput',partial:'judgeInput',
    example:'fillExample',submit:'submitJudge',cancel:'cancelJudge',reset:'restart'})) {
    assert.match(html,new RegExp('id="'+id+'"[^>]+bind(?:tap|input)="'+method+'"'));
  }
  assert.match(html,/id="left" data-id="{{item.a}}"/);
  assert.match(html,/id="right" data-id="{{item.b}}"/);
});

test('原表单先取消再提交左方伤退，右方未到不传比分，完成后可重置',async t=>{
  const {page,open,submit,submissions,dialogs}=await phone(t);
  const data=page.data;
  open('a');
  assert.equal(data.judge.matchId,101);
  page.fillExample();
  await submit(false);
  assert.equal(submissions.length,0);
  assert.equal(data.page.completed,0);
  await submit();
  assert.deepEqual(submissions[0],{rev:1,table:1,matchId:101,playerId:11,reason:'左方受伤，无法继续比赛',partial:[[11,8],[3,5]]});
  assert.equal(data.page.completed,1,data.error);
  assert.equal(data.judge,null);
  const first=data.page.games[0];
  assert.deepEqual([first.withdrawn_player,first.win,first.status,first.score],[11,12,'void','11 : 8  3 : 5']);
  open('b');
  assert.equal(data.judge.matchId,102);
  page.fillExample();
  await submit();
  assert.deepEqual(submissions[1],{rev:2,table:2,matchId:102,playerId:14,reason:'右方未到场，未开打'});
  assert.equal(data.page.completed,2,data.error);
  const last=data.page.games[1];
  assert.deepEqual([last.withdrawn_player,last.win,last.status,last.score],[14,13,'void','']);
  assert.equal(dialogs.length,0);
  await page.restart();
  assert.equal(data.page.completed,0);
  assert.ok(data.page.games.every(game=>game.status==='scheduled' && !game.win));
});

test('漏传对局编号在确认后被拒，空原因、错误局分和选错弃权方均不改变进度',async t=>{
  const {page,open,submit,dialogs}=await phone(t);
  async function rejected(error) {
    await submit();
    assert.match(page.data.error,error);
    const dialog=dialogs.shift();
    assert.equal(dialog.title,'操作未完成');
    assert.match(dialog.content,error);
    assert.equal(page.data.page.completed,0);
    page.cancelJudge();
    assert.equal(page.data.judge,null);
    assert.equal(page.data.error,'','取消后不应显示上一张裁定表单的错误');
  }
  open('a');
  page.fillExample();
  delete page.data.judge.matchId;
  await rejected(/核对本人所在的对局/);
  open('a');
  await rejected(/原因/);
  open('a');
  page.fillExample();
  page.judgeInput({currentTarget:{dataset:{key:'partial'}},detail:{value:'11:8 11:6'}});
  await rejected(/中断局分/);
  open('b');
  page.fillExample();
  await rejected(/左方弃权/);
});

test('本机端拒绝缺号、串场、错台、非参赛者、过期重放与未开打填分',async t=>{
  const {api}=await phone(t);
  const path='draw/1/judge';
  const first={rev:1,table:1,playerId:11,reason:'受伤退出',partial:[[11,8],[3,5]]};
  await assert.rejects(api(path,first),/核对本人所在的对局/);
  first.matchId=101;
  for (const change of [{matchId:102},{table:2},{playerId:14},{playerId:90}])
    await assert.rejects(api(path,{...first,...change}),/核对本人所在的对局/);
  await api(path,first);
  await assert.rejects(api(path,first),/已变化/);
  const next={rev:2,matchId:102,table:2,playerId:14,reason:'未到场'};
  await assert.rejects(api(path,{...next,partial:[[0,0]]}),/清空/);
  await assert.rejects(api(path,{...next,score:[0,2]}),/完赛比分/);
  assert.equal((await api('draw/1')).completed,1);
  await api(path,next);
  await assert.rejects(api(path,{...next,rev:3}),/两场已完成/);
  await assert.rejects(api('auth/wechat',{}),/仅支持/);
});
