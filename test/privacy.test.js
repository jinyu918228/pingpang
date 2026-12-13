import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const utils = {};
runInNewContext(readFileSync(new URL('../wechat/utils.js', import.meta.url), 'utf8'), {module:utils});

function loadPage(name, api, wx = {}) {
  let page;
  const source = readFileSync(new URL('../wechat/pages/'+name+'/index.js', import.meta.url), 'utf8');
  runInNewContext(source, {
    wx, clearTimeout, Page(def) { page = def; },
    require: key => key.endsWith('/api') ? api : key.endsWith('/utils') ? utils.exports : { apply() {} },
  });
  page.setData = patch => Object.assign(page.data, patch);
  return page;
}

test('资料使用说明允许游客离线查看，只有主动点击才打开微信指引', () => {
  const optional = loadPage('privacy');
  optional.onShow();
  assert.equal(optional.data.canOpenGuide, false);
  optional.openGuide();
  let calls = 0, message;
  const page = loadPage('privacy', undefined, {
    openPrivacyContract({fail}) { calls++; fail(); },
    showToast({title}) { message = title; },
  });
  page.onShow();
  assert.equal(page.data.canOpenGuide, true);
  assert.equal(calls, 0);
  page.openGuide();
  assert.equal(calls, 1);
  assert.match(message, /稍后再试/);
});

test('游客打开找回页仅检查已有会话，点微信登录后才能验证原账号', async () => {
  let logins = 0;
  const api = async path => {
    assert.equal(path, 'me');
    return logins ? {review_status:'incomplete'} : null;
  };
  api.wechatLogin = async () => { logins++; };
  const page = loadPage('identity', api);
  await page.load();
  assert.equal(logins, 0);
  assert.equal(page.data.eligible, false);
  await page.login();
  assert.equal(logins, 1);
  assert.equal(page.data.eligible, true);
  page.onHide();
  await page.load();
  assert.equal(logins, 1);
  assert.equal(page.data.eligible, true);
});

test('常住地区留空时不带入临时账号默认城市，已有登记城市和明确选择的地区保留', async () => {
  for (const [me, expected] of [
    [{review_status:'incomplete',city:'徐州市'}, '未填写'],
    [{review_status:'rejected',city:'徐州市'}, '徐州市'],
    [{review_status:'incomplete',province:'江苏省',city:'徐州市',district:'测试区'}, '徐州市'],
  ]) {
    const writes = [];
    const api = async (path, data) => {
      if (path==='me') return me;
      if (path==='meta') return {};
      if (path==='clubs') return [];
      writes.push({path,data});
      return {review_status:'approved'};
    };
    const page = loadPage('auth', api, {showToast(){},switchTab(){}});
    await page.loadInit();
    page.setData({real_name:'测试球友',phone:'13900000000'});
    await page.submitProfile();
    assert.equal(writes[0].path, 'reapply');
    assert.equal(writes[0].data.city, expected);
    assert.equal(writes.length, me.district ? 2 : 1);
    if (me.district) assert.equal(writes[1].path, 'community/region');
  }
});

test('入驻表单不带出登记姓名，核实授权默认关闭且仅对本次申请生效', async () => {
  const sent = [];
  const me = {real_name:'模拟姓名',province:'浙江省',city:'杭州市',district:'测试区',review_status:'approved'};
  const api = async (path, data) => {
    if (path==='me') return me;
    if (path.startsWith('clubs?')) return {items:[],applications:[]};
    assert.equal(path,'clubs');
    sent.push(data);
  };
  const page = loadPage('clubs', api, {pageScrollTo(){},showToast(){}});
  await page.refresh();
  for (const consent of [false, true, false]) {
    page.openCreate();
    assert.equal(page.data.shareContact, false);
    const field = key => page.data.fields.find(x => x.key===key);
    assert.equal(field('contact').value,'');
    field('contact').value = '测试昵称';
    field('name').value = '测试馆';
    if (consent) page.changeContactConsent({detail:{value:['contact']}});
    await page.submitCreate();
    assert.equal(sent.at(-1).share_contact, consent);
    assert.equal(JSON.stringify(sent).includes(me.real_name), false);
    assert.equal(page.data.shareContact, false);
  }
  page.openCreate();
  page.changeContactConsent({detail:{value:['contact']}});
  page.changeContactConsent({detail:{value:[]}});
  assert.equal(page.data.shareContact, false);
  page.changeContactConsent({detail:{value:['contact']}});
  page.cancelCreate();
  assert.equal(page.data.shareContact, false);
});

test('仅平台审核人可按需查看获授权的待审入驻资料，弹窗后不写入页面', async () => {
  const calls = [], modals = [];
  const contact = {real_name:'核验测试',phone:'模拟号码'};
  const page = loadPage('profile', async (path, data) => {
    calls.push(path);
    assert.equal(JSON.stringify(data), '{}');
    return contact;
  }, {showModal(x){modals.push(x);}});
  const allowed = {id:31,canReview:true,canContact:true,status:'pending',kind:'create',title:'测试馆'};
  const event = {currentTarget:{dataset:{id:31}}};
  page.setData({me:{id:7,isPlatformAdmin:true},section:'review'});
  for (const patch of [{canContact:false},{canContact:1},{canContact:'true'},{canReview:false},{status:'approved'},{kind:'join'}]) {
    page.setData({inbox:[{...allowed,...patch}]});
    await page.checkContact(event);
  }
  page.setData({inbox:[allowed],me:{id:7,isPlatformAdmin:false}});
  await page.checkContact(event);
  assert.equal(calls.length,0);
  page.setData({me:{id:7,isPlatformAdmin:true}});
  const before = JSON.stringify(page.data);
  await page.checkContact(event);
  assert.deepEqual(calls,['club-requests/31/contact']);
  assert.match(modals[0].content,/核验测试.*模拟号码/);
  assert.equal(JSON.stringify(page.data), before);
  const lookup = page.checkContact(event);
  page.onHide();
  await lookup;
  assert.equal(modals.length,1);
});
