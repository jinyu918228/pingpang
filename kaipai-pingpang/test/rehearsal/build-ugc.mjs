// A standalone preview. Extract the shipped client checks, substitute only the
// identities, picture picker, confirm response and the in-memory review service.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {fixtures} from './ugc-fixtures.mjs';

const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
function part(text,from,until) {
  const a=text.indexOf(from), b=text.indexOf(until,a+from.length);
  assert.ok(a>=0&&b>a,'需重新核对正式代码 '+from);
  return text.slice(a,b);
}
export function client() {
  const privacy=read('../../wechat/pages/privacy/index.js');
  const photos=read('../../wechat/media.js');
  const events=read('../../wechat/pages/events/index.js');
  const nameRules=part(read('../../cloudrun/features/public.js'),'const gap=','// The owner')
    .replace('export const mobileNumber','const mobileNumber');
  assert.ok(nameRules.includes('new RegExp(phonePattern)'));
  const check=part(read('../../cloudrun/features/moderation.js'),'function checkSample','export async function moderate');
  const nameOnly=part(check,'function checkSample','  const poster=')+'}\n';
  assert.ok(nameOnly.includes('mobileNumber.test(sample.text)'));
  const media=part(photos,'async function publicImage','module.exports=')
    .replace('path||(await choose())[0]','path');
  const loop=part(events,'        for (const width of [480','      // 微信选图');
  const wxCall=part(events,'const wxCall =','function publishWarning');
  assert.ok(loop.includes('await media.publicImage(tempFilePath,true)'));
  const methods=part(privacy,'  async refresh(){','  openGuide(){').replace(/\bwx\./g,'handset.');
  assert.ok(methods.includes('reviewImage(e)')&&methods.includes('this.checkReview('));
  const instructions=part(privacy,'const labels=','Page({');
  const confirm=privacy.match(/^  review:'[^']+'/m);
  assert.ok(confirm);
  return [
    nameRules, nameOnly, media, wxCall, instructions,
    'const prompts={'+confirm[0]+'};',
    'async function poster(path){const media={publicImage},tempFiles=[{tempFilePath:path}];let poster=null;',
    loop.replaceAll('          if (!this.current(owner)) return;','').replace(/      }\s*$/,''),
    'return poster;}', 'function makeForm(api,handset){return {',methods,'};}',
    'module.exports={makeForm,mobileNumber,checkSample,upload,poster};'
  ].join('\n');
}
export function buildUgc() {
  const project=JSON.parse(read('../../wechat/project.config.json'));
  assert.equal(project.appid,'wxbeb5aa45e6b25ae6');
  project.projectname='qiutai-offline-ugc';
  project.setting.uploadWithSourceMap=false;
  const image=read('../../wechat/pages/privacy/index.wxml').match(/<image [^>]*bindload="reviewImage"[^>]*\/>/);
  assert.ok(image && image[0].includes('binderror="reviewImage"'));
  const files={
    'project.config.json':project,
    'app.js':'App({});',
    'app.json':{pages:['pages/check/index'],window:{navigationBarTitleText:'球台网 · 内容演练',
      navigationBarBackgroundColor:'#2D528E',navigationBarTextStyle:'white',backgroundColor:'#F3F6FA'},sitemapLocation:'sitemap.json'},
    'app.wxss':'page{background:#F3F6FA;color:#192C49;}',
    'sitemap.json':{rules:[{action:'disallow',page:'*'}]},
    'client.js':client(),
    'model.js':read('ugc-model.js'),
    'samples.js':'module.exports='+JSON.stringify(fixtures())+';',
    'pages/check/index.json':{enableShareAppMessage:false,enableShareTimeline:false},
    'pages/check/index.js':read('ugc-phone.js'),
    'pages/check/index.wxml':read('ugc-phone.wxml').replace('<!-- review-image -->',image[0]),
    'pages/check/index.wxss':read('ugc-phone.wxss')
  };
  for(const [file,data] of Object.entries(files)) {
    const text=typeof data==='string'?data:JSON.stringify(data,null,2);
    assert.doesNotMatch(text,/https?:\/\/|wss?:\/\/|qtwprod|kaipai-pp-api|open-type|onShare|web-view|globalThis|wx\.cloud/i);
    if(file.endsWith('.js')) {
      const safe=text.replace(/require\('\.\.\/\.\.\/(samples|client|model)'\)/g,'')
        .replace(/\bwx\.(?:getFileSystemManager|getImageInfo|compressImage|hideShareMenu|env\.USER_DATA_PATH)\b/g,'allowed');
      assert.doesNotMatch(safe,/\b(?:wx|require|import|eval|Function|fetch|getApp)\b/);
    }
    files[file]=text;
  }
  const out=mkdtempSync(join(tmpdir(),'qiutai-offline-ugc-'));
  mkdirSync(join(out,'pages/check'),{recursive:true});
  for(const [file,text] of Object.entries(files))writeFileSync(join(out,file),text);
  return out;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)console.log(buildUgc());
