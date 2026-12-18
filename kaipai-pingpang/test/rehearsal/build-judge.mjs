// Standalone preview. Never copy the regular API, app boot, storage or navigation.
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const app=name=>read('../../wechat/'+name);
function part(text,start,end) {
  const i=text.indexOf(start), j=text.indexOf(end,i+start.length);
  assert.ok(i>=0 && j>i,'请核对正式赛程页面 '+start);
  return text.slice(i,j);
}
function insert(text,marker,replacement) {
  assert.equal(text.split(marker).length,2,'请核对演练模板 '+marker);
  return text.replace(marker,()=>replacement);
}

export function buildJudge({auto=false}={}) {
  const project=JSON.parse(app('project.config.json'));
  assert.equal(project.appid,'wxbeb5aa45e6b25ae6');
  project.projectname=auto?'qiutai-offline-judge-auto':'qiutai-offline-judge';
  const js=app('pages/draw/index.js'), html=app('pages/draw/index.wxml');
  let page=[
    "const api = require('../../api');",
    part(js,'const { shortWhen }','  onLoad(options)'),
    part(read('judge-controls.js'),'  onLoad()', '\n};')+'\n',
    part(js,'  async refresh()', '  toggleSettings()'),
    part(js,'  async send(action,','  reasonInput(e)'),
    part(js,'  openJudge(e)','  toggleHistory()'),
    '});'
  ].join('\n');
  // Add selectors and bind values so the example and typed edits use the same form.
  let buttons=part(html,'<block wx:if="{{page.manager && !page.early','\n      </view>');
  for (const [key,id] of [['a','left'],['b','right']]) {
    const attr='data-id="{{item.'+key+'}}"';
    buttons=insert(buttons,attr,'id="'+id+'" '+attr);
  }
  let form=part(html,'<view wx:if="{{judge}}"','<view wx:if="{{page.upNext}}"');
  for (const key of ['reason','partial']) {
    const attr='data-key="'+key+'"';
    form=insert(form,attr,'id="'+key+'" value="{{judge.'+key+'}}" '+attr);
  }
  for (const id of ['submit','cancel']) {
    const attr='bindtap="'+id+'Judge"';
    form=insert(form,attr,'id="'+id+'" '+attr);
  }
  form=insert(form,'<block wx:else>',`<block wx:else>
          <view class="sub-text">填入示例后，点「核对提交」，核对弃权方再确认。</view>
          <button id="example" class="outline-blue sm" bindtap="fillExample">填入示例</button>`);
  let template=insert(insert(read('judge-phone.wxml'),'<!-- original buttons -->',buttons),'<!-- original form -->',form);
  if(auto) {
    // Only the isolated test page gets the automatic confirmation callback.
    page=insert(page,'    return this.refresh();\n  },\n  fillExample()',`    if (!this.started) return this.runDemo();
  },
  fillExample()`);
    page=insert(page,'    return this.refresh();\n  },','    return this.runDemo();\n  },');
    page=insert(page,'wx.showModal({title:j.title','return this.confirmExample({title:j.title');
    page=insert(page,"if(r.confirm)this.send('judge',payload);","if(r.confirm)return this.send('judge',payload);");
    page=insert(page,'  openJudge(e)',part(read('judge-auto.js'),'  confirmExample(', '\n};')+'\n  openJudge(e)');
    template=insert(template,'<view class="shell">',`<view class="shell">
    <view class="card">自动演练 · 使用模拟确认，不操作真实比赛</view>`);
    template=insert(template,'wx:if="{{loading}}"','wx:if="{{loading || running}}"');
    template=insert(template,'wx:elif="{{page && page.active}}"','wx:elif="{{!error && page && page.active}}"');
  }
  const files={
    'project.config.json':project,
    'app.js':'App({});',
    'app.json':{pages:['pages/draw/index'],window:{
      navigationBarTitleText:auto?'球台网 · 自动演练':'球台网 · 退赛演练',navigationBarBackgroundColor:'#2D528E',
      navigationBarTextStyle:'white',backgroundColor:'#F7F7F3'
    },sitemapLocation:'sitemap.json'},
    'app.wxss':app('app.wxss'),
    'sitemap.json':{rules:[{action:'disallow',page:'*'}]},
    'utils.js':app('utils.js'),
    'api.js':read('judge-api.js'),
    'pages/draw/index.json':{enableShareAppMessage:false,enableShareTimeline:false},
    'pages/draw/index.js':page,
    'pages/draw/index.wxml':template,
    'pages/draw/index.wxss':app('pages/draw/index.wxss')+'\n'+read('judge-phone.wxss'),
  };
  for (const [name,body] of Object.entries(files)) {
    const text=typeof body==='string'?body:JSON.stringify(body,null,2);
    assert.doesNotMatch(text,/https?:\/\/|qtwprod|kaipai-pp-api|open-type="share"|onShare|switchTab|Storage/i);
    for (const call of text.matchAll(/\bwx\.(\w+)/g))
      assert.ok(['showToast','showModal','hideShareMenu'].includes(call[1]),'演练禁止调用 '+call[0]);
    files[name]=text;
  }
  const out=mkdtempSync(join(tmpdir(),'qiutai-offline-judge-'));
  mkdirSync(join(out,'pages/draw'),{recursive:true});
  for (const [name,text] of Object.entries(files)) writeFileSync(join(out,name),text);
  return out;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)
  console.log(buildJudge({auto:process.argv.includes('--auto')}));
