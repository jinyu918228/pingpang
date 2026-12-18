import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {crc32,deflateSync} from 'node:zlib';
import {cleanPublicImage,validatePublicImage} from '../cloudrun/features/public-image.js';
import {fixtures} from './rehearsal/ugc-fixtures.mjs';
import {jpeg} from './image-fixtures.mjs';

const require=createRequire(new URL('../cloudrun/package.json',import.meta.url));
const codec=require('jpeg-js'),{PNG}=require('pngjs');
const secret=Buffer.from('SYNTHETIC-ONLY');
const bytes=url=>Buffer.from(url.split(',')[1],'base64');
const url=(type,buf)=>'data:image/'+type+';base64,'+buf.toString('base64');
const fail=(code,message)=>{throw Error(code+' '+message);};
function tiff(direction,big){
  const data=Buffer.from(big?'4d4d002a00000008000101120003000000010000000000000000':
    '49492a0008000000010012010300010000000000000000000000','hex');
  if(big)data.writeUInt16BE(direction,18);
  else data.writeUInt16LE(direction,18);
  return Buffer.concat([data,secret]);
}
function segment(type,data){
  const marker=Buffer.from([255,type,0,0]);
  marker.writeUInt16BE(data.length+2,2);
  return Buffer.concat([marker,data]);
}
const app1=data=>segment(225,Buffer.concat([Buffer.from('Exif\0\0'),data]));
test('横图保留大端和小端 EXIF 的八个方向，去掉原附注和预览，像素不变',()=>{
  const original=Buffer.from(fixtures().posterA,'base64');
  const decoded=codec.decode(original);
  assert.notEqual(decoded.width,decoded.height);
  for(const big of [false,true])for(let d=1;d<=8;d++){
    const encoded=Buffer.concat([original.subarray(0,2),app1(tiff(d,big)),segment(225,secret),
      segment(254,secret),segment(237,secret),original.subarray(2,-2),segment(254,secret),original.subarray(-2)]);
    const image=url('jpeg',encoded);
    validatePublicImage(image,true,fail);
    const result=cleanPublicImage(image);
    validatePublicImage(result,true,fail);
    const clean=bytes(result);
    assert.ok(!clean.includes(secret));
    const dir=clean.indexOf(Buffer.from('Exif\0\0'));
    assert.equal(dir,6);
    assert.equal(clean.readUInt16LE(dir+6+18),d);
    assert.deepEqual(codec.decode(clean).data,decoded.data);
    assert.equal(cleanPublicImage(result),result);
  }
});
function chunk(type,data=Buffer.alloc(0)){
  const c=Buffer.alloc(data.length+12);
  c.writeUInt32BE(data.length);
  c.write(type,4);
  data.copy(c,8);
  c.writeUInt32BE(crc32(c.subarray(4,-4)),c.length-4);
  return c;
}
test('调色板 PNG 清除文本、位置附注，保留方向、透明度和像素颜色',()=>{
  const data=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',Buffer.from('00000002000000010803000000','hex')),
    chunk('PLTE',Buffer.from('ff00000000ff','hex')),chunk('tRNS',Buffer.from([0,255])),
    chunk('tEXt',Buffer.concat([Buffer.from('Comment\0'),secret])),
    chunk('zTXt',Buffer.concat([Buffer.from('Comment\0\0'),deflateSync(secret)])),
    chunk('iTXt',Buffer.concat([Buffer.from('Comment\0\0\0\0\0'),secret])),
    chunk('eXIf',tiff(6,true)),chunk('IDAT',deflateSync(Buffer.from([0,0,1]))),chunk('IEND')]);
  const input=url('png',data);
  validatePublicImage(input,false,fail);
  const result=cleanPublicImage(input);
  validatePublicImage(result,false,fail);
  const out=bytes(result);
  assert.ok(!out.includes(secret) && !out.includes(deflateSync(secret)));
  assert.equal(out.readUInt16LE(out.indexOf('eXIf')+4+18),6);
  assert.deepEqual(PNG.sync.read(out).data,PNG.sync.read(data).data);
  assert.equal(cleanPublicImage(result),result);
  data[data.indexOf(secret)]^=1;
  assert.throws(()=>validatePublicImage(url('png',data),false,fail),/400/);
});
test('异常方向偏移不读取原附注，旧图截断、夹带第二幅图时无法返回原图',()=>{
  const original=bytes(jpeg), invalid=tiff(6,false);
  invalid.writeUInt32LE(0xffffffff,4);
  assert.equal(cleanPublicImage(url('jpeg',Buffer.concat([original.subarray(0,2),app1(invalid),original.subarray(2)]))),jpeg);
  for(const data of [original.subarray(0,-2),Buffer.concat([original,original])]){
    assert.equal(cleanPublicImage(url('jpeg',data)),null);
  }
  assert.equal(cleanPublicImage(null),null);
});
