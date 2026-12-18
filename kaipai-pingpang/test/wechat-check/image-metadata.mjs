// Public assurance probe, no network or real profiles. Run independently of the green suite.
// Report a failure when a non-pixel marker survives the moderation -> public image boundary.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {crc32} from 'node:zlib';
import {createHash} from 'node:crypto';
import {jpeg} from '../image-fixtures.mjs';
import {moderate} from '../../cloudrun/features/moderation.js';
import {validatePublicImage} from '../../cloudrun/features/public-image.js';

const marker=Buffer.from('QT-SYNTHETIC-METADATA-CHECK');
const jpegBytes=Buffer.from(jpeg.split(',')[1],'base64');
const jpg=Buffer.concat([jpegBytes.subarray(0,2),Buffer.from([255,254,0,marker.length+2]),marker,jpegBytes.subarray(2)]);
const pngBytes=readFileSync(new URL('../../wechat/assets/tabs/profile.png',import.meta.url));
const uint=i=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(i);return bytes;};
const text=Buffer.concat([Buffer.from('tEXtComment\0'),marker]);
const png=Buffer.concat([pngBytes.subarray(0,33),uint(text.length-4),text,uint(crc32(text)),pngBytes.subarray(33)]);
const fail=(code,message)=>{throw Error(code+' '+message);};
const approved={
  me:{id:11},sessionHash:'test',fail,
  digest:value=>createHash('sha256').update(value).digest('hex'),
  active:p=>p?.valid,transaction:fn=>fn({}),
  row:async(_,sql)=>{
    if(sql.startsWith('SELECT decision FROM content_checks'))return {decision:'allow'};
    if(sql.includes('FOR UPDATE'))return {valid:true};
    throw Error('未知查询');
  }
};
let issues=0,total=0;
for(const [label,path,key] of [
  ['头像','/api/community/avatar','url'],['俱乐部封面','/api/community/edit','cover'],['海报','/api/event/7/poster','poster']
]){
  for(const [type,bytes] of [['jpeg',jpg],['png',png]]){
    if(key==='poster' && type!=='jpeg')continue;
    const input='data:image/'+type+';base64,'+bytes.toString('base64');
    const image=await moderate({...approved,path},{[key]:input});
    assert.ok(image);
    validatePublicImage(image,key==='poster',fail);
    const remains=Buffer.from(image.split(',')[1],'base64').includes(marker);
    console.log(label,type,remains?'未通过，保留了隐藏注释':'已清理隐藏注释');
    total++;
    if(remains)issues++;
  }
}
console.log('保留合成标记 '+issues+'/'+total+'。人工通过为模拟结果，未测试真实手机及正式环境。');
if(issues)process.exitCode=1;
