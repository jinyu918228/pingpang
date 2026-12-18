import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {buildPrivacy} from './build-privacy.mjs';

const project=buildPrivacy();
after(()=>rmSync(project,{recursive:true,force:true}));
const read=file=>readFileSync(join(project,file),'utf8');

function start(choices){
  const module={exports:{}};
  runInNewContext(read('client.js'),{module});
  let page,timer;
  const prompts=[];
  runInNewContext(read('pages/check/index.js'),{
    Page:init=>{page=init;},
    require:name=>{assert.equal(name,'../../client');return module.exports;},
    wx:{
      hideShareMenu(){},
      async showModal(opts){
        prompts.push(opts);
        const confirm=choices.shift();
        if(typeof confirm!=='boolean')return {};
        return {confirm,cancel:!confirm};
      }
    },
    setTimeout(fn){timer=fn;return 1;},
    clearTimeout(){timer=null;}
  });
  page.setData=patch=>Object.assign(page.data,patch);
  page.onLoad();page.onShow();
  return {page,prompts,get timer(){return timer;}};
}

test('隐私演练工程仅包含离线单页，调用正式客户端的版本确认逻辑',()=>{
  assert.deepEqual(JSON.parse(read('app.json')).pages,['pages/check/index']);
  assert.deepEqual(read('pages/check/index.js').match(/\bwx\.\w+/g),['wx.showModal','wx.hideShareMenu']);
  const original=readFileSync(new URL('../../wechat/api.js',import.meta.url),'utf8').trim();
  assert.ok(read('client.js').replace(/\bhandset\./g,'wx.').includes(original.slice(original.indexOf('\n'),original.lastIndexOf('module.exports'))));
});

for(const first of [true,false])test('隐私演练按真实选择验证两项，首轮'+(first?'同意':'拒绝'),async()=>{
  const run=start([first,!first]);
  const {page,prompts}=run;
  await page.onReady();
  assert.equal(page.data.error,'');
  assert.equal(page.data.done,false);
  assert.equal(page.data.rows[0].agree,first);
  await run.timer();
  assert.equal(page.data.error,'');
  assert.equal(page.data.done,true);
  await page.run();
  assert.equal(prompts.length,2);
  for(const [i,row] of page.data.rows.entries()){
    assert.equal(row.number,'QT-'+(90000001+i));
    assert.equal(row.agree,i===0?first:!first);
    assert.equal(row.opens,1);
    assert.equal(row.decisions,1);
    assert.match(row.result,row.agree?/原编号保留/:/游客可浏览/);
    assert.equal(prompts[i].title,'隐私政策更新 · 2.0.4');
    assert.match(prompts[i].content,/手选地区.*搜索词.*满30天.*公开战绩需另行授权/);
  }
});

test('取消、中断或重复选择都不能误报两项通过，返回前台可重试',async()=>{
  const run=start([null,true,true,false]);
  const {page}=run;
  await page.onReady();
  assert.match(page.data.error,/尚未选择/);
  assert.equal(page.data.rows.length,0);
  await page.run();
  page.onHide();
  assert.equal(run.timer,null);
  await page.run();
  assert.equal(run.prompts.length,2);
  page.onShow();
  await page.run();
  assert.match(page.data.error,/另一项/);
  assert.equal(page.data.done,false);
  assert.equal(page.data.rows.length,1);
  await page.run();
  assert.equal(page.data.done,true);
  assert.equal(page.data.rows[1].agree,false);
});
