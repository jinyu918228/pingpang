// Build a one-page, memory-only preview. Keep the actual consent and request
// paths, replacing the IO boundary. No cloud config, real session or form.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
// Inject the generated privacy page's real field handlers, confirmation
// prompts, busy checks and refresh flow. Never register it as a live page.
function formFactory(){
  const page=read('../../wechat/pages/privacy/index.js').trim();
  const imports="const theme=require('../../theme');\nconst api=require('../../api');";
  assert.ok(page.startsWith(imports)&&page.endsWith('});'));
  const body=page.slice(imports.length).replace(/\bwx\./g,'handset.').replace('Page({','return ({');
  assert.doesNotMatch(body,/\b(?:wx|require|module|globalThis|eval|Function|getApp|Page)\b/);
  assert.ok(body.includes('async act(e)')&&body.includes('return ({'));
  return 'function form(api,theme){\n'+body+'\n}\nreturn {api:request,form:form(request,{apply(){}})};';
}

export function buildPrivacy({rights=false,startOnReady=false}={}){
  assert.ok(!startOnReady||rights);
  const kind=rights?'rights':'privacy';
  const project=JSON.parse(read('../../wechat/project.config.json'));
  assert.equal(project.appid,'wxbeb5aa45e6b25ae6');
  project.projectname='qiutai-offline-'+kind+(startOnReady?'-start':'');
  project.setting.uploadWithSourceMap=false;
  const source=read('../../wechat/api.js').trim();
  const header="const { appId, cloudEnv, cloudService, checkAccount } = require('./config');";
  const footer='module.exports = request;';
  assert.ok(source.startsWith(header)&&source.endsWith(footer));
  const body=source.slice(header.length,-footer.length).replace(/\bwx\./g,'handset.');
  assert.doesNotMatch(body,/\b(?:wx|require|module|globalThis|eval|Function|getApp)\b/);
  assert.ok(body.includes("const policy='2.0.4';"));
  const files={
    'project.config.json':project,
    'app.js':'App({});',
    'app.json':{pages:['pages/check/index'],window:{navigationBarTitleText: rights?'球台网 · 权益演练':'球台网 · 隐私演练',
      navigationBarBackgroundColor:'#2D528E',navigationBarTextStyle:'white',backgroundColor:'#F5F7FA'},
      sitemapLocation:'sitemap.json'},
    'app.wxss':'page {background:#F5F7FA;color:#17263E;}',
    'sitemap.json':{rules:[{action:'disallow',page:'*'}]},
    'client.js':"module.exports=function(handset){\nconst appId='demo',cloudEnv='memory',cloudService='offline',checkAccount=()=>{};\n"+body+
      (rights?formFactory():'return request;')+"\n};\n",
    'pages/check/index.json':{enableShareAppMessage:false,enableShareTimeline:false},
    'pages/check/index.js':(startOnReady?'const startOnReady=true;\n':'')+read(kind+'-phone.js'),
    'pages/check/index.wxml':read(kind+'-phone.wxml'),
    'pages/check/index.wxss':read(kind+'-phone.wxss')
  };
  for(const [file,data] of Object.entries(files)){
    const text=typeof data==='string'?data:JSON.stringify(data,null,2);
    assert.doesNotMatch(text,/https?:\/\/|wss?:\/\/|qtwprod|kaipai-pp-api|open-type|onShare|web-view|\bglobalThis\b/i);
    // Fail closed on any unexpected native integration, including storage.
    assert.doesNotMatch(text.replace(/\bwx\.(showModal|hideShareMenu)\(/g,'allowed('),/\bwx(?!:|beb5aa45e6b25ae6\b)/);
    if(file.endsWith('.js'))assert.doesNotMatch(text.replace("require('../../client')",''),/\brequire\b|\bimport\b/);
    files[file]=text;
  }
  const out=mkdtempSync(join(tmpdir(),'qiutai-offline-'+kind+'-'));
  mkdirSync(join(out,'pages/check'),{recursive:true});
  for(const [file,text] of Object.entries(files))writeFileSync(join(out,file),text);
  return out;
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)
  console.log(buildPrivacy({rights:process.argv.includes('--rights'),startOnReady:process.argv.includes('--start')}));
