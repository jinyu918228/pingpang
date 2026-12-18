import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {cleanPublicImage,validatePublicImage} from '../../cloudrun/features/public-image.js';
import {imageFixtures} from './image-fixtures.mjs';

const jpeg=createRequire(new URL('../../cloudrun/package.json',import.meta.url))('jpeg-js');
const hashes={
  avatarOk:'bc620bf6a786bb3e9ca3925b4d7a1c5f5f385902a4973cc1f266e3518ebb870a',
  avatarRisk:'6e7c0059ea1952df73ec9ee392792ed92bca33cafaa843f7d1501810562f3f08',
  posterOk:'f2b6c30aed9c00fe719c869fa311c23f2b9d5dec95a6df4c07be61ac4c0edb92',
  posterRisk:'e0e64e3f283224206d73422c0b7505ccfbeac6f4eb1c954d5ab32e3e794aed30',
};
const samples=imageFixtures();
test('图片检测只使用四个固定合成样本，修改一批不影响下一批',()=>{
  assert.deepEqual(Object.keys(samples).sort(),Object.keys(hashes).sort());
  const copy=imageFixtures();
  for(const bytes of Object.values(copy))bytes.fill(0);
  assert.deepEqual(imageFixtures(),samples);
});
for(const [name,hash] of Object.entries(hashes)){
  test(name+' 图像摘要、尺寸和上传校验通过，不含 EXIF 或隐藏注释',()=>{
    const bytes=samples[name], poster=name.startsWith('poster');
    assert.ok(Buffer.isBuffer(bytes));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),hash);
    const image='data:image/jpeg;base64,'+bytes.toString('base64');
    assert.ok(image.length<=(poster?30000:84000));
    validatePublicImage(image,poster,(code,message)=>assert.fail(code+' '+message));
    const {width,height}=jpeg.decode(bytes,{tolerantDecoding:false});
    assert.deepEqual([width,height],poster?[800,450]:[440,440]);
    // Only the generic JFIF header is permitted. Entropy-coded FF is escaped.
    assert.equal(bytes.toString('hex',0,20),'ffd8ffe000104a46494600010100000100010000');
    assert.doesNotMatch(bytes.toString('latin1',20),/\xff[\xe0-\xef\xfe]/);
    assert.equal(cleanPublicImage(image),image);
  });
}
