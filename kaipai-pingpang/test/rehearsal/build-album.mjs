// Local manual picker preview. No login, network, example selections or persistent records.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {client} from './build-ugc.mjs';
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
export function buildAlbum(){
  const project=JSON.parse(read('../../wechat/project.config.json'));
  assert.equal(project.appid,'wxbeb5aa45e6b25ae6');
  project.projectname='qiutai-manual-album';
  project.setting.uploadWithSourceMap=false;
  const event=read('../../wechat/pages/events/index.js');
  const profile=read('../../wechat/pages/profile/index.wxml');
  assert.match(profile,/open-type="chooseAvatar" bindchooseavatar="avatar"/);
  assert.ok(event.includes("wxCall(wx.chooseMedia,{count:1,mediaType:['image'],sizeType:['compressed']})"));
  const image=read('../../wechat/pages/privacy/index.wxml').match(/<image [^>]*bindload="reviewImage"[^>]*\/>/);
  assert.ok(image&&image[0].includes('binderror="reviewImage"'));
  const files={
    'project.config.json':project,
    'app.js':'App({});',
    'app.json':{pages:['pages/album/index'],window:{navigationBarTitleText:'球台网 · 相册实测',
      navigationBarBackgroundColor:'#2D528E',navigationBarTextStyle:'white',backgroundColor:'#F3F6FA'},sitemapLocation:'sitemap.json'},
    'app.wxss':'page{background:#F3F6FA;color:#192C49;}',
    'sitemap.json':{rules:[{action:'disallow',page:'*'}]},
    'client.js':client(),
    'model.js':read('ugc-model.js'),
    'pages/album/index.json':{enableShareAppMessage:false,enableShareTimeline:false},
    'pages/album/index.js':read('album-phone.js'),
    'pages/album/index.wxml':read('album-phone.wxml').replace('<!-- review-image -->',image[0]),
    'pages/album/index.wxss':read('album-phone.wxss')
  };
  for(const [file,data] of Object.entries(files)){
    const text=typeof data==='string'?data:JSON.stringify(data,null,2);
    assert.doesNotMatch(text,/https?:\/\/|wss?:\/\/|qtwprod|kaipai-pp-api|onShare|web-view|globalThis|wx\.cloud|writeFile|saveFile|wxfile:|\.setStorage|saveImageToPhotosAlbum/i);
    if(file.endsWith('.js')){
      const safe=text.replace(/require\('\.\.\/\.\.\/(client|model)'\)/g,'')
        .replace(/\bwx\.(?:getFileSystemManager|getImageInfo|compressImage|hideShareMenu|chooseMedia)\b/g,'allowed');
      assert.doesNotMatch(safe,/\b(?:wx|require|import|eval|Function|fetch|getApp)\b/);
    }
    if(file.endsWith('wxml'))assert.doesNotMatch(text.replace('open-type="chooseAvatar"',''),/open-type/);
    files[file]=text;
  }
  const out=mkdtempSync(join(tmpdir(),'qiutai-manual-album-'));
  mkdirSync(join(out,'pages/album'),{recursive:true});
  for(const [file,text] of Object.entries(files))writeFileSync(join(out,file),text);
  return out;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)console.log(buildAlbum());
