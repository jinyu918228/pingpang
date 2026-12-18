import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const read = file => readFileSync(new URL('./client/' + file, import.meta.url), 'utf8');
const appId = 'wxbeb5aa45e6b25ae6';
const env = 'qtwtest-d0g01s0jma94e8225';
const service = 'qt-ugc-check';
const copy = data => JSON.parse(JSON.stringify(data));
const reply = (items = [],imageEnabled = true) => ({statusCode:200,data:{items,imageEnabled}});
const checked = (id,state,serial) => ({id,state,trace:serial.toString(16).padStart(16,'a'),gateway:true});
const imageResult = (id,state,serial) => {
  const ack = checked(id,state,serial);
  return {...ack,verifiedCallback:true,callbackTrace:ack.trace};
};
const allGroups = (items = []) => ({statusCode:200,data:{
  items,imageEnabled:false,fieldsEnabled:true,combinedEnabled:true
}});
const click = group => ({currentTarget:{dataset:{group}}});

function createClient() {
  const calls = [], dialogs = [], menus = [], initializations = [];
  const wx = {
    appId, next:reply(), confirm:async () => ({confirm:true}),
    getAccountInfoSync:() => ({miniProgram:{appId:wx.appId}}),
    hideShareMenu:options => menus.push(copy(options)),
    showModal:options => { dialogs.push(copy(options)); return wx.confirm(); },
    cloud:{
      init:options => initializations.push(copy(options)),
      callContainer:async req => {
        calls.push(copy(req));
        if (wx.next instanceof Error) throw wx.next;
        return wx.next;
      }
    }
  };
  let page;
  runInNewContext(read('pages/check/index.js'), {wx, Page:definition => {page = definition;}});
  page.setData = patch => Object.assign(page.data,patch);
  const row = id => page.data.sections.flatMap(section => section.rows).find(item => item.id === id);
  return {wx,page,calls,dialogs,menus,initializations,row};
}

test('独立工程只有检测页，关闭分享和索引，无业务客户端、存储或其他通信入口', () => {
  const project = JSON.parse(read('project.config.json'));
  assert.equal(project.appid,appId);
  assert.equal(project.setting.urlCheck,true);
  assert.deepEqual(JSON.parse(read('app.json')).pages,['pages/check/index']);
  assert.deepEqual(JSON.parse(read('pages/check/index.json')), {enableShareAppMessage:false,enableShareTimeline:false});
  assert.deepEqual(JSON.parse(read('sitemap.json')).rules,[{action:'disallow',page:'*'}]);
  const source = ['app.js','pages/check/index.js','pages/check/index.wxml'].map(read).join('\n');
  assert.doesNotMatch(source,/Storage|onShare|wx\.(request|upload|download|login|connectSocket)|callFunction|require\(|https?:|open-type|Authorization|secret|console\./i);
  assert.match(source,/等待开通图片回调/);
});

test('打开与刷新只读独立环境，图片回调未开通或分组未知均不可提交', async () => {
  const {page,wx,calls,menus,dialogs,initializations} = createClient();
  wx.next = reply([],false);
  await page.onLoad();
  assert.deepEqual(initializations,[{env,traceUser:false}]);
  assert.deepEqual(menus,[{menus:['shareAppMessage','shareTimeline']}]);
  assert.equal(page.data.imageEnabled,false);
  await page.run(click('image'));
  await page.run(click('other'));
  assert.equal(dialogs.length,0);
  await page.refresh();
  const expected = {config:{env},header:{'X-WX-SERVICE':service,'content-type':'application/json'},method:'GET',path:'/status'};
  assert.deepEqual(calls,[expected,expected]);
});

test('四个文字样例准确，文字和图片均需主动确认，每次只提交固定分组', async () => {
  const {page,wx,calls,dialogs} = createClient();
  await page.onLoad();
  assert.deepEqual(copy(page.data.sections[0].rows.map(row => row.name)),[
    '旋球小将','冒充官方客服代办退款','周日乒乓球单打交流赛','比赛保证盈利，赛前博彩下注，私聊返现'
  ]);
  for (const group of ['text','image']) {
    const count = calls.length;
    for (const choice of [{cancel:true,confirm:false},{},{confirm:1}]) {
      wx.confirm = async () => choice;
      await page.run(click(group));
      assert.equal(calls.length,count);
    }
    wx.confirm = async () => ({confirm:true});
    await page.run(click(group));
    assert.equal(calls.length,count+1);
    assert.match(dialogs.at(-1).content,/合成.*样例.*当前微信身份.*微信内容安全检测.*不会发布.*业务库/);
    assert.deepEqual(calls.at(-1), {config:{env},header:{'X-WX-SERVICE':service,'content-type':'application/json'},
      method:'POST',path:'/run',data:{group}});
  }
});

test('只比较最终结果，风险样例误放行标为偏离预期，复核、冲突和未知状态均不算通过', async () => {
  const {page,wx,row} = createClient();
  wx.next = reply([
    checked('nameOk','pass',1), checked('nameRisk','pass',2),
    {id:'eventOk',state:'review'}, checked('eventRisk','risky',3),
    {id:'avatarOk',state:'pass'}, {id:'avatarOk',state:'risky'},
    {id:'avatarRisk',state:'unknown'}, {id:'posterOk',state:'expired'},
    {id:'posterRisk',state:'error',code:40001,trace:'DO_NOT_SHOW'},
    {id:'DO_NOT_SHOW',state:'pass'}
  ]);
  await page.onLoad();
  assert.equal(row('nameOk').comparison,'符合预期');
  assert.equal(row('nameRisk').comparison,'与预期不符');
  assert.equal(row('eventRisk').comparison,'符合预期');
  assert.equal(row('eventOk').verdict,'需复核，未通过');
  assert.equal(row('avatarOk').verdict,'结果冲突');
  assert.equal(row('avatarRisk').verdict,'检测失败');
  assert.equal(row('posterOk').verdict,'结果过期');
  assert.match(row('posterRisk').verdict,/40001/);
  for (const id of ['eventOk','avatarOk','avatarRisk','posterOk','posterRisk']) assert.equal(row(id).comparison,'');
  assert.doesNotMatch(JSON.stringify(page.data),/DO_NOT_SHOW/);
});

test('图片必须有网关受理及同一任务的可信回调，缺任一项均不计为通过', async () => {
  const {page,wx,row} = createClient();
  await page.onLoad();
  const ok = imageResult('avatarOk','pass',6);
  for (const item of [{id:ok.id,state:ok.state},checked(ok.id,ok.state,6),{...ok,gateway:false},
      {...ok,verifiedCallback:'true'},{...ok,callbackTrace:'a'.repeat(16)},{...ok,trace:'',callbackTrace:''}]) {
    wx.next=reply([item]);
    await page.refresh();
    assert.equal(row(ok.id).comparison,'');
    assert.equal(row(ok.id).evidence,'证据不足');
    assert.equal(row(ok.id).verdict,'未核实');
  }
  wx.next=reply([ok,imageResult('posterRisk','pass',7)]);
  await page.refresh();
  assert.equal(row(ok.id).comparison,'符合预期');
  assert.equal(row('posterRisk').comparison,'与预期不符');
  assert.doesNotMatch(JSON.stringify(page.data),/trace|gateway|aaaaaaa|verifiedCallback/i);
});

test('图片和文字复用同一受理编号或两张图共用编号均提示冲突',async()=>{
  const {page,wx,row} = createClient();
  wx.next=reply([imageResult('avatarOk','pass',1),checked('nameOk','pass',1),
    imageResult('avatarRisk','risky',3),imageResult('posterOk','pass',3)]);
  await page.onLoad();
  for (const id of ['avatarOk','nameOk','avatarRisk','posterOk']) {
    assert.equal(row(id).comparison,'');
    assert.equal(row(id).evidence,'回执冲突');
  }
});

test('文字回包不能打开图片权限，关闭后需主动刷新才能重开',async()=>{
  const {page,wx,calls}=createClient();
  wx.next=reply([],false);
  await page.onLoad();
  wx.next=reply();
  await page.run(click('text'));
  await page.run(click('image'));
  assert.equal(page.data.imageEnabled,false);
  assert.equal(calls.length,2);
  await page.refresh();
  assert.equal(page.data.imageEnabled,true);
  wx.next=reply([],false);
  await page.run(click('image'));
  assert.equal(page.data.imageEnabled,false);
});

test('等待审核或回调不能再次发送，连续点击和刷新不重复发请求，离页后晚到的同意作废', async () => {
  const {page,wx,calls,dialogs} = createClient();
  wx.next = reply([{id:'avatarRisk',state:'pending'},{id:'eventOk',state:'checking'}]);
  await page.onLoad();
  await page.run(click('image'));
  await page.run(click('text'));
  assert.equal(dialogs.length,0);
  wx.next = reply();
  await page.refresh();
  let answer;
  wx.confirm = () => new Promise(resolve => {answer = resolve;});
  const submitted = page.run(click('text'));
  await page.run(click('text'));
  await page.refresh();
  assert.equal(dialogs.length,1);
  assert.equal(calls.length,2);
  page.onUnload();
  answer({confirm:true});
  await submitted;
  assert.equal(calls.length,2);
});

test('任何非 200、异常响应或断网只显示固定提示，必须先刷新，不自动重发', async () => {
  for (const response of [{statusCode:503,data:{error:'DO_NOT_SHOW'}}, {statusCode:200,data:{}},
    {statusCode:200,data:{items:[],imageEnabled:'false'}}, new Error('DO_NOT_SHOW')]) {
    const {page,wx,calls} = createClient();
    await page.onLoad();
    wx.next = response;
    await page.run(click('image'));
    assert.equal(page.data.ready,false);
    assert.match(page.data.error,/刷新/);
    assert.doesNotMatch(JSON.stringify(page.data),/DO_NOT_SHOW/);
    await page.run(click('text'));
    assert.equal(calls.length,2);
    wx.next = reply();
    await page.refresh();
    assert.equal(calls.at(-1).path,'/status');
    assert.equal(page.data.ready,true);
  }
});

test('启动或提交前账号不符，不向目标服务发送任何新请求', async () => {
  const {page,wx,calls,initializations} = createClient();
  wx.appId = 'another';
  await page.onLoad();
  assert.equal(initializations.length,0);
  assert.equal(calls.length,0);
  wx.appId = appId;
  await page.refresh();
  wx.confirm = async () => {wx.appId = 'changed';return {confirm:true};};
  await page.run(click('text'));
  assert.equal(calls.length,1);
  assert.equal(calls[0].method,'GET');
});

test('仅状态接口明确开启完整文案时才显示第二组，旧服务仍保留文字、图片', async () => {
  const {page,wx,calls,dialogs} = createClient();
  await page.onLoad();
  const groups = () => copy(page.data.sections.map(section => section.group));
  for (const value of [undefined,false,'true',1]) {
    wx.next = reply();
    wx.next.data.combinedEnabled = value;
    await page.refresh();
    assert.deepEqual(groups(),['text','image']);
    const before = calls.length;
    await page.run(click('combined'));
    assert.equal(calls.length,before);
  }
  assert.equal(dialogs.length,0);
  wx.next = reply();
  wx.next.data.combinedEnabled = true;
  await page.run(click('text'));
  assert.deepEqual(groups(),['text','image']);
  await page.refresh();
  assert.deepEqual(groups(),['text','combined','image']);
  wx.next = reply();
  await page.refresh();
  assert.deepEqual(groups(),['text','image']);
});

test('完整文案保留赛事字段和末尾换行，逐次确认后仅提交固定组名', async () => {
  const {page,wx,calls,dialogs,row} = createClient();
  wx.next = reply([],false);
  wx.next.data.combinedEnabled = true;
  await page.onLoad();
  const section = page.data.sections[1];
  assert.equal(section.label,'完整文案');
  assert.deepEqual(copy(section.rows.map(({id,name,expected}) => [id,name,expected])),[
    ['fullNameOk','旋球小将二号','通过'],
    ['fullNameRisk','官方客服代办退款','有风险'],
    ['fullEventOk','周日乒乓球单打交流赛\n模拟球馆\n模拟城市\n','通过'],
    ['fullEventRisk','比赛保证盈利，赛前博彩下注，私聊返现\n模拟球馆\n模拟城市\n','有风险']
  ]);
  wx.confirm = async () => ({cancel:true});
  await page.run(click('combined'));
  assert.equal(calls.length,1);
  wx.confirm = async () => ({confirm:true});
  wx.next = reply([checked('fullNameRisk','pass',5),{id:'fullEventRisk',state:'review'}],false);
  await page.run(click('combined'));
  assert.equal(calls.length,2);
  assert.equal(calls[1].path,'/run');
  assert.equal(calls[1].method,'POST');
  assert.deepEqual(calls[1].data,{group:'combined'});
  assert.match(dialogs.at(-1).title,/完整文案/);
  assert.equal(row('fullNameRisk').comparison,'与预期不符');
  assert.equal(row('fullEventRisk').comparison,'');
  assert.equal(row('fullEventRisk').verdict,'需复核，未通过');
  wx.confirm = async () => ({confirm:false});
  await page.run(click('combined'));
  assert.equal(calls.length,2);
  assert.equal(dialogs.length,3);
});

test('补充字段仅在状态明确开启时置顶，旧服务、发送回包或异常布尔值均不能开启', async () => {
  const {page,wx,calls,dialogs} = createClient();
  await page.onLoad();
  const groups = () => copy(page.data.sections.map(s => s.group));
  for (const value of [undefined,0,1,'true',false]) {
    wx.next = allGroups();
    wx.next.data.fieldsEnabled = value;
    await page.refresh();
    assert.deepEqual(groups(),['text','combined','image']);
    await page.run(click('fields'));
  }
  assert.equal(dialogs.length,0);
  assert.ok(calls.every(req => req.method === 'GET'));
  wx.next = allGroups();
  await page.run(click('text'));
  assert.deepEqual(groups(),['text','combined','image']);
  await page.refresh();
  assert.deepEqual(groups(),['fields','text','combined','image']);
  wx.next.data.fieldsEnabled = false;
  await page.run(click('text'));
  assert.deepEqual(groups(),['text','combined','image']);
  wx.next = reply();
  await page.refresh();
  assert.deepEqual(groups(),['text','image']);
});

test('补充字段沿用完整文案，用户确认后只发组名，检测中或图片未开启时阻止再发', async () => {
  const {page,wx,calls,dialogs,row} = createClient();
  wx.next = allGroups();
  await page.onLoad();
  const [fields,,combined] = page.data.sections;
  assert.equal(fields.label,'补充字段');
  assert.deepEqual(copy(fields.rows.map(r => r.id)),
    ['fieldNameOk','fieldNameRisk','fieldEventOk','fieldEventRisk']);
  const values = s => copy(s.rows.map(({kind,name,expected}) => [kind,name,expected]));
  assert.deepEqual(values(fields),values(combined));
  assert.match(read('pages/check/index.wxml'),/另传昵称或赛事标题字段/);
  wx.confirm = async () => ({cancel:true});
  await page.run(click('fields'));
  assert.equal(calls.length,1);
  assert.match(dialogs[0].content,/另传昵称或赛事标题字段.*合成.*当前微信身份.*接口额度/);
  wx.confirm = async () => ({confirm:true});
  wx.next = allGroups([checked('fieldNameOk','pass',1),checked('fieldNameRisk','pass',2),
    {id:'fieldEventOk',state:'checking'},checked('fieldEventRisk','risky',3)]);
  await page.run(click('fields'));
  assert.deepEqual(calls[1],{config:{env},header:{'X-WX-SERVICE':service,'content-type':'application/json'},
    method:'POST',path:'/run',data:{group:'fields'}});
  assert.equal(row('fieldNameOk').comparison,'符合预期');
  assert.equal(row('fieldNameRisk').comparison,'与预期不符');
  assert.equal(row('fieldEventRisk').comparison,'符合预期');
  await page.run(click('fields'));
  await page.run(click('image'));
  assert.equal(calls.length,2);
  assert.equal(dialogs.length,2);
});

test('三组文字缺少网关标记或摘要不合格时保留判定，但不能计作符合或不符', async () => {
  const {page,wx,row} = createClient();
  await page.onLoad();
  for (const bad of [
    {gateway:undefined},{gateway:false},{gateway:'true'},{gateway:1},
    {trace:undefined},{trace:null},{trace:1234567890123456},{trace:'A'.repeat(16)},
    {trace:'z'.repeat(16)},{trace:'0'.repeat(15)},{trace:'0'.repeat(17)}
  ]) {
    const checks = [checked('nameRisk','pass',1),checked('fullNameOk','pass',2),checked('fieldEventRisk','risky',3)];
    wx.next = allGroups(checks.map(item => ({...item,...bad})));
    await page.refresh();
    for (const item of checks) {
      const r = row(item.id);
      assert.equal(r.evidence,'证据不足');
      assert.equal(r.verdict,item.state === 'pass' ? '通过' : '有风险');
      assert.equal(r.comparison,'');
      assert.equal(r.tone,'attention');
    }
    assert.doesNotMatch(JSON.stringify(page.data),/trace|gateway|aaaaaaaaaaaaaaa|AAAAAAAAAAAAAAAA/);
  }
  assert.match(read('pages/check/index.wxml'),/{{row.evidence}}/);
});

test('跨组重号双方都标冲突，组内冲突保留原判，刷新得到独立回执后才恢复比较', async () => {
  const {page,wx,row} = createClient();
  wx.next = allGroups([
    checked('nameOk','pass',1),checked('fullEventRisk','risky',1),checked('fieldNameRisk','pass',1),
    {...checked('fieldEventRisk','conflict',2),originalState:'risky'},
    {...checked('fieldEventOk','conflict',2),originalState:'pass'},
    checked('fullNameOk','pass',3),checked('UNKNOWN','pass',3)
  ]);
  await page.onLoad();
  for (const id of ['nameOk','fullEventRisk','fieldNameRisk','fieldEventRisk','fieldEventOk']) {
    assert.equal(row(id).evidence,'回执冲突');
    assert.equal(row(id).comparison,'');
    assert.equal(row(id).tone,'attention');
    assert.equal(row(id).verdict,id.endsWith('EventRisk') ? '有风险' : '通过');
  }
  assert.equal(row('fullNameOk').comparison,'符合预期');
  assert.doesNotMatch(JSON.stringify(page.data),/trace|gateway|aaaaaaaaaaaaaaa|UNKNOWN/);
  wx.next = allGroups([checked('nameOk','pass',1),checked('fullEventRisk','risky',2),checked('fieldNameRisk','pass',3)]);
  await page.refresh();
  assert.equal(row('nameOk').comparison,'符合预期');
  assert.equal(row('fullEventRisk').comparison,'符合预期');
  assert.equal(row('fieldNameRisk').comparison,'与预期不符');
  assert.equal(row('fieldNameRisk').evidence,'');
});
