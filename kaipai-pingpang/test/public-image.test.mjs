import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {validatePublicImage} from '../cloudrun/features/public-image.js';
import {policy} from '../cloudrun/features/public.js';
import {loadWechatPages} from './wechat-pages.mjs';
import {jpeg, sizedJpeg} from './image-fixtures.mjs';

const {PNG}=createRequire(new URL('../cloudrun/package.json',import.meta.url))('pngjs');
const icon=readFileSync(new URL('../wechat/assets/tabs/profile.png',import.meta.url));
const png=bytes=>'data:image/png;base64,'+bytes.toString('base64');
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const validate=image=>validatePublicImage(image,false,fail);

test('头像和俱乐部封面按含前缀的总长度检查，正常 JPG、PNG 可读，缺尾或多余数据拒绝',()=>{
  const valid=sizedJpeg(83999);
  assert.equal(valid.length,83999);
  validate(valid);
  validate(png(icon));
  for(const image of [sizedJpeg(84003),png(icon.subarray(0,-12)),png(Buffer.concat([icon,icon.subarray(-12)])),
    jpeg+'=',jpeg.replace('/9j/','/9j/\n')]) {
    assert.throws(()=>validate(image),{status:400});
  }
});

test('压缩后很小的 PNG 仍校验像素数，400 万像素允许，超过时拒绝',()=>{
  const make=height=>png(PNG.sync.write({width:2000,height,data:Buffer.alloc(2000*height*4)}));
  const allowed=make(2000), larger=make(2001);
  assert.ok(larger.length<84000);
  validate(allowed);
  assert.throws(()=>validate(larger),{status:400});
});

// Exercise the generated page and media module, with local results in place of WeChat I/O.
function device(images,remove=false) {
  const writes=[], widths=[], storage=new Map();
  const wx={
    getAccountInfoSync:()=>({miniProgram:{appId:config.appId}}),
    getStorageSync:key=>storage.get(key),
    showActionSheet:({success})=>success({tapIndex:remove?1:0}),
    chooseMedia:({success})=>success({tempFiles:[{tempFilePath:'synthetic'}]}),
    compressImage:({compressedWidth,success})=>{
      const tempFilePath=widths.push(compressedWidth)-1;
      const output={tempFilePath};
      if (success) return success(output);
      return Promise.resolve(output);
    },
    getFileSystemManager:()=>({readFileSync:i=>images[i][0].split(',')[1]}),
    getImageInfo:async({src})=>{
      const [,width,height]=images[src];
      if(!width)throw Error('预览失败');
      return {width,height};
    },
    cloud:{async callContainer({path,data}) {
      if(path==='/api/privacy/version')return {statusCode:200,data:{policy}};
      writes.push([path,data.poster]);
      return {statusCode:200,data:{ok:true}};
    }},
  };
  const {config,media,openEvents}=loadWechatPages(wx);
  const key=['clubSession',config.appId,config.cloudEnv,config.cloudService].join(':');
  storage.set(key,'a'.repeat(64));
  storage.set(key+':owner',91);
  const page=openEvents();
  page.owner={id:91};
  page.setData({me:{id:91},loading:false,loadError:'',posters:{}});
  page.refresh=async()=>{};
  const choose=async()=>page.replacePoster({currentTarget:{dataset:{id:27}}});
  return {writes,widths,media,page,choose};
}

test('本机选图对过长、读不出的头像继续压缩，只返回符合要求的图片',async()=>{
  const fit=sizedJpeg(83999);
  const {media,widths}=device([[jpeg,220,20000],[jpeg,0,0],[fit,96,96]]);
  assert.equal(await media.upload('synthetic'),fit);
  assert.deepEqual(widths,[220,160,96]);
});

test('海报选图自动跳过像素超限和文件过长的图片，边界内的 JPG 只发送一次',async()=>{
  const fit=sizedJpeg(29999);
  const {page,choose,widths,writes}=device([[jpeg,480,9000],[sizedJpeg(30003),320,300],[fit,180,100]]);
  await choose();
  assert.equal(page.data.error,'');
  assert.deepEqual(widths,[480,320,180]);
  assert.deepEqual(writes,[['/api/event/27/poster',fit]]);
  validatePublicImage(writes[0][1],true,fail);
});

test('连续三个 PNG 不能作为海报提交，主动移除海报才发送清空请求',async()=>{
  const bad=device(Array(3).fill([png(icon),128,128]));
  await bad.choose();
  assert.match(bad.page.data.error,/JPG/);
  assert.deepEqual(bad.writes,[]);
  const remove=device([],true);
  await remove.choose();
  assert.deepEqual(remove.writes,[['/api/event/27/poster',null]]);
});
