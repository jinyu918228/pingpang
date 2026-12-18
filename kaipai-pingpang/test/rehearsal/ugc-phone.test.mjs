import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {readFileSync,rmSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {validatePublicImage} from '../../cloudrun/features/public-image.js';
import {buildUgc} from './build-ugc.mjs';

const root=buildUgc();
after(()=>rmSync(root,{recursive:true,force:true}));
const read=name=>readFileSync(join(root,name),'utf8');
const pageFile='pages/check/index.js';

test('演练只注册单页，使用四张可读取的内置图，不包含相册入口、账号、存储或联网调用',()=>{
  assert.deepEqual(JSON.parse(read('app.json')).pages,['pages/check/index']);
  const files=readdirSync(root,{recursive:true}).filter(x=>/\.(js|wxml)$/.test(x));
  for(const file of files){
    assert.doesNotMatch(read(file),/wx\.(cloud|request|login|choose|upload|download|connect|.*Storage)|open-type|onShare|https?:\/\/|qtwprod|kaipai-pp-api/);
  }
  assert.match(read('pages/check/index.wxml'),/wx:key="reviewKey"[\s\S]+bindload="reviewImage" binderror="reviewImage"/);
  const module={exports:{}};
  runInNewContext(read('samples.js'),{module});
  const images=module.exports;
  assert.equal(new Set(Object.values(images)).size,4);
  for(const [name,value] of Object.entries(images))
    validatePublicImage('data:image/jpeg;base64,'+value,name.startsWith('poster'),()=>assert.fail(name));
});

// UI tests inject event sequences outside the preview. No event generator is
// included in the phone project. The real preview uses its own native events.
function simulate({missing=false,wrongError=false,changed=false,failRead=false,hold=false}={}){
  const originals=new Map(),reads=[],compressed=new Map(),events=[];
  const fs={
    writeFileSync(path,value,encoding){assert.equal(encoding,'base64');originals.set(path,value);},
    readFileSync(path){return compressed.get(path);},
    unlinkSync(path){assert.ok(originals.delete(path));},
  };
  const wx={env:{USER_DATA_PATH:'local'},hideShareMenu(){},getFileSystemManager:()=>fs,
    getImageInfo:async()=>({width:220,height:220}),
    compressImage({src,success,compressedWidth}){
      const input=originals.get(src);
      assert.ok(input);
      reads.push({input,src,compressedWidth});
      const tempFilePath=src+'.output';
      compressed.set(tempFilePath,changed&&reads.length===2?input.slice(0,-4)+'AAAB':input);
      if(failRead)throw Error('压缩失败');
      if(success)success({tempFilePath});
      else return Promise.resolve({tempFilePath});
    }
  };
  const modules={};
  for(const file of ['model','samples','client']){
    const module={exports:{}};
    runInNewContext(read(file+'.js'),{module,wx});
    modules['../../'+file]=module.exports;
  }
  let page;
  runInNewContext(read(pageFile),{wx,require:name=>modules[name],Page:def=>{page=def;},
    setTimeout:fn=>setTimeout(fn,missing?4:300),clearTimeout});
  page.setData=patch=>{
    for(const [key,value] of Object.entries(patch)){
      const route=key.replace(/\[(\d+)\]/g,'.$1').split('.'),last=route.pop();
      route.reduce((obj,k)=>obj[k],page.data)[last]=value;
    }
    const item=patch.state?.queue?.[0];
    if(!item?.image)return;
    const {id,reviewKey,image}=item;
    const bad=image.length<100;
    const event={currentTarget:{dataset:{id,reviewKey}},type:bad&&!wrongError?'error':'load',detail:{width:220,height:220}};
    events.push(event);
    if(!missing&&!hold)queueMicrotask(()=>page.reviewImage(event));
  };
  return {page,reads,originals,events};
}

test('九项回执依次完成，每次重选都从独立原文件重新压缩，六次均清理源文件',async()=>{
  const {page,reads,originals,events}=simulate();
  await page.start();
  assert.equal(page.data.success,true);
  assert.equal(page.data.passed,9);
  assert.equal(events.length,5);
  assert.equal(originals.size,0);
  assert.deepEqual(reads.map(r=>r.compressedWidth),[220,220,220,480,480,480]);
  for(const index of [0,3]){
    assert.ok(reads[index].input===reads[index+1].input);
    assert.notEqual(reads[index].src,reads[index+1].src);
    assert.ok(reads[index].input!==reads[index+2].input);
  }
});

test('同源文件压缩结果变化需重审，不误记为可复用',async()=>{
  const {page}=simulate({changed:true});
  await page.start();
  assert.equal(page.data.passed,8);
  assert.equal(page.data.success,false);
  assert.match(page.data.rows.find(r=>r.label==='头像重选').detail,/需重审/);
});

test('图片无回调、损坏图意外加载或压缩异常都不能通过，临时源图始终清理',async()=>{
  for(const options of [{missing:true},{wrongError:true},{failRead:true}]){
    const {page,originals}=simulate(options);
    await page.start();
    assert.equal(page.data.success,false);
    assert.ok(page.data.rows.some(row=>!row.ok));
    assert.equal(originals.size,0);
  }
});

test('中断后旧回调无效，下一轮必须重新加载图片',async()=>{
  const {page,events}=simulate({hold:true});
  const first=page.start();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(events.length,1);
  page.onHide();
  await first;
  assert.equal(page.data.done,false);
  const second=page.start();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(events.length,2);
  page.reviewImage(events[0]);
  assert.equal(page.data.state.queue[0].imageState,'loading');
  assert.equal(page.data.passed,2);
  page.onUnload();
  await second;
  assert.equal(page.data.done,false);
});
