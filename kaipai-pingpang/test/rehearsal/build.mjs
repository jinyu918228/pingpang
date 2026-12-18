// This is a standalone preview project. Only the event page and pure formatting code
// come from the regular client. No cloud configuration, login, storage or real player.
import {readFileSync, writeFileSync, mkdtempSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const app = name => read('../../wechat/'+name);
const project = JSON.parse(app('project.config.json'));
assert.equal(project.appid, 'wxbeb5aa45e6b25ae6');
project.projectname = 'qiutai-offline-rehearsal';
const out = mkdtempSync(join(tmpdir(),'qiutai-offline-'));
const put = (name, body) => {
  const text = typeof body === 'string' ? body : JSON.stringify(body,null,2);
  assert.doesNotMatch(text,/wx\.(?:cloud|request|login|uploadFile|downloadFile|connectSocket|navigateTo|.*Storage)|https?:\/\/|qtwprod|kaipai-pp-api|open-type="share"/);
  writeFileSync(join(out,name),text);
};
mkdirSync(join(out,'pages/events'),{recursive:true});
put('project.config.json',project);
put('app.js','App({});');
put('app.json',{pages:['pages/events/index'],window:{
  navigationBarTitleText:'球台网 · 本机演练',navigationBarBackgroundColor:'#2D528E',
  navigationBarTextStyle:'white',backgroundColor:'#F7F7F3'
},sitemapLocation:'sitemap.json'});
put('sitemap.json',{rules:[{action:'disallow',page:'*'}]});
put('api.js',read('api.js'));
put('utils.js',app('utils.js'));
put('app.wxss',app('app.wxss'));
put('pages/events/index.json',{enableShareAppMessage:false,enableShareTimeline:false});
put('pages/events/index.wxss',app('pages/events/index.wxss')+'\n'+read('phone.wxss'));
const js = app('pages/events/index.js');
const html = app('pages/events/index.wxml');
function part(start,end,src=js) {
  const i=src.indexOf(start), j=end ? src.indexOf(end,i+start.length) : src.length;
  assert.ok(i>=0 && j>i, '请核对正式页面 '+start);
  return src.slice(i,j);
}
// Keep the real form builder, validation, receipt, roster and submission handlers.
// Expose just the three actions in this exercise. All requests go to the memory API.
let page = [
  "const api = require('../../api'); const eventPromotion = null;",
  part('const {\n  scoreEditor','  onShareAppMessage('),
  read('controls.js'),
  part('  resetAccount()','  async onPullDownRefresh()'),
  part('  applyFilter(keepHistory','  async loadPosters('),
  '  loadPosters() {},',
  part('  async showRoster(', '  async assignDuty('),
  part('  openPairings(id)', '  morePairings()'),
  part('  toggleWaiver()', '  change(e) {'),
  part('  async act(e)', '    if (!me) {'),
  "    if (!me || !this.canSubmit(owner) || !['publish','join','leave'].includes(action)) return;",
  part('    const event = [...this.data.events, ...this.data.history].find(item => String(item.id) === String(id)) || null;', '    let match ='),
  part('    let fields = [];\n    let path = action;', '      if (edits[action] && event) {'),
  "      if (action === 'publish') {",
  part("        const [meta,clubs] = await Promise.all([api('meta'),api('clubs')]);","      } else if (action === 'pair') {"),
  '        this.prefill(fields);',
  part("      } else if (['join','leave','waitlist','drop-seat','accept-seat'].includes(action))", "      } else if (match && match.actions.includes(action))"),
  '      }',
  part('      for (const f of fields) if (f.options)',"      if (action==='pair') {"),
  part("      if (action==='absent') data.player_id", "      if (action==='publish' && result.id &&"),
  "      if (action==='leave') this.setData({completed:true});",
  part('      wx.showToast({ title: result.message ||',null)
].join('\n');
assert.doesNotMatch(page,/\b(?:switchTab|chooseMedia|onShareAppMessage|navigateTo|getFileSystemManager)\b/);
put('pages/events/index.js',page);
const waiver=part('    <view wx:if="{{(editor.action === \'join\'', '    <include src="../../score.wxml"',html);
put('pages/events/index.wxml',read('phone.wxml').replace('<!-- waiver -->',waiver));
console.log(out);
