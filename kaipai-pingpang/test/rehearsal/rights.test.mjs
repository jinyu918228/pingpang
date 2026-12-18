import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {buildPrivacy} from './build-privacy.mjs';

const project=buildPrivacy({rights:true});
after(()=>rmSync(project,{recursive:true,force:true}));
const read=file=>readFileSync(join(project,file),'utf8');
const path='pages/check/index.js';
const sequence=[true,true,true,false,true,true];

function simulate(choices,script=read(path)){
  const module={exports:{}},prompts=[];
  let page,timer;
  runInNewContext(read('client.js'),{module});
  runInNewContext(script,{
    Page:def=>{page=def;},
    require:name=>{assert.equal(name,'../../client');return module.exports;},
    wx:{
      hideShareMenu(){},
      async showModal(opts){
        prompts.push(opts);
        const confirm=choices.shift();
        if(typeof confirm==='function')return confirm();
        return typeof confirm==='boolean'?{confirm,cancel:!confirm}:{};
      }
    },
    setTimeout(fn){timer=fn;return 1;},clearTimeout(){timer=null;}
  });
  page.setData=patch=>Object.assign(page.data,patch);
  page.onLoad();page.onShow();
  return {page,prompts,get timer(){return timer;}};
}

test('权益演练只允许本机弹窗和隐藏分享，沿用新版隐私页实际操作代码',()=>{
  assert.deepEqual(JSON.parse(read('app.json')).pages,['pages/check/index']);
  assert.deepEqual(read(path).match(/\bwx\.\w+/g),['wx.showModal','wx.hideShareMenu']);
  assert.doesNotMatch(read('client.js'),/\bwx\b|\brequire\b|https?:|qtwprod|kaipai-pp-api/);
  const page=readFileSync(new URL('../../wechat/pages/privacy/index.js',import.meta.url),'utf8');
  assert.ok(read('client.js').replace(/\bhandset\./g,'wx.').includes(page.slice(page.indexOf('  field(e)'),page.indexOf('  openGuide()'))));
  for(const action of ['code','guardian','withdraw','rights','close']){
    assert.ok(readFileSync(new URL('../../wechat/pages/privacy/index.wxml',import.meta.url),'utf8').includes('data-action="'+action+'"'));
  }
});

test('权益演练六次真实选择回调依次核对监护、撤回、取消、拦截与成功注销',async()=>{
  const run=simulate([...sequence]),{page,prompts}=run;
  await page.onReady();
  assert.equal(prompts.length,0);
  await Promise.all([page.run(),page.run()]);
  for(let i=0;i<6;i++){
    if(i)await run.timer();
    assert.equal(page.data.error,'');
    assert.equal(page.data.rows.length,i+1);
    assert.equal(prompts.length,i+1);
    assert.equal(page.data.done,i===5);
    assert.ok(prompts[i].title.startsWith('演练 · '));
    assert.equal(page.data.rows[i].button,sequence[i]?prompts[i].confirmText:prompts[i].cancelText);
  }
  assert.match(prompts[0].content,/监护人重新确认/);
  assert.match(prompts[1].content,/法定监护人.*QT-91000001$/);
  assert.match(prompts[2].content,/退出所有设备.*不会自动退赛/);
  for(const prompt of prompts.slice(3))assert.match(prompt.content,/注销后无法恢复原账号/);
  await page.run();
  assert.equal(prompts.length,6);
  assert.equal(run.timer,null);
});

test('直达预览只唤起首个弹窗，不会预选答案或自动同意',async()=>{
  const dir=buildPrivacy({rights:true,startOnReady:true});
  try{
    const script=readFileSync(join(dir,path),'utf8');
    assert.equal(readFileSync(join(dir,'client.js'),'utf8'),read('client.js'));
    let choose;
    const pending=new Promise(resolve=>{choose=resolve;});
    const run=simulate([()=>pending,...sequence.slice(1)],script);
    const first=run.page.onReady();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(run.prompts.length,1);
    assert.equal(run.page.data.rows.length,0);
    assert.equal(run.timer,null);
    choose({confirm:true,cancel:false});
    await first;
    for(let i=1;i<6;i++)await run.timer();
    assert.equal(run.page.data.done,true);
    assert.equal(run.prompts.length,6);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('任何一步选错或弹窗无返回均不报通过，可从全新虚拟账号重试',async()=>{
  for(let i=0;i<6;i++){
    for(const answer of [null,!sequence[i]]){
      const run=simulate([...sequence.slice(0,i),answer,true]);
      for(let n=0;n<=i;n++)await run.page.run();
      assert.equal(run.page.data.done,false);
      assert.ok(run.page.data.error);
      assert.equal(run.page.data.rows.length,0);
      assert.equal(run.timer,null);
      await run.page.run();
      assert.equal(run.page.data.rows.length,1);
      assert.equal(run.page.data.error,'');
    }
  }
});

test('切到后台停止下一步，销毁页面后不再处理延迟回调',async()=>{
  let resolve;
  const pending=new Promise(done=>{resolve=done;});
  const run=simulate([true,()=>pending]);
  await run.page.run();
  run.page.onHide();
  assert.equal(run.timer,null);
  await run.page.run();
  assert.equal(run.prompts.length,1);
  run.page.onShow();
  const second=run.page.run();
  run.page.onUnload();
  resolve({confirm:true,cancel:false});
  await second;
  assert.equal(run.timer,null);
  assert.equal(run.page.data.rows.length,1);
  assert.equal(run.page.advance,null);
});
