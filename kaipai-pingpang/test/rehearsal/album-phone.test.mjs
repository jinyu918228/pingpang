import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {readFileSync, readdirSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {setImmediate as settle} from 'node:timers/promises';
import {buildAlbum} from './build-album.mjs';
import {fixtures} from './ugc-fixtures.mjs';

const root=buildAlbum();
after(()=>rmSync(root,{recursive:true,force:true}));
const read=file=>readFileSync(join(root,file),'utf8');
const images=fixtures();
const entry='pages/album/index';

test('相册演练只注册手动选图页，使用原生头像和相册入口，不携带样图、网络或持久化调用',()=>{
  assert.deepEqual(JSON.parse(read('app.json')).pages,[entry]);
  assert.deepEqual(JSON.parse(read(entry+'.json')),{enableShareAppMessage:false,enableShareTimeline:false});
  const template=read(entry+'.wxml');
  const avatar=template.match(/<button [^>]*open-type="chooseAvatar"[^>]*>/)?.[0]||'';
  assert.match(avatar,/bindtap="beginAvatar"/);
  assert.match(avatar,/bindchooseavatar="avatar"/);
  assert.match(avatar,/binderror="avatarError"/);
  assert.match(avatar,/data-pick-key=/);
  assert.match(avatar,/wx:key=/);
  assert.match(template,/<button [^>]*bindtap="poster"/);
  assert.match(template,/wx:key="reviewKey"[\s\S]*bindload="reviewImage" binderror="reviewImage"/);
  assert.ok(read(entry+'.js').includes('wx.chooseMedia('));
  for(const file of readdirSync(root,{recursive:true}).filter(f=>/\.(?:js|json|wxml|wxss)$/.test(f))){
    const text=read(file);
    assert.doesNotMatch(text,/wx\.(?:cloud|request|connect|login|upload|download|\w*Storage|save)|(?:write|append|copy|save)File|https?:\/\/|wss?:\/\/|web-view|kaipai-pp-api|qtwprod|onShare/);
    assert.ok(!Object.values(images).some(value=>text.includes(value)),file);
  }
});

// Only this test harness supplies paths, compressed bytes and simulated native
// callbacks. The device preview waits for real selection and rendering events.
function simulate() {
  const requests=[], compressions=[], timers=new Map(), files=new Map();
  let page, serial=0;
  const wx={
    hideShareMenu(){},
    chooseMedia(options){requests.push(options);},
    getFileSystemManager:()=>({readFileSync:(path,encoding)=>{
      assert.equal(encoding,'base64');
      return files.get(path);
    }}),
    getImageInfo:async()=>({width:220,height:220}),
    compressImage({src,compressedWidth,quality,success}){
      compressions.push([src,compressedWidth,quality]);
      const tempFilePath='result-'+compressions.length;
      files.set(tempFilePath,images[src]);
      if(success)return success({tempFilePath});
      return Promise.resolve({tempFilePath});
    },
  };
  const deps={};
  for(const name of ['model','client']){
    const module={exports:{}};
    runInNewContext(read(name+'.js'),{module,wx});
    deps['../../'+name]=module.exports;
  }
  runInNewContext(read(entry+'.js'),{
    wx, require:name=>deps[name], Page:definition=>{page=definition;},
    setTimeout:fn=>{timers.set(++serial,fn);return serial;},
    clearTimeout:id=>timers.delete(id),
  });
  page.setData=values=>{
    for(const [key,value] of Object.entries(values)){
      const parts=key.replace(/\[(\d+)\]/g,'.$1').split('.');
      const field=parts.pop();
      parts.reduce((obj,k)=>obj[k],page.data)[field]=value;
    }
  };
  page.onLoad();
  const row=kind=>page.data.rows.find(r=>r.kind===kind);
  function beginAvatar(){
    const currentTarget={dataset:{pickKey:page.data.pickKey}};
    page.beginAvatar({currentTarget});
    return {
      select:avatarUrl=>page.avatar({currentTarget,detail:{avatarUrl}}),
      fail:errMsg=>page.avatarError({currentTarget,detail:{errMsg}}),
    };
  }
  function beginPoster(){
    page.poster();
    return requests.at(-1);
  }
  async function pick(kind,src){
    if(kind==='avatar')await beginAvatar().select(src);
    else await beginPoster().success({tempFiles:[{tempFilePath:src}]});
    await settle();
    const item=page.data.state?.queue?.[0];
    assert.equal(item?.imageState,'loading');
    assert.ok(item.image==='data:image/jpeg;base64,'+images[src]);
    const {id,reviewKey}=item;
    return (type='load',width=220)=>page.reviewImage({
      type, currentTarget:{dataset:{id,reviewKey}},detail:{width,height:220},
    });
  }
  function expire(){
    assert.equal(timers.size,1);
    const [id,fn]=timers.entries().next().value;
    timers.delete(id);
    fn();
  }
  return {page,wx,row,beginAvatar,beginPoster,pick,expire,requests,compressions,timers};
}

test('模拟选图只读指定相册图片，等待加载后才计数，重选相同及不同内容分别核对',async()=>{
  const {page,row,pick,requests,compressions,timers}=simulate();
  assert.equal(requests.length+compressions.length,0);
  for(const kind of ['avatar','poster']){
    for(const [idx,letter] of ['A','A','B'].entries()){
      const src=kind+letter;
      const render=await pick(kind,src);
      assert.equal(row(kind).count,idx);
      assert.deepEqual(compressions.at(-1),kind==='avatar'?[src,220,72]:[src,480,65]);
      render();
      render(); // A duplicate decoder event must not issue a second receipt.
      assert.equal(row(kind).count,idx+1);
      assert.match(row(kind).result,[/模拟通过并重交/,/沿用审核/,/重新审核/][idx]);
      assert.equal(page.data.state,null);
      assert.equal(timers.size,0);
    }
  }
  assert.equal(requests.length,3);
  for(const {count,mediaType,sourceType,sizeType} of requests){
    assert.equal(count,1);
    assert.deepEqual([...mediaType],['image']);
    assert.deepEqual([...sourceType],['album']);
    assert.deepEqual([...sizeType],['compressed']);
  }
});

test('模拟 A、B、A 重选可复用之前通过的 A',async()=>{
  const {pick,row}=simulate();
  for(const src of ['posterA','posterB','posterA'])(await pick('poster',src))();
  assert.equal(row('poster').count,3);
  assert.match(row('poster').result,/沿用审核|复用/);
});

test('模拟拒绝权限、隐私限制、取消、未知错误和空回调均不算选图成功',()=>{
  const {beginAvatar,beginPoster,row,expire,compressions}=simulate();
  for(const [errMsg,pattern] of [
    ['auth deny',/权限/], ['permission denied',/权限/], ['privacy permission denied',/隐私/],
    ['cancel',/取消/], ['unknown',/未完成/],
  ]){
    beginAvatar().fail('chooseAvatar:fail '+errMsg);
    beginPoster().fail({errMsg:'chooseMedia:fail '+errMsg});
    for(const kind of ['avatar','poster'])assert.match(row(kind).status,pattern);
  }
  beginAvatar().select('');
  assert.match(row('avatar').status,/未完成|未取得/);
  for(const empty of [{tempFiles:[]},{tempFiles:[{}]},undefined]){
    beginPoster().success(empty);
    assert.match(row('poster').status,/未完成|未取得/);
  }
  for(const begin of [beginAvatar,beginPoster]){
    begin();
    expire();
  }
  for(const kind of ['avatar','poster']){
    assert.match(row(kind).status,/未收到.*回调/);
    assert.equal(row(kind).count,0);
  }
  assert.deepEqual(compressions,[]);
});

test('模拟压缩失败、显示失败、零宽和超时不能算审核通过或选图权限拒绝',async()=>{
  const {wx,beginAvatar,row,pick,expire}=simulate();
  const compress=wx.compressImage;
  wx.compressImage=()=>{throw Error('permission denied while decoding');};
  await beginAvatar().select('avatarA');
  assert.match(row('avatar').status,/读取或压缩失败/);
  wx.compressImage=compress;
  (await pick('avatar','avatarA'))('error');
  assert.match(row('avatar').status,/未正常显示/);
  (await pick('avatar','avatarA'))('load',0);
  assert.match(row('avatar').status,/未正常显示/);
  const late=await pick('avatar','avatarA');
  expire();
  late();
  assert.match(row('avatar').status,/显示超时/);
  assert.equal(row('avatar').count,0);
});

test('重置、重选和离页后忽略旧海报选择及图片事件',async()=>{
  const {page,row,beginPoster,pick,compressions,timers}=simulate();
  const old=beginPoster();
  page.reset();
  const render=await pick('poster','posterB');
  old.fail({errMsg:'cancel'});
  old.success({tempFiles:[{tempFilePath:'posterA'}]});
  assert.equal(compressions.length,1);
  page.reset();
  const latest=await pick('poster','posterB');
  render();
  assert.equal(page.data.state.queue[0].imageState,'loading');
  assert.equal(row('poster').count,0);
  page.onUnload();
  latest();
  assert.equal(row('poster').count,0);
  assert.equal(timers.size,0);
});

test('重置后旧头像的成功或失败回调不能影响下一次选择',async()=>{
  const {page,beginAvatar,row,compressions}=simulate();
  const stale=beginAvatar();
  page.reset();
  const fresh=beginAvatar();
  await stale.select('avatarA');
  stale.fail('cancel');
  assert.equal(compressions.length,0);
  await fresh.select('avatarB');
  assert.equal(page.data.state.queue[0].imageState,'loading');
  assert.equal(row('avatar').count,0);
});

test('模拟打开系统选择器使页面暂时隐藏，返回时只接受一次选择结果',async()=>{
  const {page,beginPoster,compressions,row}=simulate();
  const picker=beginPoster();
  page.onHide?.();
  page.onShow?.();
  const selected=picker.success({tempFiles:[{tempFilePath:'posterA'}]});
  picker.success({tempFiles:[{tempFilePath:'posterB'}]});
  picker.fail({errMsg:'cancel'});
  await selected;
  await settle();
  assert.equal(compressions.length,1);
  const {id,reviewKey}=page.data.state.queue[0];
  page.reviewImage({currentTarget:{dataset:{id,reviewKey}},type:'load'});
  assert.equal(row('poster').count,0);
  assert.match(row('poster').status,/未正常显示/);
});

test('模拟压缩超时后重新选图，旧压缩结果不能替换本次预览',async()=>{
  const {page,beginAvatar,wx,expire,pick,row}=simulate();
  const compress=wx.compressImage;
  let finish;
  wx.compressImage=opts=>new Promise(resolve=>{finish=()=>resolve(compress(opts));});
  const pending=beginAvatar().select('avatarA');
  expire();
  assert.match(row('avatar').status,/压缩超时/);
  wx.compressImage=compress;
  const render=await pick('avatar','avatarB');
  const current=page.data.state.queue[0];
  finish();
  await pending;
  assert.equal(page.data.state.queue[0].reviewKey,current.reviewKey);
  render();
  assert.equal(row('avatar').count,1);
});
